"""
Capture game window screenshot using ok-script's capture methods.

Thin wrapper around the ok-script framework's built-in capture methods.
Finds the game window via ok.util.window.find_hwnd, then captures with
Windows Graphics Capture (WGC) when available, falling back to BitBlt.

WGC is preferred because it reads the compositor's texture for the window
rather than the window DC, so it is not subject to the monitor DPI
virtualization that shifts the DC's coordinate space. Both paths return the
window's client area size, so the two stay interchangeable. Note that a
borderless window straddling two monitors still reports the combined size
from either path -- that is the window's real size, not a capture bug.

Usage:
    python capture_game_window.py <output_path> [--config-json <json>] [--project-dir <dir>]
    python capture_game_window.py <output_path> --exe-names Endfield.exe --hwnd-class UnityWndClass
    python capture_game_window.py <output_path> --config-json '{"exe":["Endfield.exe"],"hwnd_class":"UnityWndClass"}'
    python capture_game_window.py <output_path> --method bitblt
    python capture_game_window.py <output_path> --method foreground

--method foreground activates the window and reads the desktop DC. It is the
escape hatch for launcher/login screens where PrintWindow and WGC return blank
or stale frames. It steals focus, so auto never falls back to it.
"""

import sys
import os
import re
import json
import importlib.util
import importlib.machinery
from contextlib import contextmanager, nullcontext
import tempfile
import threading
import time
import ctypes

_SCRIPT_STARTED = time.perf_counter()
_PROTOCOL_STDOUT = sys.stdout
if '--serve' in sys.argv:
    # 项目和框架的普通 print 全部留在日志管道，stdout 只传截图结果。
    sys.stdout = sys.stderr


def _log_timing(stage, started):
    print(f"capture.timing.{stage}_ms={(time.perf_counter() - started) * 1000:.1f}",
          file=sys.stderr, flush=True)


def _set_process_dpi_awareness():
    """Declaring DPI awareness must happen before any Win32 window/DC call.

    ok-script's main process calls SetProcessDpiAwareness(2) inside OK.__init__.
    This script is a standalone process and never builds an OK instance, so without
    the same call the process stays DPI-unaware: GetClientRect/GetWindowRect return
    virtualized logical coordinates while BitBlt reads the physical pixel buffer.
    The mismatch makes the capture stop at the top-left (96/DPI) fraction of the
    frame, e.g. only 1536x864 of a 1920x1080 window at 125% scaling.
    """
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(2)  # PER_MONITOR_DPI_AWARE
        return
    except Exception:
        pass
    try:
        ctypes.windll.user32.SetProcessDPIAware()  # fallback for older Windows
    except Exception:
        pass


# Must run before win32gui / cv2 grab any window metrics.
_set_process_dpi_awareness()

import cv2
import win32api
import win32con
import win32gui
from ok.util.window import find_hwnd
from ok.device.capture_methods.bitblt_utils import (
    BitBltCtxDummy,
    capture_by_bitblt,
    capture_desktop_by_bitblt,
    clean_up_bitblt,
    clean_up_desktop_bitblt,
)

_ctx = BitBltCtxDummy()
_desktop_ctx = BitBltCtxDummy()
_REUSE_WGC = False
_wgc_session = None
_log_timing('imports', _SCRIPT_STARTED)


def _require_resolved_title(title_resolved):
    if title_resolved is False:
        raise ValueError('WINDOW_TITLE_UNRESOLVED')


def _require_resolved_config(config):
    if config.get('error_code') == 'CONFIG_RESOLUTION_FAILED':
        from probe_window_config import ConfigResolutionError
        raise ConfigResolutionError(config.get('error') or 'CONFIG_RESOLUTION_FAILED')


def _complete_window_config(config, project_dir):
    """Revalidate automatic targets on every request, including interpreter retries."""
    config = dict(config)
    _require_resolved_title(config.get('title_resolved'))
    if project_dir:
        from probe_window_config import probe_project_config
        probed = probe_project_config(project_dir)
        _require_resolved_config(probed)
        _require_resolved_title(probed.get('title_resolved'))
        config['config_path'] = probed.get('config_path')
        if probed.get('ok'):
            # Without a source marker an older title-only automatic request is
            # indistinguishable from manual input. Never guess after its project
            # target has been removed; both current hosts mark manual requests.
            has_project_target = bool(probed.get('exe') or probed.get('hwnd_class')) or (
                isinstance(probed.get('title'), str)
                and (bool(probed['title']) or probed.get('title_is_regex') is True))
            if config.get('target_source') != 'manual':
                if not has_project_target:
                    raise ValueError('WINDOW_TITLE_UNRESOLVED')
                for key in ('exe', 'hwnd_class', 'top_hwnd_class', 'title', 'title_is_regex',
                            'title_regex_flags', 'title_resolved'):
                    config[key] = probed.get(key)
        elif config.get('target_source') != 'manual':
            raise ValueError('WINDOW_TITLE_UNRESOLVED')
    _require_resolved_title(config.get('title_resolved'))
    return config


