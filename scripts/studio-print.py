"""Guarded X11 driver for an operator-calibrated Bambu Studio print dialog."""
import hashlib
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import time


class ScreenMismatch(Exception):
    pass


def require(condition):
    if not condition:
        raise ScreenMismatch()


def command(*args):
    return subprocess.run(args, check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          timeout=3).stdout


def xdo(*args):
    return command('xdotool', *map(str, args))


def studio_pid(window):
    props = command('xprop', '-id', window, 'WM_CLASS', '_NET_WM_PID').decode()
    require('"bambu-studio", "BambuStudio"' in props)
    pid = re.search(r'_NET_WM_PID\(CARDINAL\) = (\d+)', props)
    require(pid is not None)
    return pid[1]


def active():
    window = xdo('getactivewindow').decode().strip()
    return window, xdo('getwindowname', window).decode().strip(), studio_pid(window)


def screenshot(window, popup=False):
    geometry = dict(
        line.split('=', 1) for line in xdo('getwindowgeometry', '--shell', window)
        .decode().splitlines() if '=' in line
    )
    require(0 < int(geometry['WIDTH']) <= 2560 and 0 < int(geometry['HEIGHT']) <= 1600)
    args = ('-screen',) if not popup else ()
    data = command('xwd', '-silent', *args, '-id', window)
    require(len(data) >= 100)
    header = struct.unpack('>25I', data[:100])
    offset, width, height, stride = header[0], header[4], header[5], header[12]
    require(header[7] == 0 and header[11] in (24, 32) and header[14:17] == (0xff0000, 0xff00, 0xff))
    channels = header[11] // 8
    require(0 < width <= 2560 and 0 < height <= 1600 and width * channels <= stride <= 10240)
    offset += header[19] * 12
    require(offset + height * stride == len(data))
    return width, height, stride, channels, memoryview(data)[offset:]


def hash_region(image, rect):
    width, height, stride, channels, pixels = image
    x, y, w, h = rect
    require(0 <= x < x + w <= width and 0 <= y < y + h <= height)
    digest = hashlib.sha256()
    for row in range(y, y + h):
        # X11's fourth byte is padding and can differ from screenshot to screenshot.
        start = row * stride + x * channels
        crop = pixels[start:start + w * channels].tobytes()
        for index in range(3):
            digest.update(crop[index::channels])
    return digest.hexdigest()


def check(window, title, step):
    require(title == step['title'])
    image = screenshot(window, step.get('popup', False))
    require(list(image[:2]) in [step['size'], *step.get('alternateSizes', [])])
    for anchor in step['anchors']:
        require(hash_region(image, anchor['rect']) == anchor['sha256'])
    return window


def wait_for(predicate, pid):
    deadline = time.monotonic() + 6
    while time.monotonic() < deadline:
        try:
            window, title, current_pid = active()
            require(current_pid == pid)
            return predicate(window, title)
        except (ScreenMismatch, subprocess.CalledProcessError):
            time.sleep(0.20)
    raise ScreenMismatch()


def popup_candidates(pid, title):
    tree = command('xwininfo', '-root', '-children').decode()
    for hex_id in re.findall(r'^\s+(0x[0-9a-f]+) ', tree, re.MULTILINE):
        window = str(int(hex_id, 16))
        try:
            if xdo('getwindowname', window).decode().strip() != title or studio_pid(window) != pid:
                continue
            info = command('xwininfo', '-id', window).decode()
            if 'Map State: IsViewable' in info and 'Override Redirect State: yes' in info:
                yield window
        except (ScreenMismatch, subprocess.CalledProcessError):
            continue


def step_window(window, title, step, pid, project, job=None):
    if step.get('popup'):
        matches = []
        for popup in popup_candidates(pid, step['title']):
            try:
                matches.append(check(popup, step['title'], step))
            except (ScreenMismatch, subprocess.CalledProcessError):
                continue
        require(len(matches) == 1)
        return matches[0]
    if step['title'] in ('$project', '$job'):
        require(window == project and (step['title'] == '$project' or (job and job in title)))
        title = step['title']
    return check(window, title, step)


