# -*- coding: utf-8 -*-
"""Configuration AST regressions compared with real Python imports and CLI output."""
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

from _test_tmp import make_tmp_tempdir

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import probe_task_schemas as schemas  # noqa: E402
import probe_window_config as probe  # noqa: E402


class ConfigAstBindingsTest(unittest.TestCase):
    def write(self, project, files):
        for relative, content in files.items():
            destination = project / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(content if isinstance(content, bytes) else content.encode("utf-8"))

    def cli(self, project, script="probe_window_config.py"):
        result = subprocess.run([sys.executable, str(ROOT / script), str(project)],
                                capture_output=True, text=True, encoding="utf-8", timeout=10)
        lines = result.stdout.strip().splitlines()
        self.assertTrue(lines, result.stderr)
        return result.returncode, json.loads(lines[-1])

    def actual(self, project, statement, expression):
        result = subprocess.run([sys.executable, "-c", "import json, sys\n" + statement
                                 + "\nprint(json.dumps(" + expression + "))"],
                                cwd=project, capture_output=True, text=True, encoding="utf-8", timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout.strip().splitlines()[-1])

    def assert_resolution_error(self, project):
        for script in ("probe_window_config.py", "parse_config_tasks.py"):
            with self.subTest(script=script):
                code, result = self.cli(project, script)
                self.assertEqual(code, 1, result)
                self.assertFalse(result["ok"])
                self.assertEqual(result.get("error_code"), "CONFIG_RESOLUTION_FAILED")
                self.assertNotIn("config_module", result)
                self.assertNotIn("onetime", result)

    def test_python_source_encoding_is_respected_by_all_ast_readers(self):
        for encoding, title in (("cp936", "游戏"), ("latin-1", "café"), ("utf-8-sig", "游戏")):
            with self.subTest(encoding=encoding), make_tmp_tempdir("config-source-encoding") as tmp:
                project = Path(tmp)
                cookie = "utf-8" if encoding == "utf-8-sig" else encoding
                source = (f"# coding: {cookie}\n# {title}\nconfig = {{'windows': {{'title': {title!r}}},"
                          "'template_matching': {'template_folder': 'assets/templates'},"
                          "'template_tab': {'label_enum_relative_path': 'Labels.py'},"
                          "'onetime_tasks': [('tasks.demo', 'Demo')] }\n")
                self.write(project, {
                    "main.py": (f"# coding: {cookie}\n# {title}\nfrom app.settings import config\n").encode(encoding),
                    "app/__init__.py": "", "app/settings.py": source.encode(encoding),
                })
                actual = self.actual(project, "import main", "main.config")
                code, result = self.cli(project)
                self.assertEqual(code, 0, result)
                self.assertEqual(result["title"], actual["windows"]["title"])
                config_path = str(project / "app/settings.py")
                self.assertEqual(probe._extract_config_dict_keys(config_path)["title"], title)
                self.assertEqual(probe._extract_template_matching_keys(config_path)["template_folder"], "assets/templates")
                self.assertEqual(probe._extract_template_tab_keys(config_path)["label_enum_relative_path"], "Labels.py")
                code, tasks = self.cli(project, "parse_config_tasks.py")
                self.assertEqual(code, 0, tasks)
                self.assertEqual(tasks["onetime"][0]["class"], "Demo")

    def test_invalid_source_encoding_is_a_structured_resolution_failure(self):
        for target in ("main.py", "app/settings.py", "config.py"):
            for invalid in (b"# coding: utf-8\n# \xff\nconfig = {}\n", b"# coding: unknown-encoding\nconfig = {}\n"):
                with self.subTest(target=target, invalid=invalid), make_tmp_tempdir("config-invalid-encoding") as tmp:
                    project = Path(tmp)
                    files = {"config.py": "config = {}\n"}
                    if target != "config.py":
                        files.update({"main.py": "from app.settings import config\n", "app/settings.py": "config = {}\n"})
                    files[target] = invalid
                    self.write(project, files)
                    self.assert_resolution_error(project)

    def test_only_statically_reachable_entrypoint_imports_are_considered(self):
        branches = (
            "if False:\n    from removed import config\n",
            "if 0:\n    from removed import config\n",
            "if True:\n    from app.settings import config\nelse:\n    from removed import config\n",
            "if False:\n    import removed.config\nelse:\n    from app.settings import config\n",
            "def later():\n    if False:\n        from removed import config\n    else:\n        from app.settings import config\n    return config\n",
        )
        for branch in branches:
            with self.subTest(branch=branch), make_tmp_tempdir("config-unreachable-import") as tmp:
                project = Path(tmp)
                self.write(project, {"main.py": "from app.settings import config\n" + branch,
                                     "app/settings.py": "config = {'windows': {'title': 'Game'}}\n"})
                actual = self.actual(project, "import main", "main.config['windows']['title']")
                code, result = self.cli(project)
                self.assertEqual(code, 0, result)
                self.assertEqual(result["title"], actual)

    def test_possible_delayed_imports_still_fail_closed(self):
        for body in ("def later():\n    from removed import config\n",
                     "enabled = False\nif enabled:\n    from removed import config\n"):
            with self.subTest(body=body), make_tmp_tempdir("config-delayed-import") as tmp:
                project = Path(tmp)
                self.write(project, {"main.py": "from app.settings import config\n" + body,
                                     "app/settings.py": "config = {}\n"})
                self.assert_resolution_error(project)

    def test_direct_module_reexports_follow_final_binding_without_child_fallback(self):
        for wrapper, relative_import in (("app/config.py", "from .settings import config\n"),
                                         ("app/config/__init__.py", "from ..settings import config\n")):
            for final_own in (False, True):
                with self.subTest(wrapper=wrapper, final_own=final_own), make_tmp_tempdir("config-direct-reexport") as tmp:
                    project = Path(tmp)
                    own = "config = {'windows': {'title': 'Wrapper'}}\n"
                    self.write(project, {"main.py": "import app.config\n", "app/__init__.py": "",
                                         wrapper: relative_import + own if final_own else own + relative_import,
                                         "app/settings.py": "config = {'windows': {'title': 'Settings'}}\n",
                                         "app/config/config.py": "config = {'windows': {'title': 'Wrong child'}}\n"})
                    actual = self.actual(project, "import app.config", "app.config.config['windows']['title']")
                    code, result = self.cli(project)
                    self.assertEqual(code, 0, result)
                    self.assertEqual(result["title"], actual)
                    self.assertEqual(Path(result["config_path"]), project / (wrapper if final_own else "app/settings.py"))

    def test_direct_module_requires_its_own_config_binding(self):
        for source in ("pass\n", "config = None\n", "config = {}\ndel config\n",
                       "def make():\n    return {}\nconfig = make()\n",
                       "config = {}\ncondition = True\nif condition:\n    config = dict()\n"):
            with self.subTest(source=source), make_tmp_tempdir("config-direct-unknown") as tmp:
                project = Path(tmp)
                self.write(project, {"main.py": "import app.config\n", "app/__init__.py": "",
                                     "app/config/__init__.py": source, "app/config/config.py": "config = {}\n",
                                     "config.py": "config = {}\n"})
                self.assert_resolution_error(project)

    def test_direct_reexport_cycle_is_rejected(self):
        with make_tmp_tempdir("config-direct-cycle") as tmp:
            project = Path(tmp)
            self.write(project, {"main.py": "import app.config\n", "app/__init__.py": "",
                                 "app/config.py": "from .settings import config\n",
                                 "app/settings.py": "from .config import config\n"})
            actual = subprocess.run([sys.executable, "-c", "import app.config"], cwd=project,
                                    capture_output=True, text=True, encoding="utf-8", timeout=10)
            self.assertNotEqual(actual.returncode, 0)
            self.assertIn("ImportError", actual.stderr)
            self.assert_resolution_error(project)

    def test_task_registry_uses_only_final_dict_and_final_keys(self):
        with make_tmp_tempdir("config-final-tasks") as tmp:
            project = Path(tmp)
            self.write(project, {"config.py":
                "config = {'onetime_tasks': [('tasks.old', 'Old')]}\n"
                "unused = {'onetime_tasks': [('tasks.other', 'Other')]}\n"
                "def local():\n    config = {'onetime_tasks': [('tasks.local', 'Local')]}\n"
                "config = {'onetime_tasks': [('tasks.shadowed', 'Shadowed')],\n"
                "          'nested': {'onetime_tasks': [('tasks.nested', 'Nested')]},\n"
                "          'onetime_tasks': (('tasks.current', 'Current'), ['tasks.list', 'List']),\n"
                "          'trigger_tasks': [('tasks.trigger', 'Trigger')]}\n"})
            actual = self.actual(project, "import config", "config.config")
            code, result = self.cli(project, "parse_config_tasks.py")
            self.assertEqual(code, 0, result)
            for key, kind in (("onetime_tasks", "onetime"), ("trigger_tasks", "trigger")):
                self.assertEqual(result[kind], [{"module": module, "class": cls, "kind": kind}
                                                for module, cls in actual[key]])

    def test_unknown_final_task_binding_does_not_report_ready(self):
        with make_tmp_tempdir("config-unknown-final-tasks") as tmp:
            project = Path(tmp)
            self.write(project, {"config.py": "config = {'onetime_tasks': [('tasks.old', 'Old')]}\nconfig = dict()\n"})
            code, result = self.cli(project, "parse_config_tasks.py")
            self.assertEqual(code, 1, result)
            self.assertEqual(result.get("error_code"), "CONFIG_RESOLUTION_FAILED")
            self.assertNotIn("onetime", result)

    def test_static_probes_do_not_execute_the_selected_module(self):
        with make_tmp_tempdir("config-static-only") as tmp:
            project = Path(tmp)
            self.write(project, {"main.py": "import app.config\n", "app/__init__.py": "",
                                 "app/config.py": "from .settings import config\n",
                                 "app/settings.py": "from pathlib import Path\nPath('executed').write_text('unsafe')\n"
                                 "config = {'windows': {'title': 'Game'}, 'onetime_tasks': [('tasks.current', 'Current')]}\n"})
            for script in ("probe_window_config.py", "parse_config_tasks.py"):
                code, result = self.cli(project, script)
                self.assertEqual(code, 0, result)
                self.assertFalse((project / "executed").exists())

    def test_fuzzy_context_entry_cannot_replace_an_approved_translation(self):
        approved = 'msgid "Open"\nmsgstr "Approved"\n\n'
        fuzzy = '#, fuzzy\nmsgctxt "menu"\nmsgid "Open"\nmsgstr "Unreviewed"\n\n'
        for content, expected in ((approved + fuzzy, "Approved"), (fuzzy + approved, "Approved"), (fuzzy, "Open")):
            with self.subTest(content=content), make_tmp_tempdir("config-po-context") as tmp:
                project = Path(tmp)
                self.write(project, {"i18n/en_US/LC_MESSAGES/ok.po": content})
                catalog = schemas.load_po_catalog(str(project), "en_US")
                with patch.object(schemas, "_QT_TRANSLATOR", None):
                    self.assertEqual(schemas.translated(catalog, "Open"), expected)


if __name__ == "__main__":
    unittest.main()