def _build_title_matcher(title, title_is_regex=None, *, has_exe_or_class=False, title_regex_flags=None,
                         title_resolved=None):
    """对齐 ok.util.window.find_hwnd 的 title 参数契约（str 精确相等，Pattern 正则搜索）。"""
    _require_resolved_title(title_resolved)
    if title is None or (title == '' and title_is_regex is not True):
        return None
    if isinstance(title, re.Pattern):
        return title
    if title_is_regex is True or (title_is_regex is None and not has_exe_or_class):
        return re.compile(str(title), int(title_regex_flags or 0))
    return str(title)


def _apply_blur_areas(frame, blur_area):
    """应用 blur_area(width, height) 返回的像素 Box；兼容本插件的归一化矩形列表。"""
    if frame is None or not blur_area or len(getattr(frame, 'shape', ())) < 2:
        return frame
    height, width = int(frame.shape[0]), int(frame.shape[1])
    if height <= 0 or width <= 0:
        return frame
    out = frame.copy() if hasattr(frame, 'copy') else frame
    areas = blur_area(width, height) if callable(blur_area) else blur_area
    if areas is None:
        return out
    if (all(hasattr(areas, key) for key in ('x', 'y', 'width', 'height'))
            or (isinstance(areas, (list, tuple)) and len(areas) == 4
                and all(isinstance(v, (int, float)) for v in areas))):
        areas = [areas]
    if not isinstance(areas, (list, tuple)):
        raise TypeError('blur_area must return a Box or a list of Boxes')
    for rect in areas:
        if all(hasattr(rect, key) for key in ('x', 'y', 'width', 'height')):
            x1 = max(0, min(width, int(rect.x)))
            y1 = max(0, min(height, int(rect.y)))
            x2 = max(0, min(width, int(rect.x + rect.width)))
            y2 = max(0, min(height, int(rect.y + rect.height)))
        elif isinstance(rect, (list, tuple)) and len(rect) == 4:
            x1 = max(0, min(width, int(round(float(rect[0]) * width))))
            y1 = max(0, min(height, int(round(float(rect[1]) * height))))
            x2 = max(0, min(width, int(round(float(rect[2]) * width))))
            y2 = max(0, min(height, int(round(float(rect[3]) * height))))
        else:
            raise TypeError('blur_area contains an invalid Box')
        if x2 > x1 and y2 > y1:
            out[y1:y2, x1:x2] = 0
    return out


def _get_scaling_ratios(hwnd):
    """Return (monitor_scaling, window_scaling), same units ok-script uses.

    Mirrors ok.util.window.get_window_bounds (monitor DPI / 96) and
    bitblt_utils.composite_hwnds (GetDpiForWindow / 96).
    """
    monitor_scaling = 1.0
    try:
        # Use ctypes, not win32api: pywin32 returns a handle object that
        # GetDpiForMonitor cannot marshal.
        monitor = ctypes.windll.user32.MonitorFromWindow(hwnd, 2)  # MONITOR_DEFAULTTONEAREST
        dpi_x = ctypes.c_uint()
        dpi_y = ctypes.c_uint()
        ctypes.windll.shcore.GetDpiForMonitor(monitor, 0, ctypes.byref(dpi_x), ctypes.byref(dpi_y))
        if dpi_x.value:
            monitor_scaling = dpi_x.value / 96.0
    except Exception as e:
        print(f"monitor dpi lookup failed: {e}", file=sys.stderr)

    window_scaling = monitor_scaling
    try:
        dpi = ctypes.windll.user32.GetDpiForWindow(hwnd)
        if dpi:
            window_scaling = dpi / 96.0
    except Exception as e:
        print(f"GetDpiForWindow failed: {e}", file=sys.stderr)

    return monitor_scaling, window_scaling


_CONFIG_PATH_UNSET = object()


class _ProjectSourcesChanged(RuntimeError):
    """The worker must restart before publishing a frame from changed source."""


def _assert_sources_unchanged(sources):
    if any(_source_signature(filename) != signature for filename, signature in sources.items()):
        raise _ProjectSourcesChanged('Screenshot project sources changed; screenshot was not saved')


def _project_source_path(filename, project_dir):
    if not filename:
        return None
    root = os.path.normcase(os.path.abspath(project_dir))
    filename = os.path.normcase(os.path.abspath(filename))
    environments = tuple(os.path.join(root, name) + os.sep for name in ('.venv', 'venv'))
    try:
        if not filename.startswith(environments) and os.path.commonpath((root, filename)) == root:
            return filename
    except ValueError:
        pass
    return None


class _RecordedSourceLoader(importlib.machinery.SourceFileLoader):
    def __init__(self, fullname, filename, sources):
        super().__init__(fullname, filename)
        self.sources = sources

    def get_code(self, fullname):
        # Compile the bytes actually read. Reusing a timestamp-based .pyc could
        # execute older same-sized source after an edit within the same second.
        filename = os.path.normcase(os.path.abspath(self.path))
        signature = _source_signature(filename)
        if filename in self.sources and self.sources[filename] != signature:
            raise _ProjectSourcesChanged('Screenshot project sources changed during import')
        source = self.get_data(self.path)
        if _source_signature(filename) != signature:
            raise _ProjectSourcesChanged('Screenshot project sources changed during import')
        self.sources[filename] = signature
        return self.source_to_code(source, self.path)


