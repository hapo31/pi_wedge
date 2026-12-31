"""Guarded X11 driver for an operator-calibrated Bambu Studio print dialog."""
from contextlib import contextmanager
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


def matches_job(title, job):
    return bool(job) and title.strip() == job + '.gcode'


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
        require(window == project and (step['title'] == '$project' or matches_job(title, job)))
        title = step['title']
    return check(window, title, step)


def click(window, point, pid, popup=False):
    foreground, _, current_pid = active()
    require(current_pid == pid and (popup or foreground == window))
    xdo('mousemove', '--window', window, *point, 'click', 1)


DRIVER_ERRORS = (ScreenMismatch, subprocess.SubprocessError, OSError, KeyError, ValueError)


class PreparationFailed(Exception):
    pass


@contextmanager
def stage(name):
    try:
        yield
    except DRIVER_ERRORS as error:
        raise PreparationFailed(name) from error


# Exact X11 Send button calibration. Hover never permits a click.
SEND_NORMAL = 'b80d5effc95ac242f5459f2565f248bf765e6a9e15c91816b8d8e284a864ac26'
SEND_HOVER = '14bd9211432fa4ad40b9962fc1cc044baaeafc78aa798ed5b6187dae1ff08050'

# Studio 2.9.2 renders the same Off selection in green or disabled grey.
# The enabled toggle also appears elsewhere, so pin the control and geometry.
TIMELAPSE_OFF = {
    '3f0854feb7f70a17220a8d661003944ca0bbceb0272e7a32fb658f6022141c0a',
    'be334c4a215c14557e12d99caa2addbe48732c38d64ed9c4b3244ba3d9807904',
}


def matches_option(size, anchor, actual):
    expected = anchor['sha256']
    return actual == expected or (
        size == [700, 660] and anchor['rect'] == [249, 482, 97, 34]
        and expected in TIMELAPSE_OFF and actual in TIMELAPSE_OFF
    )


def ams_layouts(image, plan):
    """Identify the printer, slot and Send together. Keep option verification separate."""
    for supply, workflow in plan.items():
        layout = workflow.get('amsDialog')
        submit = workflow['submit']
        if not layout or list(image[:2]) != submit['size']:
            continue
        for dy, slot_dy in [[0, 0], *layout['offsets']]:
            shifts = {layout['printerAnchor']: dy, layout['slotAnchor']: slot_dy}
            sx, sy = submit['point']
            found_send = False
            hovered = False
            options_match = True
            for index, anchor in enumerate(submit['anchors']):
                x, y, w, h = anchor['rect']
                expected = anchor['sha256']
                actual = hash_region(image, [x, y + shifts.get(index, 0), w, h])
                if index in shifts:
                    if actual != expected:
                        break
                elif x <= sx < x + w and y <= sy < y + h:
                    found_send = True
                    if expected == SEND_NORMAL and actual == SEND_HOVER:
                        hovered = True
                    elif actual != expected:
                        break
                elif not matches_option(submit['size'], anchor, actual):
                    options_match = False
            else:
                if found_send:
                    yield (supply, dy, slot_dy), hovered, options_match


def identify_ams(image, plan, *, hover=False):
    """All options must match to select a tray, clear a hover or send."""
    matches = [state for state, hovered, verified in ams_layouts(image, plan)
               if verified and hovered == hover]
    require(len(matches) == 1)
    return matches[0]


def verify_job(project, pid, job):
    require(studio_pid(project) == pid)
    require(matches_job(xdo('getwindowname', project).decode(), job))


def verify_dialog(window, title, session):
    require(window == session['dialog'] and title == 'Send print job')
    verify_job(session['project'], session['pid'], session['job'])


def dialog_state(window, title, session, plan, *, recover_hover=False):
    verify_dialog(window, title, session)
    image = screenshot(window)
    try:
        return identify_ams(image, plan)
    except ScreenMismatch:
        if not recover_hover:
            raise
    state = identify_ams(image, plan, hover=True)
    workflow = plan[state[0]]
    pid = session['pid']

    def guard():
        require(not list(popup_candidates(pid, workflow['steps'][2]['title'])))
        verify_job(session['project'], pid, session['job'])
        require(active() == (window, title, pid))

    # Studio can retain hover after reopening. Enter and leave without clicking.
    # Return to the registered Print plate location that opened this dialog.
    for target, point in [(window, workflow['submit']['point']),
                          (session['project'], workflow['steps'][0]['point'])]:
        guard()
        xdo('mousemove', '--window', target, *point)
        time.sleep(0.1)
    guard()
    require(identify_ams(screenshot(window), plan) == state)
    return state


def verify_target(window, title, session, plan, supply):
    if plan[supply].get('amsDialog'):
        require(not list(popup_candidates(session['pid'], plan[supply]['steps'][2]['title'])))
        require(dialog_state(window, title, session, plan) == (supply, 0, 0))
    else:
        require(window == session['dialog'])
        verify_job(session['project'], session['pid'], session['job'])
        check(window, title, plan[supply]['submit'])
    return window


def dismiss(session, plan, supply):
    """Only dismiss our own unsent, recognizable dialog. Never dismiss a foreign prompt."""
    window, title, pid = active()
    require(pid == session['pid'])
    if plan[supply].get('amsDialog'):
        verify_dialog(window, title, session)
        # A changed option must block all clicks, but must not strand our own
        # unsent dialog. Only Escape may use this narrower identity check.
        require(len(list(ams_layouts(screenshot(window), plan))) == 1)
        require(not list(popup_candidates(pid, plan[supply]['steps'][2]['title'])))
        verify_job(session['project'], pid, session['job'])
    else:
        verify_target(window, title, session, plan, supply)
    require(active() == (window, title, pid))
    xdo('key', 'Escape')

    def restored(wid, name):
        require(wid == session['project'] and matches_job(name, session['job']))
        return wid

    wait_for(restored, pid)


