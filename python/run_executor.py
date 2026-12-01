# -*- coding: utf-8 -*-
"""常驻执行器：单一进程完成「连接游戏 + 多触发任务串连轮询」。

与已被删除的 run_task.py 的关键差异
----------------------------------
（`run_task.py` 已于 2026-09 删除：无任何调用方，且没接配置沙箱。这里保留差异说明，
是为了记住"为什么不能退回单任务一进程"。）

它走 `ok.run_task(config, task=<单个任务>)`，框架对触发任务会转调
`OK.run_trigger_task()` —— 它把 `executor.trigger_tasks` 收窄成单个任务并 disable
其余触发任务（见 ok/__init__.py）。于是旧实现每个任务各起一个进程，同一时刻只能跑
一个触发任务，无法做多触发任务轮询。

本脚本改为：`OK(config)` 初始化一次 → `OK.start_runtime()` → 原生 StartController → 全部触发任务
留在 `executor.trigger_tasks` 里，交给框架原生的 `TaskExecutor.execute()` 循环。
该循环的 `next_task()` 顺序是：onetime 队列 → 任一 enabled 的一次性任务 → 触发任务按
`trigger_task_index` 轮转，命中 `enabled and should_trigger()` 就执行，转满一圈后按全局
配置的 Trigger Interval 休眠。这正是 GUI 里多触发任务轮询的语义。

用法（在项目目录下）:
    python run_executor.py --config-module src.config [-- 框架额外参数]

运行期控制（stdin，按行）:
    trigger_enable  <module::Class>   触发任务入列（等价 GUI 的启用开关）
    trigger_disable <module::Class>   触发任务出列
    onetime_enqueue <module::Class>   一次性任务入队，执行一次后自动出队
    task_disable                      停掉当前正在执行的任务，轮询继续
    params          <json>            更新参数覆盖并即时应用到已加载任务
    gparams         <json>            更新全局配置组 {"组名": {key: value}} 并即时生效
    pause / resume                    暂停 / 恢复执行器循环（全局）
    overlay_on / overlay_off          即时开 / 关调试浮层
    stop                              关闭执行器

启动环境变量:
    OK_TOOLKIT_TRIGGERS      启动即入列的触发任务 key，JSON 数组；集合是权威值，
                             未列出的触发任务一律置为未启用
    OK_LANG_HINTS_INJECT     参数覆盖 {"module::Class": {key: value}}（沿用旧脚本语义）
    OK_TOOLKIT_GCONFIG       全局配置组快照 {"组名": {key: value}}，启动时合并进
                             沙箱 configs/<组名>.json（在项目 configs 拷贝之后、OK() 之前）
    OK_TOOLKIT_USE_OVERLAY=1 调试浮层（设备连上后由 _apply_startup_overlay 落地）

stdout 标记行（宿主按行扫描）:
    OK_TOOLKIT_EXECUTOR_CONNECTING   开始连接设备 / 启动游戏
    OK_TOOLKIT_EXECUTOR_READY        设备已连接、执行器循环已启动
    OK_TOOLKIT_STATE:<json>          执行器状态快照（变化时推送）
    OK_TOOLKIT_PAUSED / OK_TOOLKIT_RESUMED
    OK_TOOLKIT_OVERLAY_ON / OK_TOOLKIT_OVERLAY_OFF
    OK_TOOLKIT_ERROR:<err>
    OK_TOOLKIT_EXECUTOR_STOPPED      即将退出

不污染项目配置：触发任务的 `_enabled` 一律走 `dict.__setitem__` 只改内存 ——
框架原实现经 `Config.__setitem__` → `save_file()` 会把启用状态写回 configs/*.json。
参数覆盖同理（`apply_overrides_to`），并且额外用 `install_override_save_patch()` 兜住
一个漏洞：`Config.save_file()` 是整个字典 dump，任务自己写任意一个 config 键时会把
内存里的覆盖值一起写盘 —— 那个补丁在写盘前把被覆盖的键换回磁盘当前值。

游戏启动参数：执行器**不替框架处理** `config['windows']['args']`。启动参数属于目标项目
自己的事 —— 项目在 `main.py` 里怎么补，执行器就怎么补（经
`install_project_startup_patches()` 装同一套补丁）。工具箱的 `connect_game.py` 是插件
自己的启动实现，仍自己读 `windows.args`。

注意执行器走的是框架 `start_device()`，只有 ok-script 313b28e（2026-09-16）之后才原生
支持 `windows.args`；更早的框架版本上，需要启动参数的项目必须自己补这一环。

配置沙箱：调试插件绝不允许改动目标项目的 `configs/`。宿主经
`OK_TOOLKIT_RUN_DIR` 传入沙箱根目录（如 `<workspace>/.vscode/ok-script-toolkit`），
`config['config_folder']` 与 `config['screenshots_folder']` 一并改道，ok 框架的读写
全部落在沙箱内。沙箱初始化时把项目配置目录拷进来 —— 任务读到的是
**项目当前配置 + 插件参数覆盖**；账号覆盖文件在首次拷入后保留沙箱编辑。
执行器的写入只落沙箱，项目侧文件保持原样。

`devices.json` 是连接信息的特例：工具箱的 connect_game.py 把连接结果写在
`<项目>/<config_folder>/devices.json`（`folder=` 硬指定，不受 config_folder 影响），
而执行器需要读到同一个窗口。故启动时把它**拷进沙箱**做桥接；此后执行器对它的
写入只落沙箱，项目侧文件保持原样。
"""
import argparse
import ast
import copy
import functools
import importlib
import inspect
import json
import os
import queue
import shutil
import sys
import tempfile
import threading

# 同目录的共享模块（project_store）要能 import：脚本按文件位置加载时（测试、
# 以及宿主从任意 cwd 拉起）脚本目录不在 sys.path 上。
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

import project_store  # noqa: E402 — 必须在 sys.path 调整之后
from project_runtime import RUN_DIR_ENV  # noqa: E402
from project_runtime import (detect_config_folder, import_config_selection,
                             read_config_selection_sources, require_static_config_folder, resolve_run_dir,
                             select_runtime_config_module)  # noqa: E402
from probe_window_config import ConfigResolutionError  # noqa: E402
from executor_runtime import copy_config_containers, start_framework_runtime  # noqa: E402
from executor_input import iter_command_lines  # noqa: E402

