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
import json
import os
import re
import sys
from pathlib import PurePath, PurePosixPath, PureWindowsPath

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

# 需要从 config dict 中提取的窗口匹配相关字段
# config["windows"] 下的键
# args 是启动参数：插件自己拉起游戏时直接带上（框架 start_device() 没有 args 入口）
WINDOWS_SUB_KEYS = ("exe", "title", "hwnd_class", "top_hwnd_class", "capture_method", "args")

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


def _resolve_config_path_from_main(project_dir):
    """解析 main.py，找到 config 模块的导入路径，转为文件系统路径。"""
    for main_name in ("main.py", "run.py", "run_task.py"):
        main_path = os.path.join(project_dir, main_name)
        if not os.path.isfile(main_path):
            continue
        try:
            with open(main_path, encoding="utf-8") as f:
                tree = ast.parse(f.read(), filename=main_path)
        except (OSError, SyntaxError):
            continue
        for node in ast.walk(tree):
            # from src.config import config  /  from config import config
            if isinstance(node, ast.ImportFrom) and node.module:
                mod = node.module
                # 检查是否有 import ... config
                has_config = any(
                    (alias.name == "config" if isinstance(alias, ast.alias) else alias == "config")
                    for alias in (node.names or [])
                )
                if not has_config:
                    continue
                source = _resolve_module_source(project_dir, mod)
                if source:
                    if os.path.basename(source) != "__init__.py":
                        return source
                    try:
                        with open(source, encoding="utf-8") as f:
                            package_tree = ast.parse(f.read(), filename=source)
                    except (OSError, SyntaxError):
                        return source
                    # A literal module-level config dict takes priority over a
                    # config submodule. Ignore function/class-local dictionaries:
                    # `from app import config` can still load app.config then.
                    if any(
                        isinstance(statement, ast.Assign)
                        and isinstance(statement.value, ast.Dict)
                        and any(isinstance(target, ast.Name) and target.id == "config"
                                for target in statement.targets)
                        for statement in package_tree.body
                    ):
                        return source
                candidate = _resolve_module_source(project_dir, mod + ".config")
                if candidate:
                    return candidate
                if source:
                    return source
            # import src.config  /  import config
            if isinstance(node, ast.Import):
                for alias in (node.names or []):
                    name = alias.name if isinstance(alias, ast.alias) else alias
                    if not name.endswith(".config") and name != "config":
                        continue
                    source = _resolve_module_source(project_dir, name)
                    if source:
                        return source
    return None


def _resolve_config_path(project_dir):
    """综合查找 config.py：先 main.py 解析，再常规路径。"""
    found = _resolve_config_path_from_main(project_dir)
    if found:
        return found
    for candidate in (
        os.path.join(project_dir, "src", "config.py"),
        os.path.join(project_dir, "config.py"),
        os.path.join(project_dir, "src", "config", "__init__.py"),
        os.path.join(project_dir, "config", "__init__.py"),
    ):
        if os.path.isfile(candidate):
            return candidate
    return None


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
    """找到顶层 `config = {...}` 字典节点；找不到返回 None。

    先只看顶层赋值（正常写法），再回退到 `ast.walk`（有些项目把它写在条件分支里）。
    """
    for node in ast.iter_child_nodes(tree):
        if not isinstance(node, ast.Assign):
            continue
        for target in node.targets:
            if isinstance(target, ast.Name) and target.id == "config" and isinstance(node.value, ast.Dict):
                return node.value
    for node in ast.walk(tree):
        if not isinstance(node, ast.Assign):
            continue
        for target in node.targets:
            if isinstance(target, ast.Name) and target.id == "config" and isinstance(node.value, ast.Dict):
                return node.value
    return None


def _is_regex_compile_call(node):
    """判断 AST 节点是否为静态可解析的 `re.compile("...")` 调用。"""
    return (
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id == "re"
        and node.func.attr == "compile"
        and bool(node.args)
        and isinstance(node.args[0], ast.Constant)
        and isinstance(node.args[0].value, str)
    )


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
    for statement in tree.body:
        if isinstance(statement, ast.Assign) and statement.value is config_dict:
            return constants
        value = _static_regex_flags(statement.value, constants) if isinstance(
            statement, (ast.Assign, ast.AnnAssign)
        ) else None
        # A branch/loop/import may replace an earlier constant. Do not guess its outcome.
        for node in ast.walk(statement):
            if isinstance(node, ast.ImportFrom) and any(alias.name == "*" for alias in node.names):
                constants.clear()
            elif isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Del)):
                constants.pop(node.id, None)
            elif isinstance(node, ast.alias):
                constants.pop(node.asname or node.name.split('.')[0], None)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                constants.pop(node.name, None)
        if value is not None:
            targets = statement.targets if isinstance(statement, ast.Assign) else [statement.target]
            for target in targets:
                if isinstance(target, ast.Name):
                    constants[target.id] = value
    # A config inside a branch has no unambiguous top-level evaluation point.
    return {}


