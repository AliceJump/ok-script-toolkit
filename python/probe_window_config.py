# -*- coding: utf-8 -*-
"""用 AST 安全解析 ok-script 项目的 config.py，提取窗口匹配与模板匹配信息。

查找策略：先通过 main.py 内的 import 信息定位 config.py 的实际路径，
再回退到常见的 src/config.py 或 config.py。

**为什么两类信息共用一个探针**：每次调用都要拉起一个 Python 进程（百毫秒级），
拆成两个脚本就要付两次启动成本，而它们读的是同一个文件、同一棵 AST。
（脚本名保留了历史名字 `probe_window_config`；它现在也返回模板匹配信息。）

用法: python probe_window_config.py <project_dir>
输出(最后一行 JSON):
  {"ok": true, "config_path": "...", "exe": [...], "title": "...",
   "title_is_regex": false, "title_regex_flags": 0, "title_resolved": true,
   "hwnd_class": "...", "top_hwnd_class": "...",
   "coco_feature_json": "assets/coco_annotations.json"}
"""
import ast
import importlib.machinery
import json
import os
import re
import sys
import tokenize
from dataclasses import dataclass
from pathlib import PurePath, PurePosixPath, PureWindowsPath

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

# 需要从 config dict 中提取的窗口匹配相关字段
# config["windows"] 下的键
# launch_arguments 与框架一致；args 只兼容工具此前使用的字段。
WINDOWS_SUB_KEYS = ("exe", "title", "hwnd_class", "top_hwnd_class", "capture_method", "launch_arguments", "args")

# config["template_matching"] 下的键。
# `coco_feature_json` 是 ok 框架加载的**运行时模板库**（ok/__init__.py 里
# `self.config.get('template_matching').get('coco_feature_json')`），
# 实测 5/5 个 ok 系项目都声明了它，写法统一是
# `os.path.join("assets", "coco_annotations.json")`。
TEMPLATE_MATCHING_SUB_KEYS = ("coco_feature_json", "template_folder")
TEMPLATE_TAB_SUB_KEYS = ("label_enum_relative_path",)
_STATIC_PATH_TYPES = {
    "Path": PurePath,
    "PurePath": PurePath,
    "PurePosixPath": PurePosixPath,
    "PureWindowsPath": PureWindowsPath,
}
_STATIC_MISSING = object()
_STATIC_UNKNOWN = object()


class ConfigResolutionError(ValueError):
    """A declared configuration cannot be selected without guessing."""

    error_code = "CONFIG_RESOLUTION_FAILED"


class _ImportedBinding:
    def __init__(self, statement, alias, previous):
        self.statement = statement
        self.alias = alias
        self.previous = previous


@dataclass(frozen=True)
class ConfigSelection:
    """Keep the runtime export separate from the dictionary read by AST probes."""

    source_path: str
    runtime_path: str
    source_paths: tuple
    wrapper_paths: tuple = ()

    def through(self, path, *, runtime=False, wrapper=True):
        return ConfigSelection(self.source_path, path if runtime else self.runtime_path,
                               tuple(dict.fromkeys((path, *self.source_paths))),
                               tuple(dict.fromkeys((path, *self.wrapper_paths))) if wrapper else self.wrapper_paths)


def _module_scope_nodes(node):
    """Visit code evaluated in this scope, excluding nested local bindings."""
    yield node
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
        children = list(getattr(node, "decorator_list", ())) + list(node.args.defaults)
        children += [value for value in node.args.kw_defaults if value is not None]
    elif isinstance(node, ast.ClassDef):
        children = list(node.decorator_list) + list(node.bases) + list(node.keywords)
    elif isinstance(node, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
        # Comprehension targets are local; assignment expressions in their
        # expressions still bind in the containing scope.
        children = [node.key, node.value] if isinstance(node, ast.DictComp) else [node.elt]
        for generator in node.generators:
            children.extend([generator.iter, *generator.ifs])
    else:
        children = ast.iter_child_nodes(node)
    for child in children:
        yield from _module_scope_nodes(child)


def _literal_truth(node):
    """Fold only literal conditions, without resolving names or executing code."""
    return bool(node.value) if isinstance(node, ast.Constant) else None


def _module_statements(statements):
    for statement in statements:
        truth = _literal_truth(statement.test) if isinstance(statement, ast.If) else None
        if truth is not None:
            yield from _module_statements(statement.body if truth else statement.orelse)
        else:
            yield statement


def _reachable_nodes(node):
    """Keep possible delayed imports, excluding literal unreachable if branches."""
    yield node
    if isinstance(node, ast.If):
        truth = _literal_truth(node.test)
        if truth is not None:
            for child in (node.test, *(node.body if truth else node.orelse)):
                yield from _reachable_nodes(child)
            return
    for child in ast.iter_child_nodes(node):
        yield from _reachable_nodes(child)


def _target_root(node):
    while isinstance(node, (ast.Attribute, ast.Subscript)):
        node = node.value
    return node.id if isinstance(node, ast.Name) else None


def _written_names(statement):
    """Collect possible writes, including captures that have no Name(Store)."""
    names = set()
    for node in _module_scope_nodes(statement):
        if isinstance(node, (ast.Name, ast.Attribute, ast.Subscript)) and isinstance(
                node.ctx, (ast.Store, ast.Del)):
            names.add(_target_root(node))
        elif isinstance(node, ast.ImportFrom) and any(alias.name == "*" for alias in node.names):
            names.add("*")
        elif isinstance(node, ast.alias):
            names.add(node.asname or node.name.split(".")[0])
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.ExceptHandler)):
            names.add(node.name)
        elif isinstance(node, (ast.MatchAs, ast.MatchStar)):
            names.add(node.name)
        elif isinstance(node, ast.MatchMapping):
            names.add(node.rest)
        elif (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
              and node.func.attr in {"update", "clear", "pop", "popitem", "setdefault",
                                     "__setitem__", "__delitem__", "__ior__"}):
            names.add(_target_root(node.func.value))
    # A bare annotation does not replace an existing module value.
    if isinstance(statement, ast.AnnAssign) and statement.value is None:
        names.discard(_target_root(statement.target))
    return names