@contextmanager
def _record_project_imports(project_dir, sources):
    class Finder:
        @staticmethod
        def find_spec(fullname, path=None, target=None):
            spec = importlib.machinery.PathFinder.find_spec(fullname, path, target)
            if (spec is not None and isinstance(spec.loader, importlib.machinery.SourceFileLoader)
                    and _project_source_path(spec.origin, project_dir)):
                spec.loader = _RecordedSourceLoader(fullname, spec.origin, sources)
                return spec
            return None

    finder = Finder()
    # Respect custom importers which already precede Python's filesystem finder.
    index = next((i for i, item in enumerate(sys.meta_path)
                  if item is importlib.machinery.PathFinder), len(sys.meta_path))
    sys.meta_path.insert(index, finder)
    try:
        yield
    finally:
        if finder in sys.meta_path:
            sys.meta_path.remove(finder)


def load_screenshot_processor(project_dir, config_path=_CONFIG_PATH_UNSET, source_signatures=None):
    """从项目的 config.py 动态加载 blur_area 与 screenshot_processor。

    复用 probe_window_config 的路径解析逻辑定位 config.py，
    先解析 main.py 的 import，再 fallback 到 src/config.py 或 config.py；
    处理顺序对齐 ok.ui.qt.tasks.TemplateTab.save_template_screenshot。

    返回 callable 或 None；配置导入失败时中止截图，避免跳过隐私处理后保存原图。
    """
    module_name = 'project_config'
    try:
        from probe_window_config import _config_path_to_module, _resolve_config_path
        if config_path is _CONFIG_PATH_UNSET:
            config_path = _resolve_config_path(project_dir)
        module_name = _config_path_to_module(project_dir, config_path) or module_name
    except ImportError:
        # fallback: 直接尝试常见路径
        for candidate in (
            os.path.join(project_dir, 'src', 'config.py'),
            os.path.join(project_dir, 'config.py'),
        ):
            if os.path.isfile(candidate):
                config_path = candidate
                break
        else:
            return None

    if not config_path:
        return None
    if not os.path.isfile(config_path):
        from probe_window_config import ConfigResolutionError
        raise ConfigResolutionError(f'Selected screenshot configuration no longer exists: {config_path}')

    sources = source_signatures if source_signatures is not None else {}
    with _record_project_imports(project_dir, sources):
        return _load_selected_processor(project_dir, config_path, module_name, sources)


def _load_selected_processor(project_dir, config_path, module_name, sources):
    try:
        if project_dir not in sys.path:
            sys.path.insert(0, project_dir)
        previous = sys.modules.get(module_name)
        parent_name, _, child_name = module_name.rpartition('.')
        parent = None
        if parent_name:
            # A real import initializes parent packages first; config may rely on
            # their side effects even without making a relative import itself.
            parent = importlib.import_module(parent_name)
            parent_dir = os.path.dirname(config_path)
            if os.path.basename(config_path) == '__init__.py':
                parent_dir = os.path.dirname(parent_dir)
            expected = os.path.normcase(os.path.realpath(parent_dir))
            if not any(os.path.normcase(os.path.realpath(directory)) == expected
                       for directory in getattr(parent, '__path__', ())):
                raise ImportError(f'Selected configuration parent package resolves to another directory: {parent_name}')

        initialized = sys.modules.get(module_name)
        if initialized is not None and initialized is not previous:
            # Parent __init__ may have imported/re-exported this exact child.
            # Reuse that fresh import instead of executing its side effects twice.
            actual = getattr(initialized, '__file__', None)
            if not actual or os.path.normcase(os.path.realpath(actual)) != os.path.normcase(os.path.realpath(config_path)):
                raise ImportError(f'Selected configuration module resolves to another file: {module_name}')
            mod = initialized
        else:
            loader = _RecordedSourceLoader(module_name, config_path, sources)
            spec = importlib.util.spec_from_file_location(module_name, config_path, loader=loader)
            mod = importlib.util.module_from_spec(spec)
            sys.modules[module_name] = mod
            try:
                spec.loader.exec_module(mod)
            except BaseException:
                if previous is None:
                    sys.modules.pop(module_name, None)
                else:
                    sys.modules[module_name] = previous
                raise
            if parent is not None:
                setattr(parent, child_name, mod)
        cfg_dict = getattr(mod, 'config', {})
        if not isinstance(cfg_dict, dict):
            return None
        processor = cfg_dict.get('screenshot_processor')
        if not callable(processor):
            processor = None
        processor_name = getattr(processor, '__name__', type(processor).__name__)
        blur_area = cfg_dict.get('blur_area')
        if processor is not None and not blur_area:
            print(f"Loaded screenshot_processor: {processor_name}")
            return processor
        if blur_area:
            def _combined_processor(frame):
                out = _apply_blur_areas(frame, blur_area)
                if processor is not None:
                    out = processor(out.copy() if hasattr(out, 'copy') else out)
                return out

            print("Loaded blur_area" + (f" + {processor_name}" if processor else ""))
            return _combined_processor
    except Exception as e:
        if isinstance(e, _ProjectSourcesChanged) or getattr(e, 'error_code', None) == 'CONFIG_RESOLUTION_FAILED':
            raise
        raise RuntimeError(f"Failed to load screenshot processing configuration: {e}") from e
    return None


