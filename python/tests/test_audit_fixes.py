# -*- coding: utf-8 -*-
"""Python 侧审阅修复回归测试：覆盖参数保存与还原、元组任务解析、坏任务隔离、PO 解析与浮层截图目录隔离。"""
import importlib.util
import io
import json
import os
import re
import subprocess
import sys
import textwrap
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from _test_tmp import make_tmp_tempdir

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))


def _load_module(alias: str, filename: str):
    spec = importlib.util.spec_from_file_location(alias, ROOT / filename)
    module = importlib.util.module_from_spec(spec)
    sys.modules[alias] = module
    spec.loader.exec_module(module)
    return module


class AuditFixesTest(unittest.TestCase):
    def test_override_save_patch_keeps_missing_disk_keys_protected_and_reverts_cleanly(self):
        executor = _load_module("audit_run_executor", "run_executor.py")
        with make_tmp_tempdir("ok-override-save") as tmp:
            cfg_file = Path(tmp) / "DemoTask.json"

            file_mod = types.ModuleType("ok.util.file")

            def read_json_file(path):
                p = Path(path)
                if not p.is_file():
                    return None
                return json.loads(p.read_text(encoding="utf-8"))

            file_mod.read_json_file = read_json_file

            class FakeConfig(dict):
                def __init__(self, config_file, defaults):
                    super().__init__(defaults)
                    self.config_file = str(config_file)
                    self.default = dict(defaults)

                def save_file(self):
                    Path(self.config_file).write_text(
                        json.dumps(dict(self), ensure_ascii=False), encoding="utf-8"
                    )

            cfg_mod = types.ModuleType("ok.util.config")
            cfg_mod.Config = FakeConfig

            class DemoTask:
                pass

            DemoTask.__module__ = "src.tasks.demo"
            DemoTask.__name__ = "DemoTask"

            with patch.dict(
                sys.modules,
                {
                    "ok": types.ModuleType("ok"),
                    "ok.util": types.ModuleType("ok.util"),
                    "ok.util.file": file_mod,
                    "ok.util.config": cfg_mod,
                },
            ):
                executor.install_override_save_patch()
                task = DemoTask()
                task.default_config = {"count": 5, "last_run": 0}
                task.config = FakeConfig(cfg_file, task.default_config)

                # Apply override while DemoTask.json does not exist on disk yet.
                executor._overrides = {"src.tasks.demo::DemoTask": {"count": 99}}
                executor.apply_overrides_to(task)
                self.assertEqual(task.config["count"], 99)

                # First runtime save: count must NOT be written to disk, and must stay tracked.
                dict.__setitem__(task.config, "last_run", 1)
                task.config.save_file()
                first_saved = json.loads(cfg_file.read_text(encoding="utf-8"))
                self.assertNotIn("count", first_saved)
                self.assertEqual(first_saved["last_run"], 1)
                self.assertEqual(task.config["count"], 99)

                # Second runtime save: count must STILL not leak into DemoTask.json.
                dict.__setitem__(task.config, "last_run", 2)
                task.config.save_file()
                second_saved = json.loads(cfg_file.read_text(encoding="utf-8"))
                self.assertNotIn("count", second_saved)
                self.assertEqual(second_saved["last_run"], 2)
                self.assertEqual(task.config["count"], 99)

                # Clearing override restores initial baseline value (5) in memory immediately.
                executor._overrides = {}
                executor.apply_overrides_to(task)
                self.assertEqual(task.config["count"], 5)
                self.assertEqual(task.config["last_run"], 2)

    def test_parse_config_tasks_supports_tuples_and_custom_main_config_module(self):
        with make_tmp_tempdir("ok-parse-tasks") as tmp:
            project = Path(tmp)
            (project / "app").mkdir(parents=True)
            (project / "main.py").write_text(
                "from app.my_config import config\n", encoding="utf-8"
            )
            (project / "app" / "my_config.py").write_text(
                "config = {\n"
                "    'onetime_tasks': [\n"
                "        ('src.tasks.alpha', 'AlphaTask'),\n"
                "        ['src.tasks.beta', 'BetaTask'],\n"
                "    ],\n"
                "    'trigger_tasks': (\n"
                "        ('src.tasks.auto', 'AutoPickTask'),\n"
                "    ),\n"
                "}\n",
                encoding="utf-8",
            )
            proc = subprocess.run(
                [sys.executable, str(ROOT / "parse_config_tasks.py"), str(project)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                check=True,
            )
            payload = json.loads(proc.stdout.strip().splitlines()[-1])
            self.assertTrue(payload["ok"])
            self.assertEqual(payload["config_module"], "app.my_config")
            self.assertEqual(
                payload["onetime"],
                [
                    {"module": "src.tasks.alpha", "class": "AlphaTask", "kind": "onetime"},
                    {"module": "src.tasks.beta", "class": "BetaTask", "kind": "onetime"},
                ],
            )
            self.assertEqual(
                payload["trigger"],
                [{"module": "src.tasks.auto", "class": "AutoPickTask", "kind": "trigger"}],
            )

    def test_task_cli_preserves_resolution_failure_after_previous_success(self):
        with make_tmp_tempdir("task-config-resolution") as tmp:
            project = Path(tmp)
            entrypoint = project / "main.py"
            entrypoint.write_text("from selected_config import config\n", encoding="utf-8")
            (project / "selected_config.py").write_text(
                "config = {'onetime_tasks': [('tasks.demo', 'DemoTask')]}\n", encoding="utf-8"
            )
            # A successful earlier result is what the hosts may already have cached.
            initial = subprocess.run(
                [sys.executable, str(ROOT / "parse_config_tasks.py"), tmp],
                capture_output=True, text=True, encoding="utf-8", timeout=10,
            )
            self.assertEqual(initial.returncode, 0, initial.stderr)
            cached = json.loads(initial.stdout.strip().splitlines()[-1])
            self.assertEqual(cached["config_module"], "selected_config")
            self.assertEqual(cached["onetime"][0]["class"], "DemoTask")

            fallback = project / "src" / "config.py"
            fallback.parent.mkdir()
            marker = project / "unrelated-config-imported"
            fallback.write_text(
                "from pathlib import Path\n"
                f"Path({str(marker)!r}).write_text('wrong config')\n"
                "config = {'onetime_tasks': [('tasks.other', 'OtherTask')]}\n", encoding="utf-8"
            )
            for source, detail in (
                ("from missing_config import config\n", "missing_config"),
                ("from selected_config import config\nfrom src.config import config\n",
                 "ambiguous_config_imports"),
            ):
                entrypoint.write_text(source, encoding="utf-8")
                for script in ("parse_config_tasks.py", "probe_task_schemas.py"):
                    with self.subTest(script=script, declaration=source):
                        failed = subprocess.run(
                            [sys.executable, str(ROOT / script), tmp],
                            capture_output=True, text=True, encoding="utf-8", timeout=10,
                        )
                        self.assertEqual(failed.returncode, 1, failed.stdout + failed.stderr)
                        self.assertTrue(failed.stdout.strip(), failed.stderr)
                        response = json.loads(failed.stdout.strip().splitlines()[-1])
                        self.assertFalse(response["ok"])
                        self.assertEqual(response["error_code"], "CONFIG_RESOLUTION_FAILED")
                        self.assertIn(detail, response["error"])
                        self.assertNotIn("config_module", response)
                        self.assertNotIn("onetime", response)
                        self.assertNotIn("schemas", response)
                        self.assertFalse(marker.exists())

    def test_task_cli_keeps_ordinary_failures_unclassified(self):
        with make_tmp_tempdir("task-config-ordinary-error") as tmp:
            project = Path(tmp)
            # No declaration and no default configuration remains an ordinary failure.
            no_config = subprocess.run(
                [sys.executable, str(ROOT / "parse_config_tasks.py"), tmp],
                capture_output=True, text=True, encoding="utf-8", timeout=10,
            )
            self.assertEqual(no_config.returncode, 1)
            response = json.loads(no_config.stdout.strip().splitlines()[-1])
            self.assertFalse(response["ok"])
            self.assertNotIn("error_code", response)

            (project / "config.py").write_text("config = {}\n", encoding="utf-8")
            # The selected source is valid, but a runtime dependency is unavailable.
            # Force the same failure even when the test machine has ok-script installed.
            bootstrap = textwrap.dedent('''\
                import runpy
                import sys
                import types
                sys.modules["ok"] = types.ModuleType("ok")
                sys.argv = sys.argv[1:]
                runpy.run_path(sys.argv[0], run_name="__main__")
            ''')
            unavailable = subprocess.run(
                [sys.executable, "-c", bootstrap, str(ROOT / "probe_task_schemas.py"), tmp],
                capture_output=True, text=True, encoding="utf-8", timeout=10,
            )
            self.assertEqual(unavailable.returncode, 1)
            response = json.loads(unavailable.stdout.strip().splitlines()[-1])
            self.assertFalse(response["ok"])
            self.assertIn("ModuleNotFoundError", response["error"])
            self.assertIn("ok.util", response["error"])
            self.assertNotIn("error_code", response)

    def test_config_consumers_reject_missing_declaration_before_cached_import(self):
        from probe_window_config import ConfigResolutionError

        with make_tmp_tempdir("consumer-config-resolution") as tmp, patch.dict(sys.modules):
            project = Path(tmp)
            (project / "main.py").write_text("from missing_config import config\n", encoding="utf-8")
            (project / "config.py").write_text("config = {}\n", encoding="utf-8")
            # A prior import must not let either helper bypass the current declaration.
            for name in ("missing_config", "config", "src.config"):
                stale = types.ModuleType(name)
                stale.config = {"onetime_tasks": [("tasks.old", "OldTask")]}
                sys.modules[name] = stale
            overlay = _load_module("audit_overlay_missing_config", "overlay_host.py")
            probe = _load_module("audit_probe_missing_config", "probe_task_schemas.py")
            for consumer in (overlay._load_project_config, probe._import_project_config):
                with self.subTest(consumer=consumer.__name__), self.assertRaises(ConfigResolutionError):
                    consumer(tmp)

            result = subprocess.run(
                [sys.executable, str(ROOT / "overlay_host.py"), tmp],
                capture_output=True, text=True, encoding="utf-8", timeout=10,
            )
            self.assertEqual(result.returncode, 1)
            self.assertIn("ConfigResolutionError", result.stderr)
            self.assertIn("missing_config", result.stderr)
            self.assertNotIn("OK_TOOLKIT_OVERLAY_HOST_READY", result.stdout)

    def test_task_visibility_isolates_broken_tasks_without_aborting_healthy_ones(self):
        vis = _load_module("audit_task_vis", "task_visibility.py")

        class FakeTaskManager:
            def __init__(self):
                self.task_executor = object()
                self.app = object()
                self.scene = object()

            def init_tasks(self, task_classes):
                return []

        class HealthyTask:
            def after_init(self, executor=None, scene=None):
                self.ready = True

        def fake_init_class(module_name, class_name, **_kwargs):
            if class_name == "BrokenTask":
                raise RuntimeError("missing optional runtime dependency")
            return HealthyTask()

        tm_mod = types.ModuleType("ok.core.task_manager")
        tm_mod.TaskManager = FakeTaskManager
        clazz_mod = types.ModuleType("ok.util.clazz")
        clazz_mod.init_class_by_name = fake_init_class

        with patch.dict(
            sys.modules,
            {
                "ok": types.ModuleType("ok"),
                "ok.core": types.ModuleType("ok.core"),
                "ok.core.task_manager": tm_mod,
                "ok.util": types.ModuleType("ok.util"),
                "ok.util.clazz": clazz_mod,
            },
        ):
            vis.install_all_registered_tasks("zh_CN")
            mgr = FakeTaskManager()
            loaded = mgr.init_tasks([
                ("src.tasks.bad", "BrokenTask"),
                ("src.tasks.good", "HealthyTask"),
            ])
            self.assertEqual(len(loaded), 1)
            self.assertTrue(getattr(loaded[0], "ready", False))
            self.assertEqual(len(mgr.init_task_errors), 1)
            self.assertEqual(mgr.init_task_errors[0][0], "src.tasks.bad::BrokenTask")
            self.assertIn("missing optional runtime dependency", mgr.init_task_errors[0][1])

    def test_load_po_catalog_skips_fuzzy_and_handles_plural_and_msgctxt(self):
        probe = _load_module("audit_probe_schemas", "probe_task_schemas.py")
        with make_tmp_tempdir("ok-po-catalog") as tmp:
            po_dir = Path(tmp) / "i18n" / "en_US" / "LC_MESSAGES"
            po_dir.mkdir(parents=True)
            (po_dir / "ok.po").write_text(
                '#, fuzzy\n'
                'msgid "Draft Label"\n'
                'msgstr "Wrong Draft"\n\n'
                'msgctxt "menu"\n'
                '"_sub"\n'
                'msgid "Start"\n'
                'msgstr "Launch"\n\n'
                'msgid "Retry"\n'
                'msgid_plural "Retries"\n'
                '"_extra"\n'
                'msgstr[0] "One Retry"\n'
                'msgstr[1] "Many Retries"\n',
                encoding="utf-8",
            )
            catalog = probe.load_po_catalog(tmp, "en_US")
            # Fuzzy entry falls back to original msgid instead of unverified msgstr
            self.assertEqual(catalog.get("Draft Label"), "Draft Label")
            # msgctxt multiline does not pollute msgid
            self.assertEqual(catalog.get("Start"), "Launch")
            # msgid_plural multiline does not pollute singular msgid, and msgstr[0] is read
            self.assertEqual(catalog.get("Retry"), "One Retry")

    def test_connect_game_compiles_regex_title_only_when_flagged(self):
        connect = _load_module("audit_connect_game", "connect_game.py")
        compiled = connect._compile_title({"title": "^Endfield.*", "title_is_regex": True})
        self.assertIsInstance(compiled, re.Pattern)
        self.assertEqual(compiled.pattern, "^Endfield.*")
        flagged = connect._compile_title({
            "title": "^game$", "title_is_regex": True,
            "title_regex_flags": int(re.IGNORECASE | re.MULTILINE),
        })
        self.assertIsNotNone(flagged.search("prefix\nGAME"))

        literal = connect._compile_title({"title": "Endfield (64-bit)", "title_is_regex": False})
        self.assertIsInstance(literal, str)
        self.assertEqual(literal, "Endfield (64-bit)")

    def test_connect_rejects_unknown_title_before_selecting_same_exe_launcher(self):
        import probe_window_config  # Load before replacing stdout for the JSON response.

        connect = _load_module("audit_connect_unresolved", "connect_game.py")
        devices = type("Devices", (dict,), {})(connect.DEVICES_DEFAULTS)
        devices.save_file = Mock()
        config_type = Mock(return_value=devices)
        find = Mock(return_value=("Launcher", 456, "game.exe", 0, 0, 640, 480, []))
        config_mod = types.ModuleType("ok.util.config")
        config_mod.Config = config_type
        window_mod = types.ModuleType("ok.util.window")
        window_mod.find_hwnd = find
        process_mod = types.ModuleType("win32process")
        process_mod.GetWindowThreadProcessId = Mock(return_value=(1, 2))
        with make_tmp_tempdir("connect-unresolved-title") as tmp, \
             patch.dict(sys.modules, {"ok.util.config": config_mod, "ok.util.window": window_mod,
                                      "win32process": process_mod}), \
             patch.object(sys, "path", list(sys.path)), patch.object(connect.os, "chdir"):
            config = Path(tmp) / "config.py"
            for expression in ('re.compile("^game$", runtime_flags())', 'runtime_title()'):
                config.write_text(
                    'config = {"windows": {"exe": ["game.exe"], "title": ' + expression + '}}\n'
                    'raise AssertionError("project code must not execute")\n', encoding="utf-8")
                response = io.StringIO()
                with self.subTest(title=expression), patch.object(sys, "argv", ["connect_game.py", tmp]), \
                     patch.object(sys, "stdout", response), self.assertRaises(SystemExit) as stopped:
                    connect.main()
                self.assertEqual(stopped.exception.code, 1)
                self.assertEqual(json.loads(response.getvalue()), {"ok": False, "error": "WINDOW_TITLE_UNRESOLVED"})
                find.assert_not_called()
                config_type.assert_not_called()
                devices.save_file.assert_not_called()

            # A confirmed connection remains disconnectable when matching configuration is unresolved.
            connected_folder = str(Path(tmp) / "confirmed-state")
            with patch.object(sys, "argv", ["connect_game.py", tmp, "--disconnect", "--devices-folder", connected_folder]), \
                 patch.object(sys, "stdout", io.StringIO()):
                connect.main()
            devices.save_file.assert_called_once()
            self.assertEqual(config_type.call_args.kwargs["folder"], os.path.realpath(connected_folder))
            find.assert_not_called()

            for fields in ('', ', "title": None'):
                config.write_text('config = {"windows": {"exe": ["game.exe"]' + fields + '}}\n', encoding="utf-8")
                response = io.StringIO()
                with self.subTest(fields=fields), patch.object(sys, "argv", ["connect_game.py", tmp]), \
                     patch.object(sys, "stdout", response):
                    connect.main()
                self.assertEqual(find.call_args.args[:2], (None, ["game.exe"]))
                self.assertEqual(json.loads(response.getvalue())["hwnd"], 456)

    def test_connect_accepts_main_class_only_but_rejects_top_class_only(self):
        import probe_window_config

        connect = _load_module("audit_connect_class_only", "connect_game.py")
        devices = type("Devices", (dict,), {})(connect.DEVICES_DEFAULTS)
        devices.save_file = Mock()
        config_mod = types.ModuleType("ok.util.config")
        config_mod.Config = Mock(return_value=devices)
        window_mod = types.ModuleType("ok.util.window")
        window_mod.find_hwnd = Mock(return_value=("Game", 123, "game.exe", 0, 0, 640, 480, []))
        process_mod = types.ModuleType("win32process")
        process_mod.GetWindowThreadProcessId = Mock(return_value=(1, 2))
        with make_tmp_tempdir("connect-class-only") as tmp, \
             patch.dict(sys.modules, {"ok.util.config": config_mod, "ok.util.window": window_mod,
                                      "win32process": process_mod}), \
             patch.object(sys, "path", list(sys.path)), patch.object(connect.os, "chdir"), \
             patch.object(sys, "argv", ["connect_game.py", tmp]):
            config = Path(tmp) / "config.py"
            config.write_text('config = {"windows": {"hwnd_class": "GameWnd", "top_hwnd_class": "OverlayWnd"}}\n',
                              encoding="utf-8")
            response = io.StringIO()
            with patch.object(sys, "stdout", response):
                connect.main()
            self.assertTrue(json.loads(response.getvalue())["ok"])
            self.assertEqual(window_mod.find_hwnd.call_args.args[:2], (None, []))
            self.assertEqual(window_mod.find_hwnd.call_args.kwargs,
                             {"class_name": "GameWnd", "top_hwnd_class": "OverlayWnd"})
            self.assertEqual(devices["selected_hwnd"], 123)

            for windows in ({}, {"top_hwnd_class": "OverlayWnd"}):
                config.write_text('config = ' + repr({"windows": windows}) + '\n', encoding="utf-8")
                window_mod.find_hwnd.reset_mock()
                devices.save_file.reset_mock()
                with self.subTest(windows=windows), patch.object(sys, "stdout", io.StringIO()), \
                     self.assertRaises(SystemExit) as stopped:
                    connect.main()
                self.assertEqual(stopped.exception.code, 1)
                window_mod.find_hwnd.assert_not_called()
                devices.save_file.assert_not_called()

    def test_connect_cli_preserves_declared_config_resolution_error(self):
        with make_tmp_tempdir("connect-missing-config") as tmp:
            project = Path(tmp)
            (project / "main.py").write_text('from missing_config import config\n', encoding="utf-8")
            # An unrelated fallback must not hide the declared source failure.
            (project / "config.py").write_text('config = {"windows": {"exe": ["game.exe"]}}\n', encoding="utf-8")
            result = subprocess.run([sys.executable, str(ROOT / "connect_game.py"), tmp],
                                    capture_output=True, text=True, encoding="utf-8", timeout=10)
            self.assertEqual(result.returncode, 1)
            response = json.loads(result.stdout.strip().splitlines()[-1])
            self.assertFalse(response["ok"])
            self.assertEqual(response["error_code"], "CONFIG_RESOLUTION_FAILED")
            self.assertIn("missing_config", response["error"])
            self.assertFalse((project / "configs" / "devices.json").exists())

    def test_selected_package_config_imports_for_overlay_and_schema(self):
        for relative_path, main_text, module_name in (
            ("src/config/__init__.py", "", "src.config"),
            ("config/__init__.py", "", "config"),
            ("audit_settings/custom/__init__.py", "from audit_settings.custom import config\n", "audit_settings.custom"),
        ):
            with self.subTest(path=relative_path), make_tmp_tempdir("ok-package-config") as tmp:
                project = Path(tmp)
                config_path = project / relative_path
                config_path.parent.mkdir(parents=True)
                config_path.write_text('from .values import marker\nconfig = {"marker": marker}\n', encoding="utf-8")
                config_path.with_name("values.py").write_text('marker = "selected package"\n', encoding="utf-8")
                if main_text:
                    (project / "main.py").write_text(main_text, encoding="utf-8")
                with patch.object(sys, "path", [str(project), *sys.path]), patch.dict(sys.modules):
                    overlay = _load_module("audit_overlay_package", "overlay_host.py")
                    probe = _load_module("audit_probe_package", "probe_task_schemas.py")
                    self.assertEqual(overlay._load_project_config(tmp), {"marker": "selected package"})
                    loaded, selected_module = probe._import_project_config(tmp)
                    self.assertEqual(loaded, {"marker": "selected package"})
                    self.assertEqual(selected_module, module_name)

    def _run_overlay_host(self, failure):
        bootstrap = textwrap.dedent('''\
            import os
            from pathlib import Path
            import runpy
            import sys
            import threading
            import types

            script, project, failure = sys.argv[1:]
            ok = types.ModuleType("ok")
            ok.__path__ = []
            util = types.ModuleType("ok.util")
            util.__path__ = []
            file = types.ModuleType("ok.util.file")
            file.get_relative_path = lambda *parts: os.path.join(*parts)
            config = types.ModuleType("ok.util.config")
            config.Config = type("Config", (), {})

            def make_ok(cfg):
                # Model the framework's destructive screenshot-folder initialization.
                for item in Path(cfg["screenshots_folder"]).iterdir():
                    item.unlink()
                if failure == "initialize":
                    raise RuntimeError("injected initialization failure")
                return types.SimpleNamespace(exit_event=threading.Event())

            def set_overlay_setting(key, enabled):
                if enabled and failure == "enable":
                    raise RuntimeError("injected overlay enable failure")

            ok.OK = make_ok
            ok.og = types.SimpleNamespace(app=types.SimpleNamespace(set_overlay_setting=set_overlay_setting))
            ok.util = util
            util.file = file
            util.config = config
            sys.modules.update({"ok": ok, "ok.util": util, "ok.util.file": file, "ok.util.config": config})
            sys.argv = [script, project]
            runpy.run_path(script, run_name="__main__")
        ''')
        with make_tmp_tempdir("ok-overlay-host") as tmp:
            project = Path(tmp)
            screenshots = project / "screenshots"
            screenshots.mkdir()
            original = screenshots / "important.png"
            original.write_bytes(b"existing project screenshot")
            (project / "config.py").write_text(
                'config = {"screenshots_folder": "screenshots"}\n', encoding="utf-8"
            )
            result = subprocess.run(
                [sys.executable, "-c", bootstrap, str(ROOT / "overlay_host.py"), str(project), failure],
                input="quit\n", capture_output=True, text=True, encoding="utf-8", timeout=10,
            )
            self.assertEqual(original.read_bytes(), b"existing project screenshot")
            return result

    def test_overlay_host_reports_initialization_and_enable_failures(self):
        for failure in ("initialize", "enable"):
            with self.subTest(failure=failure):
                result = self._run_overlay_host(failure)
                self.assertEqual(result.returncode, 1)
                self.assertIn("Traceback", result.stderr)
                self.assertIn("injected", result.stderr)
                self.assertNotIn("OK_TOOLKIT_OVERLAY_HOST_READY", result.stdout)

    def test_overlay_host_normal_exit_preserves_project_screenshots(self):
        result = self._run_overlay_host("")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("OK_TOOLKIT_OVERLAY_HOST_READY", result.stdout)


if __name__ == "__main__":
    unittest.main()