def _launch_only_config_write(statement):
    """Keep a declared config for exact launch-only writes with no eager calls."""
    keys = ("launch_arguments", "args")

    def windows(node):
        return (isinstance(node, ast.Subscript) and isinstance(node.value, ast.Name)
                and node.value.id == "config" and isinstance(node.slice, ast.Constant)
                and node.slice.value == "windows")

    def value_is_lazy(node):
        if isinstance(node, ast.Name):
            return node.id != "config"
        if isinstance(node, ast.Lambda):
            # Defaults execute when the callback is created; its body does not.
            return all(value_is_lazy(value) for value in
                       (*node.args.defaults, *(value for value in node.args.kw_defaults if value is not None)))
        try:
            ast.literal_eval(node)
            return True
        except (ValueError, TypeError, SyntaxError):
            return False

    if isinstance(statement, ast.Assign) and len(statement.targets) == 1:
        target = statement.targets[0]
        return (isinstance(target, ast.Subscript) and windows(target.value)
                and isinstance(target.slice, ast.Constant) and target.slice.value in keys
                and value_is_lazy(statement.value))
    if isinstance(statement, ast.Expr) and isinstance(statement.value, ast.Call):
        call = statement.value
        if (isinstance(call.func, ast.Attribute) and call.func.attr == "update"
                and windows(call.func.value) and len(call.args) == 1 and not call.keywords
                and isinstance(call.args[0], ast.Dict)):
            return all(isinstance(key, ast.Constant) and key.value in keys and value_is_lazy(value)
                       for key, value in zip(call.args[0].keys, call.args[0].values))
    return False


