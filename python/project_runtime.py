# -*- coding: utf-8 -*-
"""Project-level paths and account store discovery shared by both IDE adapters.

The schema probe and the account editor must agree about the project's config
folder and which account store module is writable. Keep that decision here so
the VS Code and JetBrains packages ship one implementation.
"""

import ast
import importlib
import importlib.machinery
import os
import re
import sys
import types

from probe_window_config import (
    ConfigSelection,
    ConfigResolutionError,
    WINDOWS_SUB_KEYS,
    _ImportedBinding,
    _STATIC_MISSING,
    _config_path_to_module,
    _extract_sub_dict,
    _find_config_dict,
    _include_parent_config_exports,
    _module_binding,
    _module_statements,
    _parse_source,
    _regex_flag_constants,
    _resolve_config_path,
    _resolve_config_selection,
    _resolve_imported_config,
    _resolve_imported_config_selection,
    _resolve_module_source,
    _static_dict_item,
    _written_names,
)


ACCOUNT_STORE_FALLBACK_MODULES = (
    "src.tasks.account.account_scope_store",
    "src.tasks.account_scope_store",
)
RUN_DIR_ENV = "OK_TOOLKIT_RUN_DIR"
LEGACY_RUN_DIR_PARTS = (".vscode", "ok-script-toolkit")


def select_runtime_config_module(project_dir, module):
    source = _resolve_module_source(project_dir, module)
    if source is None:
        raise ConfigResolutionError(f"{module}: missing_config_module")
    if isinstance(_module_binding(_parse_source(source), "config"), _ImportedBinding):
        selected = _resolve_imported_config_selection(project_dir, module, allow_submodule=False)
    else:
        selected = ConfigSelection(source, source, (source,))
    return _include_parent_config_exports(project_dir, selected)


def config_selection_paths(project_dir, selection):
    paths = set(selection.source_paths) if selection else set()
    if selection:
        root = os.path.normcase(os.path.abspath(project_dir))
        for source in selection.source_paths:
            parent = os.path.dirname(os.path.abspath(source))
            while os.path.normcase(parent) != root and os.path.commonpath((root, parent)) == root:
                paths.add(os.path.join(parent, "__init__.py"))
                parent = os.path.dirname(parent)
    return tuple(sorted(paths))


def read_config_selection_sources(project_dir, selection):
    sources = {}
    for path in config_selection_paths(project_dir, selection):
        try:
            with open(path, "rb") as stream:
                sources[path] = stream.read()
        except FileNotFoundError as error:
            if path in selection.source_paths:
                raise ConfigResolutionError(f"{path}: selected_config_source_missing") from error
            sources[path] = None  # A missing namespace __init__ must remain missing.
        except OSError as error:
            raise ConfigResolutionError(f"{path}: {error}") from error
    return sources


def require_static_config_folder(selection):
    """Account seeding cannot execute wrappers before installing its sandbox."""
    for path in selection.wrapper_paths if selection else ():
        tree = _parse_source(path)
        binding = _module_binding(tree, "config")
        for statement in _module_statements(tree.body):
            if isinstance(statement, ast.Pass) or (isinstance(statement, ast.Expr)
                    and isinstance(statement.value, ast.Constant) and isinstance(statement.value.value, str)):
                continue
            if isinstance(binding, _ImportedBinding) and statement is binding.statement:
                continue
            raise ConfigResolutionError(f"{path}: wrapper_config_folder_requires_runtime_confirmation")


def validate_runtime_config(project_dir, selection, config):
    if not isinstance(config, dict):
        raise ConfigResolutionError("runtime_config_is_not_a_dictionary")
    if not selection.wrapper_paths:
        return
    tree = _parse_source(selection.source_path)
    declared = _find_config_dict(tree)
    if declared is None:
        raise ConfigResolutionError("unresolved_config_binding")
    expected = _extract_sub_dict(declared, "windows", WINDOWS_SUB_KEYS,
                                 _regex_flag_constants(tree, declared))
    actual = config.get("windows") or {}
    if not isinstance(actual, dict) or expected.get("title_resolved") is False:
        raise ConfigResolutionError("wrapper_windows_cannot_be_confirmed")
    # Only window/capture selection fields must match; launch arguments remain lazy.
    for key in ("exe", "title", "hwnd_class", "top_hwnd_class", "capture_method"):
        left, right = expected.get(key), actual.get(key)
        if key == "title" and expected.get("title_is_regex"):
            left = (left, re.compile(left, expected.get("title_regex_flags", 0)).flags)
            right = (right.pattern, right.flags) if isinstance(right, re.Pattern) else right
        if isinstance(left, (list, tuple)):
            left = tuple(left)
        if isinstance(right, (list, tuple)):
            right = tuple(right)
        if left != right:
            raise ConfigResolutionError(f"wrapper_changed_static_config: windows.{key}")
    for key in ("onetime_tasks", "trigger_tasks"):
        node = _static_dict_item(declared, key)
        try:
            expected_tasks = [] if node is _STATIC_MISSING else ast.literal_eval(node)
            actual_tasks = config.get(key) or []
            if [tuple(item) for item in expected_tasks or []] != [tuple(item) for item in actual_tasks]:
                raise ValueError("task registrations changed")
        except (TypeError, ValueError, SyntaxError) as error:
            raise ConfigResolutionError(f"wrapper_changed_static_config: {key}") from error
    folder = detect_config_folder(project_dir, config_path=selection.source_path)
    expected_folder = os.path.normcase(os.path.abspath(os.path.join(project_dir, folder)))
    try:
        actual_folder = os.path.normcase(os.path.abspath(os.path.join(project_dir, config.get("config_folder") or "configs")))
    except TypeError as error:
        raise ConfigResolutionError("wrapper_changed_static_config: config_folder") from error
    if actual_folder != expected_folder:
        raise ConfigResolutionError("wrapper_changed_static_config: config_folder")


