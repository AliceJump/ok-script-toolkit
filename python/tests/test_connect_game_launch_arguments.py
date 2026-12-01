"""Exercise game launch arguments through the connection CLI without Windows or ok."""

import json
import os
import py_compile
import subprocess
import sys
import unittest
from pathlib import Path

from _test_tmp import make_tmp_tempdir


SCRIPT = Path(__file__).resolve().parents[1] / "connect_game.py"

# Keep project parsing, config imports and the CLI's exception handling real.
# Only the framework/Windows boundary and the polling delay are replaced.
RUN_CONNECT = r'''
import json
import runpy
import sys
import time
import types
from pathlib import Path

script, project, state, *flags = sys.argv[1:]
project = Path(project)
trace = project / "trace.jsonl"

def record(event, **values):
    with trace.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps({"event": event, **values}) + "\n")

class Config(dict):
    def __init__(self, name, defaults, folder):
        super().__init__(defaults)
        self.path = Path(folder) / (name + ".json")
        if self.path.exists():
            self.update(json.loads(self.path.read_text(encoding="utf-8")))

    def save_file(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(self), encoding="utf-8")
        record("save", values=dict(self))

searches = 0

def find_hwnd(*args, **kwargs):
    global searches
    searches += 1
    record("search")
    if state != "running" and searches == 1:
        return ("", 0, "", 0, 0, 0, 0, [])
    exe = str(project / "game.exe")
    return ("Game", 123, exe, 0, 0, 800, 600,
            [(123, 0, 0, 0, 0, 0, "Game window")])

def execute(path, arguments=None, start_method=None):
    record("execute", path=path, arguments=arguments, start_method=start_method)
    return True

def module(name, **values):
    result = types.ModuleType(name)
    result.__dict__.update(values)
    sys.modules[name] = result
    return result

module("ok", __path__=[])
module("ok.util", __path__=[])
module("ok.util.config", Config=Config)
module("ok.util.window", find_hwnd=find_hwnd)
module("ok.util.process", execute=execute, WINDOWS_START_METHOD_START="stub-start")
module("win32process", GetWindowThreadProcessId=lambda hwnd: (12, 456))
time.sleep = lambda seconds: None
sys.path.insert(0, str(Path(script).parent))
sys.argv = [script, str(project), *flags]
runpy.run_path(script, run_name="__main__")
'''