def _module_binding(tree, name):
    """Return the final unconditional binding, or an explicit unknown state."""
    binding = _STATIC_MISSING
    for statement in _module_statements(tree.body):
        previous = binding
        if name == "config" and isinstance(binding, ast.Dict) and _launch_only_config_write(statement):
            continue
        writes = _written_names(statement)
        if name in writes or "*" in writes:
            binding = _STATIC_UNKNOWN
        if isinstance(statement, (ast.Assign, ast.AnnAssign)):
            targets = statement.targets if isinstance(statement, ast.Assign) else [statement.target]
            if statement.value is not None and any(
                    isinstance(target, ast.Name) and target.id == name for target in targets):
                binding = statement.value
        elif isinstance(statement, (ast.Import, ast.ImportFrom)):
            for alias in statement.names:
                if (alias.asname or alias.name.split(".")[0]) == name:
                    binding = _ImportedBinding(statement, alias, previous)
        elif isinstance(statement, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and statement.name == name:
            binding = statement
        elif isinstance(statement, ast.Delete) and any(
                isinstance(target, ast.Name) and target.id == name for target in statement.targets):
            binding = _STATIC_MISSING
    return binding


def _parse_source(source):
    try:
        with tokenize.open(source) as file:
            return ast.parse(file.read(), filename=source)
    except (OSError, SyntaxError, UnicodeError, LookupError) as error:
        raise ConfigResolutionError(f"{source}: {error}") from error


def _resolve_module_source(project_dir, module):
    """Locate an exact local import without importing or executing project code."""
    parts = module.split(".")
    directory = project_dir
    for index, part in enumerate(parts):
        stem = os.path.join(directory, part)
        package = os.path.join(stem, "__init__.py")
        last = index == len(parts) - 1
        # Python prefers a regular package to a same-name .py module. A directory
        # without __init__.py is only a namespace package and loses to that module.
        if os.path.isfile(package):
            if last:
                return package
        elif os.path.isfile(stem + ".py"):
            return stem + ".py" if last else None
        elif not os.path.isdir(stem):
            return None
        directory = stem
    return None


def _import_from_module(statement, module, source):
    if not statement.level:
        return statement.module or ""
    package = module.split(".") if os.path.basename(source) == "__init__.py" else module.split(".")[:-1]
    if statement.level > len(package):
        raise ConfigResolutionError(f"{source}: relative_import_outside_package")
    parts = package[:len(package) - statement.level + 1]
    if statement.module:
        parts.extend(statement.module.split("."))
    return ".".join(parts)


def _resolve_imported_config_selection(project_dir, module, visited=(), allow_submodule=True):
    """Respect a module's exported config before considering a config submodule."""
    if module in visited:
        raise ConfigResolutionError(f"{module}: circular_config_reexport")
    source = _resolve_module_source(project_dir, module)
    if source:
        tree = _parse_source(source)
        binding = _module_binding(tree, "config")
        if isinstance(binding, ast.Dict):
            return ConfigSelection(source, source, (source,))
        if isinstance(binding, _ImportedBinding):
            statement, alias = binding.statement, binding.alias
            if isinstance(statement, ast.Import):
                imported = alias.name if alias.asname else alias.name.split(".")[0]
                candidate = _resolve_module_source(project_dir, imported)
                if candidate:
                    return _resolve_imported_config_selection(
                        project_dir, imported, (*visited, module), allow_submodule=False).through(source, runtime=True)
            elif alias.name == "config":
                imported = _import_from_module(statement, module, source)
                # `from . import config` in __init__.py imports its child module.
                if imported == module and os.path.basename(source) == "__init__.py":
                    if (binding.previous is not _STATIC_MISSING
                            or _module_binding(tree, "__getattr__") is not _STATIC_MISSING):
                        raise ConfigResolutionError(f"{module}: unresolved_self_config_reexport")
                    candidate = _resolve_module_source(project_dir, module + ".config")
                    if candidate:
                        return _resolve_imported_config_selection(
                            project_dir, module + ".config", (*visited, module), allow_submodule=False).through(source, runtime=True)
                else:
                    return _resolve_imported_config_selection(
                        project_dir, imported, (*visited, module)).through(source, runtime=True)
            raise ConfigResolutionError(f"{module}: unresolved_config_reexport")
        if binding is not _STATIC_MISSING or _module_binding(tree, "__getattr__") is not _STATIC_MISSING:
            raise ConfigResolutionError(f"{module}: unresolved_config_binding")
        if not allow_submodule or os.path.basename(source) != "__init__.py":
            raise ConfigResolutionError(f"{module}: missing_config_binding")
    # An unbound regular or namespace package may expose its config submodule.
    if allow_submodule and _resolve_module_source(project_dir, module + ".config"):
        selected = _resolve_imported_config_selection(
            project_dir, module + ".config", (*visited, module), allow_submodule=False)
        return selected.through(source) if source else selected
    raise ConfigResolutionError(f"{module}: missing_config_module")


def _resolve_imported_config(project_dir, module, visited=(), allow_submodule=True):
    return _resolve_imported_config_selection(project_dir, module, visited, allow_submodule).source_path


def _is_project_spec(spec, project_dir, module):
    if spec is None:
        return False
    normalized = lambda value: os.path.normcase(os.path.abspath(value))
    local = normalized(os.path.join(project_dir, *module.split(".")))
    if spec.origin and normalized(spec.origin) in {
            local + ".py", normalized(os.path.join(local, "__init__.py"))}:
        return True
    return any(normalized(location) == local for location in spec.submodule_search_locations or ())


def _find_import_spec(project_dir, module):
    """Follow explicit search paths without importing any parent package."""
    search = [os.path.abspath(project_dir), *sys.path]
    spec = None
    for index, part in enumerate(module.split(".")):
        if index:
            if spec.submodule_search_locations is None:
                raise ConfigResolutionError(f"{module}: import_parent_is_not_package")
            search = list(spec.submodule_search_locations)
        # Resolve one component within the preceding package's locations. A
        # namespace spec then does not require its unexecuted parent in sys.modules.
        spec = importlib.machinery.PathFinder.find_spec(part, search)
        if spec is None and not index:
            spec = (importlib.machinery.BuiltinImporter.find_spec(part)
                    or importlib.machinery.FrozenImporter.find_spec(part))
        if spec is None:
            raise ConfigResolutionError(f"{module}: missing_import_module")
    return spec


def _is_external_module(project_dir, module, from_config=False, visited=()):
    """Skip only confirmed external imports, preserving Python package priority."""
    if module in visited:
        raise ConfigResolutionError(f"{module}: circular_external_config_reexport")
    top = module.split(".")[0]
    local = os.path.join(project_dir, top)
    if os.path.isfile(os.path.join(local, "__init__.py")) or os.path.isfile(local + ".py"):
        return False
    # A loaded local module whose file was removed is still a broken local
    # declaration. Dependencies in project/.venv remain external.
    cached_spec = getattr(sys.modules.get(top), "__spec__", None)
    if _is_project_spec(cached_spec, project_dir, top):
        return False
    try:
        spec = _find_import_spec(project_dir, module)
        local_source = _is_project_spec(spec, project_dir, module)
        if not from_config or (local_source and spec.origin):
            return not local_source
        if spec.origin and spec.origin.endswith(".py"):
            tree = _parse_source(spec.origin)
            binding = _module_binding(tree, "config")
            if isinstance(binding, _ImportedBinding):
                statement, alias = binding.statement, binding.alias
                if isinstance(statement, ast.Import):
                    target = alias.name if alias.asname else alias.name.split(".")[0]
                    return _is_external_module(project_dir, target, visited=(*visited, module))
                if alias.name == "config":
                    target = _import_from_module(statement, module, spec.origin)
                    if target != module:
                        return _is_external_module(project_dir, target, True, (*visited, module))
                    if binding.previous is _STATIC_MISSING:
                        binding = _STATIC_MISSING
            # An unconditional assignment proves the exported name exists.
            if isinstance(binding, ast.AST):
                return True
            if binding is not _STATIC_MISSING or _module_binding(tree, "__getattr__") is not _STATIC_MISSING:
                raise ConfigResolutionError(f"{module}: unresolved_external_config_binding")
        elif spec.loader is not None:
            raise ConfigResolutionError(f"{module}: unresolved_external_config_binding")
        child = _find_import_spec(project_dir, module + ".config")
        return not _is_project_spec(child, project_dir, module + ".config")
    except (ImportError, ValueError, AttributeError, KeyError) as error:
        if isinstance(error, ConfigResolutionError):
            raise
        raise ConfigResolutionError(f"{module}: {error}") from error


def _main_guard(statement):
    test = statement.test if isinstance(statement, ast.If) else None
    return (isinstance(test, ast.Compare) and isinstance(test.left, ast.Name)
            and test.left.id == "__name__" and len(test.ops) == 1
            and isinstance(test.ops[0], ast.Eq) and isinstance(test.comparators[0], ast.Constant)
            and test.comparators[0].value == "__main__")


def _framework_constructors(statements, preceding=()):
    """Verify the import before the call, not after 'ok = ok.OK(config)'."""
    constructors = set()
    prefix = ast.Module(body=list(preceding), type_ignores=[])
    for statement in _module_statements(statements):
        if _main_guard(statement):
            # Bindings inside the script guard cannot justify calls outside it.
            constructors.update(_framework_constructors(statement.body, prefix.body))
        elif isinstance(statement, (ast.Expr, ast.Assign, ast.AnnAssign)):
            call = statement.value
            if isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute) and call.func.attr == "start":
                call = call.func.value
            if isinstance(call, ast.Call) and _verified_constructor(prefix, call.func):
                constructors.add(call)
        prefix.body.append(statement)
    return constructors


