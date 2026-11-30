# -*- coding: utf-8 -*-
"""用 AST 安全解析 ok-script 项目的配置文件，提取任务注册表，不导入任何模块。

用法: python parse_config_tasks.py <project_dir>
输出(最后一行 JSON): {"ok": true, "config_module": "src.config", "onetime": [...], "trigger": [...]}

每个条目形如 {"module": ..., "class": ..., "kind": "onetime" | "trigger"}。
kind 让宿主不必等 schema 采集完成就能区分触发任务（勾选启用）与一次性任务（入队执行）。
"""
import ast
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def extract_tasks(src_path):
    with open(src_path, encoding="utf-8") as f:
        tree = ast.parse(f.read(), filename=src_path)
    onetime = []
    trigger = []
    for node in ast.walk(tree):
        if not isinstance(node, ast.Dict):
            continue
        for k, v in zip(node.keys, node.values):
            if not (k and isinstance(k, ast.Constant)):
                continue
            key = k.value
            if key not in ("onetime_tasks", "trigger_tasks"):
                continue
            if not isinstance(v, (ast.List, ast.Tuple)):
                continue
            for el in v.elts:
                if isinstance(el, (ast.List, ast.Tuple)) and len(el.elts) >= 2:
                    mod = (
                        el.elts[0].value
                        if isinstance(el.elts[0], ast.Constant) and isinstance(el.elts[0].value, str)
                        else None
                    )
                    cls = (
                        el.elts[1].value
                        if isinstance(el.elts[1], ast.Constant) and isinstance(el.elts[1].value, str)
                        else None
                    )
                    if mod and cls:
                        kind = "onetime" if key == "onetime_tasks" else "trigger"
                        (onetime if kind == "onetime" else trigger).append(
                            {"module": mod, "class": cls, "kind": kind})
    return onetime, trigger


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "缺少 project_dir 参数"}, ensure_ascii=False))
        sys.exit(1)
    project_dir = sys.argv[1]
    from probe_window_config import ConfigResolutionError, _config_path_to_module, _resolve_config_path

    try:
        candidate = _resolve_config_path(project_dir)
    except ConfigResolutionError as exc:
        print(json.dumps({
            "ok": False,
            "error": f"{type(exc).__name__}: {exc}",
            "error_code": exc.error_code,
        }, ensure_ascii=False))
        sys.exit(1)
    if candidate and os.path.exists(candidate):
        onetime, trigger = extract_tasks(candidate)
        config_module = _config_path_to_module(project_dir, candidate)
        print(json.dumps({
            "ok": True,
            "project": os.path.basename(project_dir),
            "config_module": config_module,
            "onetime": onetime,
            "trigger": trigger,
        }, ensure_ascii=False))
        sys.exit(0)
    print(json.dumps({"ok": False, "error": f"找不到 config.py: {project_dir}"}, ensure_ascii=False))
    sys.exit(1)


if __name__ == "__main__":
    main()