class _StubHwndWindow:
    """Minimal stand-in for ok.device.capture_methods.hwnd_window.HwndWindow.

    WindowsGraphicsCaptureMethod only reads a handful of attributes; this process
    has no device manager or App instance to build a real one from.
    """

    def __init__(self, hwnd, width, height):
        self.hwnd = hwnd
        self.width = width
        self.height = height
        self.exists = True
        self.app_exit_event = threading.Event()
        self.capture_target_signature = (hwnd, width, height)
        self.hwnds = []  # empty: skips composite_hwnds entirely
        self.contexts = {}
        self.x = 0
        self.y = 0
        self.window_width = width
        self.window_height = height
        self.real_width = 0
        self.real_height = 0
        self.real_x_offset = 0
        self.real_y_offset = 0
        self.scaling = 1.0

    def __str__(self):
        return f"StubHwndWindow(hwnd={self.hwnd}, {self.width}x{self.height})"


def _capture_wgc(hwnd, width, height, attempts=4, timeout=1.5):
    """Capture one frame with Windows Graphics Capture. Returns None on failure.

    WGC reports the window content size through item.Size, which includes the
    window border and title bar. WindowsGraphicsCaptureMethod.crop_image trims the
    frame down to hwnd_window.width/height, so the stub target is kept at the client
    size to trim the border off and stay consistent with what BitBlt returns.
    If the content is smaller than the client area the target falls back to the
    content size, because crop_image would then slice with negative indices.
    """
    try:
        from ok.util.window import windows_graphics_available
        if not windows_graphics_available():
            print("WGC unavailable on this system", file=sys.stderr)
            return None
        from ok.device.capture_methods.windows_graphics import WindowsGraphicsCaptureMethod
    except Exception as e:
        print(f"WGC unavailable: {e}", file=sys.stderr)
        return None

    global _wgc_session
    key = hwnd, width, height
    if _wgc_session is not None and _wgc_session[0] != key:
        _close_wgc_session()
    if _REUSE_WGC and _wgc_session is not None:
        _, stub, method = _wgc_session
    else:
        stub = _StubHwndWindow(hwnd, width, height)
        method = None
    frame = None
    # get_frame() 本身会等待首帧；不能把框架的 4 秒等待重复四次。
    # 使用框架已有的退出事件取消请求，不在另一个线程关闭仍在读帧的 D3D 对象。
    deadline = time.monotonic() + timeout
    cancel = threading.Timer(timeout, stub.app_exit_event.set)
    cancel.daemon = True
    cancel.start()
    try:
        if method is None:
            method = WindowsGraphicsCaptureMethod(stub)
        if not method.connected():
            return None
        for attempt in range(attempts):
            if stub.app_exit_event.is_set() or time.monotonic() >= deadline:
                break
            content = getattr(method, 'last_size', None)
            if content is not None:
                cw, ch = int(content.Width), int(content.Height)
                if cw >= width and ch >= height:
                    stub.width, stub.height = width, height  # trim border/title bar
                else:
                    stub.width, stub.height = cw, ch  # content smaller: do not trim
            frame = method.get_frame()
            if frame is not None:
                if _REUSE_WGC:
                    _wgc_session = key, stub, method
                return frame
            if attempt + 1 < attempts:
                stub.app_exit_event.wait(min(0.05, max(0, deadline - time.monotonic())))
    except Exception as e:
        print(f"WGC capture failed: {e}", file=sys.stderr)
    finally:
        cancel.cancel()
        if not (_REUSE_WGC and frame is not None and not stub.app_exit_event.is_set()):
            stub.app_exit_event.set()
            if method is not None:
                if _wgc_session is not None and _wgc_session[2] is method:
                    _wgc_session = None
                try:
                    method.close()
                except Exception:
                    pass
    return frame if frame is not None else None


def _close_wgc_session():
    global _wgc_session
    if _wgc_session is not None:
        _, stub, method = _wgc_session
        _wgc_session = None
        stub.app_exit_event.set()
        try:
            method.close()
        except Exception:
            pass