class ConnectGameLaunchArgumentsTest(unittest.TestCase):
    def setUp(self):
        self.temp = make_tmp_tempdir("connect-launch-arguments")
        self.addCleanup(self.temp.cleanup)
        self.project = Path(self.temp.name)
        (self.project / "game.exe").write_bytes(b"stub executable; never launched")
        (self.project / "configs").mkdir()
        (self.project / "configs" / "devices.json").write_text(
            json.dumps({"pc_full_path": str(self.project / "game.exe")}),
            encoding="utf-8",
        )

    def write_config(self, windows, preamble="", package=False):
        folder = self.project / "src" if package else self.project
        folder.mkdir(exist_ok=True)
        if package:
            (folder / "__init__.py").write_text("", encoding="utf-8")
        (folder / "config.py").write_text(
            preamble + "\nconfig = {'windows': {'exe': 'game.exe', " + windows + "}}\n",
            encoding="utf-8",
        )
        config_module = "src.config" if package else "config"
        (self.project / "main.py").write_text(
            f"from {config_module} import config\n", encoding="utf-8"
        )

    def connect(self, *flags, running=False):
        trace = self.project / "trace.jsonl"
        trace.write_text("", encoding="utf-8")
        completed = subprocess.run(
            [sys.executable, "-c", RUN_CONNECT, str(SCRIPT), str(self.project),
             "running" if running else "start", *flags],
            cwd=self.project,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=10,
        )
        lines = [line for line in completed.stdout.splitlines() if line.strip()]
        self.assertTrue(lines, completed.stderr)
        payload = json.loads(lines[-1])
        events = [json.loads(line) for line in trace.read_text(encoding="utf-8").splitlines()]
        return completed, payload, events

    def assert_launch(self, expected):
        completed, payload, events = self.connect()
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertTrue(payload.get("ok"), payload)
        self.assertTrue(payload.get("started"), payload)
        launches = [event for event in events if event["event"] == "execute"]
        self.assertEqual(len(launches), 1, events)
        self.assertEqual(launches[0]["arguments"], expected)
        self.assertEqual(launches[0]["path"], str(self.project / "game.exe"))
        self.assertEqual(launches[0]["start_method"], "stub-start")

    def test_native_string_preserves_quotes_and_internal_spaces(self):
        arguments = '--profile "玩家 one"  --data="C:\\Game Data\\profile"'
        self.write_config(f"'launch_arguments': {arguments!r}")
        self.assert_launch(arguments)

    def test_native_field_takes_precedence_over_legacy_args(self):
        self.write_config("'launch_arguments': '--native', 'args': '--legacy'")
        self.assert_launch("--native")

    def test_final_configuration_arguments_replace_initial_declaration(self):
        for initial, amendment in (
            ("", "config['windows']['launch_arguments'] = '--later'\n"),
            ("'launch_arguments': '--initial'",
             "config['windows'].update({'launch_arguments': '--later'})\n"),
            ("'launch_arguments': '--initial'",
             "config = {'windows': {'exe': 'game.exe', 'launch_arguments': '--later'}}\n"),
        ):
            with self.subTest(amendment=amendment):
                self.write_config(initial)
                with (self.project / "config.py").open("a", encoding="utf-8") as stream:
                    stream.write(amendment)
                self.assert_launch("--later")

    def test_explicit_empty_native_field_does_not_restore_legacy_args(self):
        for value in ("None", "''"):
            with self.subTest(value=value):
                self.write_config(f"'launch_arguments': {value}, 'args': '--legacy'")
                self.assert_launch(None)

    def test_legacy_strings_and_lists_remain_supported(self):
        for value, expected in (
            ('--old="space name"', '--old="space name"'),
            (["--legacy", "--mode=one"], "--legacy --mode=one"),
        ):
            with self.subTest(value=value):
                self.write_config(f"'args': {value!r}")
                self.assert_launch(expected)

    def test_no_arguments_launches_without_parameters(self):
        self.write_config("")
        self.assert_launch(None)

    def test_callback_reads_current_settings_once_per_launch(self):
        self.write_config(
            "'launch_arguments': launch",
            "from pathlib import Path\n"
            "def launch():\n"
            "    with Path('calls.txt').open('a', encoding='utf-8') as stream:\n"
            "        stream.write('called\\n')\n"
            "    return Path('settings.txt').read_text(encoding='utf-8')\n",
        )
        for arguments in ("--account=first", "--account=second"):
            (self.project / "settings.txt").write_text(arguments, encoding="utf-8")
            self.assert_launch(arguments)
        self.assertEqual(
            (self.project / "calls.txt").read_text(encoding="utf-8").splitlines(),
            ["called", "called"],
        )

    def test_lambda_and_string_reference_are_resolved(self):
        for expression, preamble in (
            ("lambda: '--lambda'", ""),
            ("START_ARGUMENTS", "START_ARGUMENTS = '--reference'\n"),
        ):
            with self.subTest(expression=expression):
                self.write_config(f"'launch_arguments': {expression}", preamble)
                self.assert_launch("--lambda" if not preamble else "--reference")

    def test_callback_can_use_relative_imports_from_selected_config(self):
        self.write_config(
            "'launch_arguments': launch",
            "from .launch_settings import launch\n",
            package=True,
        )
        (self.project / "src" / "launch_settings.py").write_text(
            "def launch():\n    return '--package-config'\n", encoding="utf-8"
        )
        self.assert_launch("--package-config")

    def test_dynamic_arguments_read_current_source_despite_stale_bytecode(self):
        self.write_config(
            "'launch_arguments': launch",
            "def launch():\n    return '--old'\n",
        )
        source = self.project / "config.py"
        original_stat = source.stat()
        py_compile.compile(str(source), doraise=True)
        source.write_text(source.read_text(encoding="utf-8").replace("--old", "--new"),
                          encoding="utf-8")
        os.utime(source, ns=(original_stat.st_atime_ns, original_stat.st_mtime_ns))
        self.assert_launch("--new")

    def test_pure_wrapper_uses_runtime_export_and_keeps_callback_lazy(self):
        self.write_config(
            "'launch_arguments': launch",
            "import sys\n"
            "from pathlib import Path\n"
            "Path('imported.txt').write_text('imported', encoding='utf-8')\n"
            "def launch():\n"
            "    assert sys.modules['config'].config is config\n"
            "    with Path('called.txt').open('a', encoding='utf-8') as stream:\n"
            "        stream.write('called\\n')\n"
            "    return '--wrapped'\n",
        )
        (self.project / "config.py").rename(self.project / "settings.py")
        (self.project / "config.py").write_text("from settings import config\n", encoding="utf-8")
        completed, payload, events = self.connect(running=True)
        self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
        self.assertTrue(payload.get("ok"), payload)
        self.assertFalse(any(event["event"] == "execute" for event in events), events)
        self.assertFalse((self.project / "imported.txt").exists())
        self.assertFalse((self.project / "called.txt").exists())
        self.assert_launch("--wrapped")
        self.assertEqual((self.project / "called.txt").read_text(encoding="utf-8"), "called\n")

    def test_config_import_and_callback_resolve_resources_from_project_entry(self):
        (self.project / "import-arguments.txt").write_text(
            "--import=project", encoding="utf-8"
        )
        (self.project / "callback-arguments.txt").write_text(
            "--callback=project", encoding="utf-8"
        )
        self.write_config(
            "'launch_arguments': launch",
            "import sys\n"
            "from pathlib import Path\n"
            "import_arguments = (Path(sys.argv[0]).parent / 'import-arguments.txt').read_text(encoding='utf-8')\n"
            "def launch():\n"
            "    callback_arguments = (Path(sys.argv[0]).parent / 'callback-arguments.txt').read_text(encoding='utf-8')\n"
            "    return import_arguments + ' ' + callback_arguments\n",
        )
        self.assert_launch("--import=project --callback=project")

    def test_callback_returning_none_does_not_restore_legacy_args(self):
        self.write_config("'launch_arguments': lambda: None, 'args': '--legacy'")
        self.assert_launch(None)

    def test_callback_exception_prevents_execution_and_is_reported(self):
        self.write_config(
            "'launch_arguments': launch, 'args': '--legacy'",
            "def launch():\n    raise RuntimeError('launch callback failed')\n",
        )
        completed, payload, events = self.connect()
        self.assertNotEqual(completed.returncode, 0)
        self.assertFalse(payload.get("ok"), payload)
        self.assertIn("launch callback failed", payload.get("error", ""))
        self.assertFalse(any(event["event"] == "execute" for event in events), events)

    def test_config_import_error_prevents_execution_and_is_reported(self):
        self.write_config(
            "'launch_arguments': launch, 'args': '--legacy'",
            "raise RuntimeError('config import failed')\n"
            "def launch():\n    return '--unreachable'\n",
        )
        completed, payload, events = self.connect()
        self.assertNotEqual(completed.returncode, 0)
        self.assertFalse(payload.get("ok"), payload)
        self.assertIn("config import failed", payload.get("error", ""))
        self.assertFalse(any(event["event"] == "execute" for event in events), events)

    def test_invalid_native_arguments_prevent_execution(self):
        for expression in ("123", "['--invalid-list']", "lambda: ['--invalid-list']"):
            with self.subTest(expression=expression):
                self.write_config(f"'launch_arguments': {expression}, 'args': '--legacy'")
                completed, payload, events = self.connect()
                self.assertNotEqual(completed.returncode, 0)
                self.assertFalse(payload.get("ok"), payload)
                self.assertTrue(payload.get("error"), payload)
                self.assertFalse(any(event["event"] == "execute" for event in events), events)

    def test_connected_and_disconnect_paths_do_not_import_or_call_config(self):
        self.write_config(
            "'launch_arguments': launch",
            "from pathlib import Path\n"
            "Path('imported.txt').write_text('imported', encoding='utf-8')\n"
            "def launch():\n"
            "    Path('called.txt').write_text('called', encoding='utf-8')\n"
            "    return '--dynamic'\n",
        )
        devices_folder = None
        for running in (True, False):
            flags = () if running else ("--disconnect", "--devices-folder", devices_folder)
            with self.subTest(flags=flags, running=running):
                completed, payload, events = self.connect(*flags, running=running)
                self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
                self.assertTrue(payload.get("ok"), payload)
                self.assertFalse(any(event["event"] == "execute" for event in events), events)
                self.assertFalse((self.project / "imported.txt").exists())
                self.assertFalse((self.project / "called.txt").exists())
                if running:
                    devices_folder = payload["devices_folder"]


if __name__ == "__main__":
    unittest.main()
