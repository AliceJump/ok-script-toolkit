# -*- coding: utf-8 -*-
"""Configuration AST regressions compared with real Python imports and CLI output."""
import importlib
import json
import os
from pathlib import Path
import py_compile
import subprocess
import sys
import unittest
from unittest.mock import patch

from _test_tmp import make_tmp_tempdir

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import probe_task_schemas as schemas  # noqa: E402
import probe_window_config as probe  # noqa: E402
import project_runtime as runtime  # noqa: E402
from project_runtime import detect_config_folder  # noqa: E402


class ConfigAstBindingsTest(unittest.TestCase):
    def write(self, project, files):
        for relative, content in files.items():
            destination = project / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(content if isinstance(content, bytes) else content.encode("utf-8"))

    def cli(self, project, script="probe_window_config.py", env=None):
        result = subprocess.run([sys.executable, str(ROOT / script), str(project)],
                                capture_output=True, text=True, encoding="utf-8", timeout=10, env=env)
        lines = result.stdout.strip().splitlines()
        self.assertTrue(lines, result.stderr)
        return result.returncode, json.loads(lines[-1])

    def actual(self, project, statement, expression, env=None):
        result = subprocess.run([sys.executable, "-c", "import json, sys\n" + statement
                                 + "\nprint(json.dumps(" + expression + "))"],
                                cwd=project, capture_output=True, text=True, encoding="utf-8", timeout=10, env=env)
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

    def test_entrypoint_config_changes_are_rejected_without_running_main(self):
        mutations = (
            "install_mask(config)\n",
            "alias = config\ninstall_mask(alias)\n",
            "config['blur_area'] = mask\n",
            "alias = config\nalias['blur_area'] = mask\n",
            "config.update(blur_area=mask)\n",
            "def OK(value):\n    install_mask(value)\nOK(config)\n",
        )
        for mutation in mutations:
            with self.subTest(mutation=mutation), make_tmp_tempdir("config-entry-mutation") as tmp:
                project = Path(tmp)
                self.write(project, {"settings.py": "config = {'windows': {'title': 'Game'}}\n",
                    "main.py": "from settings import config\n"
                    "mask = lambda w, h: [(0, 0, 1, 1)]\n"
                    "def install_mask(value):\n    value['blur_area'] = mask\n" + mutation})
                self.assertTrue(self.actual(project, "import main", "callable(main.config['blur_area'])"))
                self.assert_resolution_error(project)

    def test_entrypoint_allows_verified_framework_calls_and_unrelated_setup(self):
        startups = (
            "if __name__ == '__main__':\n    import ok\n    ok = ok.OK(config)\n    ok.start()\n",
            "if __name__ == '__main__':\n    from ok import OK\n    config = config\n    ok = OK(config)\n",
            "from ok import OK\napp = OK(config)\napp.start()\n",
            "from ok import OK as Application\nApplication(config).start()\n",
            "import ok as framework\nframework.OK(config=config).start()\n",
            "from ok import OK\nif __name__ == '__main__':\n    OK(config).start()\n",
        )
        for startup in startups:
            with self.subTest(startup=startup), make_tmp_tempdir("config-entry-startup") as tmp:
                project = Path(tmp)
                self.write(project, {"settings.py": "config = {'windows': {'title': 'Game'}}\n",
                    "main.py": "from settings import config\n"
                    "def unused():\n    install_mask(config)\n"
                    "prepare_unrelated_resources()\nalias = config\nalias = 1\nprint(alias)\n" + startup
                    + "raise AssertionError('entrypoint must not execute')\n"})
                code, result = self.cli(project)
                self.assertEqual(code, 0, result)
                self.assertEqual(result['title'], 'Game')

    def test_guarded_rebindings_and_escapes_still_fail(self):
        for setup in ("config = other", "config = alias = config", "alias = config; alias.update(x=1)",
                      "unknown(config)", "import ok; ok = other; ok.OK(config)",
                      "from ok import OK; OK = other; OK(config)",
                      "from other import OK; OK(config)", "import ok; ok.OK(unknown(config))",
                      "import ok; ok.OK = other; ok.OK(config)", "from ok import OK; from other import *; OK(config)"):
            with self.subTest(setup=setup), make_tmp_tempdir("config-guard") as tmp:
                project = Path(tmp)
                self.write(project, {"settings.py": "config = {}",
                    "main.py": "if __name__ == '__main__':\n    from settings import config\n"
                               "    config = config\n    " + setup + "\n"})
                self.assert_resolution_error(project)
                self.assertFalse(probe.probe_project_config(tmp, templates_only=True)["ok"])

    def test_templates_only_does_not_relax_capture_filters(self):
        with make_tmp_tempdir("config-templates-only") as tmp:
            project = Path(tmp)
            self.write(project, {"main.py": "if __name__ == '__main__':\n    from config import config\n"
                "    from ok import OK\n    config = config\n    ok = OK(config)\n",
                "config.py": "import re, os\nconfig = {"
                "'windows': {'exe': 'Game.exe', 'top_hwnd_class': [re.compile('Dialog'), 'Button']},"
                "'template_matching': {'template_folder': os.path.join('assets', 'templates')}}\n"
                "raise AssertionError('never run config')\n"})
            self.assertFalse(probe.probe_project_config(tmp)["ok"])
            result = probe.probe_project_config(tmp, templates_only=True)
            self.assertTrue(result["ok"], result)
            self.assertNotIn("exe", result)
            self.assertEqual(result["template_folder"], os.path.join("assets", "templates"))

    def test_runtime_module_reexport_reloads_cached_parent_and_child_together(self):
        with make_tmp_tempdir("config-runtime-parent") as tmp:
            project = Path(tmp)
            self.write(project, {"config/__init__.py": "from . import config\n",
                                "config/config.py": "config = {'windows': {'title': 'Game'}}\n"})
            result = self.actual(project,
                f"sys.path.insert(0, {str(ROOT)!r})\n"
                "import config\nold_child = config.config\nold_child.config['windows']['title'] = 'Cached'\n"
                "from probe_window_config import _resolve_config_selection\n"
                "from project_runtime import import_config_selection\n"
                f"selection = _resolve_config_selection({str(project)!r})\n"
                f"value, identity = import_config_selection({str(project)!r}, selection)\n",
                "{'title': value['windows']['title'], 'identity': identity, "
                "'child_replaced': sys.modules['config'].config is not old_child, "
                "'same_dict': sys.modules['config'].config.config is value}")
            self.assertEqual(result, {'title': 'Game', 'identity': 'config',
                                      'child_replaced': True, 'same_dict': True})

    def test_pure_wrapper_import_preserves_lazy_launch_arguments(self):
        with make_tmp_tempdir("config-wrapper-launch-arguments") as tmp:
            project = Path(tmp)
            self.write(project, {
                "config.py": "from settings import config\n",
                "settings.py": "calls = 0\n"
                               "def launch_arguments():\n"
                               "    global calls\n"
                               "    calls += 1\n"
                               "    raise AssertionError('launch callback must stay lazy')\n"
                               "config = {'windows': {'title': 'Game', 'launch_arguments': launch_arguments}}\n",
            })
            result = self.actual(project,
                f"sys.path.insert(0, {str(ROOT)!r})\n"
                "from probe_window_config import _resolve_config_selection\n"
                "from project_runtime import import_config_selection, require_static_config_folder\n"
                f"selection = _resolve_config_selection({str(project)!r})\n"
                "require_static_config_folder(selection)\n"
                f"value, identity = import_config_selection({str(project)!r}, selection)\n",
                "{'title': value['windows']['title'], 'identity': identity, "
                "'callable': callable(value['windows']['launch_arguments']), "
                "'same_callback': value['windows']['launch_arguments'] is sys.modules['settings'].launch_arguments, "
                "'calls': sys.modules['settings'].calls}")
            self.assertEqual(result, {'title': 'Game', 'identity': 'config',
                                      'callable': True, 'same_callback': True, 'calls': 0})

    def test_launch_only_amendments_preserve_static_source_and_runtime_values(self):
        amendments = (
            ("config['windows']['launch_arguments'] = '--later'", 'launch_arguments', '--later', False),
            ("config['windows'].update({'launch_arguments': '--later'})", 'launch_arguments', '--later', False),
            ("config['windows']['args'] = ['--legacy', 'value']", 'args', ['--legacy', 'value'], False),
            ("config['windows'].update({'args': '--legacy'})", 'args', '--legacy', False),
            ("config['windows'].update({'launch_arguments': ARGUMENTS})", 'launch_arguments', '--named', False),
            ("config['windows']['launch_arguments'] = launch", 'launch_arguments', None, True),
            ("config['windows'].update({'launch_arguments': lambda: launch()})", 'launch_arguments', None, True),
        )
        for amendment, key, expected, is_callback in amendments:
            with self.subTest(amendment=amendment), make_tmp_tempdir("config-launch-amendment") as tmp:
                project = Path(tmp)
                self.write(project, {
                    "config.py": "from settings import config\n",
                    "settings.py": "calls = 0\nARGUMENTS = '--named'\n"
                                   "def launch():\n"
                                   "    global calls\n"
                                   "    calls += 1\n"
                                   "    raise AssertionError('launch callback must stay lazy')\n"
                                   "config = {'windows': {'title': 'Game', 'launch_arguments': '--initial'}}\n"
                                   + amendment + "\n",
                })
                code, static = self.cli(project)
                self.assertEqual(code, 0, static)
                self.assertEqual(static['title'], 'Game')
                self.assertEqual(Path(static['config_path']), project / 'settings.py')
                result = self.actual(project,
                    f"sys.path.insert(0, {str(ROOT)!r})\n"
                    "from probe_window_config import _resolve_config_selection\n"
                    "from project_runtime import import_config_selection, require_static_config_folder\n"
                    f"selection = _resolve_config_selection({str(project)!r})\n"
                    "require_static_config_folder(selection)\n"
                    f"config, identity = import_config_selection({str(project)!r}, selection)\n"
                    f"value = config['windows'][{key!r}]\n",
                    "{'identity': identity, 'value': None if callable(value) else value, "
                    "'callable': callable(value), 'calls': sys.modules['settings'].calls}")
                self.assertEqual(result, {'identity': 'config', 'value': expected,
                                          'callable': is_callback, 'calls': 0})

    def test_launch_amendments_do_not_allow_other_or_indirect_config_changes(self):
        amendments = (
            "config['windows'][field] = '--later'",
            "config['windows'].update({'launch_arguments': '--later', 'title': 'Other'})",
            "config['windows'].update({'args': '--later', 'exe': 'other.exe'})",
            "config['windows'].update({'launch_arguments': '--later', **extra})",
            "config['windows'].update({'launch_arguments': '--later'}, title='Other')",
            "config['windows'] = {'launch_arguments': '--later'}",
            "config['config_folder'] = 'other'",
            "config['onetime_tasks'] = []",
            "config['windows']['launch_arguments'] = config['windows']['title'] = '--later'",
            "config['windows']['launch_arguments'] = config['windows'].update({'title': 'Other'})",
            "config['windows'].update({'launch_arguments': config.update({'config_folder': 'other'})})",
            "config['windows']['launch_arguments'] = alter()",
            "config['windows']['launch_arguments'] = lambda value=alter(): value",
            "config['windows']['launch_arguments'] = (config := {'windows': {'title': 'Other'}})",
        )
        for amendment in amendments:
            with self.subTest(amendment=amendment), make_tmp_tempdir("config-launch-unsafe-amendment") as tmp:
                project = Path(tmp)
                self.write(project, {
                    "main.py": "from settings import config\n",
                    "settings.py": "field = 'title'\nextra = {'title': 'Other'}\n"
                                   "def alter():\n"
                                   "    config['windows']['title'] = 'Other'\n"
                                   "    return '--later'\n"
                                   "config = {'windows': {'title': 'Game'}}\n" + amendment + "\n",
                    "config.py": "config = {'windows': {'title': 'Wrong fallback'}}\n",
                })
                self.assert_resolution_error(project)

    def test_launch_amendments_in_entrypoints_or_reexports_remain_rejected(self):
        for location in ('main.py', 'config.py'):
            for amendment in ("config['windows']['launch_arguments'] = '--later'\n",
                              "config['windows'].update({'args': '--later'})\n"):
                with self.subTest(location=location, amendment=amendment), make_tmp_tempdir("config-launch-wrapper") as tmp:
                    project = Path(tmp)
                    files = {"settings.py": "config = {'windows': {'title': 'Game'}}\n",
                             "main.py": "from config import config\n",
                             "config.py": "from settings import config\n"}
                    files[location] += amendment
                    self.write(project, files)
                    self.assert_resolution_error(project)

    def test_namespace_parent_added_after_selection_is_rejected_before_execution(self):
        with make_tmp_tempdir("config-runtime-namespace") as tmp:
            project = Path(tmp)
            self.write(project, {"main.py": "from namespace_settings.settings import config\n"
                                           "raise AssertionError('main must not run')\n",
                                "namespace_settings/settings.py": "config = {'windows': {'title': 'Game'}}\n"})
            result = self.actual(project,
                f"sys.path.insert(0, {str(ROOT)!r})\n"
                "from pathlib import Path\n"
                "from probe_window_config import _resolve_config_selection, ConfigResolutionError\n"
                "from project_runtime import import_config_selection, read_config_selection_sources\n"
                f"project = {str(project)!r}\nselection = _resolve_config_selection(project)\n"
                "sources = read_config_selection_sources(project, selection)\n"
                "Path('namespace_settings/__init__.py').write_text(\"from pathlib import Path\\nPath('executed').touch()\\n\")\n"
                "try:\n    import_config_selection(project, selection, sources)\n    rejected = False\n"
                "except ConfigResolutionError:\n    rejected = True\n",
                "{'rejected': rejected, 'executed': Path('executed').exists()}")
            self.assertEqual(result, {'rejected': True, 'executed': False})

    def test_same_dictionary_parent_exports_are_verified_without_changing_runtime_identity(self):
        for change in ('mask', 'window', 'folder', 'unrelated'):
            with self.subTest(change=change), make_tmp_tempdir("config-parent-contract") as tmp:
                project = Path(tmp)
                mutation = {"mask": "c['blur_area'] = lambda w, h: [(0, 0, 1, 1)]",
                            "window": "c['windows']['title'] = 'Other'",
                            "folder": "c['config_folder'] = 'other-data'"}.get(change)
                parent = ("from .settings import config\ndef setup(c):\n    " + mutation + "\nsetup(config)\n"
                          if mutation else "from .helper import marker\n")
                self.write(project, {"main.py": "from parent_config.settings import config\n"
                                               "raise AssertionError('main must not execute')\n",
                    "parent_config/__init__.py": parent, "parent_config/helper.py": "marker = 1\n",
                    "parent_config/settings.py": "config = {'windows': {'title': 'Game'}, 'config_folder': 'data'}\n"})
                result = self.actual(project,
                    f"sys.path.insert(0, {str(ROOT)!r})\n"
                    "from probe_window_config import _resolve_config_selection, ConfigResolutionError\n"
                    "from project_runtime import import_config_selection, require_static_config_folder\n"
                    f"selection = _resolve_config_selection({str(project)!r})\n"
                    "try:\n    require_static_config_folder(selection)\n    folder_confirmed = True\n"
                    "except ConfigResolutionError:\n    folder_confirmed = False\n"
                    "try:\n"
                    f"    value, identity = import_config_selection({str(project)!r}, selection)\n"
                    "    result = {'identity': identity, 'mask': callable(value.get('blur_area'))}\n"
                    "except ConfigResolutionError as error:\n    result = {'error': str(error)}\n"
                    "result['folder_confirmed'] = folder_confirmed\n",
                    "result")
                self.assertEqual(result['folder_confirmed'], change == 'unrelated')
                if change in ('window', 'folder'):
                    self.assertIn('wrapper_changed_static_config', result['error'])
                else:
                    self.assertEqual(result['identity'], 'parent_config.settings')
                    self.assertEqual(result['mask'], change == 'mask')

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

    def test_external_config_imports_do_not_select_a_project_config(self):
        for statement in ("import logging.config", "from logging import config"):
            for explicit in (False, True):
                with self.subTest(statement=statement, explicit=explicit), make_tmp_tempdir("config-external-import") as tmp:
                    project = Path(tmp)
                    module = "app.settings" if explicit else "config"
                    self.write(project, {
                        "main.py": statement + "\n" + (f"from {module} import config\n" if explicit else ""),
                        module.replace(".", "/") + ".py": "config = {'windows': {'title': 'Project game'}}\n",
                    })
                    actual = self.actual(project, f"import main\nimport {module} as selected", "selected.config")
                    code, result = self.cli(project)
                    self.assertEqual(code, 0, result)
                    self.assertEqual(result["title"], actual["windows"]["title"])
                    code, result = self.cli(project, "parse_config_tasks.py")
                    self.assertEqual(code, 0, result)
                    self.assertEqual(result["config_module"], module)

        with make_tmp_tempdir("config-external-only") as tmp:
            project = Path(tmp)
            self.write(project, {"main.py": "import logging.config\nfrom logging import config\n"})
            code, result = self.cli(project)
            self.assertEqual(code, 1, result)
            self.assertNotIn("error_code", result, "No local declaration must retain the manual-input path")

    def test_external_top_level_lookup_does_not_execute_packages(self):
        for statement in ("import installed_tool.config", "from installed_tool import config"):
            with self.subTest(statement=statement), make_tmp_tempdir("config-installed-package") as tmp:
                root = Path(tmp)
                project, installed = root / "project", root / "installed"
                marker = root / "package-executed"
                self.write(installed, {
                    "installed_tool/__init__.py": f"from pathlib import Path\nPath({str(marker)!r}).write_text('imported')\n",
                    "installed_tool/config.py": "setting = True\n",
                })
                self.write(project, {"main.py": statement + "\n", "config.py": "config = {'windows': {'title': 'Local'}}\n"})
                env = {**os.environ, "PYTHONPATH": str(installed)}
                self.actual(project, "import main", "True", env=env)
                self.assertTrue(marker.exists())
                marker.unlink()
                code, result = self.cli(project, env=env)
                self.assertEqual(code, 0, result)
                self.assertEqual(result["title"], "Local")
                self.assertFalse(marker.exists(), "Static discovery must not import an installed parent package")

    def test_project_namespace_directory_does_not_shadow_a_regular_external_package(self):
        for statement in ("import logging.config", "from logging import config"):
            for local_child in (False, True):
                with self.subTest(statement=statement, local_child=local_child), make_tmp_tempdir("config-namespace-priority") as tmp:
                    project = Path(tmp)
                    self.write(project, {"main.py": statement + "\n", "logging/placeholder.txt": "namespace only",
                                         "config.py": "config = {'windows': {'title': 'Project'}}\n"})
                    if local_child:
                        self.write(project, {"logging/config.py": "config = {'windows': {'title': 'Wrong namespace'}}\n"})
                    actual = self.actual(project, "import main\nimport logging.config", "logging.config.__file__")
                    self.assertFalse(Path(actual).is_relative_to(project))
                    for script in ("probe_window_config.py", "parse_config_tasks.py"):
                        code, result = self.cli(project, script)
                        self.assertEqual(code, 0, result)
                        if script == "probe_window_config.py":
                            self.assertEqual(Path(result["config_path"]), project / "config.py")
                        else:
                            self.assertEqual(result["config_module"], "config")

    def test_missing_full_external_import_does_not_fall_back_to_project_config(self):
        for statement in ("import logging.removed.config", "from logging.removed import config",
                          "from pathlib import config", "from json import config"):
            with self.subTest(statement=statement), make_tmp_tempdir("config-missing-external-child") as tmp:
                project = Path(tmp)
                self.write(project, {"main.py": statement + "\n", "config.py": "config = {}\n",
                                     "logging/removed/config.py": "config = {'windows': {'title': 'Wrong namespace'}}\n"})
                actual = subprocess.run([sys.executable, "-c", "import main"], cwd=project,
                                        capture_output=True, text=True, timeout=10)
                self.assertNotEqual(actual.returncode, 0)
                self.assertRegex(actual.stderr, "ModuleNotFoundError|ImportError")
                self.assert_resolution_error(project)

    def test_full_external_import_lookup_never_executes_parent_packages(self):
        for statement, namespace_child in (
                (statement, namespace_child)
                for statement in ("import installed_review8ce.deep.config", "from installed_review8ce.deep import config")
                for namespace_child in (False, True)):
            with self.subTest(statement=statement, namespace_child=namespace_child), make_tmp_tempdir("config-external-deep") as tmp:
                root = Path(tmp)
                project, installed = root / "project", root / "installed"
                markers = [root / "parent-imported"]
                files = {
                    "installed_review8ce/__init__.py": f"from pathlib import Path\nPath({str(markers[0])!r}).touch()\n",
                    "installed_review8ce/deep/config.py": "setting = True\n",
                }
                if not namespace_child:
                    markers.append(root / "child-imported")
                    files["installed_review8ce/deep/__init__.py"] = f"from pathlib import Path\nPath({str(markers[1])!r}).touch()\n"
                self.write(installed, files)
                self.write(project, {"main.py": statement + "\n", "config.py": "config = {'windows': {'title': 'Local'}}\n"})
                env = {**os.environ, "PYTHONPATH": str(installed)}
                self.assertTrue(self.actual(project, "import main", "True", env=env))
                self.assertTrue(all(marker.exists() for marker in markers))
                for marker in markers:
                    marker.unlink()
                code, result = self.cli(project, env=env)
                self.assertEqual(code, 0, result)
                self.assertEqual(result["title"], "Local")
                self.assertFalse(any(marker.exists() for marker in markers))

    def test_external_from_config_requires_a_confirmed_export_or_child(self):
        cases = (
            ("config = {'enabled': True}\n", "main.config", True),
            ("from .settings import config\n", "main.config", True),
            ("def config():\n    return {'enabled': True}\n", "main.config()", True),
            ("async def config():\n    return {'enabled': True}\n", "__import__('asyncio').run(main.config())", True),
            ("class config:\n    enabled = True\n", "{'enabled': main.config.enabled}", True),
            ("if condition:\n    config = {'enabled': True}\n", "main.config", False),
            ("def __getattr__(name):\n    return {'enabled': True}\n", "main.config", False),
        )
        for declaration, expression, confirmed in cases:
            with self.subTest(declaration=declaration), make_tmp_tempdir("config-external-export") as tmp:
                root = Path(tmp)
                project, installed = root / "project", root / "installed"
                marker = root / "imported"
                self.write(installed, {
                    "external_review8ce/__init__.py": f"from pathlib import Path\nPath({str(marker)!r}).touch()\ncondition = True\n" + declaration,
                    "external_review8ce/settings.py": "config = {'enabled': True}\n",
                    "external_review8ce/config.py": "setting = 'not the exported config'\n",
                })
                self.write(project, {"main.py": "from external_review8ce import config\n", "config.py": "config = {}\n"})
                env = {**os.environ, "PYTHONPATH": str(installed)}
                self.assertEqual(self.actual(project, "import main", expression, env=env), {"enabled": True})
                marker.unlink()
                code, result = self.cli(project, env=env)
                self.assertEqual(code, 0 if confirmed else 1, result)
                if not confirmed:
                    self.assertEqual(result.get("error_code"), "CONFIG_RESOLUTION_FAILED")
                self.assertFalse(marker.exists())

    def test_unknown_final_window_filters_are_structured_failures(self):
        for field, value in (("exe", ["current.exe"]), ("hwnd_class", "CurrentClass")):
            for suffix in ("**overrides", "key: chosen", f"{field!r}: chosen"):
                with self.subTest(field=field, suffix=suffix), make_tmp_tempdir("config-final-window-filter") as tmp:
                    project = Path(tmp)
                    source = (f"chosen = {value!r}\nkey = {field!r}\noverrides = {{key: chosen}}\n"
                              "config = {'windows': {'exe': ['old.exe'], 'hwnd_class': 'OldClass', "
                              + suffix + ", 'title': 'Game'}}\n")
                    self.write(project, {"config.py": source})
                    self.assertEqual(self.actual(project, "import config", f"config.config['windows'][{field!r}]"), value)
                    for script in ("probe_window_config.py", "connect_game.py"):
                        code, result = self.cli(project, script)
                        self.assertEqual(code, 1, result)
                        self.assertEqual(result.get("error_code"), "CONFIG_RESOLUTION_FAILED", result)
                    with self.assertRaises(probe.ConfigResolutionError):
                        probe._extract_config_dict_keys(str(project / "config.py"))

    def test_final_static_window_filters_restore_after_unknown_writes(self):
        for final in ("'exe': ['current.exe'], 'hwnd_class': 'CurrentClass', 'top_hwnd_class': 'CurrentHost'",
                      "'exe': None, 'hwnd_class': None, 'top_hwnd_class': None"):
            with self.subTest(final=final), make_tmp_tempdir("config-restored-window-filter") as tmp:
                project = Path(tmp)
                self.write(project, {"config.py": "overrides = {'exe': ['wrong.exe'], 'hwnd_class': 'WrongClass'}\n"
                    "config = {'windows': {'exe': ['old.exe'], 'hwnd_class': 'OldClass', **overrides, "
                    + final + ", 'title': 'Game'}}\n"})
                actual = self.actual(project, "import config", "config.config['windows']")
                code, result = self.cli(project)
                self.assertEqual(code, 0, result)
                self.assertTrue(result["title_resolved"])
                for key in ("exe", "hwnd_class", "top_hwnd_class", "title"):
                    self.assertEqual(result[key], actual[key])

    def test_unknown_top_window_class_cannot_be_dropped_from_known_primary_filters(self):
        for declaration in ("**extra", "'top_hwnd_class': top_class", "key: top_class"):
            with self.subTest(declaration=declaration), make_tmp_tempdir("config-top-class-filter") as tmp:
                project = Path(tmp)
                self.write(project, {"config.py": "top_class = 'GameHost'\nkey = 'top_hwnd_class'\n"
                    "extra = {key: top_class}\nconfig = {'windows': {" + declaration
                    + ", 'exe': ['game.exe'], 'hwnd_class': 'GameClass', 'title': 'Game'}}\n"})
                actual = self.actual(project, "import config", "config.config['windows']['top_hwnd_class']")
                self.assertEqual(actual, "GameHost")
                for script in ("probe_window_config.py", "connect_game.py"):
                    code, result = self.cli(project, script)
                    self.assertEqual(code, 1, result)
                    self.assertEqual(result.get("error_code"), "CONFIG_RESOLUTION_FAILED", result)

    def test_default_config_packages_follow_their_final_reexport(self):
        for prefix in ("src/config", "config"):
            with self.subTest(prefix=prefix), make_tmp_tempdir("config-default-reexport") as tmp:
                project = Path(tmp)
                self.write(project, {"src/__init__.py": "",
                    prefix + "/__init__.py": "from .settings import config\n",
                    prefix + "/settings.py": "config = {'config_folder': 'game-data', "
                    "'windows': {'title': 'Game'}, 'onetime_tasks': [('tasks.demo', 'Demo')]}\n"})
                # The same-name .py must not displace the selected regular package.
                self.write(project, {prefix + ".py": "config = {'windows': {'title': 'Wrong'}}\n"})
                selected = project / prefix / "settings.py"
                actual = self.actual(project, f"import {prefix.replace('/', '.')} as selected", "selected.config")
                code, result = self.cli(project)
                self.assertEqual(code, 0, result)
                self.assertEqual(result.get("title"), actual["windows"]["title"])
                self.assertEqual(Path(result["config_path"]), selected)
                code, tasks = self.cli(project, "parse_config_tasks.py")
                self.assertEqual(code, 0, tasks)
                self.assertEqual(tasks["config_module"], prefix.replace('/', '.'))
                self.assertEqual(detect_config_folder(project, config_path=selected), "game-data")

    def test_default_config_candidates_use_python_same_module_package_priority(self):
        cases = (
            (("config.py", "config/__init__.py"), "config", "config/__init__.py"),
            (("src/config.py", "src/config/__init__.py", "config.py"), "src.config", "src/config/__init__.py"),
            (("src/config/__init__.py", "config.py"), "config", "config.py"),
            (("src/config.py", "config/__init__.py"), "src.config", "src/config.py"),
            (("src/config/__init__.py",), "src.config", "src/config/__init__.py"),
        )
        for paths, module, expected in cases:
            with self.subTest(paths=paths), make_tmp_tempdir("config-default-package-priority") as tmp:
                project = Path(tmp)
                self.write(project, {item: f"config = {{'windows': {{'title': {item!r}}}}}\n" for item in paths})
                actual = self.actual(project, f"import importlib\nselected = importlib.import_module({module!r})",
                                     "{'path': selected.__file__, 'title': selected.config['windows']['title']}")
                code, result = self.cli(project)
                self.assertEqual(code, 0, result)
                self.assertEqual(Path(result["config_path"]), project / expected)
                self.assertEqual(Path(result["config_path"]), Path(actual["path"]))
                self.assertEqual(result["title"], actual["title"])

    def test_local_or_missing_config_imports_still_fail_closed(self):
        for statement in ("import logging.config", "from logging import config"):
            with self.subTest(statement=statement), make_tmp_tempdir("config-local-shadow") as tmp:
                project = Path(tmp)
                self.write(project, {"main.py": statement + "\n", "logging/__init__.py": "",
                                     "config.py": "config = {}\n"})
                self.assert_resolution_error(project)
                self.write(project, {"logging/config.py": "config = {'windows': {'title': 'Local logging'}}\n"})
                actual = self.actual(project, "import main\nimport logging.config", "logging.config.config")
                code, result = self.cli(project)
                self.assertEqual(code, 0, result)
                self.assertEqual(result["title"], actual["windows"]["title"])
        with make_tmp_tempdir("config-missing-uninstalled") as tmp:
            project = Path(tmp)
            self.write(project, {"main.py": "from uninstalled_review302_settings import config\n", "config.py": "config = {}\n"})
            self.assert_resolution_error(project)

    def test_removed_loaded_project_sources_do_not_become_external(self):
        for kind in ("module", "package", "namespace"):
            with self.subTest(kind=kind), make_tmp_tempdir("config-removed-loaded-source") as tmp:
                project = Path(tmp)
                top = "removed_review302_source"
                module = top + ".settings" if kind == "namespace" else top
                relative = top + ".py" if kind == "module" else top + (
                    "/settings.py" if kind == "namespace" else "/__init__.py")
                self.write(project, {"main.py": f"from {module} import config\n",
                    relative: "config = {'windows': {'title': 'Selected'}}\n",
                    "config.py": "config = {'windows': {'title': 'Unselected fallback'}}\n"})
                with patch.object(sys, "path", [str(project), *sys.path]), patch.dict(sys.modules):
                    importlib.import_module(module)
                    source = project / (top + ".py" if kind == "module" else top)
                    source.rename(project / "moved-source")
                    with self.assertRaises(probe.ConfigResolutionError) as caught:
                        probe._resolve_config_path(str(project))
                    self.assertEqual(caught.exception.error_code, "CONFIG_RESOLUTION_FAILED")

    def test_loaded_dependency_in_project_venv_stays_external(self):
        with make_tmp_tempdir("config-installed-in-project") as tmp:
            project = Path(tmp)
            installed = project / ".venv" / "site-packages"
            top = "installed_review302_dependency"
            self.write(installed, {top + "/__init__.py": "", top + "/config.py": "setting = True\n"})
            self.write(project, {"main.py": f"import {top}.config\n",
                                 "config.py": "config = {'windows': {'title': 'Local'}}\n"})
            with patch.object(sys, "path", [str(project), str(installed), *sys.path]), patch.dict(sys.modules):
                importlib.import_module(top + ".config")
                self.assertEqual(probe._resolve_config_path(str(project)), str(project / "config.py"))

    def test_template_sections_use_the_last_binding(self):
        with make_tmp_tempdir("config-last-template-section") as tmp:
            project = Path(tmp)
            self.write(project, {"config.py": "config = {\n"
                "'template_matching': {'coco_feature_json': 'old.json', 'template_folder': 'old'},\n"
                "'template_tab': {'label_enum_relative_path': 'OldLabels'},\n"
                "'template_matching': {'coco_feature_json': 'current.json', 'template_folder': 'current'},\n"
                "'template_tab': {'label_enum_relative_path': 'CurrentLabels'}}\n"})
            actual = self.actual(project, "import config", "config.config")
            code, result = self.cli(project)
            self.assertEqual(code, 0, result)
            self.assertEqual(result["coco_feature_json"], actual["template_matching"]["coco_feature_json"])
            self.assertEqual(result["label_enum_relative_path"], actual["template_tab"]["label_enum_relative_path"])
            self.assertEqual(probe._extract_template_matching_keys(str(project / "config.py")), actual["template_matching"])
            self.assertEqual(probe._extract_template_tab_keys(str(project / "config.py")), actual["template_tab"])

    def test_shadowed_or_unknown_template_sections_do_not_leak_old_paths(self):
        for tail in ("'template_matching': None, 'template_tab': None", "**extra", "key: None"):
            with self.subTest(tail=tail), make_tmp_tempdir("config-unknown-template-section") as tmp:
                project = Path(tmp)
                self.write(project, {"config.py": "extra = {'template_matching': None, 'template_tab': None}\n"
                    "key = 'template_matching'\nconfig = {"
                    "'template_matching': {'coco_feature_json': 'stale.json'},"
                    "'template_tab': {'label_enum_relative_path': 'StaleLabels'}," + tail + "}\n"})
                code, result = self.cli(project)
                self.assertEqual(code, 0, result)
                self.assertIsNone(result["coco_feature_json"])
                self.assertIsNone(result["label_enum_relative_path"])

    def test_config_folder_comes_only_from_the_final_module_dict(self):
        cases = (
            "def example():\n    return {'config_folder': 'demo'}\nconfig = {'config_folder': 'current'}\n",
            "unused = {'config_folder': 'unrelated'}\nconfig = {'nested': {'config_folder': 'nested'}, 'config_folder': 'current'}\n",
            "config = {'config_folder': 'old'}\nconfig = {'config_folder': 'shadowed', 'config_folder': 'current'}\n",
            "config = {'config_folder': 'old'}\nBASE = 'current'\nconfig: dict = {'config_folder': BASE}\nBASE = 'later'\n",
            "config = {'config_folder': 'old'}\nif False:\n    config = {'config_folder': 'unreachable'}\nif True:\n    config = {'config_folder': 'current'}\n",
            "import os\nBASE = 'current'\nconfig = {'config_folder': os.path.join(BASE, 'data')}\n",
        )
        for source in cases:
            with self.subTest(source=source), make_tmp_tempdir("config-final-folder") as tmp:
                project = Path(tmp)
                self.write(project, {"config.py": source})
                expected = self.actual(project, "import config", "config.config['config_folder']")
                self.assertEqual(detect_config_folder(project, config_path=project / "config.py"), expected)
                self.assertEqual(detect_config_folder(project, "config"), expected)

    def test_config_folder_unknown_or_absent_does_not_reuse_old_declarations(self):
        cases = (
            "config = {'config_folder': 'old'}\nconfig = {}\n",
            "config = {'config_folder': 'old'}\nconfig = dict()\n",
            "config = {'config_folder': 'old'}\nconfig = {'config_folder': 'stale', **runtime}\n",
            "BASE = 'stale'\nif enabled:\n    BASE = 'dynamic'\nconfig = {'config_folder': BASE}\n",
            "BASE = 'stale'\nfrom runtime import *\nconfig = {'config_folder': BASE}\n",
        )
        for source in cases:
            with self.subTest(source=source), make_tmp_tempdir("config-unknown-folder") as tmp:
                project = Path(tmp)
                self.write(project, {"src/config.py": source, "config.py": "config = {'config_folder': 'unselected'}\n"})
                self.assertEqual(detect_config_folder(project, config_path=project / "src/config.py"), "configs")
                self.assertEqual(detect_config_folder(project), "configs")

    def test_selected_config_source_errors_keep_the_structured_code(self):
        for content in (b"# coding: utf-8\n# \xff\nconfig = {}\n", b"# coding: bad-codec\nconfig = {}\n", b"config = {\n"):
            with self.subTest(content=content), make_tmp_tempdir("config-folder-source-error") as tmp:
                project = Path(tmp)
                self.write(project, {"config.py": content})
                with self.assertRaises(probe.ConfigResolutionError) as caught:
                    detect_config_folder(project, config_path=project / "config.py")
                self.assertEqual(caught.exception.error_code, "CONFIG_RESOLUTION_FAILED")
                self.assertIn(str(project / "config.py"), str(caught.exception))
                code, result = self.cli(project, "connect_game.py")
                self.assertEqual(code, 1, result)
                self.assertEqual(result.get("error_code"), "CONFIG_RESOLUTION_FAILED")
                self.assertFalse((project / "configs").exists())
        with make_tmp_tempdir("config-folder-read-error") as tmp:
            for source in (Path(tmp) / "removed.py", Path(tmp)):
                with self.subTest(source=source), self.assertRaises(probe.ConfigResolutionError):
                    detect_config_folder(tmp, config_path=source)

    def test_schema_probe_uses_one_selection_for_tasks_sandbox_and_accounts(self):
        # Stub only the external framework. Entrypoint resolution, real project
        # imports, schema extraction and the CLI JSON envelope execute unchanged.
        bootstrap = '''import importlib, json, os, runpy, shutil, sys, tempfile, types
from pathlib import Path
script, project, switch = sys.argv[1:]
modules = {name: types.ModuleType(name) for name in ('ok', 'ok.util', 'ok.util.file', 'ok.util.config', 'task_visibility')}
modules['ok'].__path__ = []
modules['ok.util'].__path__ = []
modules['ok.util.file'].get_relative_path = lambda *parts: os.path.join(os.getcwd(), *parts)
modules['ok.util.config'].Config = type('Config', (), {})
modules['task_visibility'].install_all_registered_tasks = lambda locale: None
class OK:
    def __init__(self, config):
        if switch in ('wrapper', 'wrapper_module'):
            assert config['blur_area'](10, 10) == [(0, 0, 1, 1)]
            assert callable(config['screenshot_processor'])
        tasks = [getattr(importlib.import_module(module), name)() for module, name in config['onetime_tasks']]
        saved = json.loads(Path(config['config_folder'], 'saved.json').read_text(encoding='utf-8'))
        for task in tasks:
            task.config = saved
        self.task_executor = types.SimpleNamespace(onetime_tasks=tasks, trigger_tasks=[],
            global_config=types.SimpleNamespace(get_all_visible_configs=lambda: []))
        self.task_manager = types.SimpleNamespace(init_task_errors=[])
        if switch == 'framework':
            change_entrypoint()
modules['ok'].OK = OK
sys.modules.update(modules)
sys.modules['PySide6'] = None
def change_entrypoint():
    if switch == 'deleted_default':
        Path(project, 'config.py').unlink()
    elif switch == 'source':
        path = Path(project, 'app', 'old_settings.py')
        path.write_text(path.read_text(encoding='utf-8').replace("'old-data'", "'new-data'"), encoding='utf-8')
    elif switch == 'wrapper_source':
        path = Path(project, 'app', 'wrapper.py')
        path.write_text(path.read_text(encoding='utf-8').replace('version A', 'version B'), encoding='utf-8')
    else:
        Path(project, 'main.py').write_text('from app.new_settings import config\\n', encoding='utf-8')
if switch == 'sandbox':
    original = tempfile.TemporaryDirectory
    class SwitchAtSandboxCreation(original):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            change_entrypoint()
    tempfile.TemporaryDirectory = SwitchAtSandboxCreation
elif switch in ('copy', 'source', 'deleted_default', 'wrapper_source'):
    original_copy = shutil.copytree
    def switch_after_copy(*args, **kwargs):
        result = original_copy(*args, **kwargs)
        change_entrypoint()
        return result
    shutil.copytree = switch_after_copy
elif switch == 'cached_source':
    stale = types.ModuleType('app.old_settings')
    stale.__file__ = str(Path(project, 'app', 'new_settings.py'))
    stale.config = {'config_folder': 'new-data', 'onetime_tasks': [('app.new_task', 'Task')]}
    sys.modules['app.old_settings'] = stale
sys.argv = [script, project]
runpy.run_path(script, run_name='__main__')
'''
        for switch in ('old', 'new', 'sandbox', 'copy', 'source', 'deleted_default', 'cached_source', 'framework',
                       'stale_bytecode', 'wrapper', 'wrapper_module', 'wrapper_folder', 'wrapper_source'):
            with self.subTest(switch=switch), make_tmp_tempdir("schema-actual-module") as tmp:
                project = Path(tmp)
                selected = 'new' if switch == 'new' else 'old'
                self.write(project, {"main.py": f"from app.{selected}_settings import config\n", "app/__init__.py": "",
                    "app/old_settings.py": "config = {'config_folder': 'old-data', 'onetime_tasks': [('app.old_task', 'Task')]}\n",
                    "app/new_settings.py": "config = {'config_folder': 'new-data', 'onetime_tasks': [('app.new_task', 'Task')]}\n",
                    "app/old_task.py": "class Task:\n    default_config = {'delay': 1}\n",
                    "app/new_task.py": "class Task:\n    default_config = {'delay': 2}\n",
                    "old-data/saved.json": '{"delay": 11}', "new-data/saved.json": '{"delay": 22}',
                    "old-data/account_scoped_overrides.json": '{"account_registry": {"a": {}}}',
                    "new-data/account_scoped_overrides.json": '{"account_registry": {"a": {}, "b": {}}}'})
                if switch.startswith('wrapper'):
                    prefix = ('import app.old_settings as config\n' if switch == 'wrapper_module'
                              else 'from .old_settings import config\n')
                    statement = "c['config_folder'] = 'new-data'" if switch == 'wrapper_folder' else (
                        "c['blur_area'] = lambda w, h: [(0, 0, 1, 1)]\n"
                        "    c['screenshot_processor'] = lambda frame: frame")
                    self.write(project, {'main.py': 'from app.wrapper import config\n',
                        'app/wrapper.py': prefix + '# version A\ndef install(c):\n    ' + statement + '\n'
                        + ('install(config.config)\n' if switch == 'wrapper_module' else 'install(config)\n')})
                if switch == 'deleted_default':
                    (project / 'main.py').unlink()
                    (project / 'app/old_settings.py').rename(project / 'config.py')
                if switch == 'stale_bytecode':
                    source = project / 'app/old_settings.py'
                    source.write_text('from .helper import marker\n' + source.read_text(encoding='utf-8'), encoding='utf-8')
                    self.write(project, {'app/helper.py': 'marker = True\n',
                                         'app/__init__.py': 'from .old_settings import config\n'})
                    py_compile.compile(str(source), doraise=True)
                    stamp = source.stat()
                    source.write_text(source.read_text(encoding='utf-8').replace('old-data', 'new-data')
                                      .replace('app.old_task', 'app.new_task'), encoding='utf-8')
                    os.utime(source, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
                    self.assertEqual(source.stat().st_size, stamp.st_size)
                    self.assertEqual(self.actual(project, 'import app.old_settings as selected',
                                                 "selected.config['config_folder']"), 'old-data')
                completed = subprocess.run([sys.executable, "-c", bootstrap, str(ROOT / "probe_task_schemas.py"),
                                            str(project), switch],
                                           capture_output=True, text=True, encoding="utf-8", timeout=15)
                result = json.loads(completed.stdout.strip().splitlines()[-1])
                if switch in ('sandbox', 'copy', 'source', 'deleted_default', 'cached_source', 'framework',
                              'wrapper_folder', 'wrapper_source'):
                    self.assertEqual(completed.returncode, 1, result)
                    self.assertEqual(result.get('error_code'), 'CONFIG_RESOLUTION_FAILED')
                    self.assertNotIn('schemas', result)
                    self.assertNotIn('config_module', result)
                    continue
                self.assertEqual(completed.returncode, 0, completed.stdout + completed.stderr)
                expected = 'new' if switch == 'stale_bytecode' else selected
                identity = 'app.wrapper' if switch.startswith('wrapper') else f"app.{selected}_settings"
                self.assertEqual(result.get("config_module"), identity)
                code, tasks = self.cli(project, 'parse_config_tasks.py')
                self.assertEqual(code, 0, tasks)
                self.assertEqual(tasks['config_module'], identity)
                self.assertEqual(set(result["schemas"]), {f"app.{expected}_task::Task"})
                field = result["schemas"][f"app.{expected}_task::Task"]["fields"][0]
                self.assertEqual(field["default"], 2 if expected == 'new' else 1)
                self.assertEqual(field["value"], 22 if expected == 'new' else 11)
                self.assertEqual(result["multiAccount"]["accountCount"], 2 if expected == 'new' else 1)


if __name__ == "__main__":
    unittest.main()