def _verified_constructor(prefix, func):
    receiver = func.value if isinstance(func, ast.Attribute) else func
    if not isinstance(receiver, ast.Name):
        return False
    binding = _module_binding(prefix, receiver.id)
    if not isinstance(binding, _ImportedBinding):
        return False
    statement, alias = binding.statement, binding.alias
    if isinstance(func, ast.Name):
        return (isinstance(statement, ast.ImportFrom) and statement.module == "ok"
                and not statement.level and alias.name == "OK")
    return func.attr == "OK" and isinstance(statement, ast.Import) and alias.name == "ok"


def _validate_entrypoint_config_use(tree, imports, path):
    """Do not silently omit setup that changes config only inside an entrypoint."""
    references = set()

    def reference(node):
        if isinstance(node, ast.Name):
            return (node.id,)
        if isinstance(node, ast.Attribute):
            parent = reference(node.value)
            return (*parent, node.attr) if parent else ()
        if isinstance(node, ast.Subscript):
            return reference(node.value)
        return ()

    constructors = _framework_constructors(tree.body)

    def framework_constructor(node):
        return node in constructors

    def contains_config(node):
        parts = reference(node)
        if parts and any(parts[:len(item)] == item for item in references):
            return True
        # OK owns the config during normal startup; its returned app is not a
        # configuration alias. Nested argument calls are checked separately.
        if isinstance(node, ast.Call) and framework_constructor(node):
            return False
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda)):
            return False
        return any(contains_config(child) for child in ast.iter_child_nodes(node))

    reachable = {id(node) for node in _reachable_nodes(tree)}
    unconditional = {id(statement) for statement in _module_statements(tree.body)}
    nodes = sorted((node for node in _module_scope_nodes(tree)
                    if id(node) in reachable and hasattr(node, "lineno")),
                   key=lambda node: (node.lineno, node.col_offset))
    primary = set()
    for node in nodes:
        if id(node) in imports:
            primary.update(imports[id(node)])
            references.update(imports[id(node)])
            continue
        if isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign, ast.NamedExpr, ast.Delete)):
            targets = (node.targets if isinstance(node, (ast.Assign, ast.Delete)) else [node.target])
            value = getattr(node, "value", None)
            # Some ok-script entrypoints retain a literal self-assignment.
            # Neither aliases nor attributes, chained targets, or calls qualify.
            if (isinstance(node, ast.Assign) and len(targets) == 1
                    and isinstance(targets[0], ast.Name) and isinstance(value, ast.Name)
                    and targets[0].id == value.id and (value.id,) in primary):
                continue
            for target in targets:
                parts = reference(target)
                if parts and any(parts[:len(item)] == item for item in primary):
                    raise ConfigResolutionError(f"{path}:{node.lineno}: entrypoint_changes_config")
                if not isinstance(target, ast.Name) and contains_config(target):
                    raise ConfigResolutionError(f"{path}:{node.lineno}: entrypoint_changes_config")
                if value is not None and contains_config(value):
                    if not isinstance(target, ast.Name):
                        raise ConfigResolutionError(f"{path}:{node.lineno}: entrypoint_config_escapes")
                    references.add((target.id,))
                elif isinstance(target, ast.Name) and id(node) in unconditional:
                    references.discard((target.id,))
        if isinstance(node, ast.Call) and not framework_constructor(node):
            receiver = node.func.value if isinstance(node.func, ast.Attribute) else node.func
            read_only = (isinstance(node.func, ast.Attribute)
                         and node.func.attr in {"get", "keys", "values", "items", "copy"})
            if ((contains_config(receiver) and not read_only)
                    or any(contains_config(argument) for argument in node.args)
                    or any(contains_config(keyword.value) for keyword in node.keywords)):
                raise ConfigResolutionError(f"{path}:{node.lineno}: entrypoint_config_escapes")