MARKER_CONNECTING = "OK_TOOLKIT_EXECUTOR_CONNECTING"
MARKER_READY = "OK_TOOLKIT_EXECUTOR_READY"
MARKER_STATE = "OK_TOOLKIT_STATE:"
MARKER_PAUSED = "OK_TOOLKIT_PAUSED"
MARKER_RESUMED = "OK_TOOLKIT_RESUMED"
MARKER_OVERLAY_ON = "OK_TOOLKIT_OVERLAY_ON"
MARKER_OVERLAY_OFF = "OK_TOOLKIT_OVERLAY_OFF"
MARKER_ERROR = "OK_TOOLKIT_ERROR:"
MARKER_STOPPED = "OK_TOOLKIT_EXECUTOR_STOPPED"

# 状态心跳间隔（秒）：快照无变化时不重复输出
STATE_HEARTBEAT = 0.5

_print_lock = threading.Lock()
# 覆盖命令与框架保存可能来自不同线程；保存临时替换键的窗口必须与覆盖应用/取消互斥。
_override_config_lock = threading.RLock()
_overrides = {}
_last_state = None

# 挂在任务 config 对象上的标记（见 apply_overrides_to / install_override_save_patch）
OVERRIDDEN_KEYS_ATTR = "_toolkit_overridden_keys"
BASELINE_VALUES_ATTR = "_toolkit_baseline_values"
SAVING_ATTR = "_toolkit_saving_config"

# _disk_config_value 的哨兵：磁盘上没有这个键（区别于「值就是 None」）
_MISSING = object()


def _emit(line: str) -> None:
    with _print_lock:
        # A single write keeps framework logs from landing between a control
        # marker's payload and its newline on another thread.
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def _note(message: str) -> None:
    """人可读的日志行（宿主原样展示在输出频道）。"""
    with _print_lock:
        sys.stdout.write(f"[toolkit] {message}\n")
        sys.stdout.flush()


def task_key(task) -> str:
    cls = task.__class__
    return f"{cls.__module__}::{cls.__name__}"


# ── 配置沙箱 ──────────────────────────────────────────────────────────

def copy_account_file_once(source: str, target: str) -> None:
    """以完整文件发布项目账号初值；已有沙箱编辑绝不覆盖。"""
    if not os.path.isfile(source) or os.path.lexists(target):
        return
    fd, temporary = tempfile.mkstemp(
        prefix=".account-store-", suffix=".tmp", dir=os.path.dirname(target)
    )
    os.close(fd)
    try:
        shutil.copyfile(source, temporary)
        try:
            os.link(temporary, target)
        except FileExistsError:
            pass
        except OSError:
            # 不支持硬链接的文件系统退回排他创建，仍不会覆盖沙箱编辑。
            created = False
            try:
                with open(temporary, "rb") as input_file, open(target, "xb") as output_file:
                    created = True
                    shutil.copyfileobj(input_file, output_file)
            except FileExistsError:
                pass
            except Exception:
                if created:
                    os.unlink(target)
                raise
    finally:
        os.unlink(temporary)


class _DeferredConfigSeeds:
    """Publish wrapper baselines only after its runtime contract is confirmed."""

    def __init__(self):
        self.sources = []

    @property
    def pending(self):
        return self.sources is not None

    def defer(self, source):
        if not self.pending:
            return False
        if source not in self.sources:
            self.sources.append(source)
        return True

    def require_confirmed(self):
        if self.pending:
            raise ConfigResolutionError("wrapper_config_path_requires_runtime_confirmation")

    def confirm(self):
        sources, self.sources = self.sources, None
        for source in sources or ():
            apply_config_sandbox({"config_folder": source})


def apply_config_sandbox(config: dict, *, deferred_seeds=None) -> str:
    """把 ok 框架的配置读写改道到沙箱目录，避免污染目标项目的 configs/。

    main() 在导入项目之前调用：项目模块也可能创建 Config，任务在 `OK()` 内部
    实例化，而 `Config.__init__`
    （ok/util/config.py）一执行就以 `Config.config_folder` 定下 `config_file` 路径，
    之后 `save_file()` 永远写它，再改就晚了。

    传导不需要我们插手 —— `OK.__init__`（ok/__init__.py）会执行
    `Config.config_folder = config["config_folder"]`。这里只要把值塞进 config。

    绝对路径可直接用：`get_relative_path`（ok/util/file.py）是
    `os.path.join(os.getcwd(), *files)`，传入绝对路径时按路径语义直接采用。
    相对路径会落到 `os.getcwd()`（= 项目根）下，这样也能工作。

    返回沙箱根目录（未启用时返回空串）。
    """
    run_dir = os.environ.get(RUN_DIR_ENV, "").strip()
    if not run_dir:
        return ""
    run_dir = os.path.abspath(run_dir)
    config_folder = os.path.join(run_dir, "configs")
    screenshots_folder = os.path.join(run_dir, "screenshots")
    source_configs = os.path.abspath(str(config.get("config_folder") or "configs"))
    # An overlapping sandbox would overwrite the project's baseline, or recurse
    # while copying it. Resolve symlinks/junctions before accepting the boundary.
    target_real = os.path.normcase(os.path.realpath(config_folder))
    for source in (source_configs, os.path.abspath("configs")):
        source_real = os.path.normcase(os.path.realpath(source))
        try:
            common = os.path.commonpath((source_real, target_real))
        except ValueError:  # separate Windows drives
            continue
        if common in (source_real, target_real):
            raise ValueError("configuration sandbox overlaps the project configuration directory")
    try:
        os.makedirs(config_folder, exist_ok=True)
        os.makedirs(screenshots_folder, exist_ok=True)
    except OSError as e:
        raise RuntimeError("configuration sandbox could not be created") from e

    # 项目 configs/ → 沙箱：任务的初始配置值跟项目配置走（devices.json 也随之进来，
    # connect_game.py 写的项目侧文件对执行器可见）。不拷的话任务读到的全是默认值，
    # 与插件 UI（probe 会拷项目配置读「当前值」）和项目自身 GUI 完全脱钩 ——
    # 实测被报告为「执行器配置跟插件的配置不相关联」。
    # copytree(dirs_exist_ok=True) 对普通同名文件整体覆盖：沙箱视图每次启动都从
    # 项目配置重建。账号覆盖由插件编辑、执行器读取；已有沙箱文件必须保留，
    # 否则每次启动都会把用户编辑覆盖成项目里的旧文件。
    # 注意必须**先**读项目原值再覆盖 config["config_folder"] —— 覆盖之后 config
    # 里已经是沙箱路径，再读就拷了个寂寞（首次实现就栽在这里，被测试 4 抓住）。
    config["config_folder"] = config_folder
    # 截图目录必须一起改道：ok 启动时会清空它（会真的删文件）。
    config["screenshots_folder"] = screenshots_folder

    if deferred_seeds is not None and deferred_seeds.defer(source_configs):
        return run_dir

    if os.path.isdir(source_configs):
        try:
            account_file = "account_scoped_overrides.json"
            sandbox_account_file = os.path.join(config_folder, account_file)

            def defer_account_file(source_dir, names):
                if (
                    os.path.normcase(os.path.abspath(source_dir))
                    == os.path.normcase(os.path.abspath(source_configs))
                    and account_file in names
                ):
                    return {account_file}
                return set()

            shutil.copytree(
                source_configs, config_folder, dirs_exist_ok=True,
                ignore=defer_account_file,
            )
            copy_account_file_once(
                os.path.join(source_configs, account_file), sandbox_account_file,
            )
        except OSError as e:
            raise RuntimeError("project configuration could not be copied into the sandbox") from e

    # 插件侧的全局配置组快照（OK_TOOLKIT_GCONFIG）：merge 进沙箱 configs/<组名>.json。
    # 必须在 copytree 之后 —— 插件值优先于项目值；在 OK(config) 之前 —— 框架实例化
    # GlobalConfig 时 Config.__init__ 读的就是这份文件。
    apply_global_group_snapshot(config_folder)

    _note(f"配置沙箱已启用：{config_folder}")
    return run_dir


