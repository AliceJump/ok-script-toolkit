# -*- coding: utf-8 -*-
"""连接游戏窗口：按项目 windows 配置搜索窗口，并写入 <config_folder>/devices.json 的
selected_exe / selected_hwnd / pc_full_path（DeviceManager 启动时原生优先选中该窗口，
见 hwnd_window.py 的 find_hwnd(selected_hwnd=...)；窗口失效时自动回退普通搜索）。

这样工具箱建立一次连接后，后续所有任务进程（以及项目 GUI）无需重新探测即复用
同一窗口连接。

游戏未运行时自动启动：复用框架 ok.util.process.execute 拉起 devices.json
pc_full_path 记录的游戏（与 StartController.start_device 同源），然后轮询等待
窗口出现再连接。pc_full_path 在每次连接成功后回写，因此首次成功后即可始终自动启动。

拉起时与框架一致读取 config['windows']['launch_arguments']，字符串原样传给
execute()，无参回调只在实际启动前求值。仅新字段缺省时兼容旧 windows.args。
窗口探测仍使用 AST；动态启动参数在需要拉起游戏时才导入所选配置模块。

用法:
    python connect_game.py <project_dir>               # 连接（未运行则自动启动）
    python connect_game.py <project_dir> --disconnect --devices-folder <connected_folder>
    python connect_game.py <project_dir> --disconnect --legacy-devices  # 已识别的旧宿主记录

输出(最后一行 JSON):
    {"ok": true, "hwnd": N, "pid": N, "title": "...", "exe": "...", "windows": N, "started": bool, "devices_folder": "..."}
    {"ok": true, "disconnected": true}
    {"ok": false, "error": "..."}
"""
import errno
import json
import os
import re
import sys
import time
import tokenize

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

# DeviceManager 里 Config("devices", ...) 的默认键，保持文件结构一致
DEVICES_DEFAULTS = {
    "preferred": "",
    "pc_full_path": "",
    "capture": "windows",
    "selected_exe": "",
    "selected_hwnd": 0,
    "interaction": "",
}

# 自动启动后等待游戏窗口的上限（秒）；受扩展侧 exec 超时约束
WAIT_WINDOW_MAX_SECONDS = 150


def _plain(value):
    """过滤 AST 提取产生的 <ref:...>/<call:...> 标记，只保留可用的字面量。"""
    if isinstance(value, str) and value.startswith("<"):
        return None
    return value


def _compile_title(win: dict):
    """还原 windows.title：若原配置为 re.compile(...)，恢复为正则对象供 find_hwnd 匹配。"""
    if win.get("title_resolved") is False:
        raise ValueError("WINDOW_TITLE_UNRESOLVED")
    raw_title = win.get("title") if isinstance(win.get("title"), str) else None
    if raw_title is not None and bool(win.get("title_is_regex")):
        return re.compile(raw_title, int(win.get("title_regex_flags") or 0))
    return raw_title


def _launch_arguments(project_dir, selection):
    """读取真实启动参数；确定的字面量不导入项目，其余仅在实际启动前求值。"""
    import ast
    import tokenize

    from probe_window_config import _find_config_dict, _static_dict_item, _STATIC_MISSING
    from project_runtime import import_config_selection

    config_path = selection.source_path
    with tokenize.open(config_path) as stream:
        tree = ast.parse(stream.read(), filename=config_path)
    config_dict = _find_config_dict(tree)
    # 后续语句可能修改、重建或把 config 交给其他函数；不能把初始字面量当最终值。
    if not (tree.body and isinstance(tree.body[-1], ast.Assign)
            and tree.body[-1].value is config_dict):
        config_dict = None
    windows = _static_dict_item(config_dict, "windows")
    if windows is _STATIC_MISSING:
        return None
    node = _static_dict_item(windows, "launch_arguments")
    legacy = node is _STATIC_MISSING
    if legacy:
        node = _static_dict_item(windows, "args")
    if node is _STATIC_MISSING:
        return None
    try:
        value = ast.literal_eval(node)
    except (ValueError, TypeError):
        # 同一选择链按真实运行入口导入，并直接编译已验证源码，避免旧 pyc 或绕过 wrapper。
        config, _ = import_config_selection(project_dir, selection)
        windows = config.get("windows") or {}
        legacy = "launch_arguments" not in windows
        value = windows.get("args" if legacy else "launch_arguments")

    if callable(value):
        value = value()
    if value is None or isinstance(value, str):
        return value or None
    if legacy and isinstance(value, list):
        return " ".join(str(item) for item in value if _plain(item) is not None) or None
    raise TypeError("WINDOWS_LAUNCH_ARGUMENTS_INVALID")