def prepare_ams(session, plan, supply):
    project, pid, job = session['project'], session['pid'], session['job']
    plate, select, popup = plan[supply]['steps']
    send_x, send_y = plan[supply]['submit']['point']
    for attempt in range(2):
        with stage('plate'):
            wait_for(lambda wid, name: step_window(wid, name, plate, pid, project, job), pid)
            click(project, plate['point'], pid)

        def opened(wid, name):
            require(wid != project and name == 'Send print job')
            verify_job(project, pid, job)
            return wid

        with stage('dialog'):
            session['dialog'] = wait_for(opened, pid)
        try:
            with stage('ams'):
                _, _, shift = wait_for(
                    lambda wid, name: dialog_state(wid, name, session, plan, recover_hover=True), pid
                )
                x, y = select['point']
                y += shift
                require(abs(x - send_x) > 60 or abs(y - send_y) > 30)
                click(session['dialog'], (x, y), pid)
            with stage('popup'):
                def candidate(wid, name):
                    require(wid == session['dialog'] and name == 'Send print job')
                    verify_job(project, pid, job)
                    return step_window(wid, name, popup, pid, project, job)

                target = wait_for(candidate, pid)
                require(active()[0] == session['dialog'])
                click(target, popup['point'], pid, True)
            with stage('verify'):
                wait_for(lambda wid, name: verify_target(wid, name, session, plan, supply), pid)
            return
        except PreparationFailed as failure:
            # Never send Escape through a popup or to a different job.
            try:
                dismiss(session, plan, supply)
            except DRIVER_ERRORS:
                raise failure from None
            if attempt:
                raise


def load_project(path, workflow):
    # xdotool cannot reliably type Unicode with the dedicated X11 keymap.
    # Let GTK complete the only entry, then verify the full loaded title.
    complete = not path.name.isascii()
    if complete:
        require(list(path.parent.iterdir()) == [path])
    with stage('main'):
        window, title, pid = active()
        file_dialog = 'Choose one file (3mf):'
        require(title != file_dialog)
        if title == workflow['submit']['title']:
            # Cloud acceptance can precede Studio closing the previous dialog.
            # Never dismiss a previous job or reuse its window as the project.
            def restored(wid, name):
                require(wid != window and name not in (title, file_dialog))
                return check(wid, '$project', workflow['open'][0])

            window = wait_for(restored, pid)
    for step in workflow['open']:
        target = wait_for(lambda wid, name: step_window(wid, name, step, pid, window), pid)
        click(target, step['point'], pid, step.get('popup', False))

    def chooser(wid, name):
        require(wid != window and name == file_dialog)
        return wid

    dialog = wait_for(chooser, pid)
    require(active() == (dialog, file_dialog, pid))
    xdo('key', 'ctrl+l')
    xdo('type', '--clearmodifiers', '--', str(path.parent) + '/' if complete else path)
    if complete:
        time.sleep(0.65)
        require(active() == (dialog, file_dialog, pid))
        xdo('key', 'Tab')
        time.sleep(0.30)
    require(active() == (dialog, file_dialog, pid))
    xdo('key', 'Return')
    job = path.name.removesuffix('.gcode.3mf')

    def opened(wid, name):
        require(wid == window and matches_job(name, job))
        return wid

    wait_for(opened, pid)
    return {'project': window, 'job': job, 'pid': pid}


def prepare_steps(session, workflow):
    window, pid, job = session['project'], session['pid'], session['job']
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
    session['dialog'] = guarded_window


def prepare(path, plan, supply, marker):
    workflow = plan[supply]
    with stage('file'):
        require(not marker.exists())
        session = load_project(path, workflow)
    if workflow.get('amsDialog'):
        prepare_ams(session, plan, supply)
    else:
        with stage('verify'):
            prepare_steps(session, workflow)
    with marker.open('x') as output:
        json.dump({**session, 'supply': supply}, output)
    print('prepared')


def read_marker(path, supply, marker):
    prepared = json.loads(marker.read_text())
    require(prepared['supply'] == supply and path.name == prepared['job'] + '.gcode.3mf')
    return prepared


def cancel(path, plan, supply, marker):
    prepared = read_marker(path, supply, marker)
    marker.unlink()
    dismiss(prepared, plan, supply)


def submit(path, plan, supply, marker):
    try:
        prepared = read_marker(path, supply, marker)
        window, title, pid = active()
        require(prepared['pid'] == pid)
        verify_target(window, title, prepared, plan, supply)
    except DRIVER_ERRORS:
        return False
    # Consume the prepared state before the only action allowed to start printing.
    marker.unlink()
    click(window, plan[supply]['submit']['point'], pid)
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
        workflows = json.load(source)
    path = Path(artifact)
    require(re.fullmatch(r'(?![. ])[\w .()-]+-[a-zA-Z0-9_-]{12}\.gcode\.3mf', path.name)
            and len(path.name.encode()) <= 103 and path.is_file())
    marker = path.with_suffix('.prepared.json')
    if mode == 'prepare':
        prepare(path, workflows, supply, marker)
    elif mode == 'cancel':
        cancel(path, workflows, supply, marker)
    elif mode == 'submit':
        print('clicked' if submit(path, workflows, supply, marker) else 'blocked')
    else:
        raise ScreenMismatch()


if __name__ == '__main__':
    try:
        main()
    except PreparationFailed as error:
        sys.exit(f'studio_prepare:{error}')
    except DRIVER_ERRORS:
        sys.exit('Bambu Studio screen or prepared job could not be verified')