def _regex_compile_flags(node, constants=None):
    # **kwargs can supply flags too; do not silently treat an unknown mapping as 0.
    if len(node.args) > 2 or len(node.keywords) > 1 or any(
        keyword.arg != "flags" for keyword in node.keywords
    ) or (len(node.args) > 1 and node.keywords):
        return None
    flag_node = node.args[1] if len(node.args) > 1 else next(
        (keyword.value for keyword in node.keywords if keyword.arg == "flags"), None
    )
    return 0 if flag_node is None else _static_regex_flags(flag_node, constants)


def _extract_sub_dict(config_dict, name, allowed_keys, regex_constants=None):
    """从 config dict 里取出 `name` 子字典中 [allowed_keys] 覆盖的那些键。"""
    if not config_dict:
        return {"title_resolved": False} if name == "windows" else {}
    items = zip(config_dict.keys, config_dict.values)
    if name == "windows":
        section = _static_dict_item(config_dict, name)
        if not isinstance(section, ast.Dict):
            return {"title_resolved": section is _STATIC_MISSING}
        items = [(ast.Constant(value=name), section)]
    for key, value in items:
        if isinstance(key, ast.Constant) and key.value == name and isinstance(value, ast.Dict):
            result = {}
            for sub_key, sub_value in zip(value.keys, value.values):
                if isinstance(sub_key, ast.Constant) and sub_key.value in allowed_keys:
                    result[sub_key.value] = _extract_value(sub_value)
            if name == "windows":
                # Missing/disabled and unresolved are different: dropping an unknown
                # title would turn a game+exe filter into an unsafe exe-only match.
                title_node = _static_dict_item(value, "title")
                result["title_resolved"] = title_node is _STATIC_MISSING or (
                    isinstance(title_node, ast.Constant)
                    and (title_node.value is None or isinstance(title_node.value, str))
                )
                if _is_regex_compile_call(title_node):
                    result["title"] = title_node.args[0].value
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
    return {}


def _extract_config_dict_keys(config_path):
    """用 AST 解析 config.py，提取 windows 子字典的窗口匹配字段。"""
    with open(config_path, encoding="utf-8") as f:
        tree = ast.parse(f.read(), filename=config_path)
    config_dict = _find_config_dict(tree)
    return _extract_sub_dict(config_dict, "windows", WINDOWS_SUB_KEYS,
                             _regex_flag_constants(tree, config_dict))


def _extract_template_matching_keys(config_path):
    """用 AST 解析 config.py，提取 template_matching 子字典的键（运行时模板库路径）。"""
    with open(config_path, encoding="utf-8") as f:
        tree = ast.parse(f.read(), filename=config_path)
    return _extract_sub_dict(_find_config_dict(tree), "template_matching", TEMPLATE_MATCHING_SUB_KEYS)


def _extract_template_tab_keys(config_path):
    """Read the enum module path used by the project's own template tab."""
    with open(config_path, encoding="utf-8") as f:
        tree = ast.parse(f.read(), filename=config_path)
    return _extract_sub_dict(_find_config_dict(tree), "template_tab", TEMPLATE_TAB_SUB_KEYS)


_STATIC_MISSING = object()
_STATIC_UNKNOWN = object()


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
        if isinstance(func, ast.Attribute) and func.attr == "compile":
            if node.args and isinstance(node.args[0], ast.Constant):
                return node.args[0].value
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


def probe_project_config(project_dir):
    """仅解析当前源码，可在截图进程中调用，不执行项目配置。"""
    config_path = _resolve_config_path(project_dir)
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

    with open(config_path, encoding="utf-8") as f:
        tree = ast.parse(f.read(), filename=config_path)
    config_dict = _find_config_dict(tree)
    window_config = _extract_sub_dict(config_dict, "windows", WINDOWS_SUB_KEYS,
                                      _regex_flag_constants(tree, config_dict))
    template_matching = _extract_sub_dict(config_dict, "template_matching", TEMPLATE_MATCHING_SUB_KEYS)
    template_tab = _extract_sub_dict(config_dict, "template_tab", TEMPLATE_TAB_SUB_KEYS)

    # Title parsing above already distinguishes source literals from dynamic values.
    window_config = {k: v if k == "title" else _clean(v) for k, v in window_config.items()}
    if window_config.get("title") is None:
        window_config.pop("title_is_regex", None)
        window_config.pop("title_regex_flags", None)
    coco_feature_json = _clean(template_matching.get("coco_feature_json"))
    label_enum_relative_path = _clean(template_tab.get("label_enum_relative_path"))
    template_folder, template_folder_declared, template_folder_resolved = _template_folder_state(config_dict)

    return {
        "ok": True,
        "config_path": config_path,
        **window_config,
        "coco_feature_json": coco_feature_json,
        "template_folder": template_folder,
        "template_folder_declared": template_folder_declared,
        "template_folder_resolved": template_folder_resolved,
        "label_enum_relative_path": label_enum_relative_path,
    }


def main():
    result = probe_project_config(sys.argv[1]) if len(sys.argv) >= 2 else {
        "ok": False, "error": "缺少 project_dir 参数"}
    print(json.dumps(result, ensure_ascii=False))
    sys.exit(0 if result['ok'] else 1)


if __name__ == "__main__":
    main()
