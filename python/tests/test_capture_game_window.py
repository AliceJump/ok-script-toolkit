"""截图等待预算、自动回退、窗口过滤与隐私遮罩的回归测试，无需安装 ok 或连接游戏。"""
import importlib.util
import io
import json
import re
import sys
import time
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from _test_tmp import make_tmp_dir

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


def module(name, **attributes):
    result = types.ModuleType(name)
    result.__dict__.update(attributes)
    return result


def find_hwnd_with_target_guard(title, exe_names, *_args, **_kwargs):
    # ok-script returns before checking class_name when both of these are None.
    return (None, 0) if title is None and exe_names is None else ('game', 123)


window = module('ok.util.window', find_hwnd=Mock(return_value=('game', 123)),
                windows_graphics_available=lambda: True)
wgc = module('ok.device.capture_methods.windows_graphics')
bitblt = module('ok.device.capture_methods.bitblt_utils', BitBltCtxDummy=Mock,
                capture_by_bitblt=Mock(), capture_desktop_by_bitblt=Mock(),
                clean_up_bitblt=Mock(), clean_up_desktop_bitblt=Mock())
cv2 = module('cv2', imwrite=Mock(return_value=True), resize=Mock(), INTER_LINEAR=1)
gui = module('win32gui', GetClientRect=lambda _: (0, 0, 640, 480),
             ClientToScreen=lambda *_: (10, 20), GetWindowRect=lambda _: (0, 0, 650, 500), IsIconic=lambda _: False)
dependencies = {m.__name__: m for m in (window, wgc, bitblt, cv2, gui,
                module('win32api'), module('win32con'))}
spec = importlib.util.spec_from_file_location('capture_under_test',
        Path(__file__).resolve().parents[1] / 'capture_game_window.py')
capture = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, dependencies):
    spec.loader.exec_module(capture)


class FakeWgc:
    instances = []
    frame = None
    connected_value = True
    wait_for_frame = False
    raises = False

    def __init__(self, stub):
        self.stub = stub
        self.closed = False
        self.calls = 0
        self.last_size = None
        self.instances.append(self)

    def connected(self):
        return self.connected_value

    def get_frame(self):
        self.calls += 1
        if self.raises:
            raise RuntimeError('backend failure')
        if self.wait_for_frame:
            self.stub.app_exit_event.wait(4)
        return self.frame

    def close(self):
        self.closed = True


class Frame:
    shape = (480, 640, 3)

    def copy(self):
        return self


class MutableFrame:
    def __init__(self, height=10, width=20):
        self.shape = (height, width, 3)
        self.zeroed_slices = []

    def copy(self):
        clone = MutableFrame(self.shape[0], self.shape[1])
        clone.zeroed_slices = list(self.zeroed_slices)
        return clone

    def __setitem__(self, key, value):
        self.zeroed_slices.append((key, value))