# 项目自建 store / 任务运行期会以 get_relative_path("configs", ...) 在 **import 期**
# 固定存储路径（不走 Config.config_folder），必须在这类 import 发生前改道。
# 账号存储（account_scoped_overrides.json）同样进沙箱：插件编辑不落项目文件，
# 与「项目 GUI 与插件独立」的语义一致（代价：GUI 写的账号数据执行器侧不可见，
# 以执行器/插件侧为准）。
def install_config_path_patch(source_folder="configs", *, deferred_seeds=None):
    """把 get_relative_path("configs", ...) 的相对调用改道到沙箱 configs。

    必须在 import 项目 config 之前安装（store 模块在导入期就用该函数固定路径）。
    ok.util.config 在模块导入时复制了函数引用，需要同步替换。
    Config 首次打开动态目录时预载并重定向，返回同一份目录准备函数。
    """
    run_dir = os.environ.get(RUN_DIR_ENV, "").strip()
    if not run_dir:
        return
    sandbox_configs = os.path.join(os.path.abspath(run_dir), "configs")
    import ok.util.config as ok_config
    import ok.util.file as ok_file

    sources = [os.path.normcase(os.path.realpath(source_folder))]
    seeded = set(sources)
    source_lock = threading.RLock()
    sandbox_real = os.path.normcase(os.path.realpath(sandbox_configs))
    legacy_real = os.path.normcase(os.path.realpath("configs"))
    if legacy_real not in sources:
        sources.append(legacy_real)

    original = ok_file.get_relative_path

    def contains(root, path):
        try:
            return os.path.commonpath((root, path)) == root
        except ValueError:
            return False

    def add_source_folder(folder):
        # Resolve through the native helper, including argv-based project paths.
        path = original(folder)
        resolved = os.path.normcase(os.path.realpath(path))
        with source_lock:
            if contains(sandbox_real, resolved) or any(contains(root, resolved) for root in seeded):
                return
            # Copy once before Config captures its filename or verifies defaults.
            apply_config_sandbox({"config_folder": path}, deferred_seeds=deferred_seeds)
            seeded.add(resolved)
            if resolved not in sources:
                sources.insert(0, resolved)

    def sandboxed_get_relative_path(*files):
        path = original(*files)
        if path is None:
            return path
        resolved = os.path.normcase(os.path.realpath(path))
        if deferred_seeds is not None and contains(sandbox_real, resolved):
            deferred_seeds.require_confirmed()
        for source in sources:
            if contains(source, resolved):
                if deferred_seeds is not None:
                    deferred_seeds.require_confirmed()
                return os.path.normpath(os.path.join(sandbox_configs, os.path.relpath(resolved, source)))
        return path

    def sandboxed_config_path(folder, *files):
        if deferred_seeds is not None:
            deferred_seeds.require_confirmed()
        add_source_folder(folder)
        return sandboxed_get_relative_path(folder, *files)

    ok_file.get_relative_path = sandboxed_get_relative_path
    ok_config.get_relative_path = sandboxed_config_path
    ok_config.Config.config_folder = sandbox_configs
    _note("configs 相对路径已改道沙箱（自建 store / 账号存储 / 运行期写入一并隔离）")
    return add_source_folder


def apply_global_group_snapshot(config_folder) -> None:
    """把 OK_TOOLKIT_GCONFIG 的全局配置组快照 merge 进沙箱 configs/<组名>.json。

    快照结构 {"组名": {key: value}}，来自插件 tasks.json 的全局组段落。
    read-modify-write：组文件里已有的键保留（项目值），快照里的键覆盖/新增 ——
    与任务侧「基线 + 覆盖」同语义。孤儿键（default 已删）写进来后会被框架
    verify_config 过滤掉，无害：插件快照仍是权威，键回归时复活。
    """
    raw = os.environ.get("OK_TOOLKIT_GCONFIG", "").strip()
    if not raw:
        return
    try:
        parsed = json.loads(raw)
    except Exception as e:  # noqa: BLE001
        _note(f"OK_TOOLKIT_GCONFIG 不是合法 JSON，忽略：{e}")
        return
    if not isinstance(parsed, dict):
        return
    applied = 0
    for group_name, values in parsed.items():
        if not isinstance(values, dict) or not values:
            continue
        target = os.path.join(config_folder, f"{group_name}.json")
        existing = {}
        try:
            if os.path.isfile(target):
                with open(target, "r", encoding="utf-8") as f:
                    loaded = json.load(f)
                if isinstance(loaded, dict):
                    existing = loaded
            existing.update(values)
            with open(target, "w", encoding="utf-8") as f:
                json.dump(existing, f, ensure_ascii=False, indent=2)
            applied += 1
        except (OSError, ValueError) as e:  # noqa: BLE001 — 单组失败不阻断其他组
            _note(f"全局配置组 {group_name} 写入沙箱失败：{e}")
    if applied:
        _note(f"全局配置组快照已写入沙箱：{applied} 组")


# ── 目标项目自带的启动补丁 ────────────────────────────────────────────