def _capture_bitblt(hwnd, w, h, ox, oy):
    """Capture one frame with BitBlt + PrintWindow. Returns None on failure."""
    global _ctx

    # DPI virtualization compensation. This process is per-monitor aware, so w/h/ox/oy
    # are physical pixels. If the game window itself is DPI-unaware, its DC is a
    # logical buffer: capture at the logical size and scale back up, otherwise BitBlt
    # reads past the buffer and the right/bottom edges come back blank or stretched.
    m_scaling, w_scaling = _get_scaling_ratios(hwnd)
    ratio = 1.0
    if 0 < w_scaling < m_scaling:
        ratio = m_scaling / w_scaling

    cap_w = max(1, int(round(w / ratio)))
    cap_h = max(1, int(round(h / ratio)))
    cap_ox = int(round(ox / ratio))
    cap_oy = int(round(oy / ratio))

    print(f"bitblt client={w}x{h} offset={ox},{oy} monitor_scaling={m_scaling:.2f} "
          f"window_scaling={w_scaling:.2f} ratio={ratio:.2f} capture={cap_w}x{cap_h}")

    try:
        frame = capture_by_bitblt(_ctx, hwnd, cap_w, cap_h, cap_ox, cap_oy, True)
    finally:
        clean_up_bitblt(_ctx)
    if frame is None:
        return None
    if ratio != 1.0:
        frame = cv2.resize(frame, (w, h), interpolation=cv2.INTER_LINEAR)
    return frame


def _activate_window(hwnd):
    """Bring the window to the foreground and verify it actually got there.

    Mirrors ok-end-field's active_and_send_mouse_delta(only_activate=True)
    (src/interaction/Mouse.py): restore/show the window, then SetForegroundWindow,
    and if Windows refuses it, nudge Alt to lift the foreground-lock restriction.
    Note the Alt key must always be released again, otherwise every later
    keypress in the system turns into an Alt combo.
    """
    try:
        if not win32gui.IsWindow(hwnd):
            print("activate: invalid hwnd", file=sys.stderr)
            return False
        if win32gui.GetForegroundWindow() == hwnd:
            return True

        if win32gui.IsIconic(hwnd):
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
            time.sleep(0.15)
        if not win32gui.IsWindowVisible(hwnd):
            win32gui.ShowWindow(hwnd, win32con.SW_SHOW)
            time.sleep(0.15)
        win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
        time.sleep(0.05)

        try:
            win32gui.SetForegroundWindow(hwnd)
        except win32gui.error:
            win32api.keybd_event(win32con.VK_MENU, 0, 0, 0)
            try:
                time.sleep(0.01)
                win32gui.SetForegroundWindow(hwnd)
            finally:
                win32api.keybd_event(win32con.VK_MENU, 0, win32con.KEYEVENTF_KEYUP, 0)

        time.sleep(0.15)
        return win32gui.GetForegroundWindow() == hwnd
    except Exception as e:
        print(f"activate failed: {e}", file=sys.stderr)
        return False


def _capture_foreground(hwnd, width, height):
    """Capture the screen pixels at the window's client area.

    For windows that refuse background capture: PrintWindow and WGC come back
    blank or stale on launcher/login screens, while the desktop DC always shows
    what is really on screen. Requires the window in front and unobscured, which
    is why this is opt-in (--method foreground) and never used by auto -- it
    steals focus.
    """
    global _desktop_ctx

    if not _activate_window(hwnd):
        print("foreground capture: window did not reach the foreground", file=sys.stderr)
        return None

    time.sleep(0.25)  # let the compositor settle after activation
    cx, cy = win32gui.ClientToScreen(hwnd, (0, 0))
    print(f"foreground capture at screen ({cx},{cy}) size {width}x{height}")

    # Pin the window above everything else so always-on-top overlays (GeForce
    # Experience, Steam, Discord) cannot land in the shot. Restored afterwards,
    # unless the window was already topmost before we touched it.
    was_topmost = False
    try:
        ex_style = win32gui.GetWindowLong(hwnd, win32con.GWL_EXSTYLE)
        was_topmost = bool(ex_style & win32con.WS_EX_TOPMOST)
        win32gui.SetWindowPos(hwnd, win32con.HWND_TOPMOST, 0, 0, 0, 0,
                              win32con.SWP_NOMOVE | win32con.SWP_NOSIZE)
        time.sleep(0.1)
    except Exception as e:
        print(f"could not pin window on top: {e}", file=sys.stderr)

    try:
        return capture_desktop_by_bitblt(_desktop_ctx, width, height, cx, cy)
    finally:
        if not was_topmost:
            try:
                win32gui.SetWindowPos(hwnd, win32con.HWND_NOTOPMOST, 0, 0, 0, 0,
                                      win32con.SWP_NOMOVE | win32con.SWP_NOSIZE)
            except Exception:
                pass
        clean_up_desktop_bitblt(_desktop_ctx)