def _resolve_config_selection_from_main(project_dir):
    """Resolve explicit entrypoint declarations; never hide a broken declaration."""
    for main_name in ("main.py", "run.py", "run_task.py"):
        main_path = os.path.join(project_dir, main_name)
        if not os.path.isfile(main_path):
            continue
        tree = _parse_source(main_path)
        selected = None
        imports = {}
        # A deferred import is still an explicit declaration; ignoring it could
        # turn a broken config into an apparently configuration-free project.
        for node in _reachable_nodes(tree):
            source = None
            if isinstance(node, ast.ImportFrom) and any(alias.name == "config" for alias in node.names):
                # Entrypoints run as scripts and have no relative package context.
                if node.level or not node.module:
                    raise ConfigResolutionError(f"{main_path}: unresolved_relative_config_import")
                if _is_external_module(project_dir, node.module, from_config=True):
                    continue
                source = _resolve_imported_config_selection(project_dir, node.module)
                imports[id(node)] = [(alias.asname or alias.name,) for alias in node.names if alias.name == "config"]
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    name = alias.name
                    if not name.endswith(".config") and name != "config":
                        continue
                    if _is_external_module(project_dir, name):
                        continue
                    source = _resolve_imported_config_selection(project_dir, name, allow_submodule=False)
                    imports.setdefault(id(node), []).append((alias.asname,) if alias.asname else tuple(name.split(".")))
                    if selected and source != selected:
                        raise ConfigResolutionError(f"{main_path}: ambiguous_config_imports")
                    selected = source
            if source:
                if selected and source != selected:
                    raise ConfigResolutionError(f"{main_path}: ambiguous_config_imports")
                selected = source
        if selected:
            _validate_entrypoint_config_use(tree, imports, main_path)
            return selected.through(main_path, wrapper=False)
    return None


def _resolve_config_path_from_main(project_dir):
    selected = _resolve_config_selection_from_main(project_dir)
    return selected.source_path if selected else None


def _include_parent_config_exports(project_dir, selection):
    """Track parents that verifiably re-export the same selected dictionary."""
    root = os.path.abspath(project_dir)
    pending = list(selection.source_paths)
    checked = set()
    while pending:
        parent = os.path.dirname(os.path.abspath(pending.pop()))
        while parent != root and os.path.commonpath((root, parent)) == root:
            path = os.path.join(parent, "__init__.py")
            parent = os.path.dirname(parent)
            if path in checked:
                continue
            checked.add(path)
            if not os.path.isfile(path) or not isinstance(_module_binding(_parse_source(path), "config"), _ImportedBinding):
                continue
            module = _config_path_to_module(project_dir, path)
            try:
                exported = _resolve_imported_config_selection(project_dir, module, allow_submodule=False)
            except ConfigResolutionError:
                continue  # An unrelated parent export does not select this config.
            if os.path.realpath(exported.source_path) != os.path.realpath(selection.source_path):
                continue
            new_paths = set(exported.source_paths) - set(selection.source_paths)
            selection = ConfigSelection(selection.source_path, selection.runtime_path,
                tuple(dict.fromkeys((*selection.source_paths, *exported.source_paths))),
                tuple(dict.fromkeys((*selection.wrapper_paths, *exported.wrapper_paths))))
            pending.extend(new_paths)
    return selection