def _extract_start_timeout(config_path):
    """AST 读取项目 config.py 顶层 start_timeout（框架启动等待的超时秒数）。"""
    import ast

    if not config_path:
        return 0
    try:
        with tokenize.open(config_path) as f:
            tree = ast.parse(f.read(), filename=config_path)
    except (OSError, SyntaxError):
        return 0
    for node in ast.walk(tree):
        if not isinstance(node, ast.Dict):
            continue
        for key, value in zip(node.keys, node.values):
            if (isinstance(key, ast.Constant) and key.value == "start_timeout"
                    and isinstance(value, ast.Constant) and isinstance(value.value, int)):
                return value.value
    return 0


def _emit_error(message, error_code=None):
    result = {"ok": False, "error": message}
    if error_code:
        result["error_code"] = error_code
    print(json.dumps(result, ensure_ascii=False))
    sys.exit(1)


def _saved_devices_folder(arguments):
    if "--devices-folder" not in arguments:
        return None
    index = arguments.index("--devices-folder") + 1
    if index >= len(arguments) or not os.path.isabs(arguments[index]):
        raise ValueError("devices_folder must be an absolute path from a successful connection")
    return os.path.normpath(arguments[index])


def _validated_devices_folder(folder):
    """Never let Config's directory helper replace a user file with a directory."""
    candidate = os.fspath(folder)
    current = candidate
    while not os.path.lexists(current):
        parent = os.path.dirname(current)
        if not parent or parent == current:
            break
        current = parent
    if os.path.lexists(current) and not os.path.isdir(current):
        raise NotADirectoryError(errno.ENOTDIR, os.strerror(errno.ENOTDIR), current)
    return os.path.realpath(candidate)


def _disconnect(devices_folder):
    from ok.util.config import Config

    devices = Config("devices", DEVICES_DEFAULTS, folder=_validated_devices_folder(devices_folder))
    devices["selected_hwnd"] = 0
    devices["selected_exe"] = ""
    devices.save_file()
    print(json.dumps({"ok": True, "disconnected": True}, ensure_ascii=False))