# ok 系项目普遍用 `src/patches/` 做 monkey-patch（改框架行为、修上游 bug），
# 入口约定是 `src.patches.startup_patches.install_startup_patches()`，
# 由项目自己的 `main.py` 在 `OK(config)` 之前调用。
# 已确认采用该约定的项目：ok-end-field、OK-AzurPromilia。
PROJECT_PATCH_MODULE_SUFFIX = "patches.startup_patches"
PROJECT_PATCH_ENTRY = "install_startup_patches"


def project_patch_module_path(config_module_name: str) -> str:
    """由 config 模块名推出项目补丁模块路径。

    `src.config` -> `src.patches.startup_patches`；`config` -> `patches.startup_patches`。
    这样既支持带 src/ 包的项目，也支持 config.py 直接放根目录的项目。
    """
    package = config_module_name.rsplit(".", 1)[0] if "." in config_module_name else ""
    return f"{package}.{PROJECT_PATCH_MODULE_SUFFIX}" if package else PROJECT_PATCH_MODULE_SUFFIX


def _invoke_startup_hook(func, config: dict | None = None) -> None:
    """Call existing zero-argument hooks and hooks requiring the runtime config.

    Inspect the signature instead of retrying after ``TypeError``: a hook may
    raise ``TypeError`` internally after applying part of its patch.
    """
    if config is None:
        func()
        return
    try:
        parameters = inspect.signature(func).parameters.values()
    except (TypeError, ValueError):
        func()
        return
    required = [
        parameter for parameter in parameters
        if parameter.default is inspect.Parameter.empty
        and parameter.kind in (
            inspect.Parameter.POSITIONAL_ONLY,
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        )
    ]
    if len(required) == 1:
        parameter = required[0]
        if parameter.kind == inspect.Parameter.KEYWORD_ONLY:
            func(**{parameter.name: config})
        else:
            func(config)
    else:
        func()


def install_project_startup_patches(config_module_name: str, config: dict | None = None) -> bool:
    """安装**目标项目自带**的启动补丁。返回是否装成功。

    为什么必须做：插件此前**完全没调用**这个入口，于是同一份项目代码
    "自己跑没事、用插件跑就崩"。实测（2026-09-20，ok-end-field）：

        src/interaction/Mouse.py: user32.GetCursorPos(ctypes.byref(pt))
        ctypes.ArgumentError: expected LP_POINT instance instead of pointer to POINT

    这是 ok 库 `ok/ui/overlay/win32_gdi.py` 在 import 时污染了全局
    `user32.GetCursorPos.argtypes` 导致的；项目补丁里的 `win32_gdi_point_patch`
    专门根治它。不装补丁 → 一次性任务直接抛异常中断；装上 → 恢复正常
    （已实测：装完 `win32_gdi.POINT is wintypes.POINT` 为 True，
    标准 `wintypes.POINT` 调用成功）。

    时机对齐项目 `main.py`：**import config 之后、`OK(config)` 之前**。

    失败**绝不阻断启动**：项目没有补丁是正常的（ok-infinity-nikki / ok-gm 就没有），
    补丁自身出错也只记一行 —— 不能因为一个可选补丁让整个执行器起不来。
    """
    module_path = project_patch_module_path(config_module_name)
    try:
        module = importlib.import_module(module_path)
    except ModuleNotFoundError:
        _note(f"目标项目没有启动补丁（{module_path} 不存在），跳过")
        return False
    except Exception as e:  # noqa: BLE001 — 补丁模块自身导入失败也不能拖垮执行器
        _note(f"项目启动补丁模块导入失败（继续执行）：{type(e).__name__}: {e}")
        return False

    installer = getattr(module, PROJECT_PATCH_ENTRY, None)
    if not callable(installer):
        _note(f"{module_path} 里没有 {PROJECT_PATCH_ENTRY}()，跳过")
        return False

    try:
        _invoke_startup_hook(installer, config)
    except Exception as e:  # noqa: BLE001 — 同上，补丁装不上就按"没打补丁"继续
        _note(f"项目启动补丁安装失败（继续执行）：{type(e).__name__}: {e}")
        return False

    _note("已安装目标项目的启动补丁")
    return True


# ── 目标项目的约定文件 ────────────────────────────────────────────────

# 放在被调试项目根目录，VS Code 扩展与 JetBrains 插件共用同一份。
# 插件**只读**它 —— 由项目作者维护，插件绝不写入（见 docs/project-config.md）。
PROJECT_CONFIG_FILE = "ok-script-toolkit.json"


def load_project_config(project_dir: str) -> dict:
    """读项目根的 `ok-script-toolkit.json`。缺席或损坏一律返回空 dict。

    容错是刻意的：这个文件是可选的纯增量配置，**任何异常都不能影响启动**。
    """
    path = os.path.join(project_dir, PROJECT_CONFIG_FILE)
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return {}
    except Exception as e:  # noqa: BLE001 — 解析失败按"无约定"处理
        _note(f"{PROJECT_CONFIG_FILE} 解析失败，按无约定处理：{type(e).__name__}: {e}")
        return {}
    if not isinstance(data, dict):
        _note(f"{PROJECT_CONFIG_FILE} 顶层不是对象，按无约定处理")
        return {}
    return data


def startup_hooks(project_config: dict, phase: str) -> list:
    """取 `executor.startupHooks.<phase>` 里的 `module.path:function_name` 列表。

    非法项直接丢掉而不是报错 —— 声明文件是手写的，容忍笔误比严格校验更有用。
    """
    executor = project_config.get("executor")
    if not isinstance(executor, dict):
        return []
    hooks = executor.get("startupHooks")
    if not isinstance(hooks, dict):
        return []
    value = hooks.get(phase)
    if not isinstance(value, list):
        return []
    return [
        item for item in value
        if isinstance(item, str) and item.count(":") == 1 and all(item.split(":"))
    ]


def discover_pre_config_hooks(project_dir: str) -> list[str]:
    """Find patch calls that main.py makes before importing its config.

    This mirrors simple top-level startup sequences such as Endfield's two
    patch calls without importing main.py (which would execute the game).
    Explicit hooks in the project convention remain authoritative.
    """
    main_path = os.path.join(project_dir, "main.py")
    try:
        with open(main_path, encoding="utf-8") as stream:
            nodes = ast.parse(stream.read(), filename=main_path).body
    except (OSError, SyntaxError):
        return []

    imported_patches = {}
    hooks = []
    for node in nodes:
        if isinstance(node, ast.ImportFrom):
            module = node.module or ""
            if module == "config" or module.endswith(".config"):
                break
            if module.startswith("patches.") or ".patches." in module:
                for alias in node.names:
                    imported_patches[alias.asname or alias.name] = f"{module}:{alias.name}"
        elif isinstance(node, ast.Import):
            if any(alias.name == "config" or alias.name.endswith(".config") for alias in node.names):
                break
        elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Call):
            call = node.value
            if isinstance(call.func, ast.Name) and not call.args and not call.keywords:
                spec = imported_patches.get(call.func.id)
                if spec:
                    hooks.append(spec)
    return hooks