class CaptureTest(unittest.TestCase):
    def setUp(self):
        capture._close_wgc_session()
        capture._REUSE_WGC = False
        self.addCleanup(capture._close_wgc_session)
        self.modules = patch.dict(sys.modules, dependencies)
        self.modules.start()
        self.addCleanup(self.modules.stop)
        window.find_hwnd.reset_mock(return_value=('game', 123))
        window.find_hwnd.return_value = ('game', 123)
        FakeWgc.instances = []
        FakeWgc.frame = None
        FakeWgc.connected_value = True
        FakeWgc.wait_for_frame = False
        FakeWgc.raises = False
        wgc.WindowsGraphicsCaptureMethod = FakeWgc
        cv2.imwrite.reset_mock(return_value=True)
        cv2.imwrite.return_value = True
        bitblt.clean_up_bitblt.reset_mock()
        self.output = str(Path(make_tmp_dir('capture')) / 'shot.png')

    def test_frame_returns_immediately_and_closes(self):
        FakeWgc.frame = Frame()
        started = time.monotonic()
        self.assertIs(capture._capture_wgc(123, 640, 480), FakeWgc.frame)
        self.assertLess(time.monotonic() - started, 0.5)
        self.assertTrue(FakeWgc.instances[0].closed)
        self.assertTrue(FakeWgc.instances[0].stub.app_exit_event.is_set())

    def test_initialization_failure_does_not_retry_or_sleep(self):
        FakeWgc.connected_value = False
        started = time.monotonic()
        self.assertIsNone(capture._capture_wgc(123, 640, 480))
        self.assertLess(time.monotonic() - started, 0.5)
        self.assertEqual(FakeWgc.instances[0].calls, 0)
        self.assertTrue(FakeWgc.instances[0].closed)

    def test_reused_session_requests_a_new_frame_and_rebuilds_after_resize(self):
        capture._REUSE_WGC = True
        first, second = Frame(), Frame()
        FakeWgc.frame = first
        self.assertIs(capture._capture_wgc(123, 640, 480), first)
        FakeWgc.frame = second
        self.assertIs(capture._capture_wgc(123, 640, 480), second)
        self.assertEqual(len(FakeWgc.instances), 1)
        self.assertEqual(FakeWgc.instances[0].calls, 2)
        self.assertFalse(FakeWgc.instances[0].closed)
        capture._capture_wgc(123, 800, 600)
        self.assertEqual(len(FakeWgc.instances), 2)
        self.assertTrue(FakeWgc.instances[0].closed)

    def test_timeout_discards_reused_session(self):
        capture._REUSE_WGC = True
        FakeWgc.frame = Frame()
        capture._capture_wgc(123, 640, 480)
        FakeWgc.frame = None
        FakeWgc.wait_for_frame = True
        self.assertIsNone(capture._capture_wgc(123, 640, 480, timeout=0.05))
        self.assertIsNone(capture._wgc_session)
        self.assertTrue(FakeWgc.instances[0].closed)

    def test_blocked_frame_request_is_cancelled_within_budget(self):
        FakeWgc.wait_for_frame = True
        started = time.monotonic()
        self.assertIsNone(capture._capture_wgc(123, 640, 480, timeout=0.08))
        self.assertLess(time.monotonic() - started, 0.5)
        self.assertEqual(FakeWgc.instances[0].calls, 1)
        self.assertTrue(FakeWgc.instances[0].closed)

    def test_fast_empty_requests_share_one_deadline(self):
        started = time.monotonic()
        self.assertIsNone(capture._capture_wgc(123, 640, 480, attempts=100, timeout=0.08))
        self.assertLess(time.monotonic() - started, 0.5)
        self.assertLessEqual(FakeWgc.instances[0].calls, 3)

    def test_backend_exception_closes_session(self):
        FakeWgc.raises = True
        self.assertIsNone(capture._capture_wgc(123, 640, 480))
        self.assertTrue(FakeWgc.instances[0].closed)

    def test_auto_falls_back_and_applies_processor_before_save(self):
        frame, processed = Frame(), Frame()
        processor = Mock(return_value=processed)
        with patch.object(capture, '_capture_wgc', return_value=None) as first, \
             patch.object(capture, '_capture_bitblt', return_value=frame) as fallback, \
             patch.object(capture, '_capture_foreground') as foreground:
            capture.capture(self.output, processor=processor)
        first.assert_called_once_with(123, 640, 480, timeout=1.5)
        fallback.assert_called_once()
        foreground.assert_not_called()
        processor.assert_called_once_with(frame)
        cv2.imwrite.assert_called_once_with(self.output, processed)

    def test_capture_forwards_title_regex_and_top_hwnd_class_to_find_hwnd(self):
        FakeWgc.frame = Frame()
        capture.capture(
            self.output,
            exe_names=None,
            hwnd_class='UnityWndClass',
            top_hwnd_class='LauncherShell',
            title='^Endfield.*',
            title_is_regex=True,
            title_regex_flags=int(re.IGNORECASE | re.MULTILINE),
        )
        args, kwargs = window.find_hwnd.call_args
        self.assertIsInstance(args[0], re.Pattern)
        self.assertEqual(args[0].pattern, '^Endfield.*')
        self.assertIsNotNone(args[0].search('prefix\nENDFIELD'))
        self.assertIsNone(args[1])
        self.assertEqual(kwargs.get('class_name'), 'UnityWndClass')
        self.assertEqual(kwargs.get('top_hwnd_class'), 'LauncherShell')

        window.find_hwnd.reset_mock()
        capture.capture(
            self.output,
            exe_names=['game.exe'],
            title='Exact Game Title',
            title_is_regex=False,
        )
        args2, _ = window.find_hwnd.call_args
        self.assertEqual(args2[0], 'Exact Game Title')
        self.assertEqual(args2[1], ['game.exe'])

    def test_blur_area_masks_normalized_regions_like_template_tab(self):
        frame = MutableFrame(height=100, width=200)
        masked = capture._apply_blur_areas(frame, [[0.8, 0.9, 1.0, 1.0], [0.0, 0.0, 0.25, 0.1]])
        self.assertEqual(len(masked.zeroed_slices), 2)
        first_slice, first_val = masked.zeroed_slices[0]
        self.assertEqual((first_slice[0].start, first_slice[0].stop), (90, 100))
        self.assertEqual((first_slice[1].start, first_slice[1].stop), (160, 200))
        self.assertEqual(first_val, 0)

    def test_blur_callback_receives_dimensions_and_masks_pixel_boxes(self):
        first = types.SimpleNamespace(x=160, y=90, width=50, height=20)
        second = types.SimpleNamespace(x=-5, y=-2, width=25, height=12)
        for boxes, expected in ((first, [(90, 100, 160, 200)]),
                                ([first, second], [(90, 100, 160, 200), (0, 10, 0, 20)])):
            with self.subTest(boxes=boxes):
                callback = Mock(return_value=boxes)
                masked = capture._apply_blur_areas(MutableFrame(height=100, width=200), callback)
                callback.assert_called_once_with(200, 100)
                actual = [(region[0].start, region[0].stop, region[1].start, region[1].stop)
                          for region, value in masked.zeroed_slices if value == 0]
                self.assertEqual(actual, expected)

    def test_class_only_and_title_only_capture_keep_explicit_targets(self):
        cases = [
            ({'hwnd_class': 'UnityWndClass'}, None, []),
            ({'title': 'Game (64-bit)', 'title_is_regex': False}, 'Game (64-bit)', None),
            ({'title': '^game$', 'title_is_regex': True, 'title_regex_flags': int(re.IGNORECASE)},
             re.compile('^game$', re.IGNORECASE), None),
        ]
        FakeWgc.frame = Frame()
        for options, expected_title, expected_exe in cases:
            with self.subTest(options=options), \
                 patch.object(capture, 'find_hwnd', side_effect=find_hwnd_with_target_guard) as find:
                capture.capture(self.output, **options)
                args, _ = find.call_args
                self.assertEqual(args[0], expected_title)
                self.assertEqual(args[1], expected_exe)

        cv2.imwrite.reset_mock()
        with patch.object(capture, 'find_hwnd', side_effect=find_hwnd_with_target_guard):
            with self.assertRaisesRegex(RuntimeError, 'No matching window'):
                capture.capture(self.output)
        cv2.imwrite.assert_not_called()

    def test_class_only_and_title_only_warmup_keep_explicit_targets(self):
        cases = [
            ({'hwnd_class': 'UnityWndClass'}, None, []),
            ({'title': 'Game (64-bit)', 'title_is_regex': False}, 'Game (64-bit)', None),
            ({'title': '^game$', 'title_is_regex': True, 'title_regex_flags': int(re.IGNORECASE)},
             re.compile('^game$', re.IGNORECASE), None),
        ]
        for options, expected_title, expected_exe in cases:
            probe = module('probe_window_config', probe_project_config=lambda _: {'ok': True, **options})
            with self.subTest(options=options), \
                 patch.dict(sys.modules, {'probe_window_config': probe}), \
                 patch.object(capture, 'find_hwnd', side_effect=find_hwnd_with_target_guard) as find, \
                 patch.object(capture, '_capture_wgc', return_value=Frame()):
                self.assertTrue(capture.warm_capture_session('project', load_project=False))
                args, _ = find.call_args
                self.assertEqual(args[0], expected_title)
                self.assertEqual(args[1], expected_exe)

        probe = module('probe_window_config', probe_project_config=lambda _: {'ok': True})
        with patch.dict(sys.modules, {'probe_window_config': probe}), \
             patch.object(capture, 'find_hwnd', side_effect=find_hwnd_with_target_guard) as find:
            self.assertFalse(capture.warm_capture_session('project', load_project=False))
            find.assert_not_called()
        cv2.imwrite.assert_not_called()

    def test_top_class_alone_does_not_enable_unconstrained_window_enumeration(self):
        # Upstream top_hwnd_class only collects auxiliary windows. Unlike the
        # main class, it does not constrain which primary HWND is selected.
        with patch.object(capture, 'find_hwnd', side_effect=find_hwnd_with_target_guard) as find:
            with self.assertRaisesRegex(RuntimeError, 'No matching window'):
                capture.capture(self.output, top_hwnd_class='OverlayWnd')
            self.assertEqual(find.call_args.args[:2], (None, None))
        probe = module('probe_window_config', probe_project_config=lambda _: {
            'ok': True, 'top_hwnd_class': 'OverlayWnd', 'title_resolved': True,
        })
        with patch.dict(sys.modules, {'probe_window_config': probe}), \
             patch.object(capture, 'find_hwnd') as find:
            self.assertFalse(capture.warm_capture_session('project', load_project=False))
            find.assert_not_called()
        cv2.imwrite.assert_not_called()

    def test_blur_area_processor_failure_does_not_save_unmasked_frame(self):
        project = Path(make_tmp_dir('capture-private'))
        (project / 'config.py').write_text(
            'from types import SimpleNamespace\n'
            'def areas(width, height):\n'
            '    return SimpleNamespace(x=0, y=0, width=width // 2, height=height // 2)\n'
            'def process(frame):\n'
            '    raise RuntimeError("custom privacy processor failed")\n'
            'config = {"blur_area": areas, "screenshot_processor": process}\n',
            encoding='utf-8',
        )
        frame = MutableFrame()
        with patch.object(sys, 'path', list(sys.path)):
            processor = capture.load_screenshot_processor(str(project))
        with patch.object(capture, '_capture_wgc', return_value=frame):
            with self.assertRaisesRegex(RuntimeError, 'screenshot was not saved'):
                capture.capture(self.output, processor=processor)
        cv2.imwrite.assert_not_called()
        self.assertEqual(frame.zeroed_slices, [], 'processing must not mutate the source frame')

    def test_blur_callback_failure_or_invalid_box_prevents_saving(self):
        for callback in (Mock(side_effect=RuntimeError('mask unavailable')), Mock(return_value=object())):
            with self.subTest(callback=callback), \
                 patch.object(capture, '_capture_wgc', return_value=MutableFrame()):
                processor = lambda frame: capture._apply_blur_areas(frame, callback)
                with self.assertRaisesRegex(RuntimeError, 'screenshot was not saved'):
                    capture.capture(self.output, processor=processor)
                cv2.imwrite.assert_not_called()

    def test_package_processing_config_supports_relative_imports(self):
        project = Path(make_tmp_dir('capture-package'))
        config_package = project / 'capture_settings'
        config_package.mkdir()
        (project / 'main.py').write_text('from capture_settings import config\n', encoding='utf-8')
        (config_package / '__init__.py').write_text(
            'from .privacy import areas\nconfig = {"blur_area": areas}\n', encoding='utf-8',
        )
        (config_package / 'privacy.py').write_text(
            'from types import SimpleNamespace\n'
            'def areas(width, height):\n'
            '    return SimpleNamespace(x=0, y=0, width=width // 2, height=height // 2)\n',
            encoding='utf-8',
        )
        with patch.object(sys, 'path', [str(Path(__file__).resolve().parents[1]), *sys.path]), \
             patch.dict(sys.modules):
            processor = capture.load_screenshot_processor(str(project))
            with patch.object(capture, '_capture_wgc', return_value=MutableFrame()):
                capture.capture(self.output, processor=processor)
        self.assertEqual(len(cv2.imwrite.call_args.args[1].zeroed_slices), 1)

    def test_reexport_wrappers_install_masks_and_processors_before_publication(self):
        for layout in ('root', 'explicit', 'package', 'module_alias', 'package_module'):
            with self.subTest(layout=layout):
                project = Path(make_tmp_dir('capture-privacy-wrapper'))
                package = project / 'capture_wrapper'
                if layout in ('package', 'package_module'):
                    package.mkdir()
                    wrapper = package / '__init__.py'
                    leaf = package / ('config.py' if layout == 'package_module' else 'settings.py')
                    statement = 'from . import config' if layout == 'package_module' else 'from .settings import config'
                    (project / 'main.py').write_text('from capture_wrapper import config\nraise AssertionError("do not execute main")\n')
                else:
                    wrapper = project / ('capture_wrapper.py' if layout == 'explicit' else 'config.py')
                    leaf = project / 'capture_leaf.py'
                    statement = 'import capture_leaf as config' if layout == 'module_alias' else 'from capture_leaf import config'
                    if layout == 'explicit':
                        (project / 'main.py').write_text('from capture_wrapper import config\nraise AssertionError("do not execute main")\n')
                leaf.write_text("config = {'windows': {'title': 'Game'}}\n", encoding='utf-8')
                wrapper.write_text(statement + '\n'
                    'def process(frame):\n    assert frame.zeroed_slices\n    frame.wrapper_processed = True\n    return frame\n'
                    'def install_mask(c):\n    c["blur_area"] = lambda w, h: [(0, 0, 1, 1)]\n'
                    '    c["screenshot_processor"] = process\n'
                    + ('install_mask(config.config)\n' if layout in ('module_alias', 'package_module') else 'install_mask(config)\n'),
                    encoding='utf-8')
                cv2.imwrite.reset_mock()
                request = {'id': 1, 'project_dir': str(project), 'output_path': self.output,
                           'window_config': {'target_source': 'project'}}
                with patch.object(sys, 'path', list(sys.path)), patch.dict(sys.modules), \
                     patch.object(capture, '_capture_wgc', return_value=MutableFrame()):
                    reply = self._serve_requests([json.dumps(request) + '\n'])[0]
                self.assertTrue(reply['ok'], reply)
                saved = cv2.imwrite.call_args.args[1]
                self.assertEqual(len(saved.zeroed_slices), 1)
                self.assertTrue(saved.wrapper_processed)

    def test_wrapper_changes_to_static_contract_stop_before_capture(self):
        for mutation in ("c['windows']['title'] = 'Other'", "c['config_folder'] = 'other-data'",
                         "c['onetime_tasks'] = [('other.task', 'Task')]", "globals()['config'] = None",
                         "globals().pop('config')"):
            with self.subTest(mutation=mutation):
                project = Path(make_tmp_dir('capture-wrapper-contract'))
                (project / 'capture_leaf.py').write_text("config = {'windows': {'title': 'Game'}}\n")
                (project / 'config.py').write_text('from capture_leaf import config\ndef change(c):\n    '
                                                  + mutation + '\nchange(config)\n')
                window.find_hwnd.reset_mock()
                cv2.imwrite.reset_mock()
                request = {'id': 1, 'project_dir': str(project), 'output_path': self.output,
                           'window_config': {'target_source': 'project'}}
                with patch.object(sys, 'path', list(sys.path)), patch.dict(sys.modules):
                    reply = self._serve_requests([json.dumps(request) + '\n'])[0]
                self.assertFalse(reply['ok'], reply)
                self.assertEqual(reply.get('error_code'), 'CONFIG_RESOLUTION_FAILED', reply)
                window.find_hwnd.assert_not_called()
                cv2.imwrite.assert_not_called()

    def test_warmup_and_repeated_shots_reload_helpers_with_the_config_dictionary(self):
        project = Path(make_tmp_dir('capture-wrapper-helper-cache'))
        (project / 'capture_leaf.py').write_text("config = {'windows': {'title': 'Game'}}\n")
        (project / 'capture_mask_helper.py').write_text(
            'from capture_leaf import config\n'
            'def install_mask():\n    config["blur_area"] = lambda w, h: [(0, 0, 1, 1)]\n')
        (project / 'config.py').write_text(
            'from capture_leaf import config\nfrom capture_mask_helper import install_mask\ninstall_mask()\n')
        requests = [{'id': 1, 'op': 'warmup', 'project_dir': str(project)}]
        requests.extend({'id': number, 'project_dir': str(project), 'output_path': self.output,
                         'window_config': {'target_source': 'project'}} for number in (2, 3))
        with patch.object(sys, 'path', list(sys.path)), patch.dict(sys.modules), \
             patch.object(capture, '_capture_wgc', side_effect=lambda *_args, **_kwargs: MutableFrame()):
            replies = self._serve_requests([json.dumps(request) + '\n' for request in requests])
        self.assertTrue(all(reply['ok'] for reply in replies), replies)
        self.assertEqual(cv2.imwrite.call_count, 2)
        self.assertEqual([len(call.args[1].zeroed_slices) for call in cv2.imwrite.call_args_list], [1, 1])

    def test_wrapper_only_changes_and_new_same_leaf_wrapper_prevent_publication(self):
        for change in ('same_size_source', 'higher_priority_wrapper'):
            with self.subTest(change=change):
                project = Path(make_tmp_dir('capture-wrapper-publication'))
                (project / 'capture_leaf.py').write_text("config = {'windows': {'title': 'Game'}}\n")
                wrapper = project / 'config.py'
                if change == 'higher_priority_wrapper':
                    wrapper = project / 'src' / 'config' / '__init__.py'
                    wrapper.parent.mkdir(parents=True)
                wrapper.write_text('from capture_leaf import config\n# version A\n')
                Path(self.output).write_bytes(b'previous masked screenshot')
                def encode(path, frame):
                    Path(path).write_bytes(b'new temporary image')
                    if change == 'same_size_source':
                        stamp = wrapper.stat()
                        wrapper.write_text(wrapper.read_text().replace('version A', 'version B'))
                        capture.os.utime(wrapper, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
                    else:
                        (project / 'config.py').write_text('from capture_leaf import config\n')
                    return True
                request = {'id': 1, 'project_dir': str(project), 'output_path': self.output,
                           'window_config': {'target_source': 'project'}}
                with patch.object(sys, 'path', list(sys.path)), patch.dict(sys.modules), \
                     patch.object(capture, '_capture_wgc', return_value=Frame()), \
                     patch.object(cv2, 'imwrite', side_effect=encode):
                    reply = self._serve_requests([json.dumps(request) + '\n'])[0]
                self.assertFalse(reply['ok'], reply)
                self.assertTrue(reply.get('restart'), reply)
                self.assertEqual(Path(self.output).read_bytes(), b'previous masked screenshot')

    def test_selected_child_config_initializes_its_parent_once(self):
        for reexport in (False, True):
            with self.subTest(reexport=reexport):
                project = Path(make_tmp_dir('capture-parent-init'))
                package = project / 'capture_parent_contract'
                package.mkdir()
                (project / 'main.py').write_text('from capture_parent_contract.settings import config\n', encoding='utf-8')
                (package / '__init__.py').write_text(
                    'import os\nos.environ["OK_TEST_CAPTURE_PARENT_TOKEN"] = "initialized"\n'
                    + ('from .settings import config\n' if reexport else ''), encoding='utf-8')
                (package / 'settings.py').write_text(
                    'import os\ntoken = os.environ["OK_TEST_CAPTURE_PARENT_TOKEN"]\n'
                    'os.environ["OK_TEST_CAPTURE_CONFIG_LOADS"] = str(int(os.environ.get("OK_TEST_CAPTURE_CONFIG_LOADS", "0")) + 1)\n'
                    'def process(frame):\n    frame.parent_token = token\n    return frame\n'
                    'config = {"screenshot_processor": process}\n', encoding='utf-8')
                with patch.object(sys, 'path', list(sys.path)), patch.dict(sys.modules), patch.dict(capture.os.environ):
                    capture.os.environ.pop('OK_TEST_CAPTURE_PARENT_TOKEN', None)
                    capture.os.environ.pop('OK_TEST_CAPTURE_CONFIG_LOADS', None)
                    processor = capture.load_screenshot_processor(str(project))
                    result = processor(Frame())
                    self.assertEqual(result.parent_token, 'initialized')
                    self.assertEqual(capture.os.environ['OK_TEST_CAPTURE_CONFIG_LOADS'], '1',
                                     'parent imports must not make the selected config execute twice')
                    # A later shot still reloads its selected configuration once.
                    capture.load_screenshot_processor(str(project))
                    self.assertEqual(capture.os.environ['OK_TEST_CAPTURE_CONFIG_LOADS'], '2')

    def test_selected_child_config_rejects_an_unrelated_cached_parent(self):
        project = Path(make_tmp_dir('capture-wrong-parent'))
        package = project / 'capture_parent_contract'
        package.mkdir()
        (project / 'main.py').write_text('from capture_parent_contract.settings import config\n', encoding='utf-8')
        (package / '__init__.py').write_text('', encoding='utf-8')
        (package / 'settings.py').write_text('config = {}\n', encoding='utf-8')
        unrelated = module('capture_parent_contract', __path__=[str(project / 'other')])
        with patch.object(sys, 'path', list(sys.path)), patch.dict(sys.modules, {'capture_parent_contract': unrelated}):
            from probe_window_config import ConfigResolutionError
            with self.assertRaisesRegex(ConfigResolutionError, 'imported_config_source_mismatch'):
                capture.load_screenshot_processor(str(project))
        cv2.imwrite.assert_not_called()

    def test_declared_missing_or_ambiguous_config_stops_before_window_lookup(self):
        from probe_window_config import ConfigResolutionError

        for kind in ('missing', 'missing-with-fallback', 'ambiguous'):
            project = Path(make_tmp_dir('capture-resolution-' + kind))
            if kind == 'ambiguous':
                (project / 'main.py').write_text('from capture_unknown_parent import config\n', encoding='utf-8')
                package = project / 'capture_unknown_parent'
                package.mkdir()
                (package / '__init__.py').write_text(
                    'raise AssertionError("must not execute ambiguous config")\nconfig = runtime_config()\n', encoding='utf-8')
                (package / 'config.py').write_text('config = {}\n', encoding='utf-8')
            else:
                (project / 'main.py').write_text('from missing_config import config\n', encoding='utf-8')
                if kind == 'missing-with-fallback':
                    (project / 'config.py').write_text('config = {}\n', encoding='utf-8')

            # Even a request with an already-complete title must not bypass the
            # selected processing config when that source is no longer available.
            for config in (
                {'exe': ['game.exe'], 'title_resolved': True},
                {'exe': ['game.exe'], 'title': 'Game', 'title_is_regex': False, 'title_regex_flags': 0,
                 'title_resolved': True, 'top_hwnd_class': 'OverlayWnd'},
            ):
                with self.subTest(kind=kind, config=config), patch.object(capture, 'find_hwnd') as find:
                    protocol = io.StringIO()
                    request = {'id': 1, 'output_path': self.output, 'project_dir': str(project), 'window_config': config}
                    with patch.object(sys, 'stdin', [json.dumps(request) + '\n']), \
                         patch.object(capture, '_PROTOCOL_STDOUT', protocol):
                        capture.serve()
                    response = json.loads(protocol.getvalue())
                    self.assertFalse(response['ok'])
                    self.assertEqual(response['error_code'], 'CONFIG_RESOLUTION_FAILED')
                    self.assertTrue(response['error'])
                    find.assert_not_called()
                    cv2.imwrite.assert_not_called()

            with self.subTest(kind=kind, entrypoint='warmup'), \
                 patch.object(capture, 'find_hwnd') as find, \
                 patch.object(capture, 'load_screenshot_processor') as load:
                with self.assertRaises(ConfigResolutionError):
                    capture.warm_capture_session(str(project), load_project=False)
                find.assert_not_called()
                load.assert_not_called()

            with self.subTest(kind=kind, entrypoint='CLI'), patch.object(capture, 'find_hwnd') as find, \
                 patch.object(sys, 'argv', ['capture_game_window.py', self.output, '--project-dir', str(project),
                                           '--config-json', json.dumps(config)]):
                with self.assertRaises(SystemExit) as stopped:
                    capture.main()
                self.assertEqual(stopped.exception.code, 1)
                find.assert_not_called()
                cv2.imwrite.assert_not_called()

    def test_parent_import_must_keep_the_selected_configuration_file(self):
        project = Path(make_tmp_dir('capture-parent-redirect'))
        package = project / 'capture_parent_redirect'
        alternative = project / 'alternative'
        package.mkdir()
        alternative.mkdir()
        (project / 'main.py').write_text('from capture_parent_redirect.settings import config\n', encoding='utf-8')
        (package / 'settings.py').write_text('config = {"blur_area": [0, 0, 0.5, 0.5]}\n', encoding='utf-8')
        (alternative / 'settings.py').write_text('config = {}\n', encoding='utf-8')
        (package / '__init__.py').write_text(
            '__path__.insert(0, ' + repr(str(alternative)) + ')\nfrom .settings import config\n', encoding='utf-8')
        with patch.object(sys, 'path', list(sys.path)), patch.dict(sys.modules):
            from probe_window_config import ConfigResolutionError
            with self.assertRaisesRegex(ConfigResolutionError, 'imported_config_source_mismatch'):
                capture.load_screenshot_processor(str(project))
        cv2.imwrite.assert_not_called()

    def test_selected_config_disappearing_after_resolution_is_an_error(self):
        import probe_window_config

        project = Path(make_tmp_dir('capture-config-disappeared'))
        with self.assertRaises(probe_window_config.ConfigResolutionError):
            capture.load_screenshot_processor(str(project), str(project / 'selected.py'))
        cv2.imwrite.assert_not_called()

    def test_project_without_config_declaration_keeps_explicit_manual_capture(self):
        project = Path(make_tmp_dir('capture-no-config'))
        (project / 'main.py').write_text('value = 1\n', encoding='utf-8')
        self.assertIsNone(capture.load_screenshot_processor(str(project)))
        request = {'id': 1, 'output_path': self.output, 'project_dir': str(project),
                   'window_config': {'title': 'Game', 'title_is_regex': False, 'title_regex_flags': 0,
                                     'title_resolved': True, 'target_source': 'manual'}}
        protocol = io.StringIO()
        with patch.object(sys, 'stdin', [json.dumps(request) + '\n']), \
             patch.object(capture, '_PROTOCOL_STDOUT', protocol), \
             patch.object(capture, '_capture_wgc', return_value=Frame()):
            capture.serve()
        self.assertTrue(json.loads(protocol.getvalue())['ok'])
        self.assertEqual(window.find_hwnd.call_args.args[0], 'Game')
        cv2.imwrite.assert_called_once()

    def test_server_recovers_regex_flags_for_older_hosts(self):
        request = {'id': 1, 'output_path': self.output, 'project_dir': 'project',
                   'window_config': {'title': '^game$', 'title_is_regex': True}}
        probe = module('probe_window_config', probe_project_config=lambda _: {
            'ok': True, 'title': '^game$', 'title_is_regex': True,
            'title_regex_flags': int(re.IGNORECASE | re.MULTILINE),
        })
        protocol = io.StringIO()
        with patch.dict(sys.modules, {'probe_window_config': probe}), \
             patch.object(sys, 'stdin', [json.dumps(request) + '\n']), \
             patch.object(capture, '_PROTOCOL_STDOUT', protocol), \
             patch.object(capture, 'load_screenshot_processor', return_value=None), \
             patch.object(capture, '_project_sources', return_value={}), \
             patch.object(capture, 'capture') as take:
            capture.serve()
        self.assertTrue(json.loads(protocol.getvalue())['ok'])
        self.assertEqual(take.call_args.kwargs['title_regex_flags'], int(re.IGNORECASE | re.MULTILINE))

    def test_unresolved_project_title_never_selects_same_exe_launcher(self):
        from probe_window_config import probe_project_config

        project = Path(make_tmp_dir('capture-unresolved-title'))
        config_file = project / 'config.py'
        # With the title dropped, this realistic candidate is accepted by exe alone.
        def find_launcher(title, exe_names, *_args, **_kwargs):
            return ('Launcher', 456) if title is None and exe_names == ['game.exe'] else (None, 0)

        self.assertEqual(find_launcher(None, ['game.exe'])[1], 456)
        for expression in ('re.compile("^game$", runtime_flags())', 'runtime_title()'):
            config_file.write_text(
                'import re\nconfig = {"windows": {"exe": ["game.exe"], "title": ' + expression + '}}\n'
                'raise AssertionError("must not execute project code")\n', encoding='utf-8')
            probed = probe_project_config(str(project))
            self.assertFalse(probed['title_resolved'])
            variants = [
                probed,
                {'exe': ['game.exe'], 'top_hwnd_class': 'LauncherShell'},  # old host dropped title/marker
                {key: value for key, value in probed.items() if key != 'title_resolved'},
            ]
            for config in variants:
                with self.subTest(expression=expression, config=config), \
                     patch.object(capture, 'find_hwnd', side_effect=find_launcher) as find, \
                     patch.object(capture, 'load_screenshot_processor') as load:
                    protocol = io.StringIO()
                    request = {'id': 1, 'output_path': self.output, 'project_dir': str(project),
                               'window_config': config, 'method': 'bitblt'}
                    with patch.object(sys, 'stdin', [json.dumps(request) + '\n']), \
                         patch.object(capture, '_PROTOCOL_STDOUT', protocol):
                        capture.serve()
                    response = json.loads(protocol.getvalue())
                    self.assertFalse(response['ok'])
                    self.assertEqual(response['error'], 'WINDOW_TITLE_UNRESOLVED')
                    find.assert_not_called()
                    load.assert_not_called()
                    cv2.imwrite.assert_not_called()

            with self.subTest(expression=expression, path='direct API'), \
                 patch.object(capture, 'find_hwnd', side_effect=find_launcher) as find:
                with self.assertRaisesRegex(ValueError, 'WINDOW_TITLE_UNRESOLVED'):
                    capture.capture(self.output, exe_names=probed['exe'], title=probed.get('title'),
                                    title_resolved=probed['title_resolved'])
                find.assert_not_called()

            with self.subTest(expression=expression, path='warmup'), \
                 patch.object(capture, 'find_hwnd', side_effect=find_launcher) as find, \
                 patch.object(capture, 'load_screenshot_processor') as load:
                with self.assertRaisesRegex(ValueError, 'WINDOW_TITLE_UNRESOLVED'):
                    capture.warm_capture_session(str(project))
                find.assert_not_called()
                load.assert_not_called()

            for config_arg in ('--config-json', '--config-file'):
                payload = json.dumps({'exe': ['game.exe']})
                if config_arg == '--config-file':
                    request_path = project / 'window.json'
                    request_path.write_text(payload, encoding='utf-8')
                    payload = str(request_path)
                argv = ['capture_game_window.py', self.output, config_arg, payload,
                        '--project-dir', str(project)]
                with self.subTest(expression=expression, path=config_arg), \
                     patch.object(sys, 'argv', argv), \
                     patch.object(capture, 'find_hwnd', side_effect=find_launcher) as find, \
                     patch.object(capture, 'load_screenshot_processor') as load:
                    with self.assertRaises(SystemExit) as stopped:
                        capture.main()
                    self.assertEqual(stopped.exception.code, 1)
                    find.assert_not_called()
                    load.assert_not_called()
                    cv2.imwrite.assert_not_called()

    def test_cli_manual_title_cannot_override_explicit_unresolved_config(self):
        Path(self.output).write_bytes(b'existing screenshot')
        for config_arg in ('--config-json', '--config-file'):
            payload = json.dumps({'title': 'Old Game', 'title_resolved': False})
            if config_arg == '--config-file':
                request_path = Path(self.output).with_suffix('.json')
                request_path.write_text(payload, encoding='utf-8')
                payload = str(request_path)
            for manual_title in ([], ['^Manual Game$']):
                argv = ['capture_game_window.py', self.output, *manual_title, config_arg, payload]
                error = io.StringIO()
                window.find_hwnd.reset_mock()
                cv2.imwrite.reset_mock()
                with self.subTest(config_arg=config_arg, manual_title=manual_title), \
                     patch.object(sys, 'argv', argv), patch.object(sys, 'stderr', error), \
                     patch.object(sys, 'stdout', io.StringIO()), \
                     patch.object(capture, '_capture_wgc', return_value=Frame()) as frame:
                    with self.assertRaises(SystemExit) as stopped:
                        capture.main()
                    self.assertEqual(stopped.exception.code, 1)
                    self.assertIn('WINDOW_TITLE_UNRESOLVED', error.getvalue())
                    window.find_hwnd.assert_not_called()
                    frame.assert_not_called()
                    cv2.imwrite.assert_not_called()
                    self.assertEqual(Path(self.output).read_bytes(), b'existing screenshot')

    def test_cli_legacy_targets_preserve_manual_title_precedence(self):
        for config_arg in ('--config-json', '--config-file'):
            for resolved in ({}, {'title_resolved': True}):
                payload = json.dumps({'title': 'Legacy [Game]', 'title_is_regex': False, **resolved})
                if config_arg == '--config-file':
                    request_path = Path(self.output).with_suffix('.json')
                    request_path.write_text(payload, encoding='utf-8')
                    payload = str(request_path)
                for manual_title in ([], ['^Manual Game$']):
                    argv = ['capture_game_window.py', self.output, *manual_title, config_arg, payload]
                    window.find_hwnd.reset_mock()
                    cv2.imwrite.reset_mock()
                    with self.subTest(config_arg=config_arg, resolved=resolved, manual_title=manual_title), \
                         patch.object(sys, 'argv', argv), patch.object(sys, 'stdout', io.StringIO()), \
                         patch.object(capture, '_capture_wgc', return_value=Frame()):
                        capture.main()
                        matcher = window.find_hwnd.call_args.args[0]
                        if manual_title:
                            self.assertIsInstance(matcher, re.Pattern)
                            self.assertEqual(matcher.pattern, manual_title[0])
                        else:
                            self.assertEqual(matcher, 'Legacy [Game]')
                        window.find_hwnd.assert_called_once()
                        cv2.imwrite.assert_called_once()

    def test_explicit_exe_only_configuration_still_captures(self):
        from probe_window_config import probe_project_config

        project = Path(make_tmp_dir('capture-exe-only'))
        for fields in ('', ', "title": None'):
            (project / 'config.py').write_text(
                'config = {"windows": {"exe": ["game.exe"]' + fields + '}}\n', encoding='utf-8')
            config = probe_project_config(str(project))
            FakeWgc.frame = Frame()
            with self.subTest(fields=fields):
                capture.capture(self.output, exe_names=config['exe'], title=config.get('title'),
                                title_resolved=config['title_resolved'])
                self.assertEqual(window.find_hwnd.call_args.args[:2], (None, ['game.exe']))

    def test_old_hosts_recover_title_before_selecting_same_exe_launcher(self):
        project = Path(make_tmp_dir('capture-old-host-title'))
        legacy_config = {'exe': ['game.exe'], 'top_hwnd_class': 'LauncherShell'}
        def find_candidate(title, exe_names, *_args, **_kwargs):
            for name, hwnd in [('Launcher', 456), ('Game', 123)]:
                matches = (title.search(name) if isinstance(title, re.Pattern) else title == name) if title else True
                if exe_names == ['game.exe'] and matches:
                    return name, hwnd
            return None, 0

        self.assertEqual(find_candidate(None, ['game.exe'])[1], 456)
        for expression in ('"Game"', 're.compile("^game$", FLAGS)'):
            (project / 'config.py').write_text(
                'import re\nFLAGS = re.I\nconfig = {"windows": {"exe": ["game.exe"], "title": '
                + expression + '}}\n', encoding='utf-8')
            for entrypoint in ('serve', 'cli'):
                with self.subTest(title=expression, entrypoint=entrypoint), \
                     patch.object(capture, 'find_hwnd', side_effect=find_candidate) as find, \
                     patch.object(capture, '_capture_wgc', return_value=Frame()) as frame, \
                     patch.object(capture, 'load_screenshot_processor', return_value=None), \
                     patch.object(capture, '_project_sources', return_value={}):
                    if entrypoint == 'serve':
                        request = {'id': 1, 'output_path': self.output, 'project_dir': str(project),
                                   'window_config': legacy_config}
                        protocol = io.StringIO()
                        with patch.object(sys, 'stdin', [json.dumps(request) + '\n']), \
                             patch.object(capture, '_PROTOCOL_STDOUT', protocol):
                            capture.serve()
                        self.assertTrue(json.loads(protocol.getvalue())['ok'])
                    else:
                        argv = ['capture_game_window.py', self.output, '--config-json', json.dumps(legacy_config),
                                '--project-dir', str(project)]
                        with patch.object(sys, 'argv', argv):
                            capture.main()
                    self.assertIsNotNone(find.call_args.args[0])
                    frame.assert_called_once_with(123, 640, 480, timeout=1.5)

    def test_processor_failure_without_blur_does_not_save_original_frame(self):
        processor = Mock(side_effect=RuntimeError('privacy processing failed'))
        with patch.object(capture, '_capture_wgc', return_value=Frame()):
            with self.assertRaisesRegex(RuntimeError, 'privacy processing failed'):
                capture.capture(self.output, processor=processor)
        cv2.imwrite.assert_not_called()

    def test_processing_configuration_import_failure_is_reported(self):
        project = Path(make_tmp_dir('capture-invalid-config'))
        (project / 'config.py').write_text(
            'raise RuntimeError("privacy configuration unavailable")\n', encoding='utf-8',
        )
        with patch.object(sys, 'path', list(sys.path)):
            with self.assertRaisesRegex(RuntimeError, 'privacy configuration unavailable'):
                capture.load_screenshot_processor(str(project))
        cv2.imwrite.assert_not_called()

    def test_processing_accepts_partial_and_callable_objects_with_optional_masks(self):
        for processor_expression in ('partial(process, tag="partial")', 'Processor()'):
            for blur_area in (None, [0, 0, 0.5, 0.5]):
                with self.subTest(processor=processor_expression, blur_area=blur_area):
                    project = Path(make_tmp_dir('capture-callable'))
                    (project / 'config.py').write_text(
                        'from functools import partial\n'
                        'def process(frame, tag):\n'
                        '    frame.processed = tag\n'
                        '    return frame\n'
                        'class Processor:\n'
                        '    def __call__(self, frame):\n'
                        '        return process(frame, "object")\n'
                        'config = {"screenshot_processor": ' + processor_expression
                        + ', "blur_area": ' + repr(blur_area) + '}\n', encoding='utf-8',
                    )
                    with patch.object(sys, 'path', list(sys.path)):
                        processor = capture.load_screenshot_processor(str(project))
                    cv2.imwrite.reset_mock()
                    with patch.object(capture, '_capture_wgc', return_value=MutableFrame()):
                        capture.capture(self.output, processor=processor)
                    saved = cv2.imwrite.call_args.args[1]
                    self.assertIn(saved.processed, ('partial', 'object'))
                    self.assertEqual(len(saved.zeroed_slices), 1 if blur_area else 0)

    def test_explicit_wgc_keeps_a_larger_budget_and_never_falls_back(self):
        with patch.object(capture, '_capture_wgc', return_value=None) as first, \
             patch.object(capture, '_capture_bitblt') as fallback:
            with self.assertRaises(RuntimeError):
                capture.capture(self.output, method='wgc')
        first.assert_called_once_with(123, 640, 480, timeout=3.0)
        fallback.assert_not_called()

    def test_failed_write_is_reported_as_failure(self):
        cv2.imwrite.return_value = False
        with patch.object(capture, '_capture_bitblt', return_value=Frame()):
            with self.assertRaisesRegex(RuntimeError, 'could not be written'):
                capture.capture(self.output, method='bitblt')

    def test_bitblt_resources_are_released_after_failure(self):
        with patch.object(capture, '_get_scaling_ratios', return_value=(1, 1)), \
             patch.object(capture, 'capture_by_bitblt', side_effect=RuntimeError('GDI failure')):
            with self.assertRaises(RuntimeError):
                capture._capture_bitblt(123, 640, 480, 0, 0)
        bitblt.clean_up_bitblt.assert_called_once_with(capture._ctx)

    def test_server_reads_each_request_and_restarts_after_source_change(self):
        config = Path(make_tmp_dir('capture-source')) / 'config.py'
        config.write_text('version = 1\nconfig = {"windows": {"title": "Game"}}', encoding='utf-8')
        protocol = io.StringIO()
        def requests():
            yield json.dumps({'id': 1, 'output_path': self.output, 'project_dir': str(config.parent)}) + '\n'
            config.write_text('version = 222\nconfig = {"windows": {"title": "Game"}}', encoding='utf-8')
            yield json.dumps({'id': 2, 'output_path': self.output, 'project_dir': str(config.parent)}) + '\n'
        with patch.object(sys, 'stdin', requests()), \
             patch.object(capture, '_PROTOCOL_STDOUT', protocol), \
             patch.object(capture, 'load_screenshot_processor', return_value=None), \
             patch.object(capture, '_project_sources', side_effect=lambda *_: {str(config): capture._source_signature(config)}), \
             patch.object(capture, 'capture') as take:
            capture.serve()
        replies = [json.loads(line) for line in protocol.getvalue().splitlines()]
        self.assertTrue(replies[0]['ok'])
        self.assertTrue(replies[1]['restart'])
        self.assertEqual(take.call_count, 1)

    def test_server_reloads_processor_for_each_shot(self):
        requests = [json.dumps({'id': n, 'output_path': self.output, 'project_dir': 'project',
                               'window_config': {'title_resolved': True, 'title': '^Game$',
                                                 'title_is_regex': True, 'target_source': 'manual'}}) + '\n'
                    for n in (1, 2)]
        protocol = io.StringIO()
        with patch.object(sys, 'stdin', requests), \
             patch.object(capture, '_PROTOCOL_STDOUT', protocol), \
             patch.object(capture, '_project_sources', return_value={}), \
             patch.object(capture, 'load_screenshot_processor', return_value=None) as load, \
             patch.object(capture, 'capture'):
            capture.serve()
        self.assertEqual(load.call_count, 2)
        self.assertTrue(all(json.loads(line)['ok'] for line in protocol.getvalue().splitlines()))

    def test_probe_reads_current_source_without_importing_config_or_capturing(self):
        root = Path(make_tmp_dir('capture-probe'))
        config = root / 'config.py'
        protocol = io.StringIO()
        def requests():
            for n in (1, 2):
                config.write_text("raise RuntimeError('must not execute')\n"
                                  + "config = {'windows': {'exe': ['game%d.exe']}}" % n, encoding='utf-8')
                yield json.dumps({'id': n, 'op': 'probe', 'project_dir': str(root)}) + '\n'
            yield json.dumps({'id': 3, 'op': 'probe', 'project_dir': str(root / 'missing')}) + '\n'
        sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
        self.addCleanup(lambda: sys.path.pop(0))
        with patch.object(sys, 'stdin', requests()), \
             patch.object(capture, '_PROTOCOL_STDOUT', protocol), \
             patch.object(capture, 'load_screenshot_processor') as load, \
             patch.object(capture, 'capture') as take:
            capture.serve()
        replies = [json.loads(line) for line in protocol.getvalue().splitlines()]
        self.assertEqual(replies[0]['config']['exe'], ['game1.exe'])
        self.assertEqual(replies[1]['config']['exe'], ['game2.exe'])
        self.assertFalse(replies[2]['config']['ok'])
        load.assert_not_called()
        take.assert_not_called()

    def test_source_watch_includes_project_modules_and_excludes_virtualenv(self):
        root = Path(make_tmp_dir('capture-watch'))
        config = root / 'config.py'
        local = root / 'src' / 'processor.py'
        dependency = root / '.venv' / 'Lib' / 'cv2.py'
        for file in (config, local, dependency):
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text('version = 1', encoding='utf-8')
        with patch.dict(sys.modules, {
              'local_processor': module('local_processor', __file__=str(local)),
              'dependency': module('dependency', __file__=str(dependency))}):
            sources = capture._project_sources(str(root))
        self.assertIn(capture.os.path.normcase(str(config)), sources)
        self.assertIn(capture.os.path.normcase(str(local)), sources)
        self.assertNotIn(capture.os.path.normcase(str(dependency)), sources)

    def test_warmup_discards_frame_and_real_shot_requests_a_fresh_frame(self):
        capture._REUSE_WGC = True
        FakeWgc.frame = Frame()
        probe = module('probe_window_config', probe_project_config=lambda _: {'ok': True, 'exe': ['game.exe']})
        processor = Mock(return_value=Frame())
        with patch.dict(sys.modules, {'probe_window_config': probe}), \
             patch.object(capture, 'load_screenshot_processor', return_value=processor), \
             patch.object(capture, '_capture_foreground') as foreground, \
             patch.object(capture, '_capture_bitblt') as bit:
            self.assertTrue(capture.warm_capture_session('project'))
            cv2.imwrite.assert_not_called()
            processor.assert_not_called()
            FakeWgc.frame = Frame()
            capture.capture(self.output, processor=processor)
        self.assertEqual(len(FakeWgc.instances), 1)
        self.assertEqual(FakeWgc.instances[0].calls, 2)
        cv2.imwrite.assert_called_once()
        processor.assert_called_once_with(FakeWgc.frame)
        foreground.assert_not_called()
        bit.assert_not_called()

    def test_warmup_without_game_or_in_foreground_mode_never_activates_or_saves(self):
        probe = module('probe_window_config', probe_project_config=lambda _: {'ok': True, 'exe': ['game.exe']})
        with patch.dict(sys.modules, {'probe_window_config': probe}), \
             patch.object(capture, 'load_screenshot_processor') as load, \
             patch.object(capture, 'find_hwnd', return_value=('', None)) as find, \
             patch.object(capture, '_capture_foreground') as foreground:
            self.assertFalse(capture.warm_capture_session('project'))
            find.reset_mock()
            self.assertFalse(capture.warm_capture_session('project', 'foreground'))
            find.assert_not_called()
            self.assertEqual(load.call_count, 2)
        foreground.assert_not_called()
        cv2.imwrite.assert_not_called()
        self.assertEqual(FakeWgc.instances, [])

    def test_server_warmup_reuses_project_imports_and_failure_does_not_block_capture(self):
        requests = [json.dumps({'id': n, 'op': 'warmup', 'project_dir': 'project'}) + '\n' for n in (1, 2, 3)]
        requests.append(json.dumps({'id': 4, 'output_path': self.output, 'project_dir': 'project',
                                    'window_config': {'title_resolved': True, 'title': '^Game$',
                                                      'title_is_regex': True, 'target_source': 'manual'}}) + '\n')
        protocol = io.StringIO()
        with patch.object(sys, 'stdin', requests), \
             patch.object(capture, '_PROTOCOL_STDOUT', protocol), \
             patch.object(capture, '_project_sources', return_value={}), \
             patch.object(capture, 'warm_capture_session', side_effect=[False, RuntimeError('warmup failure'), True]) as warm, \
             patch.object(capture, 'load_screenshot_processor'), \
             patch.object(capture, 'capture') as take:
            capture.serve()
        replies = [json.loads(line) for line in protocol.getvalue().splitlines()]
        self.assertTrue(replies[0]['ok'])
        self.assertFalse(replies[0]['frame_ready'])
        self.assertFalse(replies[1]['ok'])
        self.assertTrue(replies[2]['frame_ready'])
        self.assertTrue(replies[3]['ok'])
        self.assertEqual([call.kwargs['load_project'] for call in warm.call_args_list], [True, False, False])
        take.assert_called_once()

    def test_project_change_after_warmup_requires_restart_before_next_request(self):
        config = Path(make_tmp_dir('capture-warm-source')) / 'config.py'
        config.write_text('version = 1', encoding='utf-8')
        protocol = io.StringIO()
        def requests():
            yield json.dumps({'id': 1, 'op': 'warmup', 'project_dir': str(config.parent)}) + '\n'
            config.write_text('version = 222', encoding='utf-8')
            yield json.dumps({'id': 2, 'op': 'probe', 'project_dir': str(config.parent)}) + '\n'
        with patch.object(sys, 'stdin', requests()), \
             patch.object(capture, '_PROTOCOL_STDOUT', protocol), \
             patch.object(capture, 'warm_capture_session', return_value=False), \
             patch.object(capture, '_project_sources', side_effect=lambda _: {str(config): capture._source_signature(config)}):
            capture.serve()
        replies = [json.loads(line) for line in protocol.getvalue().splitlines()]
        self.assertTrue(replies[0]['ok'])
        self.assertTrue(replies[1]['restart'])


    def _serve_requests(self, requests):
        protocol = io.StringIO()
        with patch.object(sys, 'stdin', requests), patch.object(capture, '_PROTOCOL_STDOUT', protocol):
            capture.serve()
        return [json.loads(line) for line in protocol.getvalue().splitlines()]

    def test_restart_revalidates_a_complete_stale_automatic_target(self):
        from probe_window_config import probe_project_config
        project = Path(make_tmp_dir('capture-retry-target'))
        source = project / 'config.py'
        source.write_text('import re\nconfig = {"windows": {"exe": ["game.exe"], "title": re.compile("^game$", re.I), "top_hwnd_class": "Overlay"}}\n', encoding='utf-8')
        stale = dict(probe_project_config(str(project)), target_source='project')
        request = {'id': 1, 'project_dir': str(project), 'output_path': self.output, 'window_config': stale}
        def requests():
            yield json.dumps(request) + '\n'
            source.write_text('import re\ndef runtime_flags(): return re.I\nconfig = {"windows": {"exe": ["game.exe"], "title": re.compile("^game$", runtime_flags()), "top_hwnd_class": "Overlay"}}\n', encoding='utf-8')
            yield json.dumps(dict(request, id=2)) + '\n'
        with patch.object(sys, 'path', list(sys.path)), patch.dict(sys.modules), \
             patch.object(capture, '_capture_wgc', return_value=Frame()):
            replies = self._serve_requests(requests())
            self.assertTrue(replies[0]['ok'])
            self.assertTrue(replies[1]['restart'])
            window.find_hwnd.reset_mock()
            cv2.imwrite.reset_mock()
            retry = self._serve_requests([json.dumps(dict(request, id=3)) + '\n'])[0]
        self.assertFalse(retry['ok'])
        self.assertEqual(retry['error'], 'WINDOW_TITLE_UNRESOLVED')
        window.find_hwnd.assert_not_called()
        cv2.imwrite.assert_not_called()

    def test_automatic_retry_uses_current_targets_and_explicit_manual_input_is_preserved(self):
        project = Path(make_tmp_dir('capture-current-target'))
        (project / 'config.py').write_text('config = {"windows": {"exe": ["fresh.exe"], "title": "Fresh", "hwnd_class": "FreshClass"}}\n', encoding='utf-8')
        stale = {'exe': ['old.exe'], 'title': 'Old', 'title_is_regex': False,
                 'title_regex_flags': 0, 'title_resolved': True, 'top_hwnd_class': 'OldOverlay'}
        current = capture._complete_window_config(dict(stale, target_source='project'), str(project))
        self.assertEqual((current['exe'], current['title'], current['hwnd_class'], current['top_hwnd_class']),
                         (['fresh.exe'], 'Fresh', 'FreshClass', None))
        manual = {'title': '^Chosen$', 'title_is_regex': True, 'title_resolved': True,
                  'title_regex_flags': 0, 'target_source': 'manual'}
        completed = capture._complete_window_config(manual, str(project))
        self.assertEqual(completed['title'], '^Chosen$')
        self.assertNotIn('exe', completed)
        (project / 'config.py').write_text('config = {"windows": {"title": runtime_title()}}\n', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'WINDOW_TITLE_UNRESOLVED'):
            capture._complete_window_config(manual, str(project))

    def test_parent_source_changes_cannot_be_recorded_as_already_loaded(self):
        for phase in ('import', 'processor'):
            with self.subTest(phase=phase):
                project = Path(make_tmp_dir('capture-parent-snapshot'))
                package = project / 'capture_snapshot_parent'
                package.mkdir()
                parent = package / '__init__.py'
                replacement = "MASK = 'new source version'\n"
                parent.write_text("MASK = 'old'\n" + (
                    'from pathlib import Path\nPath(__file__).write_text(' + repr(replacement) + ', encoding="utf-8")\n'
                    if phase == 'import' else ''), encoding='utf-8')
                (project / 'main.py').write_text('from capture_snapshot_parent.settings import config\n', encoding='utf-8')
                (package / 'settings.py').write_text(
                    'from . import MASK\nfrom pathlib import Path\n'
                    'def process(frame):\n    frame.mask = MASK\n' + (
                        '    Path(' + repr(str(parent)) + ').write_text(' + repr(replacement) + ', encoding="utf-8")\n'
                        if phase == 'processor' else '') +
                    '    return frame\nconfig = {"windows": {"title": "Game"}, "screenshot_processor": process}\n', encoding='utf-8')
                Path(self.output).write_bytes(b'previous screenshot')
                request = {'id': 1, 'project_dir': str(project), 'output_path': self.output,
                           'window_config': {'title': 'Game', 'title_resolved': True, 'target_source': 'project'}}
                before = list(sys.meta_path)
                with patch.object(sys, 'path', list(sys.path)), patch.dict(sys.modules), \
                     patch.object(capture, '_capture_wgc', return_value=Frame()):
                    reply = self._serve_requests([json.dumps(request) + '\n'])[0]
                self.assertFalse(reply['ok'])
                self.assertTrue(reply['restart'])
                self.assertEqual(Path(self.output).read_bytes(), b'previous screenshot')
                self.assertEqual(list(sys.meta_path), before)
                cv2.imwrite.assert_not_called()

    def test_source_disappearing_during_encoding_never_publishes_or_deletes_output(self):
        for prior in (None, b'previous screenshot'):
            with self.subTest(prior=prior):
                project = Path(make_tmp_dir('capture-atomic-source'))
                source = project / 'selected.py'
                (project / 'main.py').write_text('from selected import config\n', encoding='utf-8')
                source.write_text('config = {"windows": {"title": "Game"}}\n', encoding='utf-8')
                output = project / 'shot.png'
                if prior is not None:
                    output.write_bytes(prior)
                request = {'id': 1, 'project_dir': str(project), 'output_path': str(output),
                           'window_config': {'title': 'Game', 'title_resolved': True, 'target_source': 'project'}}
                def encode(filename, _frame):
                    Path(filename).write_bytes(b'new screenshot')
                    source.rename(project / 'renamed.py')
                    return True
                with patch.object(sys, 'path', list(sys.path)), patch.dict(sys.modules), \
                     patch.object(capture, '_capture_wgc', return_value=Frame()), \
                     patch.object(cv2, 'imwrite', side_effect=encode):
                    reply = self._serve_requests([json.dumps(request) + '\n'])[0]
                    retry = self._serve_requests([json.dumps(dict(request, id=2)) + '\n'])[0]
                self.assertFalse(reply['ok'])
                self.assertTrue(reply['restart'])
                self.assertEqual(retry['error_code'], 'CONFIG_RESOLUTION_FAILED')
                self.assertEqual(output.read_bytes() if output.exists() else None, prior)
                self.assertEqual(list(project.glob('.ok-capture-*')), [])

    def test_project_import_reads_current_bytes_despite_same_second_bytecode_cache(self):
        import os
        import py_compile
        project = Path(make_tmp_dir('capture-source-pyc'))
        package = project / 'capture_snapshot_parent'
        package.mkdir()
        parent = package / '__init__.py'
        parent.write_text("MASK = 'old'\n", encoding='utf-8')
        stamp = 1700000000000000000
        os.utime(parent, ns=(stamp, stamp))
        py_compile.compile(str(parent), doraise=True)
        parent.write_text("MASK = 'new'\n", encoding='utf-8')
        os.utime(parent, ns=(stamp + 10000, stamp + 10000))
        (project / 'main.py').write_text('from capture_snapshot_parent.settings import config\n', encoding='utf-8')
        (package / 'settings.py').write_text('from . import MASK\ndef process(frame):\n    frame.mask = MASK\n    return frame\nconfig = {"screenshot_processor": process}\n', encoding='utf-8')
        with patch.object(sys, 'path', list(sys.path)), patch.dict(sys.modules):
            processor = capture.load_screenshot_processor(str(project))
            self.assertEqual(processor(Frame()).mask, 'new')

    def test_empty_declared_regex_is_distinct_from_an_absent_title(self):
        self.assertIsNone(capture._build_title_matcher(None, True))
        self.assertIsNone(capture._build_title_matcher('', False))
        matcher = capture._build_title_matcher('', True, title_regex_flags=int(re.I))
        self.assertIsInstance(matcher, re.Pattern)
        self.assertIsNotNone(matcher.search('Game'))

    def test_unmarked_old_targets_cannot_become_manual_after_project_target_is_removed(self):
        project = Path(make_tmp_dir('capture-removed-target'))
        old_targets = [
            {'exe': ['old-game.exe'], 'title': 'Old Game', 'title_resolved': True},
            {'title': '^Old Game$', 'title_is_regex': True, 'title_resolved': True},
        ]
        for has_config in (True, False):
            source = project / 'config.py'
            if has_config:
                source.write_text('config = {}\n', encoding='utf-8')
            elif source.exists():
                source.unlink()
            for target in old_targets:
                with self.subTest(has_config=has_config, target=target):
                    with self.assertRaisesRegex(ValueError, 'WINDOW_TITLE_UNRESOLVED'):
                        capture._complete_window_config(target, str(project))
                    self.assertEqual(capture._complete_window_config(target, None), target)

    def test_lazy_processor_import_is_recorded_before_the_next_request(self):
        project = Path(make_tmp_dir('capture-lazy-helper'))
        package = project / 'capture_lazy_parent'
        package.mkdir()
        (package / '__init__.py').write_text('', encoding='utf-8')
        helper = package / 'helper.py'
        helper.write_text("VALUE = 'old'\n", encoding='utf-8')
        (project / 'main.py').write_text('from capture_lazy_parent.settings import config\n', encoding='utf-8')
        (package / 'settings.py').write_text('def process(frame):\n    from . import helper\n    frame.version = helper.VALUE\n    return frame\nconfig = {"windows": {"title": "Game"}, "screenshot_processor": process}\n', encoding='utf-8')
        request = {'id': 1, 'project_dir': str(project), 'output_path': self.output,
                   'window_config': {'title_resolved': True, 'target_source': 'project'}}
        def requests():
            yield json.dumps(request) + '\n'
            helper.write_text("VALUE = 'new version'\n", encoding='utf-8')
            yield json.dumps(dict(request, id=2)) + '\n'
        with patch.object(sys, 'path', list(sys.path)), patch.dict(sys.modules), \
             patch.object(capture, '_capture_wgc', return_value=Frame()):
            replies = self._serve_requests(requests())
        self.assertTrue(replies[0]['ok'])
        self.assertEqual(cv2.imwrite.call_args.args[1].version, 'old')
        self.assertTrue(replies[1]['restart'])
        cv2.imwrite.assert_called_once()

    def test_source_change_during_lazy_import_preserves_restart_signal(self):
        project = Path(make_tmp_dir('capture-lazy-read-race'))
        package = project / 'capture_read_race'
        package.mkdir()
        (package / '__init__.py').write_text('', encoding='utf-8')
        helper = package / 'privacy.py'
        helper.write_text('VALUE = 1\n', encoding='utf-8')
        (project / 'main.py').write_text('from capture_read_race.settings import config\n', encoding='utf-8')
        (package / 'settings.py').write_text(
            'def process(frame):\n    from . import privacy\n    return frame\n'
            'config = {"windows": {"title": "Game"}, "screenshot_processor": process}\n', encoding='utf-8')
        Path(self.output).write_bytes(b'previous screenshot')
        request = {'id': 1, 'project_dir': str(project), 'output_path': self.output,
                   'window_config': {'target_source': 'project'}}
        original_read = capture._RecordedSourceLoader.get_data
        edited = []
        def read_then_edit(loader, filename):
            contents = original_read(loader, filename)
            if Path(filename) == helper and not edited:
                helper.write_text('VALUE = 222\n', encoding='utf-8')
                edited.append(True)
            return contents
        with patch.object(sys, 'path', list(sys.path)), patch.dict(sys.modules), \
             patch.object(capture._RecordedSourceLoader, 'get_data', read_then_edit), \
             patch.object(capture, '_capture_wgc', return_value=Frame()):
            reply = self._serve_requests([json.dumps(request) + '\n'])[0]
        self.assertTrue(edited, 'the actual filesystem loader must encounter the edit')
        self.assertFalse(reply['ok'])
        self.assertTrue(reply.get('restart'), reply)
        self.assertEqual(Path(self.output).read_bytes(), b'previous screenshot')
        cv2.imwrite.assert_not_called()

    def test_newly_selected_config_during_encoding_requires_restart_before_publish(self):
        for existing in (False, True):
            for prior in (None, b'previous screenshot'):
                with self.subTest(existing=existing, prior=prior):
                    project = Path(make_tmp_dir('capture-new-config'))
                    if existing:
                        (project / 'config.py').write_text('config = {}\n', encoding='utf-8')
                    created = project / ('src/config.py' if existing else 'config.py')
                    output = project / 'shot.png'
                    if prior is not None:
                        output.write_bytes(prior)
                    request = {'id': 1, 'project_dir': str(project), 'output_path': str(output),
                               'window_config': {'title': 'Game', 'title_is_regex': True,
                                                 'target_source': 'manual'}}
                    frames = []
                    def encode(filename, frame):
                        frames.append(frame)
                        Path(filename).write_bytes(b'masked screenshot' if frame.zeroed_slices else b'raw screenshot')
                        if len(frames) == 1:
                            created.parent.mkdir(parents=True, exist_ok=True)
                            created.write_text('config = {"blur_area": [0, 0, 0.5, 0.5]}\n', encoding='utf-8')
                        return True
                    with patch.object(sys, 'path', list(sys.path)), patch.dict(sys.modules), \
                         patch.object(capture, '_capture_wgc', return_value=MutableFrame()), \
                         patch.object(cv2, 'imwrite', side_effect=encode):
                        reply = self._serve_requests([json.dumps(request) + '\n'])[0]
                        self.assertFalse(reply['ok'], reply)
                        self.assertTrue(reply.get('restart'), reply)
                        self.assertEqual(output.read_bytes() if output.exists() else None, prior)
                        self.assertEqual(list(project.glob('.ok-capture-*')), [])
                        retry = self._serve_requests([json.dumps(dict(request, id=2)) + '\n'])[0]
                    self.assertTrue(retry['ok'], retry)
                    self.assertEqual(len(frames[1].zeroed_slices), 1)
                    self.assertEqual(output.read_bytes(), b'masked screenshot')
                    self.assertEqual(list(project.glob('.ok-capture-*')), [])

    def test_manual_capture_without_config_still_publishes(self):
        project = Path(make_tmp_dir('capture-no-config'))
        output = project / 'shot.png'
        request = {'id': 1, 'project_dir': str(project), 'output_path': str(output),
                   'window_config': {'title': 'Game', 'title_is_regex': True, 'target_source': 'manual'}}
        def encode(filename, frame):
            Path(filename).write_bytes(b'manual screenshot')
            return True
        with patch.object(sys, 'path', list(sys.path)), patch.dict(sys.modules), \
             patch.object(capture, '_capture_wgc', return_value=Frame()), \
             patch.object(cv2, 'imwrite', side_effect=encode):
            reply = self._serve_requests([json.dumps(request) + '\n'])[0]
        self.assertTrue(reply['ok'], reply)
        self.assertEqual(output.read_bytes(), b'manual screenshot')


if __name__ == '__main__':
    unittest.main()
