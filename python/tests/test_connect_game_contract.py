# -*- coding: utf-8 -*-
"""Connect/disconnect keep the selected window and device store bound together."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from _test_tmp import make_tmp_tempdir  # noqa: E402
import connect_game  # noqa: E402
from project_runtime import detect_config_folder  # noqa: E402


def write(project, relative, text):
    file = project / relative
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(text, encoding="utf-8")
    return file


def install_framework_fixture(project):
    # Only the external framework/Win32 boundary is substituted. The CLI,
    # configuration resolver, store choice and real devices.json writes run as-is.
    write(project, "ok/__init__.py", "")
    write(project, "ok/util/__init__.py", "")
    write(project, "ok/util/config.py", '''import json
from pathlib import Path
class Config(dict):
    def __init__(self, name, defaults, folder):
        super().__init__(defaults)
        self.path = Path(folder) / (name + ".json")
        if self.path.is_file():
            self.update(json.loads(self.path.read_text(encoding="utf-8")))
    def save_file(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(self), encoding="utf-8")
''')
    write(project, "ok/util/window.py", '''import json
import re
from pathlib import Path
def find_hwnd(title, exe_names, *args, **kwargs):
    Path("window-lookup.json").write_text(json.dumps({
        "title": title.pattern if isinstance(title, re.Pattern) else title,
        "regex": isinstance(title, re.Pattern), "exe": exe_names,
    }), encoding="utf-8")
    return ("Game", 101, "game.exe", 0, 0, 640, 480, [[101, 0, 0, 0, 0, 0, "Game"]])
''')
    write(project, "win32process.py", "def GetWindowThreadProcessId(hwnd): return (1, 2)\n")


def run_cli(project, *arguments):
    completed = subprocess.run(
        [sys.executable, str(ROOT / "connect_game.py"), str(project), *arguments],
        cwd=project, env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"},
        capture_output=True, text=True, encoding="utf-8", timeout=15,
    )
    response = json.loads(completed.stdout.strip().splitlines()[-1])
    return completed.returncode, response


class ConnectGameContractTest(unittest.TestCase):
    def test_title_none_empty_literal_and_empty_regex_are_distinct(self):
        self.assertIsNone(connect_game._compile_title({"title": None, "title_is_regex": True}))
        self.assertEqual(connect_game._compile_title({"title": "", "title_is_regex": False}), "")
        pattern = connect_game._compile_title({"title": "", "title_is_regex": True, "title_regex_flags": 2})
        self.assertIsInstance(pattern, re.Pattern)
        self.assertEqual(pattern.pattern, "")
        self.assertTrue(pattern.flags & re.IGNORECASE)
        with make_tmp_tempdir("connect-empty-pattern") as tmp:
            project = Path(tmp)
            install_framework_fixture(project)
            write(project, "config.py", 'import re\nconfig = {"windows": {"title": re.compile("")}}\n')
            code, response = run_cli(project)
            self.assertEqual(code, 0, response)
            lookup = json.loads((project / "window-lookup.json").read_text(encoding="utf-8"))
            self.assertEqual(lookup, {"title": "", "regex": True, "exe": None})

    def test_package_selection_drives_the_device_store(self):
        with make_tmp_tempdir("connect-package-store") as tmp:
            project = Path(tmp)
            install_framework_fixture(project)
            write(project, "main.py", "import app.config\n")
            write(project, "app/__init__.py", "")
            write(project, "app/config.py", 'config = {"windows": {"title": "Wrong file"}, "config_folder": "legacy"}\n')
            selected = write(project, "app/config/__init__.py", 'config = {"windows": {"title": "Package window"}, "config_folder": "state"}\nraise AssertionError("must not import config")\n')
            code, response = run_cli(project)
            self.assertEqual(code, 0, response)
            self.assertTrue((project / "state/devices.json").is_file(), response)
            self.assertFalse((project / "legacy/devices.json").exists())
            self.assertEqual(response["devices_folder"], os.path.realpath(project / "state"))
            self.assertEqual(detect_config_folder(project, "app.config", config_path=selected), "state")

    def test_disconnect_uses_the_confirmed_store_after_config_breaks(self):
        with make_tmp_tempdir("connect-bound-disconnect") as tmp:
            project = Path(tmp)
            install_framework_fixture(project)
            write(project, "config.py", 'config = {"windows": {"title": "Game"}, "config_folder": "old-state"}\n')
            code, response = run_cli(project)
            self.assertEqual(code, 0, response)
            device_file = project / "old-state/devices.json"
            connected = json.loads(device_file.read_text(encoding="utf-8"))
            self.assertEqual(connected["selected_hwnd"], 101)
            # An invalid declared source must reject new connections, even with
            # an otherwise valid, unrelated fallback still on disk.
            write(project, "main.py", "from missing_settings import config\n")
            code, response = run_cli(project)
            self.assertEqual(code, 1)
            self.assertEqual(response["error_code"], "CONFIG_RESOLUTION_FAILED")
            code, response = run_cli(project, "--disconnect", "--devices-folder", str(device_file.parent))
            self.assertEqual(code, 0, response)
            self.assertTrue(response["disconnected"])
            disconnected = json.loads(device_file.read_text(encoding="utf-8"))
            self.assertEqual(disconnected["selected_hwnd"], 0)
            self.assertEqual(disconnected["selected_exe"], "")
            self.assertEqual(disconnected["pc_full_path"], connected["pc_full_path"])
            self.assertFalse((project / "configs/devices.json").exists())

    def test_legacy_disconnect_must_not_guess_a_store_on_resolution_error(self):
        with make_tmp_tempdir("connect-legacy-store") as tmp:
            project = Path(tmp)
            install_framework_fixture(project)
            write(project, "main.py", "from missing_settings import config\n")
            saved = write(project, "configs/devices.json", '{"selected_hwnd": 999, "selected_exe": "keep.exe"}')
            before = saved.read_bytes()
            code, response = run_cli(project, "--disconnect")
            self.assertEqual(code, 1)
            self.assertIn("devices_folder", response["error"])
            self.assertEqual(saved.read_bytes(), before)

    def test_explicit_legacy_record_clears_the_original_fixed_store(self):
        with make_tmp_tempdir("connect-real-legacy-location") as tmp:
            project = Path(tmp)
            install_framework_fixture(project)
            # Released 92e4493 used this fixed path, even with custom config_folder.
            write(project, "config.py", 'config = {"windows": {"title": "Game"}, "config_folder": "custom"}\n')
            legacy = write(project, "configs/devices.json", '{"selected_hwnd": 101, "selected_exe": "game.exe", "pc_full_path": "game.exe"}')
            custom = write(project, "custom/devices.json", '{"selected_hwnd": 202, "selected_exe": "other.exe"}')
            custom_before = custom.read_bytes()
            code, response = run_cli(project, "--disconnect", "--legacy-devices")
            self.assertEqual(code, 0, response)
            self.assertEqual(json.loads(legacy.read_text(encoding="utf-8"))["selected_hwnd"], 0)
            self.assertEqual(custom.read_bytes(), custom_before)
            # This migration does not require the current config to remain valid.
            write(project, "main.py", "from missing_settings import config\n")
            code, response = run_cli(project, "--disconnect", "--legacy-devices")
            self.assertEqual(code, 0, response)

    def test_unconfirmed_disconnect_cannot_guess_the_current_configuration_store(self):
        with make_tmp_tempdir("connect-unconfirmed-location") as tmp:
            project = Path(tmp)
            install_framework_fixture(project)
            write(project, "config.py", 'config = {"windows": {"title": "Game"}, "config_folder": "custom"}\n')
            saved = write(project, "custom/devices.json", '{"selected_hwnd": 202, "selected_exe": "other.exe"}')
            before = saved.read_bytes()
            code, response = run_cli(project, "--disconnect")
            self.assertEqual(code, 1, response)
            self.assertIn("devices_folder", response["error"])
            self.assertEqual(saved.read_bytes(), before)
            self.assertFalse((project / "configs/devices.json").exists())

    def test_non_directory_device_store_is_rejected_before_framework_construction(self):
        for disconnect in (False, True):
            with self.subTest(disconnect=disconnect), make_tmp_tempdir("connect-preserve-file") as tmp:
                project = Path(tmp)
                install_framework_fixture(project)
                saved = write(project, "important.txt", "user data must survive")
                write(project, "config.py", 'config = {"windows": {"title": "Game"}, "config_folder": "important.txt"}\n')
                write(project, "ok/util/config.py", "from pathlib import Path\nclass Config(dict):\n"
                      "    def __init__(self, name, defaults, folder):\n"
                      "        Path('framework-constructor-called').write_text('called')\n"
                      "        raise AssertionError('must reject before Config can create its directory')\n")
                args = ("--disconnect", "--devices-folder", str(saved)) if disconnect else ()
                code, response = run_cli(project, *args)
                self.assertEqual(code, 1, response)
                self.assertIn("NotADirectoryError", response["error"])
                self.assertEqual(saved.read_text(encoding="utf-8"), "user data must survive")
                self.assertFalse((project / "framework-constructor-called").exists())
                self.assertFalse((project / "window-lookup.json").exists())

    def test_saved_store_must_be_absolute(self):
        with make_tmp_tempdir("connect-invalid-store") as tmp:
            project = Path(tmp)
            install_framework_fixture(project)
            write(project, "config.py", 'config = {"windows": {"title": "Game"}}\n')
            code, response = run_cli(project, "--disconnect", "--devices-folder", "unexpected")
            self.assertEqual(code, 1, response)
            self.assertFalse((project / "unexpected/devices.json").exists())
            self.assertFalse((project / "configs/devices.json").exists())

    def test_legacy_disconnect_does_not_guess_after_default_config_is_deleted(self):
        with make_tmp_tempdir("connect-deleted-default-config") as tmp:
            project = Path(tmp)
            install_framework_fixture(project)
            config = write(project, "config.py", 'config = {"windows": {"title": "Game"}, "config_folder": "old-state"}\n')
            code, response = run_cli(project)
            self.assertEqual(code, 0, response)
            device_file = project / "old-state/devices.json"
            before = device_file.read_bytes()
            config.unlink()
            code, response = run_cli(project, "--disconnect")
            self.assertEqual(code, 1, response)
            self.assertIn("devices_folder", response["error"])
            self.assertEqual(device_file.read_bytes(), before)
            self.assertFalse((project / "configs/devices.json").exists())
            code, response = run_cli(project, "--disconnect", "--devices-folder", str(device_file.parent))
            self.assertEqual(code, 0, response)
            self.assertEqual(json.loads(device_file.read_text(encoding="utf-8"))["selected_hwnd"], 0)


if __name__ == "__main__":
    unittest.main()
