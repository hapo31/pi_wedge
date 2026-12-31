"""Exercise the X11 driver with in-memory images and no display or hardware."""
import importlib.util
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch, call

spec = importlib.util.spec_from_file_location(
    'driver', Path(__file__).resolve().parents[1] / 'scripts/studio-print.py'
)
driver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(driver)
TITLE = 'Send print job'
SESSION = dict(project='1', pid='11', dialog='2', job='test-job')


def image(slot, printer_y=0, slot_y=0):
    pixels = bytearray(160 * 100 * 4)
    for x, y, value in [(10, 5 + printer_y, 1), (10, 30 + slot_y, 10 + slot),
                        (30, 70, 2), (130, 90, 3)]:
        pixels[(y * 160 + x) * 4] = value
    return 160, 100, 640, 4, memoryview(pixels)


def workflow(slot):
    anchors = []
    for x, y in [(10, 5), (10, 30), (30, 70), (130, 90)]:
        rect = [x, y, 5, 5]
        anchors.append(dict(rect=rect, sha256=driver.hash_region(image(slot), rect)))
    return dict(
        amsDialog=dict(printerAnchor=0, slotAnchor=1, offsets=[[6, 12]]),
        steps=[dict(title='$job', point=[100, 30]),
               dict(title=TITLE, point=[12, 32]),
               dict(title='bambu-studio', popup=True, point=[50, 50])],
        submit=dict(title=TITLE, size=[160, 100], anchors=anchors, point=[130, 90]),
    )


PLAN = {str(slot): workflow(slot) for slot in (0, 2, 3)}