def run_startup_hooks(hooks: list, phase_label: str, config: dict | None = None) -> int:
    """依次 import 并调用启动钩子，返回成功数。

    失败**不阻断**：一个可选钩子跑不起来，不能让整个执行器起不来。
    """
    done = 0
    for spec in hooks:
        module_path, func_name = spec.split(":", 1)
        try:
            module = importlib.import_module(module_path)
            func = getattr(module, func_name, None)
            if not callable(func):
                _note(f"启动钩子 {spec} 不存在，跳过（{module_path} 里没有 {func_name}）")
                continue
            _invoke_startup_hook(func, config)
            done += 1
        except Exception as e:  # noqa: BLE001 — 见上
            _note(f"启动钩子 {spec} 执行失败（继续执行）：{type(e).__name__}: {e}")
    if done:
        _note(f"已执行 {done} 个项目启动钩子（{phase_label}）")
    return done


# ── 猴子补丁 ──────────────────────────────────────────────────────────

def install_override_patch() -> None:
    """BaseTask.load_config 后把插件侧 params 覆盖进 self.config（仅内存）。

    参考 ok-end-field src/patches 的 monkey-patch 模式（functools.wraps + 类方法替换
    + 幂等）。Config.__setitem__ 会立即写回 configs/*.json，所以覆盖必须走
    dict.__setitem__ 的基类实现。
    """
    from ok.task.task import BaseTask

    if getattr(BaseTask, "_toolkit_override_patched", False):
        return

    original = BaseTask.load_config

    @functools.wraps(original)
    def patched_load_config(self, *args, **kwargs):
        original(self, *args, **kwargs)
        apply_overrides_to(self)

    BaseTask.load_config = patched_load_config
    BaseTask._toolkit_override_patched = True


def install_trigger_persistence_patch() -> None:
    """让 TriggerTask.enable/disable 只改内存里的 _enabled。

    框架原实现 `self.config['_enabled'] = True/False` 会经 Config.__setitem__ 落盘，
    把插件的启用状态固化进目标项目的 configs/*.json。插件的启用集合存在自己的
    .vscode/.idea 数据文件里，项目配置必须保持原样。
    """
    from ok.task.task import BaseTask, TriggerTask

    if getattr(TriggerTask, "_toolkit_memory_only_enabled", False):
        return

    def enable(self):
        dict.__setitem__(self.config, "_enabled", True)
        BaseTask.enable(self)

    def disable(self):
        dict.__setitem__(self.config, "_enabled", False)
        BaseTask.disable(self)

    TriggerTask.enable = enable
    TriggerTask.disable = disable
    TriggerTask._toolkit_memory_only_enabled = True


def _restore_unoverridden_key(task, config, key: str, baselines) -> bool:
    """把刚取消覆盖的键还原为磁盘当前值；磁盘尚未落键时回退首次覆盖前基线或默认值。"""
    had_baseline = isinstance(baselines, dict) and key in baselines
    baseline_value = baselines.get(key, _MISSING) if isinstance(baselines, dict) else _MISSING
    if key not in config:
        return False
    disk_value = _disk_config_value(config, key)
    if disk_value is not _MISSING:
        restored = disk_value
    elif had_baseline:
        restored = copy.deepcopy(baseline_value)
    else:
        default_map = getattr(config, "default", None)
        task_defaults = getattr(task, "default_config", None)
        if isinstance(default_map, dict) and key in default_map:
            restored = copy.deepcopy(default_map[key])
        elif isinstance(task_defaults, dict) and key in task_defaults:
            restored = copy.deepcopy(task_defaults[key])
        else:
            return False
    dict.__setitem__(config, key, restored)
    if isinstance(baselines, dict):
        baselines.pop(key, None)
    return True


def apply_overrides_to(task) -> None:
    """把插件侧覆盖应用到任务内存配置上（只改内存，绝不落盘）。

    同时维护「哪些键是被覆盖的」以及「首次覆盖前的内存基线」（挂在 config 对象上），供
    install_override_save_patch() 在保存时还原磁盘当前值，并在取消覆盖时即时回退。

    落盘语义（2026-09-22 与用户对齐后的结论）：各 ok 项目任务在运行期写 config
    的实践全部是「把配置更正为有效值」（如 ok-end-field DeliveryTask 修正失效地点、
    ok-nte DailyRoutineTask 规范化日常项），落盘即有效状态；沙箱之下这些写入只落
    `.vscode/ok-script-toolkit/configs/`，项目 configs/ 不受影响，且沙箱每次启动从
    项目配置重建、不承担跨会话职责 —— 因此本函数只改内存 + 打日志，不做盘面治理。
    """
    with _override_config_lock:
        _apply_overrides_to_locked(task)


def _apply_overrides_to_locked(task) -> None:
    config = task.config
    overrides = _overrides.get(task_key(task))
    overrides = overrides if isinstance(overrides, dict) else {}

    overridden = getattr(config, OVERRIDDEN_KEYS_ATTR, None)
    baselines = getattr(config, BASELINE_VALUES_ATTR, None)

    # 本次不再覆盖的键：还原成磁盘原值或首次覆盖前基线（无需重启执行器即恢复）
    if overridden:
        for key in [k for k in overridden if k not in overrides]:
            if _restore_unoverridden_key(task, config, key, baselines):
                overridden.discard(key)

    if not overrides:
        return

    if overridden is None:
        overridden = set()
        try:
            setattr(config, OVERRIDDEN_KEYS_ATTR, overridden)
        except Exception:  # noqa: BLE001 — 挂不上标记就退化成「只改内存」
            overridden = None
    if baselines is None and overridden is not None:
        baselines = {}
        try:
            setattr(config, BASELINE_VALUES_ATTR, baselines)
        except Exception:  # noqa: BLE001
            baselines = None

    applied = []
    missing = []
    for key, value in overrides.items():
        if key not in config:
            missing.append(key)
            continue
        if overridden is not None and key not in overridden and isinstance(baselines, dict):
            baselines[key] = copy.deepcopy(config[key])
        dict.__setitem__(config, key, value)
        if overridden is not None:
            overridden.add(key)
        applied.append(key)
    # 让「注入是否生效」肉眼可见：启动日志里逐任务列出实际应用的覆盖键。
    # 覆盖键不存在于任务配置时也明说 —— 那多半是插件 schema 与任务 default_config 脱节。
    if applied:
        _note(f"任务 {task_key(task)} 已应用参数覆盖：{'、'.join(applied)}")
    if missing:
        _note(f"任务 {task_key(task)} 的覆盖键不在其配置中，已跳过：{'、'.join(missing)}")