def capture(
    output_path,
    exe_names=None,
    hwnd_class=None,
    processor=None,
    method='auto',
    title=None,
    top_hwnd_class=None,
    title_is_regex=None,
    title_regex_flags=None,
    title_resolved=None,
    validate_sources=None,
):
    """Find game window and capture a single frame.

    Uses ok-script's find_hwnd for window discovery, then WGC (preferred,
    falls back to BitBlt when method='auto').

    Returns the output path on success, raises on failure.
    """
    started = time.perf_counter()
    title_matcher = _build_title_matcher(
        title,
        title_is_regex,
        has_exe_or_class=bool(exe_names or hwnd_class),
        title_regex_flags=title_regex_flags,
        title_resolved=title_resolved,
    )
    find_kwargs = {'class_name': hwnd_class}
    if top_hwnd_class is not None:
        find_kwargs['top_hwnd_class'] = top_hwnd_class
    # find_hwnd 在 exe_names/title 都为 None 时提前返回；明确的 class-only 目标需要空列表。
    exe_filter = exe_names or ([] if hwnd_class and title_matcher is None else None)
    result = find_hwnd(title_matcher, exe_filter, 0, 0, **find_kwargs)
    _log_timing('find_window', started)
    found_title, hwnd = result[0], result[1]
    if not hwnd:
        raise RuntimeError("No matching window found")

    print(f"Found: {found_title!r} (hwnd={hwnd})")

    # Client area size (excludes title bar / borders)
    cl, ct, cr, cb = win32gui.GetClientRect(hwnd)
    w, h = cr - cl, cb - ct
    if w <= 0 or h <= 0:
        raise RuntimeError(f"Invalid client size: {w}x{h}")

    # Offset from window origin to client area origin (skips title bar)
    wx, wy = win32gui.ClientToScreen(hwnd, (0, 0))
    wleft, wtop, _, _ = win32gui.GetWindowRect(hwnd)
    ox, oy = wx - wleft, wy - wtop

    frame = None
    if method not in ('auto', 'wgc'):
        _close_wgc_session()
    if method == 'foreground':
        started = time.perf_counter()
        frame = _capture_foreground(hwnd, w, h)
        _log_timing('foreground', started)
        if frame is not None:
            print(f"captured via foreground: {frame.shape[1]}x{frame.shape[0]}")
    else:
        if method in ('auto', 'wgc'):
            started = time.perf_counter()
            frame = _capture_wgc(hwnd, w, h, timeout=1.5 if method == 'auto' else 3.0)
            _log_timing('wgc', started)
            if frame is not None:
                print(f"captured via WGC: {frame.shape[1]}x{frame.shape[0]}")
        if frame is None and method in ('auto', 'bitblt'):
            started = time.perf_counter()
            frame = _capture_bitblt(hwnd, w, h, ox, oy)
            _log_timing('bitblt', started)
            if frame is not None:
                print(f"captured via BitBlt: {frame.shape[1]}x{frame.shape[0]}")
    if frame is None:
        raise RuntimeError(f"no capture method produced a frame (method={method})")

    # BitBlt and the desktop DC hand back BGRA; ok-script's get_frame drops the
    # alpha channel too, so trim it to keep output identical across methods.
    if len(frame.shape) == 3 and frame.shape[2] == 4:
        frame = frame[:, :, :3]

    # 应用项目配置的 blur_area / screenshot_processor（如遮挡 UID）
    if processor:
        started = time.perf_counter()
        try:
            frame = processor(frame.copy())
        except _ProjectSourcesChanged:
            raise
        except Exception as e:
            raise RuntimeError(f"Screenshot processing failed; screenshot was not saved: {e}") from e
        finally:
            _log_timing('processor', started)

    os.makedirs(os.path.dirname(os.path.abspath(output_path)), exist_ok=True)
    started = time.perf_counter()
    if validate_sources is None:
        if not cv2.imwrite(output_path, frame):
            raise RuntimeError("Screenshot file could not be written")
    else:
        # A failed or retried request must not replace an existing screenshot.
        validate_sources()
        suffix = os.path.splitext(output_path)[1] or '.png'
        descriptor, temporary = tempfile.mkstemp(prefix='.ok-capture-', suffix=suffix,
                                                 dir=os.path.dirname(os.path.abspath(output_path)))
        os.close(descriptor)
        try:
            if not cv2.imwrite(temporary, frame):
                raise RuntimeError("Screenshot file could not be written")
            validate_sources()
            os.replace(temporary, output_path)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
    _log_timing('save', started)
    return output_path