class DriverTests(unittest.TestCase):
    def setUp(self):
        # Mock the lowest-level command as well, so no test can call X11.
        self.command = self.mock('command', side_effect=AssertionError('unexpected X11 call'))
        self.mock('studio_pid', return_value='11')
        self.xdo = self.mock('xdo', return_value=b'test-job.gcode')
        self.active = self.mock('active', return_value=('2', TITLE, '11'))
        self.capture = self.mock('screenshot', return_value=image(3))
        self.click = self.mock('click')
        self.mock('popup_candidates', return_value=[])
        self.mock('step_window', return_value='3')
        self.mock('wait_for', side_effect=lambda predicate, pid: predicate(*self.active()[:2]))

    def mock(self, name, **kwargs):
        patcher = patch.object(driver, name, **kwargs)
        self.addCleanup(patcher.stop)
        return patcher.start()

    def test_unicode_completion_requires_one_file_and_exact_project_title(self):
        with TemporaryDirectory() as tmp:
            job = '部品 (v1).stl-AbCd1234wxyz'
            path = Path(tmp) / (job + '.gcode.3mf')
            path.touch()
            other = Path(tmp) / 'another.gcode.3mf'
            other.touch()
            workflow = dict(open=[], submit=dict(title=TITLE))
            self.assertRaises(driver.ScreenMismatch, driver.load_project, path, workflow)
            self.xdo.assert_not_called()
            other.unlink()
            project = ('1', 'previous.gcode', '11')
            chooser = ('2', 'Choose one file (3mf):', '11')
            self.active.side_effect = [project, chooser, chooser, chooser, chooser,
                                       ('1', job + '.gcode', '11')]
            with patch.object(driver.time, 'sleep'):
                session = driver.load_project(path, workflow)
            self.assertEqual(session['job'], job)
            self.xdo.assert_has_calls([
                call('type', '--clearmodifiers', '--', tmp + '/'),
                call('key', 'Tab'), call('key', 'Return'),
            ])
            self.xdo.return_value = ('other-' + job + '.gcode').encode()
            self.assertRaises(driver.ScreenMismatch, driver.verify_job, '1', '11', job)
            self.click.assert_not_called()

    def test_strict_layout(self):
        for slot in (0, 2, 3):
            for dy, sy in [(0, 0), (6, 12)]:
                self.assertEqual(driver.identify_ams(image(slot, dy, sy), PLAN), (str(slot), dy, sy))
        for invalid in [image(1), image(2, 6, 0), image(2, 0, 12), image(3, 6, 11)]:
            self.assertRaises(driver.ScreenMismatch, driver.identify_ams, invalid, PLAN)
        for anchor in PLAN['3']['submit']['anchors']:
            bad = image(3)
            x, y, _, _ = anchor['rect']
            bad[4][y * bad[2] + x * 4] ^= 128
            self.assertRaises(driver.ScreenMismatch, driver.identify_ams, bad, PLAN)
        ambiguous = dict(PLAN, **{'0': PLAN['3']})
        self.assertRaises(driver.ScreenMismatch, driver.identify_ams, image(3), ambiguous)

    def test_previous_send_window_must_close_on_its_own_before_opening_next_job(self):
        path = Path('next.gcode.3mf')
        workflow = dict(open=[dict(title='$project', point=[10, 10])], submit=dict(title=TITLE))
        with self.assertRaisesRegex(driver.PreparationFailed, 'main'):
            driver.load_project(path, workflow)
        self.click.assert_not_called()
        self.xdo.assert_not_called()

        project = ('1', 'previous.gcode', '11')
        chooser = ('4', 'Choose one file (3mf):', '11')
        self.active.side_effect = [('2', TITLE, '11'), project, project, chooser, chooser,
                                   chooser, ('1', 'next.gcode', '11')]
        self.mock('check', return_value='1')
        driver.step_window.return_value = '1'
        session = driver.load_project(path, workflow)
        self.assertEqual(session, dict(project='1', pid='11', job='next'))
        self.click.assert_called_once_with('1', [10, 10], '11', False)
        self.assertNotIn(call('key', 'Escape'), self.xdo.call_args_list)

    def test_disabled_timelapse_off_and_stale_hover_are_independent(self):
        plan = {'3': workflow(3)}
        plan['3']['amsDialog']['offsets'] = []
        submit = plan['3']['submit']
        submit['size'] = [700, 660]
        option, send = submit['anchors'][2:]
        option.update(rect=[249, 482, 97, 34],
                      sha256='3f0854feb7f70a17220a8d661003944ca0bbceb0272e7a32fb658f6022141c0a')
        send['sha256'] = driver.SEND_NORMAL
        hashes = {tuple(a['rect']): a['sha256'] for a in submit['anchors']}
        off = tuple(option['rect'])
        disabled = 'be334c4a215c14557e12d99caa2addbe48732c38d64ed9c4b3244ba3d9807904'
        self.assertFalse(driver.matches_option([700, 661], option, disabled))
        self.assertFalse(driver.matches_option([700, 660], dict(option, sha256='0' * 64), disabled))
        self.assertTrue(driver.matches_option([700, 660], dict(option, sha256=disabled), hashes[off]))
        hashes[off] = disabled
        self.capture.return_value = (700, 660)
        self.mock('hash_region', side_effect=lambda im, rect: hashes[tuple(rect)])
        self.assertEqual(driver.verify_target('2', TITLE, SESSION, plan, '3'), '2')

        button = tuple(send['rect'])
        hashes[button] = driver.SEND_HOVER
        self.assertRaises(driver.ScreenMismatch, driver.verify_target, '2', TITLE, SESSION, plan, '3')

        def move(action, *args):
            if action == 'mousemove' and args[1] == '1':
                hashes[button] = driver.SEND_NORMAL
            return b'test-job.gcode'

        self.xdo.side_effect = move
        with patch.object(driver.time, 'sleep'):
            self.assertEqual(driver.dialog_state('2', TITLE, SESSION, plan, recover_hover=True),
                             ('3', 0, 0))
        self.click.assert_not_called()
        self.assertEqual(driver.verify_target('2', TITLE, SESSION, plan, '3'), '2')
        hashes[off] = '0' * 64
        self.assertRaises(driver.ScreenMismatch, driver.verify_target, '2', TITLE, SESSION, plan, '3')
        # An identical toggle at a different location must not inherit the exception.
        option['rect'] = [249, 515, 97, 34]
        hashes[tuple(option['rect'])] = disabled
        self.assertRaises(driver.ScreenMismatch, driver.verify_target, '2', TITLE, SESSION, plan, '3')

    def hover_image(self):
        hovered = image(3)
        anchor = PLAN['3']['submit']['anchors'][-1]
        x, y, _, _ = anchor['rect']
        hovered[4][y * hovered[2] + x * 4] ^= 1
        for name, value in [('SEND_NORMAL', anchor['sha256']),
                            ('SEND_HOVER', driver.hash_region(hovered, anchor['rect']))]:
            patcher = patch.object(driver, name, value)
            self.addCleanup(patcher.stop)
            patcher.start()
        return hovered

    def test_hover_recovery_only_moves_pointer_and_requires_original_layout(self):
        hovered = self.hover_image()
        with patch.object(driver.time, 'sleep'):
            for after in [hovered, image(2), image(3, 6, 12), image(3)]:
                self.xdo.reset_mock()
                self.capture.side_effect = [hovered, after]
                if after == image(3):
                    self.assertEqual(driver.dialog_state('2', TITLE, SESSION, PLAN,
                                                         recover_hover=True), ('3', 0, 0))
                else:
                    self.assertRaises(driver.ScreenMismatch, driver.dialog_state,
                                      '2', TITLE, SESSION, PLAN, recover_hover=True)
                self.assertEqual([c for c in self.xdo.call_args_list if c.args[0] != 'getwindowname'],
                                 [call('mousemove', '--window', '2', 130, 90),
                                  call('mousemove', '--window', '1', 100, 30)])
        self.click.assert_not_called()

    def test_hover_never_authorizes_send_or_movement_on_other_changes(self):
        hovered = self.hover_image()
        self.capture.return_value = hovered
        self.assertRaises(driver.ScreenMismatch, driver.verify_target, '2', TITLE, SESSION, PLAN, '3')
        driver.popup_candidates.return_value = ['9']
        self.assertRaises(driver.ScreenMismatch, driver.dialog_state,
                          '2', TITLE, SESSION, PLAN, recover_hover=True)
        driver.popup_candidates.return_value = []
        self.active.return_value = ('9', TITLE, '11')
        self.assertRaises(driver.ScreenMismatch, driver.dialog_state,
                          '2', TITLE, SESSION, PLAN, recover_hover=True)
        self.active.return_value = ('2', TITLE, '11')
        hovered[4][70 * hovered[2] + 30 * 4] ^= 1
        self.assertRaises(driver.ScreenMismatch, driver.dialog_state,
                          '2', TITLE, SESSION, PLAN, recover_hover=True)
        self.assertTrue(all(c.args[0] == 'getwindowname' for c in self.xdo.call_args_list))
        self.click.assert_not_called()

    def test_position_is_rechecked_after_selection(self):
        self.capture.side_effect = [image(2, 6, 12), image(3)]
        driver.prepare_ams(SESSION.copy(), PLAN, '3')
        self.assertEqual(self.click.call_args_list, [
            call('1', [100, 30], '11'), call('2', (12, 44), '11'),
            call('3', [50, 50], '11', True),
        ])

    def test_one_reopen_then_stop_and_dismiss_only_known_dialog(self):
        self.capture.return_value = image(0)
        self.mock('dismiss')
        with self.assertRaisesRegex(driver.PreparationFailed, 'verify'):
            driver.prepare_ams(SESSION.copy(), PLAN, '3')
        self.assertEqual(driver.dismiss.call_count, 2)
        self.assertEqual(self.click.call_args_list.count(call('1', [100, 30], '11')), 2)
        self.assertNotIn(call('2', [130, 90], '11'), self.click.call_args_list)

    def test_unrecognized_dialog_does_not_receive_input(self):
        self.capture.return_value = image(1)
        with self.assertRaisesRegex(driver.PreparationFailed, 'ams'):
            driver.prepare_ams(SESSION.copy(), PLAN, '3')
        self.click.assert_called_once_with('1', [100, 30], '11')
        self.assertNotIn(call('key', 'Escape'), self.xdo.call_args_list)

    def test_unknown_option_only_allows_escape_then_one_fresh_preparation(self):
        changed = image(3)
        changed[4][70 * changed[2] + 30 * 4] ^= 1
        self.capture.side_effect = [changed, changed, image(0), image(3)]
        project = ('1', 'test-job.gcode', '11')
        dialog = ('2', TITLE, '11')
        self.active.side_effect = [project, dialog, dialog, dialog, dialog, project,
                                   project, dialog, dialog, dialog, dialog, dialog]
        driver.prepare_ams(SESSION.copy(), PLAN, '3')
        self.assertEqual([c for c in self.xdo.call_args_list if c.args[0] != 'getwindowname'],
                         [call('key', 'Escape')])
        self.assertEqual(self.click.call_args_list, [
            call('1', [100, 30], '11'), call('1', [100, 30], '11'),
            call('2', (12, 32), '11'), call('3', [50, 50], '11', True),
        ])

    def test_unknown_option_blocks_submit_but_allows_cancel_with_intact_marker(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / 'test-job.gcode.3mf'
            marker = path.with_suffix('.prepared.json')
            marker.write_text(json.dumps(dict(SESSION, supply='3')))
            self.capture.return_value[4][70 * 640 + 30 * 4] ^= 1
            self.assertFalse(driver.submit(path, PLAN, '3', marker))
            self.assertTrue(marker.exists())
            self.active.side_effect = [('2', TITLE, '11'), ('2', TITLE, '11'),
                                       ('1', 'test-job.gcode', '11')]
            driver.cancel(path, PLAN, '3', marker)
            self.xdo.assert_called_with('key', 'Escape')
            self.assertFalse(marker.exists())
            self.click.assert_not_called()

    def test_no_escape_for_unknown_printer_slot_button_or_ambiguous_layout(self):
        for index in (0, 1, 3):
            bad = image(3)
            x, y, _, _ = PLAN['3']['submit']['anchors'][index]['rect']
            bad[4][y * bad[2] + x * 4] ^= 128
            self.capture.return_value = bad
            self.assertRaises(driver.ScreenMismatch, driver.dismiss, SESSION, PLAN, '3')
        self.capture.return_value = image(3)
        ambiguous = dict(PLAN, **{'0': PLAN['3']})
        self.assertRaises(driver.ScreenMismatch, driver.dismiss, SESSION, ambiguous, '3')
        self.assertNotIn(call('key', 'Escape'), self.xdo.call_args_list)

    def test_no_escape_on_changed_session_or_popup(self):
        for change in [dict(pid='12'), dict(job='foreign'), dict(dialog='9')]:
            self.assertRaises(driver.ScreenMismatch, driver.dismiss, {**SESSION, **change}, PLAN, '3')
        driver.popup_candidates.return_value = ['9']
        self.assertRaises(driver.ScreenMismatch, driver.dismiss, SESSION, PLAN, '3')
        self.assertNotIn(call('key', 'Escape'), self.xdo.call_args_list)

    def test_marker_is_bound_to_job_and_supply_and_consumed_before_send(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / 'test-job.gcode.3mf'
            marker = path.with_suffix('.prepared.json')
            marker.write_text(json.dumps(dict(SESSION, supply='3')))
            self.assertFalse(driver.submit(path, PLAN, '2', marker))
            for invalid in (image(3, 6, 12), image(2)):
                self.capture.return_value = invalid
                self.assertFalse(driver.submit(path, PLAN, '3', marker))
            self.click.assert_not_called()
            self.capture.return_value = image(3)
            driver.popup_candidates.return_value = ['9']
            self.assertFalse(driver.submit(path, PLAN, '3', marker))
            driver.popup_candidates.return_value = []
            self.click.side_effect = TimeoutError()
            self.assertRaises(TimeoutError, driver.submit, path, PLAN, '3', marker)
            self.assertFalse(marker.exists())
            self.assertFalse(driver.submit(path, PLAN, '3', marker))
            self.click.assert_called_once_with('2', [130, 90], '11')

    def test_cancel_invalidates_marker_without_send(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / 'test-job.gcode.3mf'
            marker = path.with_suffix('.prepared.json')
            marker.write_text(json.dumps(dict(SESSION, supply='3')))
            self.active.side_effect = [('2', TITLE, '11'), ('2', TITLE, '11'),
                                       ('1', 'test-job.gcode', '11')]
            driver.cancel(path, PLAN, '3', marker)
            self.xdo.assert_called_with('key', 'Escape')
            self.assertFalse(driver.submit(path, PLAN, '3', marker))
            self.click.assert_not_called()


if __name__ == '__main__':
    unittest.main()