def _resolve_config_selection(project_dir):
    """综合查找 config.py：先 main.py 解析，再常规路径。"""
    found = _resolve_config_selection_from_main(project_dir)
    if found:
        return _include_parent_config_exports(project_dir, found)
    for module, candidate in (
        ("src.config", os.path.join(project_dir, "src", "config.py")),
        ("config", os.path.join(project_dir, "config.py")),
        ("src.config", os.path.join(project_dir, "src", "config", "__init__.py")),
        ("config", os.path.join(project_dir, "config", "__init__.py")),
    ):
        if os.path.isfile(candidate):
            # Preserve the established src/root candidate order, but select the
            # same-name package before its .py module, just as Python imports do.
            source = _resolve_module_source(project_dir, module)
            if source:
                if isinstance(_module_binding(_parse_source(source), "config"), _ImportedBinding):
                    selected = _resolve_imported_config_selection(project_dir, module, allow_submodule=False)
                else:
                    selected = ConfigSelection(source, source, (source,))
                return _include_parent_config_exports(project_dir, selected)
            raise ConfigResolutionError(f"{module}: missing_config_module")
    return None


def _resolve_config_path(project_dir):
    selected = _resolve_config_selection(project_dir)
    return selected.source_path if selected else None


def _config_path_to_module(project_dir, config_path):
    """将项目内的 config.py 文件路径转为可 import 的点分模块名（如 src.config）。"""
    if not config_path:
        return None
    try:
        rel = os.path.relpath(os.path.abspath(config_path), os.path.abspath(project_dir))
    except ValueError:
        return None
    if os.path.basename(rel) == "__init__.py":
        rel = os.path.dirname(rel)
    else:
        rel = os.path.splitext(rel)[0]
    parts = [part for part in rel.replace("\\", "/").split("/") if part and part != "."]
    if not parts or any(not part.isidentifier() for part in parts):
        return None
    return ".".join(parts)


def _find_config_dict(tree):
    """Use only the final module binding, never a stale or function-local dict."""
    binding = _module_binding(tree, "config")
    return binding if isinstance(binding, ast.Dict) else None


def _regex_compile_arguments(node):
    """Bind re.compile arguments without accepting duplicates or unpacking."""
    if not (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id == "re"
        and node.func.attr == "compile"
    ) or len(node.args) > 2 or any(isinstance(value, ast.Starred) for value in node.args):
        return None
    arguments = dict(zip(("pattern", "flags"), node.args))
    for keyword in node.keywords:
        if keyword.arg not in ("pattern", "flags") or keyword.arg in arguments:
            return None
        arguments[keyword.arg] = keyword.value
    if "pattern" not in arguments:
        return None
    return arguments["pattern"], arguments.get("flags")


def _is_regex_compile_call(node):
    arguments = _regex_compile_arguments(node)
    return arguments is not None and isinstance(arguments[0], ast.Constant) and isinstance(
        arguments[0].value, str)


def _static_regex_flags(node, constants=None):
    """读取静态整数、re 标志和按位或，不执行项目表达式。"""
    if isinstance(node, ast.Constant) and isinstance(node.value, int) and node.value >= 0:
        return node.value
    if isinstance(node, ast.Name):
        return (constants or {}).get(node.id)
    if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name) and node.value.id == "re":
        value = getattr(re, node.attr, None)
        if isinstance(value, re.RegexFlag):
            return int(value)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
        left = _static_regex_flags(node.left, constants)
        right = _static_regex_flags(node.right, constants)
        if left is not None and right is not None:
            return left | right
    return None


def _regex_flag_constants(tree, config_dict):
    """Track simple module constants before config; conditional writes invalidate them."""
    constants = {}
    for statement in _module_statements(tree.body):
        if isinstance(statement, (ast.Assign, ast.AnnAssign)) and statement.value is config_dict:
            return constants
        value = _static_regex_flags(statement.value, constants) if isinstance(
            statement, (ast.Assign, ast.AnnAssign)
        ) else None
        # A branch/loop/import/pattern may replace a constant. Local scopes do not.
        writes = _written_names(statement)
        if "*" in writes:
            constants.clear()
        else:
            for name in writes:
                constants.pop(name, None)
        if value is not None:
            targets = statement.targets if isinstance(statement, ast.Assign) else [statement.target]
            for target in targets:
                if isinstance(target, ast.Name):
                    constants[target.id] = value
    # A config inside a branch has no unambiguous top-level evaluation point.
    return {}


def _regex_compile_flags(node, constants=None):
    arguments = _regex_compile_arguments(node)
    if arguments is None:
        return None
    flag_node = arguments[1]
    return 0 if flag_node is None else _static_regex_flags(flag_node, constants)