def main():
    import argparse

    parser = argparse.ArgumentParser(description="Capture game window screenshot")
    parser.add_argument("output_path", help="Output image path")
    parser.add_argument("--exe-names", nargs="+", default=None, help="Executable names to match")
    parser.add_argument("--hwnd-class", default=None, help="Window class name")
    parser.add_argument("--top-hwnd-class", default=None, help="Top-level window class name")
    parser.add_argument("--config-json", default=None, help="JSON config string (legacy)")
    parser.add_argument("--config-file", default=None, help="Path to JSON config file")
    parser.add_argument("--project-dir", default=None, help="Project root dir (loads screenshot_processor from src/config.py)")
    parser.add_argument("--method", default="auto", choices=("auto", "wgc", "bitblt", "foreground"),
                        help="auto=WGC then BitBlt; foreground=activate the window and read the screen")
    parser.add_argument("title_regex", nargs="?", default=None, help=argparse.SUPPRESS)

    args = parser.parse_args()

    exe_names = args.exe_names
    hwnd_class = args.hwnd_class
    top_hwnd_class = args.top_hwnd_class
    title = args.title_regex
    title_is_regex = True if args.title_regex is not None else None
    title_regex_flags = 0 if args.title_regex is not None else None
    title_resolved = True if args.title_regex is not None else None
    cfg = {}

    if args.config_file:
        try:
            with open(args.config_file, "r", encoding="utf-8") as f:
                cfg = json.load(f)
            exe_names = exe_names or cfg.get("exe")
            hwnd_class = hwnd_class or cfg.get("hwnd_class")
            top_hwnd_class = top_hwnd_class or cfg.get("top_hwnd_class")
            # A manual title cannot override an explicitly failed config probe.
            if title_resolved is None or cfg.get("title_resolved") is False:
                title_resolved = cfg.get("title_resolved")
            if title is None and isinstance(cfg.get("title"), str):
                title = cfg.get("title")
                title_is_regex = cfg.get("title_is_regex")
                title_regex_flags = cfg.get("title_regex_flags")
        except Exception as exc:
            print(f"Invalid config file: {exc}", file=sys.stderr)
    elif args.config_json:
        try:
            cfg = json.loads(args.config_json)
            exe_names = exe_names or cfg.get("exe")
            hwnd_class = hwnd_class or cfg.get("hwnd_class")
            top_hwnd_class = top_hwnd_class or cfg.get("top_hwnd_class")
            if title_resolved is None or cfg.get("title_resolved") is False:
                title_resolved = cfg.get("title_resolved")
            if title is None and isinstance(cfg.get("title"), str):
                title = cfg.get("title")
                title_is_regex = cfg.get("title_is_regex")
                title_regex_flags = cfg.get("title_regex_flags")
        except json.JSONDecodeError as exc:
            print(f"Invalid config JSON: {exc}", file=sys.stderr)

    print(f"Searching: exe={exe_names}, title={title!r}, class={hwnd_class}, top_class={top_hwnd_class}, method={args.method}")

    try:
        config, processor, sources = _prepare_capture({
            'exe': exe_names, 'hwnd_class': hwnd_class,
            'title': title, 'title_is_regex': title_is_regex, 'title_regex_flags': title_regex_flags,
            'title_resolved': title_resolved, 'top_hwnd_class': top_hwnd_class,
            'target_source': ('manual' if args.title_regex is not None or args.exe_names or args.hwnd_class
                              else cfg.get('target_source')),
        }, args.project_dir)
        _capture_prepared(args.output_path, config, processor, args.method, args.project_dir, sources)
    except Exception as exc:
        print(f"Capture failed: {exc}", file=sys.stderr)
        sys.exit(1)
    finally:
        _log_timing('total', _SCRIPT_STARTED)

    print(f"Saved: {args.output_path}")


def _project_sources(project_dir, config_path=_CONFIG_PATH_UNSET):
    """Snapshot source before use; callers retain these signatures after saving."""
    if config_path is _CONFIG_PATH_UNSET:
        from probe_window_config import _resolve_config_path
        config_path = _resolve_config_path(project_dir)
    paths = {config_path}
    root = os.path.normcase(os.path.abspath(project_dir))
    paths.update(os.path.join(root, name) for name in ('main.py', 'run.py', 'run_task.py'))
    if config_path:
        parent = os.path.dirname(os.path.abspath(config_path))
        while _project_source_path(parent, root) and os.path.normcase(parent) != root:
            paths.add(os.path.join(parent, '__init__.py'))
            parent = os.path.dirname(parent)
    for loaded in list(sys.modules.values()):
        filename = _project_source_path(getattr(loaded, '__file__', None), project_dir)
        if filename:
            paths.add(filename)
    return {os.path.normcase(os.path.abspath(filename)): _source_signature(filename)
            for filename in paths if filename}


def _source_signature(filename):
    try:
        stat = os.stat(filename)
        return stat.st_mtime_ns, stat.st_size
    except OSError:
        return None


def _prepare_capture(config, project_dir, sources=None):
    """Resolve, import and record all fallible configuration work before saving."""
    sources = sources if sources is not None else {}
    if project_dir:
        for filename, signature in _project_sources(project_dir).items():
            sources.setdefault(filename, signature)
    config = _complete_window_config(config, project_dir)
    _assert_sources_unchanged(sources)
    processor = None
    if project_dir:
        processor = load_screenshot_processor(project_dir, config.get('config_path'), sources)
        for filename, signature in _project_sources(project_dir, config.get('config_path')).items():
            sources.setdefault(filename, signature)
        _assert_sources_unchanged(sources)
    return config, processor, sources


def _validate_capture_sources(project_dir, config_path, sources):
    from probe_window_config import _resolve_config_path
    _assert_sources_unchanged(sources)
    try:
        current_path = _resolve_config_path(project_dir)
    except Exception as exc:
        if getattr(exc, 'error_code', None) == 'CONFIG_RESOLUTION_FAILED':
            raise _ProjectSourcesChanged(
                'Screenshot configuration selection changed; screenshot was not saved') from exc
        raise
    # A missing configuration can appear, or a higher-priority fallback can
    # replace the selected file, without editing any previously loaded source.
    expected = os.path.normcase(os.path.abspath(config_path)) if config_path else None
    current = os.path.normcase(os.path.abspath(current_path)) if current_path else None
    if current != expected:
        raise _ProjectSourcesChanged(
            'Screenshot configuration selection changed; screenshot was not saved')
    _assert_sources_unchanged(sources)