def _disk_config_value(config, key):
    """读 config 对应文件里某个键的当前值（读不到返回 _MISSING）。"""
    try:
        from ok.util.file import read_json_file

        data = read_json_file(config.config_file)
    except Exception:  # noqa: BLE001
        return _MISSING
    if isinstance(data, dict) and key in data:
        return data[key]
    return _MISSING


def install_override_save_patch() -> bool:
    """保存任务配置时，把被覆盖的键还原成**磁盘当前值**，维持沙箱文件的「项目值基线」。

    为什么需要
    ----------
    `Config.save_file()` 就是 `write_json_file(self.config_file, self)` —— 把整个
    内存字典 dump 出去。任务在运行期写自己的 config 是既有实践，且都是「把配置
    更正为有效值」（`LauncherTask` 记上次账号路径、`DailyRoutineTask` 规范化日常项、
    ok-end-field `DeliveryTask` 修正失效地点）。这些写入落的是**沙箱**文件（配置
    读写已整体改道），项目 configs/ 无污染 —— 本补丁防的不是项目侧，而是会话内
    的还原正确性：若不拦，dump 会把插件覆盖值写进沙箱文件；之后用户在插件里
    取消覆盖，`apply_overrides_to` 从磁盘读基线还原时读到的仍是覆盖值本身，
    「取消」等于没生效。

    做法
    ----
    写盘前把被覆盖的键换成**磁盘当前值**（不是加载时的旧值，免得把任务自己写过的
    值回退），写完立刻换回内存里的覆盖值。磁盘上本来就没有这个键时，先从写盘字典
    里摘掉，写完再把覆盖值放回内存，并**继续保留在 overridden 集合中**，防止后续
    第二次 `save_file()` 把覆盖值漏写进沙箱。

    用 `dict.__setitem__`/`dict.__delitem__` 是必须的：走 `Config.__setitem__` 会
    再次触发 `save_file()`，直接无限递归。

    返回是否真的安装了补丁。
    """
    from ok.util.config import Config

    if getattr(Config, "_toolkit_override_save_patched", False):
        return False
    Config._toolkit_override_save_patched = True

    original_save_file = Config.save_file

    @functools.wraps(original_save_file)
    def save_file(self):
        with _override_config_lock:
            return save_file_locked(self)

    def save_file_locked(self):
        overridden = getattr(self, OVERRIDDEN_KEYS_ATTR, None)
        # 同线程重入保护；其他线程已被共享锁串行化，不能凭 SAVING_ATTR 绕过保护。
        if not overridden or getattr(self, SAVING_ATTR, False):
            return original_save_file(self)

        restore = {}
        try:
            setattr(self, SAVING_ATTR, True)
            for key in list(overridden):
                if key not in self:
                    overridden.discard(key)
                    continue
                restore[key] = self[key]
                disk_value = _disk_config_value(self, key)
                if disk_value is _MISSING:
                    dict.__delitem__(self, key)
                else:
                    dict.__setitem__(self, key, disk_value)
            return original_save_file(self)
        finally:
            for key, value in restore.items():
                dict.__setitem__(self, key, value)
            setattr(self, SAVING_ATTR, False)

    Config.save_file = save_file
    return True


# ── 任务查找与状态切换 ────────────────────────────────────────────────

def find_task(executor, key: str):
    for task in executor.get_all_tasks():
        if task_key(task) == key:
            return task
    return None


def resolve_task(executor, key: str):
    if not key:
        raise ValueError("missing task key")
    task = find_task(executor, key)
    if task is None:
        raise ValueError(f"task not found: {key}")
    return task


def set_trigger_enabled(task, enabled: bool) -> None:
    """切换触发任务启用状态：走框架 enable()/disable() 语义，但不落盘。"""
    enabled = bool(enabled)
    if enabled == bool(task._enabled):
        dict.__setitem__(task.config, "_enabled", enabled)
        return
    try:
        if enabled:
            task.enable()
        else:
            task.disable()
    except Exception as e:  # noqa: BLE001 — 设备未就绪等场景仍要落到目标状态
        _note(f"触发任务 {task_key(task)} 状态切换异常：{type(e).__name__}: {e}")
    finally:
        task._enabled = enabled
        dict.__setitem__(task.config, "_enabled", enabled)


# ── 状态快照 ──────────────────────────────────────────────────────────

def snapshot(executor) -> dict:
    current = executor.current_task
    trigger_tasks = list(executor.trigger_tasks or [])
    return {
        "paused": bool(executor.paused),
        "current": task_key(current) if current is not None else None,
        "currentIsTrigger": bool(current is not None and current in trigger_tasks),
        "triggers": [
            {"key": task_key(task), "enabled": bool(task.enabled)}
            for task in trigger_tasks
        ],
        "onetimeQueue": [task_key(task) for task in list(executor.onetime_task_queue or [])],
    }


def emit_state(executor, force: bool = False) -> None:
    global _last_state
    encoded = json.dumps(snapshot(executor), ensure_ascii=False, sort_keys=True)
    if not force and encoded == _last_state:
        return
    _last_state = encoded
    _emit(MARKER_STATE + encoded)


# ── 命令处理 ──────────────────────────────────────────────────────────

def _set_overlay(enabled: bool) -> None:
    # og.app 是 OK(config) 初始化出的 HeadlessApp 实例；set_overlay_setting
    # 置 ok_config['use_overlay'] 并懒创建（get_overlay_view）/关闭 Win32GdiOverlay，
    # 任务后续 draw_boxes 即时生效，无需重启进程。
    from ok import og

    app = getattr(og, "app", None)
    if app is None:
        raise RuntimeError("app is not ready")
    app.set_overlay_setting("boxes", enabled)
    _emit(MARKER_OVERLAY_ON if enabled else MARKER_OVERLAY_OFF)


def _apply_startup_overlay(enabled: bool) -> None:
    """Sync the native overlay's position and report the host's chosen state."""
    try:
        from ok import og

        og.app.sync_overlay_source()
        _emit(MARKER_OVERLAY_ON if enabled else MARKER_OVERLAY_OFF)
    except Exception as e:  # noqa: BLE001
        _note(f"调试浮层启用失败：{type(e).__name__}: {e}")