def main():
    if len(sys.argv) < 2:
        _emit_error("缺少 project_dir 参数")
    project_dir = os.path.abspath(sys.argv[1])
    disconnect = "--disconnect" in sys.argv[2:]

    # 旧发布版始终写 configs；只有宿主确认是旧连接记录才使用该迁移路径。
    # 未提供连接来源的调用不能用当前 config_folder 推断历史写入位置。
    devices_folder = _saved_devices_folder(sys.argv[2:]) if disconnect else None
    if disconnect:
        if devices_folder is None:
            if "--legacy-devices" not in sys.argv[2:]:
                raise ValueError("no saved devices_folder or recognized legacy connection; device selection was not cleared")
            devices_folder = os.path.join(project_dir, "configs")
    else:
        # 在把项目放进 sys.path 前导入工具自身的解析器。
        from project_runtime import detect_config_folder, require_static_config_folder
        from probe_window_config import (
            _config_path_to_module,
            _extract_config_dict_keys,
            _resolve_config_selection,
        )

        selection = _resolve_config_selection(project_dir)
        require_static_config_folder(selection)
        config_path = selection.source_path if selection else None
        config_module = _config_path_to_module(project_dir, selection.runtime_path) if selection else None
        config_folder = detect_config_folder(project_dir, config_module, config_path=config_path)
        devices_folder = config_folder if os.path.isabs(config_folder) else os.path.join(project_dir, config_folder)

    devices_folder = _validated_devices_folder(devices_folder)

    sys.path.insert(0, project_dir)
    os.chdir(project_dir)
    if disconnect:
        _disconnect(devices_folder)
        return

    win = _extract_config_dict_keys(config_path) if config_path else {}
    exe = win.get("exe")
    if isinstance(exe, str):
        exe = [exe]
    exe_names = [e for e in (exe or []) if _plain(e)]
    try:
        title = _compile_title(win)
    except (ValueError, re.error) as exc:
        _emit_error(str(exc))
    hwnd_class = _plain(win.get("hwnd_class")) if isinstance(win.get("hwnd_class"), str) else None
    top_hwnd_class = _plain(win.get("top_hwnd_class")) if isinstance(win.get("top_hwnd_class"), str) else None

    from ok.util.config import Config

    devices = Config("devices", DEVICES_DEFAULTS, folder=devices_folder)

    from ok.util.window import find_hwnd

    def search():
        return find_hwnd(
            title, exe_names or ([] if hwnd_class and title is None else None), 0, 0,
            class_name=hwnd_class, top_hwnd_class=top_hwnd_class,
        )

    if not exe_names and not title and not hwnd_class:
        _emit_error("config.py 的 windows 配置中缺少可用的 exe/title/hwnd_class，无法定位游戏窗口")

    name, hwnd, exe_full_path, _rx, _ry, _rw, _rh, hwnds = search()
    started = False

    if not hwnd or hwnd <= 0:
        # 游戏未运行：自动启动。exe 路径与框架 StartController.start_device 同源
        # （devices.json 的 pc_full_path，由项目 GUI/上次连接记录）。
        from ok.util.process import execute, WINDOWS_START_METHOD_START

        exe_path = devices.get("pc_full_path")
        if not exe_path or str(exe_path).lower() == "none" or not os.path.isfile(str(exe_path)):
            _emit_error(f"游戏未运行，且没有可用的游戏路径（{config_folder}/devices.json 的 pc_full_path）。"
                        "请先手动运行一次游戏并连接，或在该文件中填写游戏完整路径。")
        # 项目资源助手按 argv[0] 定位文件；导入和回调都必须看到项目入口。
        saved_argv = sys.argv
        try:
            sys.argv = [os.path.join(project_dir, "main.py")]
            launch_args = _launch_arguments(project_dir, selection)
        finally:
            sys.argv = saved_argv
        if not execute(str(exe_path), arguments=launch_args,
                       start_method=WINDOWS_START_METHOD_START):
            _emit_error(f"游戏启动失败：{exe_path}")
        print(f"已启动游戏：{exe_path}" + (f" {launch_args}" if launch_args else ""), flush=True)
        started = True

        timeout = _extract_start_timeout(config_path) or 120
        # 完整启动链路（启动器→反作弊→游戏窗口）常超过项目 start_timeout，
        # 自动启动等待至少 120s（上限受扩展侧 exec 超时约束）
        wait_seconds = min(max(int(timeout), 120), WAIT_WINDOW_MAX_SECONDS)
        deadline = time.time() + wait_seconds
        while True:
            time.sleep(2)
            name, hwnd, exe_full_path, _rx, _ry, _rw, _rh, hwnds = search()
            if hwnd and hwnd > 0:
                break
            if time.time() >= deadline:
                _emit_error(f"游戏已启动，但 {wait_seconds}s 内未检测到游戏窗口，请稍后重试连接")

    import win32process

    _thread_id, pid = win32process.GetWindowThreadProcessId(hwnd)
    row = next((r for r in hwnds if r and r[0] == hwnd), None)
    window_title = (row[6] if row else "") or name or ""

    devices["selected_hwnd"] = int(hwnd)
    devices["selected_exe"] = exe_full_path or (exe_names[0] if exe_names else "")
    # 与框架 update_pc_device 一致：回写游戏完整路径，供后续自动启动复用
    if exe_full_path and exe_full_path != devices.get("pc_full_path"):
        devices["pc_full_path"] = exe_full_path
    devices.save_file()

    print(json.dumps({
        "ok": True,
        "hwnd": int(hwnd),
        "pid": int(pid),
        "title": window_title,
        "exe": exe_full_path or "",
        "windows": len(hwnds),
        "started": started,
        "devices_folder": devices_folder,
    }, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as e:
        _emit_error(f"{type(e).__name__}: {e}", getattr(e, "error_code", None))