def _window_filter_value(node, name):
    """Unknown primary filters must not silently become broader matching rules."""
    if isinstance(node, ast.Constant) and (node.value is None or isinstance(node.value, str)):
        return node.value
    if name == "exe" and isinstance(node, (ast.List, ast.Tuple)):
        values = [_window_filter_value(item, name) for item in node.elts]
        if all(isinstance(value, str) for value in values):
            return values
    value = _extract_value(node)
    if isinstance(value, str) and not value.startswith("<"):
        return value
    raise ConfigResolutionError(f"windows.{name}: unresolved_window_filter")


def _extract_sub_dict(config_dict, name, allowed_keys, regex_constants=None):
    """从 config dict 里取出 `name` 子字典中 [allowed_keys] 覆盖的那些键。"""
    if not config_dict:
        return {"title_resolved": False} if name == "windows" else {}
    section = _static_dict_item(config_dict, name)
    if not isinstance(section, ast.Dict):
        return {"title_resolved": section is _STATIC_MISSING} if name == "windows" else {}
    result = {}
    for key in allowed_keys:
        value = _static_dict_item(section, key)
        if value is _STATIC_MISSING:
            continue
        result[key] = (_window_filter_value(value, key) if name == "windows" and key in ("exe", "hwnd_class", "top_hwnd_class")
                       else _extract_value(value))
    if name == "windows":
        # Missing/disabled and unresolved are different: dropping an unknown
        # title would turn a game+exe filter into an unsafe exe-only match.
        title_node = _static_dict_item(section, "title")
        result["title_resolved"] = title_node is _STATIC_MISSING or (
            isinstance(title_node, ast.Constant)
            and (title_node.value is None or isinstance(title_node.value, str))
        )
        if _is_regex_compile_call(title_node):
            result["title"] = _regex_compile_arguments(title_node)[0].value
            result["title_is_regex"] = True
            flags = _regex_compile_flags(title_node, regex_constants)
            result["title_resolved"] = flags is not None
            if flags is not None:
                result["title_regex_flags"] = flags
        elif isinstance(title_node, ast.Constant) and isinstance(title_node.value, str):
            result["title_is_regex"] = False
        elif title_node is not _STATIC_MISSING:
            result["title"] = None
    return result


def _extract_config_dict_keys(config_path):
    """用 AST 解析 config.py，提取 windows 子字典的窗口匹配字段。"""
    tree = _parse_source(config_path)
    config_dict = _find_config_dict(tree)
    return _extract_sub_dict(config_dict, "windows", WINDOWS_SUB_KEYS,
                             _regex_flag_constants(tree, config_dict))


def _extract_template_matching_keys(config_path):
    """用 AST 解析 config.py，提取 template_matching 子字典的键（运行时模板库路径）。"""
    tree = _parse_source(config_path)
    return _extract_sub_dict(_find_config_dict(tree), "template_matching", TEMPLATE_MATCHING_SUB_KEYS)


def _extract_template_tab_keys(config_path):
    """Read the enum module path used by the project's own template tab."""
    tree = _parse_source(config_path)
    return _extract_sub_dict(_find_config_dict(tree), "template_tab", TEMPLATE_TAB_SUB_KEYS)


def _static_dict_item(node, name):
    """Respect dict order without guessing what a variable key or unpack supplies."""
    if not isinstance(node, ast.Dict):
        return _STATIC_UNKNOWN
    result = _STATIC_MISSING
    for key, value in zip(node.keys, node.values):
        if not isinstance(key, ast.Constant):
            result = _STATIC_UNKNOWN
        elif key.value == name:
            result = value
    return result


def _template_folder_state(config_dict):
    """Keep omitted/default, explicit disabled and statically unknown distinct."""
    section = _static_dict_item(config_dict, "template_matching")
    if section is _STATIC_MISSING:
        return None, False, True
    value_node = _static_dict_item(section, "template_folder")
    if value_node is _STATIC_MISSING:
        return None, False, True
    if value_node is _STATIC_UNKNOWN:
        return None, False, False
    if isinstance(value_node, ast.Constant) and (value_node.value is None or isinstance(value_node.value, str)):
        return value_node.value, True, True
    value = _extract_value(value_node)
    if isinstance(value, str) and not value.startswith("<"):
        return value, True, True
    return None, True, False


def _static_path_part(value):
    return isinstance(value, PurePath) or (isinstance(value, str) and not value.startswith("<"))