def _capture_prepared(output_path, config, processor, method, project_dir, sources):
    # Processors can import privacy helpers lazily on their first frame. Record
    # those reads too, before validating and publishing the temporary image.
    with _record_project_imports(project_dir, sources) if project_dir else nullcontext():
        return capture(
            output_path, config.get('exe'), config.get('hwnd_class'),
            processor=processor, method=method, title=config.get('title'),
            top_hwnd_class=config.get('top_hwnd_class'),
            title_is_regex=config.get('title_is_regex'),
            title_regex_flags=config.get('title_regex_flags'),
            title_resolved=config.get('title_resolved'),
            validate_sources=(lambda: _validate_capture_sources(
                project_dir, config.get('config_path'), sources)) if project_dir else None,
        )


def warm_capture_session(project_dir, method='auto', load_project=True, source_signatures=None):
    """提前导入项目及初始化后台 WGC，丢弃首帧；不写文件、不激活窗口。"""
    from probe_window_config import probe_project_config
    config = probe_project_config(project_dir)
    _require_resolved_config(config)
    _require_resolved_title(config.get('title_resolved'))
    if load_project:
        load_screenshot_processor(project_dir, config.get('config_path'), source_signatures)
    if method not in ('auto', 'wgc'):
        return False
    # 即使游戏尚未打开，也先完成 WGC 依赖导入。
    try:
        from ok.util.window import windows_graphics_available
        if not windows_graphics_available():
            return False
        importlib.import_module('ok.device.capture_methods.windows_graphics')
    except Exception as exc:
        print(f"WGC warmup unavailable: {exc}", file=sys.stderr)
        return False
    # 没有明确目标时，不在后台猜测窗口或弹输入框。
    if not config.get('ok') or not (config.get('exe') or config.get('hwnd_class') or config.get('title')
                                     or (config.get('title') == '' and config.get('title_is_regex') is True)):
        return False
    title_matcher = _build_title_matcher(
        config.get('title'),
        config.get('title_is_regex'),
        has_exe_or_class=bool(config.get('exe') or config.get('hwnd_class')),
        title_regex_flags=config.get('title_regex_flags'),
        title_resolved=config.get('title_resolved'),
    )
    find_kwargs = {'class_name': config.get('hwnd_class')}
    if config.get('top_hwnd_class') is not None:
        find_kwargs['top_hwnd_class'] = config.get('top_hwnd_class')
    exe_filter = config.get('exe') or ([] if config.get('hwnd_class') and title_matcher is None else None)
    result = find_hwnd(title_matcher, exe_filter, 0, 0, **find_kwargs)
    hwnd = result[1]
    if not hwnd or win32gui.IsIconic(hwnd):
        return False
    left, top, right, bottom = win32gui.GetClientRect(hwnd)
    width, height = right - left, bottom - top
    if width <= 0 or height <= 0:
        return False
    return _capture_wgc(hwnd, width, height, timeout=1.5) is not None


def serve():
    """串行处理截图请求，复用导入和 WGC 会话；每张图读取新帧和当前配置。"""
    global _REUSE_WGC
    _REUSE_WGC = True
    sources = {}
    project_warmed = False
    for line in sys.stdin:
        request = json.loads(line)
        response = {'capture_response': request['id'], 'ok': False}
        if any(_source_signature(filename) != signature for filename, signature in sources.items()):
            _close_wgc_session()
            response['restart'] = True
            print(json.dumps(response), file=_PROTOCOL_STDOUT, flush=True)
            return
        started = time.perf_counter()
        try:
            project_dir = request.get('project_dir')
            if request.get('op') == 'probe':
                from probe_window_config import probe_project_config
                response['config'] = probe_project_config(project_dir)
            elif request.get('op') == 'warmup':
                for filename, signature in _project_sources(project_dir).items():
                    sources.setdefault(filename, signature)
                response['frame_ready'] = warm_capture_session(
                    project_dir, request.get('method', 'auto'), load_project=not project_warmed,
                    source_signatures=sources)
                _assert_sources_unchanged(sources)
                project_warmed = True
            else:
                config, processor, sources = _prepare_capture(
                    request.get('window_config') or {}, project_dir, sources)
                _log_timing('load_project_config', started)
                _capture_prepared(request['output_path'], config, processor,
                                  request.get('method', 'auto'), project_dir, sources)
                if project_dir:
                    project_warmed = True
            response['ok'] = True
        except Exception as exc:
            response['error'] = str(exc)
            if getattr(exc, 'error_code', None):
                response['error_code'] = exc.error_code
            if isinstance(exc, _ProjectSourcesChanged):
                response['restart'] = True
        finally:
            _log_timing('request', started)
        print(json.dumps(response), file=_PROTOCOL_STDOUT, flush=True)
        if response.get('restart'):
            _close_wgc_session()
            return
    _close_wgc_session()


if __name__ == "__main__":
    if '--serve' in sys.argv:
        serve()
    else:
        main()
