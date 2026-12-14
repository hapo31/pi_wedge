// Optional Linux helper for the Studio 2.9.2 NetworkAgent interface.
// systemd supplies a private AF_UNIX listening socket on fd 3. Only cloud
// subscriptions and the fixed status request below are available to clients.
#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <cerrno>
#include <dlfcn.h>
#include <fstream>
#include <functional>
#include <map>
#include <mutex>
#include <nlohmann/json.hpp>
#include <poll.h>
#include <sys/socket.h>
#include <thread>
#include <unistd.h>

using Json = nlohmann::json;
using Clock = std::chrono::steady_clock;
using namespace std::chrono_literals;
using std::string;
using std::vector;

namespace {
void* library;
template <class Signature> Signature* api(const char* name) {
  auto symbol = dlsym(library, ("bambu_network_" + string(name)).c_str());
  if (!symbol) std::_Exit(2);
  return reinterpret_cast<Signature*>(symbol);
}

struct Request {
  int fd;
  Clock::time_point expires;
};
std::mutex guard;
std::map<string, vector<Request>> pending;

Json fields(const Json& source, std::initializer_list<const char*> keys) {
  Json result = Json::object();
  for (auto key : keys)
    if (source.contains(key) && source.at(key).is_primitive()) result[key] = source.at(key);
  return result;
}

// Ignore partial updates. Never combine a job name or AMS data from an
// earlier notification with the printer state from a newer one.
void on_message(string serial, string body) {
  if (body.size() > 512 * 1024) return;
  try {
    auto message = Json::parse(body);
    const auto& p = message.at("print");
    if (p.at("command") != "push_status" || p.value("msg", 0) != 0 ||
        !p.at("gcode_state").is_string()) return;
    Json report = fields(p, {"gcode_state", "subtask_name", "gcode_file"});
    if (p.contains("ams") && p.at("ams").is_object()) {
      const auto& ams = p.at("ams");
      auto data = fields(ams, {"ams_exist_bits", "tray_exist_bits", "tray_now"});
      for (const auto& unit : ams.value("ams", Json::array())) {
        auto item = fields(unit, {"id"});
        for (const auto& tray : unit.value("tray", Json::array()))
          item["tray"].push_back(fields(tray, {"id", "tray_type", "tray_color", "remain"}));
        data["ams"].push_back(item);
      }
      report["ams"] = data;
    }
    const auto line = Json{{"serial", serial}, {"print", report}}.dump();
    std::lock_guard lock(guard);
    auto it = pending.find(serial);
    if (it == pending.end()) return;
    for (auto client : it->second) {
      if (client.expires > Clock::now())
        send(client.fd, line.data(), line.size(), MSG_DONTWAIT | MSG_NOSIGNAL);
      close(client.fd);
    }
    pending.erase(it);
  } catch (const Json::exception&) {
    // Ignore incomplete or malformed reports.
  }
}

void request(int fd, void* agent, const vector<string>& devices) {
  timeval timeout{1, 0};
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout));
  char buffer[65];
  auto count = recv(fd, buffer, sizeof(buffer), MSG_WAITALL);
  if (count < 1 || count > 64) return;
  string serial(buffer, count);
  if (std::find(devices.begin(), devices.end(), serial) == devices.end()) return;
  {
    std::lock_guard lock(guard);
    auto& requests = pending[serial];
    if (requests.size() >= 8) return;
    int copy = dup(fd);
    if (copy < 0) return;
    requests.push_back({copy, Clock::now() + 10s});
    if (requests.size() > 1) return;
  }
  constexpr auto query =
    R"({"pushing":{"sequence_id":"0","command":"pushall","version":1,"push_target":1}})";
  api<int(void*, string, string, int, int)>("send_message")(agent, serial, query, 0, 0);
}

void expire() {
  std::lock_guard lock(guard);
  for (auto& [serial, clients] : pending) {
    clients.erase(std::remove_if(clients.begin(), clients.end(), [](Request client) {
      if (client.expires > Clock::now()) return false;
      close(client.fd);
      return true;
    }), clients.end());
  }
}
} // namespace

int main(int argc, char** argv) {
  if (argc != 6 || !std::getenv("LISTEN_FDS") || string(std::getenv("LISTEN_FDS")) != "1")
    return 2;
  vector<string> devices;
  try {
    auto targets = Json::parse(std::ifstream(argv[4]));
    if (!targets.is_array() || targets.empty() || targets.size() > 8) return 2;
    for (const auto& target : targets) {
      auto id = target.at("serial").get<string>();
      if (id.empty() || id.size() > 64 ||
          id.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789") != string::npos)
        return 2;
      devices.push_back(id);
    }
  } catch (const Json::exception&) { return 2; }

  const string config = argv[1], country = argv[5];
  library = dlopen((config + "/plugins/libbambu_networking.so").c_str(), RTLD_LAZY | RTLD_LOCAL);
  if (!library) return 2;
  auto agent = api<void*(string)>("create_agent")(argv[3]);
  if (!agent) return 2;
  using Set = int(void*, string);
  using Check = bool(void*);
  using Call = int(void*);
  api<Set>("set_config_dir")(agent, config);
  api<int(void*, string, string)>("set_cert_file")(agent, argv[2], "slicer_base64.cer");
  api<Set>("set_country_code")(agent, country);
  api<int(void*, std::function<string()>)>("set_get_country_code_fn")(agent, [country]{ return country; });
  api<int(void*, std::function<void(string, string)>)>("set_on_message_fn")(agent, on_message);
  api<void(void*, bool)>("enable_multi_machine")(agent, true);
  if (api<Call>("start")(agent)) std::_Exit(3);
  std::this_thread::sleep_for(1s);
  if (!api<Check>("is_user_login")(agent) || api<Call>("connect_server")(agent)) std::_Exit(3);
  auto connected = api<Check>("is_server_connected");
  for (int i = 0; !connected(agent) && i < 100; ++i) std::this_thread::sleep_for(100ms);
  if (!connected(agent) || api<int(void*, vector<string>)>("add_subscribe")(agent, devices))
    std::_Exit(3);

  pollfd listener{3, POLLIN, 0};
  // Subscription setup is asynchronous even after add_subscribe succeeds.
  std::this_thread::sleep_for(1500ms);
  while (connected(agent)) {
    int result = poll(&listener, 1, 500);
    if (result < 0 && errno != EINTR) break;
    expire();
    if (result > 0) {
      int client = accept(3, nullptr, nullptr);
      if (client < 0) break;
      request(client, agent, devices);
      close(client);
    }
  }
  std::_Exit(4);
}