#: 项目自建全局配置 store 的模块名候选 —— main() 里按项目声明发现后填充；
#: 尚未填充（如单测直接调）时退回历史默认名。见 project_store 模块。
_PROJECT_STORE_MODULES = [project_store.LEGACY_STORE_MODULE]


def resolve_group_config(executor, group_name: str):
    """全局配置组解析：先框架 GlobalConfig，失败再探测项目自建 store。

    ok-end-field / OK-AzurPromilia 的自定义全局配置（战斗/键位/滑索）由项目自建
    store 管理（模块级 get_global_config，接口与框架同形），不在框架 GlobalConfig
    注册表里 —— store 模块**按项目自己的声明定位**（见 project_store），不硬编码路径。
    """
    try:
        return executor.global_config.get_config(group_name)
    except Exception:  # noqa: BLE001 — 转入项目 store 探测
        pass
    for module_name in _PROJECT_STORE_MODULES:
        try:
            module = importlib.import_module(module_name)
        except Exception:  # noqa: BLE001 — 项目没有自建 store 是常态
            continue
        getter = getattr(module, "get_global_config", None)
        if callable(getter):
            return getter(group_name)
    raise ValueError(f"unknown global config group: {group_name}")


def _apply_gparams(executor, argument: str) -> None:
    """更新全局配置组并即时生效。

    结构 {"组名": {key: value}}。走 Config.__setitem__（会落沙箱盘）—— 全局配置组
    的修改应当持久，与任务覆盖「只改内存」不同：全局组没有 save patch 的还原语义，
    且插件 UI 显示的就是这份持久值。组不存在时 raise，由 handle_command 回传错误。
    """
    if not argument:
        return
    try:
        parsed = json.loads(argument)
    except Exception as e:  # noqa: BLE001 — 回传给宿主展示
        raise ValueError(f"invalid gparams payload: {e}")
    if not isinstance(parsed, dict):
        raise ValueError("gparams payload must be an object")
    touched = []
    for group_name, values in parsed.items():
        if not isinstance(values, dict):
            raise ValueError(f"group {group_name} payload must be an object")
        gconfig = resolve_group_config(executor, str(group_name))
        for key, value in values.items():
            gconfig[key] = value
        touched.append(f"{group_name}({len(values)})")
    if touched:
        _note("全局配置组已更新并落沙箱：" + "、".join(touched))


def _apply_params(executor, argument: str) -> None:
    """整体替换参数覆盖表，并即时应用到已加载的任务实例。

    宿主每次推送的是**全量**覆盖表，所以这里做替换而不是合并 —— 合并会让用户清掉的
    覆盖值一直留着；本次被移除的覆盖键会即时还原为沙箱磁盘值或首次覆盖前基线。
    """
    global _overrides
    if not argument:
        return
    try:
        parsed = json.loads(argument)
    except Exception as e:  # noqa: BLE001 — 回传给宿主展示
        raise ValueError(f"invalid params payload: {e}")
    if not isinstance(parsed, dict):
        raise ValueError("params payload must be an object")
    _overrides = {str(key): value for key, value in parsed.items() if isinstance(value, dict)}
    for task in executor.get_all_tasks():
        apply_overrides_to(task)


def _request_stop(ok) -> None:
    try:
        ok.task_executor.stop()
    except Exception:  # noqa: BLE001 — 兜底直接置退出事件
        ok.exit_event.set()


def handle_command(ok, line: str) -> None:
    executor = ok.task_executor
    verb, _, argument = line.strip().partition(" ")
    verb = verb.strip().lower()
    argument = argument.strip()
    if not verb:
        return
    try:
        if verb in ("trigger_enable", "trigger_disable"):
            task = resolve_task(executor, argument)
            if task not in executor.trigger_tasks:
                raise ValueError(f"not a trigger task: {argument}")
            set_trigger_enabled(task, verb == "trigger_enable")
        elif verb == "onetime_enqueue":
            task = resolve_task(executor, argument)
            if task not in executor.onetime_tasks:
                raise ValueError(f"not a one-time task: {argument}")
            # 与 StartController._mark_task_enabled 一致：置启用 + 清信息 + 入队
            task._enabled = True
            if hasattr(task, "info_clear"):
                task.info_clear()
            if not executor.enqueue_onetime_task(task):
                raise ValueError(f"failed to enqueue: {argument}")
        elif verb == "task_disable":
            executor.stop_current_task()
        elif verb == "params":
            _apply_params(executor, argument)
        elif verb == "gparams":
            _apply_gparams(executor, argument)
        elif verb == "pause":
            # executor.pause()：置 paused 标志并唤醒执行循环；任务在下一次取 frame
            # 时挂起。已处于暂停时返回 None（幂等），同样回标记让宿主同步状态。
            executor.pause()
            _emit(MARKER_PAUSED)
        elif verb == "resume":
            # executor.start()：executor.paused=False 并补正 pause_end_time。
            executor.start()
            _emit(MARKER_RESUMED)
        elif verb in ("overlay_on", "overlay_off"):
            _set_overlay(verb == "overlay_on")
        elif verb == "stop":
            _request_stop(ok)
            return
        else:
            raise ValueError(f"unknown command: {verb}")
    except Exception as e:  # noqa: BLE001 — 回传给宿主展示
        _emit(f"{MARKER_ERROR}{type(e).__name__}: {e}")
        return
    emit_state(executor, force=True)


def start_stdin_listener(commands, cancel) -> None:
    """Read commands without mutating tasks during runtime initialization."""

    def listen() -> None:
        try:
            for line in iter_command_lines(sys.stdin, cancel):
                if line.strip():
                    commands.put(line)
                    if line.strip().lower() == "stop":
                        cancel.set()
        except Exception as error:  # noqa: BLE001 — 保留输入错误供宿主排查
            _emit(f"{MARKER_ERROR}stdin {type(error).__name__}: {error}")

    threading.Thread(target=listen, name="ok-toolkit-stdin", daemon=True).start()


# ── 启动与退出 ────────────────────────────────────────────────────────

def read_overrides() -> None:
    global _overrides
    raw = os.environ.get("OK_LANG_HINTS_INJECT", "")
    if not raw:
        return
    try:
        parsed = json.loads(raw)
    except Exception:
        return
    if isinstance(parsed, dict):
        _overrides = {str(key): value for key, value in parsed.items() if isinstance(value, dict)}


def read_startup_triggers() -> set:
    raw = os.environ.get("OK_TOOLKIT_TRIGGERS", "")
    if not raw:
        return set()
    try:
        parsed = json.loads(raw)
    except Exception:
        return set()
    if not isinstance(parsed, list):
        return set()
    return {str(item) for item in parsed if isinstance(item, str)}