def click(window, point, pid, popup=False):
    foreground, _, current_pid = active()
    require(current_pid == pid and (popup or foreground == window))
    xdo('mousemove', '--window', window, *point, 'click', 1)


def prepare(path, workflow, marker):
    window, title, pid = active()
    file_dialog = 'Choose one file (3mf):'
    require(title != workflow['submit']['title'] and title != file_dialog)
    for step in workflow['open']:
        target = wait_for(lambda wid, name: step_window(wid, name, step, pid, window), pid)
        click(target, step['point'], pid, step.get('popup', False))

    def chooser(wid, name):
        require(wid != window and name == file_dialog)
        return wid

    dialog = wait_for(chooser, pid)
    require(active()[0] == dialog)
    xdo('key', 'ctrl+l')
    xdo('type', '--clearmodifiers', '--', path)
    require(active()[0] == dialog)
    xdo('key', 'Return')
    job = path.name.removesuffix('.gcode.3mf')

    def opened(wid, name):
        require(wid == window and job in name)
        return wid

    wait_for(opened, pid)
    for step in workflow['steps']:
        guarded_window = wait_for(
            lambda wid, name: step_window(wid, name, step, pid, window, job), pid
        )
        if step['title'] == workflow['submit']['title']:
            x, y = step['point']
            send_x, send_y = workflow['submit']['point']
            require(abs(x - send_x) > 60 or abs(y - send_y) > 30)
        click(guarded_window, step['point'], pid, step.get('popup', False))
    guarded_window = wait_for(lambda wid, name: check(wid, name, workflow['submit']), pid)
    require(guarded_window != window)
    with marker.open('x') as output:
        json.dump({'dialog': guarded_window, 'project': window, 'job': job, 'pid': pid}, output)
    print('prepared')


def submit(path, workflow, marker):
    try:
        prepared = json.loads(marker.read_text())
        window, title, pid = active()
        require(prepared['pid'] == pid and studio_pid(prepared['project']) == pid)
        require(prepared['dialog'] == window and path.name == prepared['job'] + '.gcode.3mf')
        require(prepared['job'] in xdo('getwindowname', prepared['project']).decode())
        check(window, title, workflow['submit'])
    except (ScreenMismatch, subprocess.SubprocessError, OSError, KeyError, ValueError):
        return False
    # Consume the prepared state before the only action allowed to start printing.
    marker.unlink()
    click(window, workflow['submit']['point'], pid)
    return True


def main():
    os.environ['DISPLAY'] = os.environ['STUDIO_DRIVER_DISPLAY']
    os.environ['XAUTHORITY'] = os.environ['STUDIO_DRIVER_XAUTHORITY']
    if sys.argv[1] == 'fingerprint':
        window, title, pid = active()
        args = sys.argv[2:]
        popup = args[0] == '--popup'
        if popup:
            window = str(int(args[1], 0))
            title = xdo('getwindowname', window).decode().strip()
            require(window in popup_candidates(pid, title))
            args = args[2:]
        image = screenshot(window, popup)
        rect = list(map(int, args))
        print(json.dumps({'title': title, 'size': list(image[:2]), 'anchor': {
            'rect': rect, 'sha256': hash_region(image, rect)
        }}))
        return

    mode, plan, supply, artifact = sys.argv[1:]
    with open(plan) as source:
        workflow = json.load(source)[supply]
    path = Path(artifact)
    require(re.fullmatch(r'[a-f0-9-]{36}\.gcode\.3mf', path.name) and path.is_file())
    marker = path.with_suffix('.prepared.json')
    if mode == 'prepare':
        prepare(path, workflow, marker)
    elif mode == 'submit':
        print('clicked' if submit(path, workflow, marker) else 'blocked')
    else:
        raise ScreenMismatch()


if __name__ == '__main__':
    try:
        main()
    except (ScreenMismatch, subprocess.SubprocessError, OSError, KeyError, ValueError):
        sys.exit('Bambu Studio screen or prepared job could not be verified')