def import_config_selection(project_dir, selection, source_bytes=None, *, replace_cached=False):
    """Execute the runtime export and its parents from one verified source snapshot."""
    if selection is None:
        raise ConfigResolutionError("missing_config_module")
    source_bytes = source_bytes if source_bytes is not None else read_config_selection_sources(project_dir, selection)
    module_name = _config_path_to_module(project_dir, selection.runtime_path)
    if not module_name:
        raise ConfigResolutionError("missing_config_module")
    normalized = lambda path: os.path.normcase(os.path.realpath(path))
    modules = {_config_path_to_module(project_dir, path): (path, value)
               for path, value in source_bytes.items()}
    modules.pop(None, None)
    used = set()

    class CheckedSourceLoader(importlib.machinery.SourceFileLoader):
        def get_code(self, fullname):
            path, value = modules[fullname]
            try:
                with open(path, "rb") as stream:
                    if stream.read() != value:
                        raise ConfigResolutionError("config_changed_during_import")
            except OSError as error:
                raise ConfigResolutionError("config_changed_during_import") from error
            used.add(normalized(path))
            return self.source_to_code(value, path)

    class CheckedConfigFinder:
        def find_spec(self, fullname, path=None, target=None):
            if fullname not in modules:
                return None
            source, value = modules[fullname]
            spec = importlib.machinery.PathFinder.find_spec(fullname, path)
            if value is None:
                if spec is not None and spec.origin:
                    raise ConfigResolutionError(f"{fullname}: config_parent_changed")
                return spec
            if spec is None or not spec.origin or normalized(spec.origin) != normalized(source):
                raise ConfigResolutionError(f"{fullname}: imported_config_source_mismatch")
            spec.loader = CheckedSourceLoader(fullname, source)
            return spec

    previous = {}
    for name, (source, value) in modules.items():
        cached = sys.modules.get(name)
        if cached is None:
            continue
        actual = getattr(cached, "__file__", None)
        if (value is not None and (not actual or normalized(actual) != normalized(source))
                and not (replace_cached and source in selection.source_paths)):
            raise ConfigResolutionError(f"{name}: imported_config_source_mismatch")
        previous[name] = cached
    if replace_cached:
        # Helpers can close over the selected dictionary. Reload the project as
        # one unit after checking parent provenance, or a later capture could
        # install its mask on an old dictionary through a cached helper.
        root = normalized(project_dir)
        environments = tuple(os.path.join(root, name) + os.sep for name in (".venv", "venv"))
        for name, cached in list(sys.modules.items()):
            filename = getattr(cached, "__file__", None)
            locations = [filename] if filename else getattr(cached, "__path__", ())
            for location in locations:
                location = normalized(location)
                try:
                    if not location.startswith(environments) and os.path.commonpath((root, location)) == root:
                        previous[name] = cached
                        break
                except ValueError:
                    continue
    for name in previous:
        sys.modules.pop(name, None)
    parent_attributes = []
    for name, cached in previous.items():
        parent_name, _, child = name.rpartition(".")
        parent = sys.modules.get(parent_name)
        if parent is not None and getattr(parent, child, None) is cached:
            parent_attributes.append((parent, child, cached))
            delattr(parent, child)
    finder = CheckedConfigFinder()
    sys.meta_path.insert(0, finder)
    try:
        module = importlib.import_module(module_name)
        if not {normalized(selection.runtime_path), normalized(selection.source_path)} <= used:
            raise ConfigResolutionError("unverified_config_source")
        config = getattr(module, "config", None)
        seen = set()
        allowed = {normalized(path) for path in selection.source_paths}
        while isinstance(config, types.ModuleType):
            path = getattr(config, "__file__", None)
            if id(config) in seen or not path or normalized(path) not in allowed:
                raise ConfigResolutionError("unresolved_runtime_config_export")
            seen.add(id(config))
            config = getattr(config, "config", None)
        if read_config_selection_sources(project_dir, selection) != source_bytes:
            raise ConfigResolutionError("config_changed_during_import")
        validate_runtime_config(project_dir, selection, config)
        if read_config_selection_sources(project_dir, selection) != source_bytes:
            raise ConfigResolutionError("config_changed_during_import")
        return config, module_name
    except BaseException:
        for name in modules:
            sys.modules.pop(name, None)
        sys.modules.update(previous)
        for parent, child, cached in parent_attributes:
            setattr(parent, child, cached)
        raise
    finally:
        sys.meta_path.remove(finder)