def shutdown(ok, code: int = 0) -> None:
    try:
        if ok is not None:
            ok.exit_event.set()
    except Exception:  # noqa: BLE001
        pass
    _emit(MARKER_STOPPED)
    sys.stdout.flush()
    # ok.quit() 在部分项目（SoundContext 等线程未退出）会永久阻塞，导致宿主只能强杀；
    # 标记已输出，直接退出进程。
    os._exit(code)


def main() -> None:
    parser = argparse.ArgumentParser(description="ok-script 常驻执行器（headless）")
    parser.add_argument("--config-module", default="src.config", help="config 模块路径，如 src.config 或 config")
    args, extra_args = parser.parse_known_args()
    if extra_args and extra_args[0] == "--":
        extra_args = extra_args[1:]

    saved_argv = sys.argv[:]
    project_dir = os.path.abspath(os.getcwd())
    # Project resource helpers resolve paths relative to argv[0], including in
    # background services long after OK() returns. Keep the project entry point
    # and framework arguments for the entire session, including startup patches.
    sys.argv = [os.path.join(project_dir, "main.py"), "--headless", *extra_args]
    sys.path.insert(0, project_dir)
    ok = None
    exit_code = 0
    try:
        _emit(MARKER_CONNECTING)
        read_overrides()
        os.environ[RUN_DIR_ENV] = resolve_run_dir(project_dir)

        # Seed resolvable paths and redirect before importing project modules,
        # including Config/store instances created during config imports.
        selection = select_runtime_config_module(project_dir, args.config_module)
        config_sources = read_config_selection_sources(project_dir, selection)
        source_folder = detect_config_folder(project_dir, config_path=selection.source_path)
        deferred_seeds = None
        try:
            require_static_config_folder(selection)
        except ConfigResolutionError:
            # A nontransparent wrapper can change its folder only at runtime.
            # Do not seed its provisional static folder or read a stale baseline.
            deferred_seeds = _DeferredConfigSeeds()
        sandbox_config = {"config_folder": source_folder}
        apply_config_sandbox(sandbox_config, deferred_seeds=deferred_seeds)

        project_config = load_project_config(project_dir)
        declared_before = startup_hooks(project_config, "beforeConfigImport")
        run_startup_hooks(
            declared_before or discover_pre_config_hooks(project_dir),
            "import config 之前",
        )
        # Environment preparation must precede the first framework import.
        add_config_source = install_config_path_patch(source_folder, deferred_seeds=deferred_seeds)
        install_override_patch()
        install_trigger_persistence_patch()
        install_override_save_patch()

        runtime_config, runtime_module = import_config_selection(project_dir, selection, config_sources)
        if (select_runtime_config_module(project_dir, args.config_module) != selection
                or runtime_module != args.config_module):
            raise ConfigResolutionError("config_changed_during_executor_startup")
        if deferred_seeds is not None:
            deferred_seeds.confirm()
        config = copy_config_containers(runtime_config)
        # Already-opened Config instances have seeded their folders. Do not
        # overwrite their sandbox writes when reconciling the imported value.
        add_config_source(str(config.get("config_folder") or "configs"))
        config.update(sandbox_config)
        config["check_mutex"] = False
        config["gui"] = None
        config["use_gui"] = False
        selected_locale = os.environ.get("OK_TOOLKIT_LOCALE")
        if selected_locale:
            config["locale"] = selected_locale

        global _PROJECT_STORE_MODULES
        _PROJECT_STORE_MODULES = project_store.store_modules(config, project_dir)
        declared_after = startup_hooks(project_config, "afterConfigImport")
        if declared_after:
            run_startup_hooks(declared_after, "OK(config) 之前", config)
        else:
            install_project_startup_patches(args.config_module, config)

        overlay_requested = os.environ.get("OK_TOOLKIT_USE_OVERLAY", "").strip().lower() in ("1", "true", "yes")
        if overlay_requested:
            config["use_overlay"] = True

        from ok import OK
        from task_visibility import install_all_registered_tasks

        install_all_registered_tasks(config.get("locale"))
        ok = OK(config)
        # The IDE owns its debug-overlay toggle. Prevent a copied project _ok
        # preference from overriding it during native initialize_overlay().
        dict.__setitem__(ok.headless_app.ok_config, "use_overlay", overlay_requested)
        executor = ok.task_executor
        enabled_keys = read_startup_triggers()
        for task in executor.trigger_tasks:
            wanted = task_key(task) in enabled_keys
            task._enabled = wanted
            dict.__setitem__(task.config, "_enabled", wanted)

        commands = queue.Queue()
        cancel = threading.Event()
        start_stdin_listener(commands, cancel)
        if not start_framework_runtime(ok, cancel=cancel):
            if not cancel.is_set() and not ok.exit_event.is_set():
                raise RuntimeError("executor failed to start")
            return

        _apply_startup_overlay(overlay_requested)
        _emit(MARKER_READY)
        emit_state(executor, force=True)
        capture = getattr(ok.device_manager, "capture_method", None)
        window = getattr(ok.device_manager, "hwnd_window", None)
        _note("runtime=" + json.dumps({
            "entry": sys.argv[0],
            "startup": "OK.start_runtime/StartController.start",
            "configFolder": config["config_folder"],
            "capture": type(capture).__name__ if capture else None,
            "hwnd": getattr(window, "hwnd", None),
            "size": [getattr(window, "width", None), getattr(window, "height", None)],
            "tasks": [len(executor.onetime_tasks), len(executor.trigger_tasks)],
        }, ensure_ascii=False))

        # Commands and state emission have one owner. In particular, resume or
        # enqueue cannot race ahead of project runtime/service initialization.
        while not ok.exit_event.is_set():
            try:
                line = commands.get(timeout=STATE_HEARTBEAT)
            except queue.Empty:
                pass
            else:
                handle_command(ok, line)
            emit_state(executor)
    except KeyboardInterrupt:
        if ok is not None:
            _request_stop(ok)
    except Exception as e:  # noqa: BLE001 — host must receive startup/import errors too
        exit_code = 1
        _emit(f"{MARKER_ERROR}{type(e).__name__}: {e}")
        if isinstance(e, TimeoutError):
            import faulthandler
            faulthandler.dump_traceback(file=sys.stderr, all_threads=True)
    finally:
        try:
            shutdown(ok, exit_code)
        finally:
            sys.argv = saved_argv


if __name__ == "__main__":
    main()
