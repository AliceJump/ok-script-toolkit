# -*- coding: utf-8 -*-
"""常驻浮层宿主：headless 初始化 ok-script 并让 Win32GdiOverlay 一直存活。

工具箱“连接游戏”成功后由插件拉起本进程；无需启动任务即可：
  - 看到浮层边框（游戏窗口置前时）；
  - Alt+右键点两个角框选游戏区域，归一化坐标自动复制到剪贴板。

stdin 收到 quit / exit 或 EOF 时退出。启动完成后向 stdout 打印就绪标记行
OK_TOOLKIT_OVERLAY_HOST_READY。
"""
import os
import shutil
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

from project_runtime import detect_config_folder, import_config_selection, read_config_selection_sources  # noqa: E402
from probe_window_config import ConfigResolutionError, _resolve_config_selection  # noqa: E402

READY_MARKER = "OK_TOOLKIT_OVERLAY_HOST_READY"


def _load_project_config(project_dir: str) -> dict:
    return import_config_selection(project_dir, _resolve_config_selection(project_dir))[0]


def main():
    if len(sys.argv) < 2:
        print("missing project_dir", file=sys.stderr)
        sys.exit(1)
    project_dir = os.path.abspath(sys.argv[1])
    sys.path.insert(0, project_dir)
    os.chdir(project_dir)

    selection = _resolve_config_selection(project_dir)
    if selection is None:
        raise ConfigResolutionError("missing_config_module")
    sources = read_config_selection_sources(project_dir, selection)
    source_config_folder = detect_config_folder(project_dir, config_path=selection.source_path)

    # 沙箱 configs + screenshots（避免读写用户配置或被 OK 初始化清空项目 screenshots/）
    temp_dir = tempfile.TemporaryDirectory(prefix="ok-overlay-host-")
    temp_config_folder = os.path.join(temp_dir.name, "configs")
    temp_screenshots_folder = os.path.join(temp_dir.name, "screenshots")
    os.makedirs(temp_config_folder, exist_ok=True)
    os.makedirs(temp_screenshots_folder, exist_ok=True)
    source_config_path = (
        source_config_folder
        if os.path.isabs(source_config_folder)
        else os.path.join(project_dir, source_config_folder)
    )
    if os.path.isdir(source_config_path):
        shutil.copytree(source_config_path, temp_config_folder, dirs_exist_ok=True)

    import ok.util.file as ok_file
    import ok.util.config as ok_config_mod
    from ok.util.config import Config

    original_get_relative_path = ok_file.get_relative_path
    redirected_names = {"configs", os.path.normcase(str(source_config_folder))}

    def sandboxed_get_relative_path(*files):
        if files and os.path.normcase(str(files[0])) in redirected_names:
            return os.path.normpath(os.path.join(temp_config_folder, *files[1:]))
        return original_get_relative_path(*files)

    ok_file.get_relative_path = sandboxed_get_relative_path
    ok_config_mod.get_relative_path = sandboxed_get_relative_path
    Config.config_folder = temp_config_folder

    config = import_config_selection(project_dir, selection, sources)[0]
    if _resolve_config_selection(project_dir) != selection:
        raise ConfigResolutionError("config_changed_during_overlay_startup")

    from ok import OK, og

    cfg = dict(config)
    cfg["use_gui"] = False
    # ok-script 2.x：config['gui']={'type':'qt'}（如 ok-wuthering-waves）会让 OK 创建
    # 完整 Qt App 并安装 QtEventDispatcher，headless 下没有事件循环，
    # communicate.window 信号全部排队丢失，浮层永远收不到窗口更新。置 None 强制
    # resolve_ui_config 返回 None → HeadlessApp（同步分发）。
    cfg["gui"] = None
    cfg["check_mutex"] = False
    cfg["custom_tasks"] = False
    cfg["config_folder"] = temp_config_folder
    cfg["screenshots_folder"] = temp_screenshots_folder
    # 常驻宿主不需要 OCR 模型（省显存/内存）；游戏窗口由 DeviceManager 自动探测
    cfg.pop("ocr", None)
    cfg["use_overlay"] = True

    ok = None
    try:
        ok = OK(cfg)
        og.app.set_overlay_setting("boxes", True)
        print(READY_MARKER, flush=True)
        # 阻塞在 stdin 上：插件关闭管道（kill）或发送 quit 时退出
        for line in sys.stdin:
            if line.strip().lower() in ("quit", "exit"):
                break
    finally:
        # os._exit 绕过外层异常处理；先保留异常与退出码，不能把初始化失败报告为成功。
        error = sys.exc_info()
        if error[0] is not None:
            import traceback

            traceback.print_exception(*error)
        if ok is not None:
            try:
                og.app.set_overlay_setting("boxes", False)
            except Exception:  # noqa: BLE001
                pass
            try:
                ok.exit_event.set()
            except Exception:  # noqa: BLE001
                pass
        try:
            temp_dir.cleanup()
        except OSError:
            pass
        sys.stdout.flush()
        sys.stderr.flush()
        os._exit(1 if error[0] is not None else 0)


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception:
        import traceback

        traceback.print_exc()
        sys.exit(1)