def resolve_run_dir(project_dir):
    """Resolve the host's sandbox, retaining the VS Code fallback for old callers."""
    configured = os.environ.get(RUN_DIR_ENV, "").strip()
    return os.path.abspath(configured) if configured else os.path.join(project_dir, *LEGACY_RUN_DIR_PARTS)


def _config_path_value(node, constants):
    """Resolve strings and path joins without executing project code."""
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.Name):
        return constants.get(node.id)
    if isinstance(node, ast.Call) and ast.unparse(node.func) == "os.path.join" and not node.keywords:
        parts = [_config_path_value(arg, constants) for arg in node.args]
        if parts and all(isinstance(part, str) for part in parts):
            return os.path.join(*parts)
    return None


def detect_config_folder(project_dir, config_module=None, *, config_path=None):
    """Read the selected module's config path before importing the project.

    Runtime-only expressions retain the default here; the executor reconciles
    them with the imported config before constructing the framework.
    """
    if config_path is not None:
        candidates = (os.fspath(config_path),)
    elif not config_module:
        candidates = (_resolve_config_path(project_dir),)
    else:
        source = _resolve_module_source(project_dir, config_module)
        if source and isinstance(_module_binding(_parse_source(source), "config"), _ImportedBinding):
            source = _resolve_imported_config(project_dir, config_module, allow_submodule=False)
        candidates = (source,)
    for candidate in candidates:
        if candidate is None or (config_path is None and not os.path.isfile(candidate)):
            continue
        tree = _parse_source(candidate)
        config_dict = _find_config_dict(tree)
        constants = {}
        for node in _module_statements(tree.body):
            assignment = isinstance(node, (ast.Assign, ast.AnnAssign))
            if assignment and node.value is config_dict:
                folder = _config_path_value(_static_dict_item(config_dict, "config_folder"), constants)
                return folder if folder is not None else "configs"
            value = _config_path_value(node.value, constants) if assignment else None
            writes = _written_names(node)
            if "*" in writes:
                constants.clear()
            else:
                for name in writes:
                    constants.pop(name, None)
            if value is not None:
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                for target in targets:
                    if isinstance(target, ast.Name):
                        constants[target.id] = value
        return "configs"
    return "configs"


def account_store_modules(project_dir):
    """Find account store modules in the project, retaining the legacy order."""
    names = list(ACCOUNT_STORE_FALLBACK_MODULES)
    source_dir = os.path.join(project_dir, "src")
    if not os.path.isdir(source_dir):
        return names
    for directory, subdirs, files in os.walk(source_dir):
        subdirs[:] = sorted(name for name in subdirs if not name.startswith(".") and name != "__pycache__")
        if "account_scope_store.py" not in files:
            continue
        relative = os.path.relpath(os.path.join(directory, "account_scope_store.py"), project_dir)
        module = ".".join(os.path.splitext(relative)[0].split(os.sep))
        if module not in names:
            names.append(module)
    return names


def load_account_store_module(project_dir):
    """Import the first store exposing the shared read/write interface."""
    root = os.path.realpath(project_dir)
    if root not in sys.path:
        sys.path.insert(0, root)
    errors = []

    def load_candidates(names):
        for name in names:
            try:
                module = importlib.import_module(name)
                module_path = getattr(module, "__file__", None)
                if not module_path or os.path.normcase(os.path.commonpath((root, os.path.realpath(module_path)))) != os.path.normcase(root):
                    raise ImportError("account store is outside the target project")
                if not all(callable(getattr(module, member, None)) for member in (
                    "load_overrides", "set_account_task_overrides",
                )):
                    raise AttributeError("missing account store read/write interface")
                return module
            except Exception as exc:  # noqa: BLE001 - report every candidate to the caller
                errors.append(f"{name}: {type(exc).__name__}: {exc}")
        return None

    found = load_candidates(ACCOUNT_STORE_FALLBACK_MODULES)
    if found is not None:
        return found
    # The common project layouts need no walk. Discover a moved store only if both
    # historical locations fail, keeping account edits responsive in large projects.
    found = load_candidates(account_store_modules(root)[len(ACCOUNT_STORE_FALLBACK_MODULES):])
    if found is not None:
        return found
    raise RuntimeError("account store module not found: " + " | ".join(errors))