def _extract_value(node, preserve_path=False):
    """递归提取 AST 节点的 Python 值。"""
    if isinstance(node, ast.Constant):
        return node.value
    if isinstance(node, ast.List):
        return [_extract_value(el) for el in node.elts]
    if isinstance(node, ast.Tuple):
        return [_extract_value(el) for el in node.elts]
    if isinstance(node, ast.Name):
        return f"<ref:{node.id}>"
    if isinstance(node, ast.Call):
        func = node.func
        if _is_regex_compile_call(node):
            return _regex_compile_arguments(node)[0].value
        if (
            isinstance(func, ast.Attribute)
            and func.attr == "join"
            and isinstance(func.value, ast.Attribute)
            and func.value.attr == "path"
        ):
            parts = [_extract_value(arg, preserve_path=True) for arg in node.args]
            if parts and all(_static_path_part(part) for part in parts):
                # Use the same platform semantics as the project's config:
                # absolute components replace earlier parts, and roots survive.
                joined = os.path.join(*parts)
                return joined.replace("\\", "/") if os.name == "nt" else joined
        path_name = func.id if isinstance(func, ast.Name) else (
            func.attr if isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name)
            and func.value.id == "pathlib" else None
        )
        path_type = _STATIC_PATH_TYPES.get(path_name)
        if path_type is not None and not node.keywords:
            parts = [_extract_value(arg, preserve_path=True) for arg in node.args]
            if all(_static_path_part(part) for part in parts):
                value = path_type(*parts)
                # Keep the flavour through nested constructors and division. Converting
                # to a string here would lose Windows drive/root and POSIX semantics.
                return value if preserve_path else value.as_posix()
        if isinstance(func, ast.Name) and func.id == "str" and len(node.args) == 1 and not node.keywords:
            value = _extract_value(node.args[0], preserve_path=True)
            if _static_path_part(value):
                return str(value)
        if isinstance(func, ast.Name) and func.id in ("str", "int", "float"):
            if node.args and isinstance(node.args[0], ast.Constant):
                return node.args[0].value
        if isinstance(func, ast.Name):
            return f"<call:{func.id}>"
        if isinstance(func, ast.Attribute):
            return f"<call:{func.attr}>"
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div):
        left = _extract_value(node.left, preserve_path=True)
        right = _extract_value(node.right, preserve_path=True)
        if (
            _static_path_part(left) and _static_path_part(right)
            and (isinstance(left, PurePath) or isinstance(right, PurePath))
        ):
            value = left / right
            return value if preserve_path else value.as_posix()
    if isinstance(node, ast.Dict):
        return {_extract_value(k): _extract_value(v) for k, v in zip(node.keys, node.values)}
    return None


def _clean(value):
    """把 `<ref:...>` / `<call:...>` 标记替换为 None（无法静态解析的值）。"""
    if isinstance(value, str) and (value.startswith("<ref:") or value.startswith("<call:")):
        return None
    if isinstance(value, list):
        return [_clean(item) for item in value]
    return value


def probe_project_config(project_dir, *, templates_only=False):
    """仅解析当前源码，可在截图进程中调用，不执行项目配置。"""
    try:
        selection = _resolve_config_selection(project_dir)
        config_path = selection.source_path if selection else None
        tree = _parse_source(config_path) if config_path else None
    except ConfigResolutionError as error:
        return {"ok": False, "error_code": error.error_code, "error": str(error)}
    if not config_path:
        return {
            "ok": False,
            "error": f"找不到 config.py: {project_dir}",
            "searched": [
                os.path.join(project_dir, "main.py"),
                os.path.join(project_dir, "src", "config.py"),
                os.path.join(project_dir, "config.py"),
            ],
        }

    config_dict = _find_config_dict(tree)
    try:
        # Resource discovery must not depend on understanding every window
        # filter. Capture still fails closed; never give it a partial filter.
        window_config = {} if templates_only else _extract_sub_dict(
            config_dict, "windows", WINDOWS_SUB_KEYS, _regex_flag_constants(tree, config_dict))
    except ConfigResolutionError as error:
        return {"ok": False, "error_code": error.error_code, "error": str(error)}
    template_matching = _extract_sub_dict(config_dict, "template_matching", TEMPLATE_MATCHING_SUB_KEYS)
    template_tab = _extract_sub_dict(config_dict, "template_tab", TEMPLATE_TAB_SUB_KEYS)

    # Title parsing above already distinguishes source literals from dynamic values.
    window_config = {k: v if k in ("title", "exe", "hwnd_class") else _clean(v) for k, v in window_config.items()}
    if window_config.get("title") is None:
        window_config.pop("title_is_regex", None)
        window_config.pop("title_regex_flags", None)
    coco_feature_json = _clean(template_matching.get("coco_feature_json"))
    label_enum_relative_path = _clean(template_tab.get("label_enum_relative_path"))
    template_folder, template_folder_declared, template_folder_resolved = _template_folder_state(config_dict)

    return {
        "ok": True,
        "config_path": config_path,
        "config_runtime_path": selection.runtime_path,
        "config_source_paths": list(selection.source_paths),
        **window_config,
        "coco_feature_json": coco_feature_json,
        "template_folder": template_folder,
        "template_folder_declared": template_folder_declared,
        "template_folder_resolved": template_folder_resolved,
        "label_enum_relative_path": label_enum_relative_path,
    }


def main():
    result = probe_project_config(sys.argv[1], templates_only=sys.argv[2:] == ["--templates-only"]) if len(sys.argv) >= 2 else {
        "ok": False, "error": "缺少 project_dir 参数"}
    print(json.dumps(result, ensure_ascii=False))
    sys.exit(0 if result['ok'] else 1)


if __name__ == "__main__":
    main()
