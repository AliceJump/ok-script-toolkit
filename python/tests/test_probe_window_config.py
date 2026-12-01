# -*- coding: utf-8 -*-
"""`probe_window_config.py` 的 AST 提取测试。

重点在 `template_matching.coco_feature_json` —— 它是**运行时模板库**的路径，
ok 框架自己也是这么读的（`ok/__init__.py`：`self.config.get('template_matching').get('coco_feature_json')`）。

实测 6 个 ok 系项目**全都声明了**它，写法都是 `os.path.join(...)`（ok-infinity-nikki
甚至跨了 3 行），而且**值不一定是 `coco_annotations.json`** ——
它声明的是 `coco_detection.json`。插件此前硬编码探测 `assets/coco_annotations.json`，
对那个项目等于完全找不到模板库。所以这里要把两种形态都钉住。

**走 CLI 而不是直接调内部 helper**：插件拿到的是子进程 stdout 的最后一行 JSON，
清理（`<ref:...>` → None）发生在 `main()` 里 —— 直接调 `_extract_*` 会看到未清理的标记，
断言就与用户实际看到的不是同一件事了。

不依赖 ok 框架，可直接跑：
    python python/tests/test_probe_window_config.py
"""
import importlib.util
import json
import os
import re
import subprocess
import sys
from pathlib import Path, PurePath, PurePosixPath, PureWindowsPath

from _test_tmp import make_tmp_dir

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "probe_window_config.py"
SPEC = importlib.util.spec_from_file_location("probe_under_test", SCRIPT)
mod = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = mod
SPEC.loader.exec_module(mod)

failures = []


def check(condition, message):
    if condition:
        print(f"  ok    {message}")
    else:
        print(f"  FAIL  {message}")
        failures.append(message)


def probe(text, at="src/config.py"):
    """在临时项目里写 config.py，然后**像插件那样**跑一遍脚本并解析最后一行 JSON。"""
    tmp = make_tmp_dir("ok-probe")
    path = os.path.join(tmp, *at.split("/"))
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    result = subprocess.run(
        [sys.executable, str(SCRIPT), tmp],
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    lines = [line for line in (result.stdout or "").splitlines() if line.strip()]
    if not lines:
        return {}
    return json.loads(lines[-1])


# ── 1. os.path.join 的字面量拼接 ────────────────────────────────────
print("os.path.join 提取")

single_line = probe(
    'import os\n'
    'config = {\n'
    '    "template_matching": {\n'
    '        "coco_feature_json": os.path.join("assets", "coco_annotations.json"),\n'
    '    },\n'
    '}\n'
)
check(single_line.get("ok") is True, "探针正常退出（ok=true）")
check(
    single_line.get("coco_feature_json") == "assets/coco_annotations.json",
    "**os.path.join 必须能静态求值** —— 6/6 个真实项目都是这个写法，不认它等于没接",
)

multi_line = probe(
    'import os\n'
    'config = {\n'
    '    "template_matching": {\n'
    '        "coco_feature_json": os.path.join(\n'
    '            "assets", "coco_detection.json"\n'
    '        ),\n'
    '    },\n'
    '}\n'
)
check(
    multi_line.get("coco_feature_json") == "assets/coco_detection.json",
    "**跨行的 join 也要认** —— ok-infinity-nikki 就是这么写的，而且文件名不是 coco_annotations.json",
)
check(
    multi_line.get("coco_feature_json") != "assets/coco_annotations.json",
    "文件名必须来自声明，不能被「默认值」顶替 —— 那正是本次要修的缺陷",
)

for parts, expected, description in (
    (("/srv", "templates"), "/srv/templates", "首段绝对根不能丢失"),
    (("ignored", "/srv", "templates"), "/srv/templates", "后续绝对段覆盖此前相对路径"),
    (("/", "templates"), "/templates", "只有斜杠的根目录仍然保留"),
    (("assets", "", "templates"), "assets/templates", "空中间段不改变相对路径"),
    (("assets", ""), "assets/", "空末段保留目录分隔符"),
):
    expression = "os.path.join(" + ", ".join(repr(part) for part in parts) + ")"
    result = probe('config = {"template_matching": {"template_folder": ' + expression +
                   ', "coco_feature_json": ' + expression + '}}\n')
    check(result.get("template_folder") == expected and result.get("coco_feature_json") == expected,
          f"Split 与 COCO 的 join 保持相同路径语义：{description}")
    check(result.get("template_folder_declared") is True, f"可解析的 join 路径仍是显式声明：{description}")

if os.name == "nt":
    for parts, expected in (
        (("C:\\assets", "templates"), "C:/assets/templates"),
        (("C:\\ignored", "D:\\templates"), "D:/templates"),
        (("C:\\ignored", "\\templates"), "C:/templates"),
        (("\\\\server\\share", "templates"), "//server/share/templates"),
    ):
        expression = "os.path.join(" + ", ".join(repr(part) for part in parts) + ")"
        result = probe('config = {"template_matching": {"template_folder": ' + expression + '}}\n')
        check(result.get("template_folder") == expected, f"Windows join 保留盘符与共享根：{expected}")
else:
    expression = 'os.path.join(r"assets\\literal", "templates")'
    result = probe('config = {"template_matching": {"template_folder": ' + expression +
                   ', "coco_feature_json": ' + expression + '}, "template_tab": {'
                   '"label_enum_relative_path": ' + expression + '}}\n')
    expected = os.path.join(r"assets\literal", "templates")
    check(all(result.get(key) == expected for key in ("template_folder", "coco_feature_json", "label_enum_relative_path")),
          "POSIX join 保留目录名中的字面反斜杠，不把它改成另一级目录")
    check(result.get("template_folder_declared") is True, "含字面反斜杠的静态路径仍是显式声明")

# ── 2. 其它写法 ─────────────────────────────────────────────────────
print("\n其它写法")

plain = probe('config = {"template_matching": {"coco_feature_json": "assets/x.json"}}\n')
check(plain.get("coco_feature_json") == "assets/x.json", "纯字符串字面量直接用")

pathlib_style = probe(
    'from pathlib import Path\n'
    'config = {"template_matching": {"coco_feature_json": Path("assets") / "coco.json"}}\n'
)
check(pathlib_style.get("coco_feature_json") == "assets/coco.json", "pathlib 的 `/` 拼接也认")

path_cases = (
    ('Path("assets")', Path("assets")),
    ('Path("assets", "templates")', Path("assets", "templates")),
    ('PurePath("assets", "", "templates")', PurePath("assets", "", "templates")),
    ('PurePath()', PurePath()),
    ('PurePosixPath("ignored", "/srv", "templates")', PurePosixPath("ignored", "/srv", "templates")),
    ('PurePosixPath("/", "templates", "")', PurePosixPath("/", "templates", "")),
    ('pathlib.PurePosixPath("assets", "templates")', PurePosixPath("assets", "templates")),
    ('PurePosixPath(r"assets\\images", "templates")', PurePosixPath(r"assets\images", "templates")),
    ('PureWindowsPath("C:/ignored", "/templates")', PureWindowsPath("C:/ignored", "/templates")),
    ('PureWindowsPath("C:/ignored", "D:/templates")', PureWindowsPath("C:/ignored", "D:/templates")),
    ('PureWindowsPath("C:/ignored", "D:templates")', PureWindowsPath("C:/ignored", "D:templates")),
    ('PureWindowsPath("//server/share", "templates")', PureWindowsPath("//server/share", "templates")),
    ('Path("ignored") / "/srv/templates"', Path("ignored") / "/srv/templates"),
    ('PurePosixPath("ignored") / "/srv" / "templates"', PurePosixPath("ignored") / "/srv" / "templates"),
    ('PureWindowsPath("C:/base") / "nested" / "/templates"', PureWindowsPath("C:/base") / "nested" / "/templates"),
    ('PureWindowsPath("C:/base") / "D:/templates"', PureWindowsPath("C:/base") / "D:/templates"),
    ('PureWindowsPath("//server/share/base") / "/templates"', PureWindowsPath("//server/share/base") / "/templates"),
    ('"ignored" / PurePosixPath("/srv/templates")', "ignored" / PurePosixPath("/srv/templates")),
    ('PurePosixPath(PureWindowsPath("C:/assets"), "templates")', PurePosixPath(PureWindowsPath("C:/assets"), "templates")),
)
for expression, expected in path_cases:
    result = probe('config = {"template_matching": {"template_folder": ' + expression +
                   ', "coco_feature_json": ' + expression + '}, "template_tab": {'
                   '"label_enum_relative_path": ' + expression + '}}\n')
    check(all(result.get(key) == expected.as_posix() for key in
              ("template_folder", "coco_feature_json", "label_enum_relative_path")),
          f"路径构造和除法使用真实 pathlib 语义：{expression}")
    check(result.get("template_folder_declared") is True, f"静态 pathlib 路径保持显式声明：{expression}")

string_path = probe('config = {"template_matching": {"template_folder": str(Path("assets", "templates"))}}\n')
check(string_path.get("template_folder") == str(Path("assets", "templates")), "str(Path(...)) 保留本机字符串语义")

for expression in ('str(os.path.join("assets", "templates"))',
                   'str(str(os.path.join("assets", "templates")))'):
    result = probe('config = {"template_matching": {"template_folder": ' + expression +
                   ', "coco_feature_json": ' + expression + '}}\n')
    check(result.get("template_folder") == "assets/templates" and result.get("coco_feature_json") == "assets/templates",
          f"str 接受内层已静态解析的字符串：{expression}")
    check(result.get("template_folder_declared") is True, f"外层 str 不丢失路径声明：{expression}")

for expression in (
    'Path("assets", runtime_path)',
    'PureWindowsPath("C:/assets", runtime_path)',
    'PurePosixPath("assets") / runtime_path',
    'Path("assets", 17)',
    '"assets" / "templates"',
    'str(runtime_path)',
    'str(os.path.join("assets", runtime_path))',
):
    result = probe('config = {"template_matching": {"template_folder": ' + expression + '}}\n')
    check(result.get("template_folder") is None and result.get("template_folder_declared") is True
          and result.get("template_folder_resolved") is False,
          f"动态或无效 pathlib 参数不被误认成静态目录：{expression}")

with_variable = probe(
    'import os\n'
    'name = "coco_annotations.json"\n'
    'config = {"template_matching": {"coco_feature_json": os.path.join("assets", name)}}\n'
)
check(
    with_variable.get("coco_feature_json") is None,
    "**掺了变量就输出 null**（无从静态求值）—— 调用方据此走兜底，绝不能瞎猜一个路径出来",
)

not_object = probe('config = {"template_matching": "不是对象"}\n')
check(not_object.get("coco_feature_json") is None, "template_matching 不是对象时按没写处理（输出 null）")

absent = probe('config = {"windows": {"exe": ["a.exe"]}}\n')
check(absent.get("coco_feature_json") is None, "整段缺席时输出 null（不抛异常）")

enum_path = probe('config = {"template_tab": {"label_enum_relative_path": "src/Labels"}}\n')
check(enum_path.get("label_enum_relative_path") == "src/Labels", "项目模板页的枚举模块路径可读取")

enum_variable = probe('name = "src/Labels"\nconfig = {"template_tab": {"label_enum_relative_path": name}}\n')
check(enum_variable.get("label_enum_relative_path") is None, "无法静态求值的枚举路径不作猜测")

split_path = probe('config = {"template_matching": {"template_folder": os.path.join("assets", "templates")}}\n')
check(split_path.get("template_folder") == "assets/templates", "Split 运行时目录支持 join 写法")
check(split_path.get("template_folder_declared") is True, "能静态解析的 Split 路径属于显式声明")
check(split_path.get("template_folder_resolved") is True, "静态路径具有明确的已解析状态")
split_disabled = probe('config = {"template_matching": {"template_folder": None}}\n')
check(split_disabled.get("template_folder") is None and split_disabled.get("template_folder_declared") is True
      and split_disabled.get("template_folder_resolved") is True,
      "显式 None 保留为禁用主项目 Split，而不是退回默认目录")
split_empty = probe('config = {"template_matching": {"template_folder": ""}}\n')
check(split_empty.get("template_folder") == "" and split_empty.get("template_folder_declared") is True
      and split_empty.get("template_folder_resolved") is True, "显式空串仍是已知禁用")
check(absent.get("template_folder_declared") is False and absent.get("template_folder_resolved") is True,
      "没有声明 Split 时才由框架默认目录兜底")
split_dynamic = probe('runtime_path = "assets/images"\n'
                      'raise RuntimeError("the probe must not execute config.py")\n'
                      'config = {"windows": {"exe": ["game.exe"]}, "template_matching": '
                      '{"template_folder": runtime_path, "coco_feature_json": "data/coco.json"}}\n')
check(split_dynamic.get("ok") is True and split_dynamic.get("template_folder_declared") is True
      and split_dynamic.get("template_folder_resolved") is False and split_dynamic.get("template_folder") is None,
      "已声明的变量目录明确未知，不执行配置，也不误判为默认或禁用")
check(split_dynamic.get("exe") == ["game.exe"] and split_dynamic.get("coco_feature_json") == "data/coco.json",
      "未知 Split 目录保留有效窗口与 COCO 信息")
for config in (
    '{"template_matching": runtime_matching}',
    '{"template_matching": {**runtime_matching}}',
    '{"template_matching": {"template_folder": None, **runtime_matching}}',
    '{"template_matching": {runtime_key: "runtime/templates"}}',
    '{"template_matching": {"template_folder": "known"}, **runtime_config}',
    'make_config()',
):
    result = probe('config = ' + config + '\n')
    check(result.get("ok") is True and result.get("template_folder_resolved") is False,
          f"无法确定的字典内容不冒充省略字段：{config}")
for config, expected, declared in (
    ('{"template_matching": {}}', None, False),
    ('{"template_matching": {**runtime_matching, "template_folder": None}}', None, True),
    ('{"template_matching": {"template_folder": runtime_path, "template_folder": "runtime/templates"}}', "runtime/templates", True),
    ('{**runtime_config, "template_matching": {"template_folder": ""}}', "", True),
):
    result = probe('config = ' + config + '\n')
    check(result.get("template_folder_resolved") is True and result.get("template_folder_declared") is declared
          and result.get("template_folder") == expected, f"后续明确字段按 Python 字典顺序覆盖：{config}")

for expression in ('b"assets/templates"', 'b"\\xff"', '17', 'True', '["templates"]'):
    result = probe('config = {"windows": {"exe": ["game.exe"], "title": "game"}, '
                   '"template_matching": {"coco_feature_json": "assets/coco.json", "template_folder": ' + expression + '}}\n')
    check(result.get("ok") is True and result.get("template_folder") is None and result.get("template_folder_declared") is True
          and result.get("template_folder_resolved") is False,
          f"非字符串模板路径安全输出 null，且不误判成显式禁用：{expression}")
    check(result.get("exe") == ["game.exe"] and result.get("title") == "game" and result.get("coco_feature_json") == "assets/coco.json",
          f"非法模板目录类型不能破坏窗口与 COCO JSON 输出：{expression}")

# ── 3. windows 提取与正则标题识别 ────────────────────────────────────
print("\nwindows 提取与正则标题识别（回归）")

both = probe(
    'config = {\n'
    '    "windows": {"exe": ["a.exe", "b.exe"], "title": "^Game"},  # 注释\n'
    '    "template_matching": {"coco_feature_json": "assets/c.json"},\n'
    '}\n'
)
check(both.get("exe") == ["a.exe", "b.exe"], "exe 列表照旧提取")
check(both.get("title") == "^Game", "title 照旧提取")
check(both.get("title_is_regex") is False, "纯字符串 title 标记 title_is_regex=False（按字面量匹配）")
check("coco_feature_json" in both, "同一份 config 里两组键**一次调用**都取到（共用一个探针的理由）")

regex_title = probe(
    'import re\n'
    'config = {"windows": {"title": re.compile(r"^Endfield.*"), "top_hwnd_class": "LauncherWnd"}}\n'
)
check(regex_title.get("title") == "^Endfield.*", "re.compile 提取正则文本")
check(regex_title.get("title_is_regex") is True, "re.compile 标记 title_is_regex=True（避免降级为相等匹配）")
check(regex_title.get("title_regex_flags") == 0, "无外部 flags 的正则显式传 0")
for expression, flags in (
    ('re.compile("^game$", re.IGNORECASE | re.MULTILINE)', re.IGNORECASE | re.MULTILINE),
    ('re.compile("^game$", flags=re.I | re.M)', re.I | re.M),
    ('re.compile("^game$", 2)', re.I),
):
    result = probe('import re\nconfig = {"windows": {"title": ' + expression + '}}\n')
    check(result.get("title_regex_flags") == int(flags), f"静态正则 flags 保留：{expression}")
    check(re.compile(result["title"], result.get("title_regex_flags", 0)).search("GAME") is not None,
          "恢复后的正则仍忽略大小写")
for declarations, expected in (
    ('FLAGS = re.I\n', int(re.I)),
    ('BASE = re.I\nFLAGS: int = BASE | re.M\n', int(re.I | re.M)),
    ('FLAGS = 0\nFLAGS = re.I\n', int(re.I)),
    ('FLAGS = runtime_flags()\n', None),
    ('FLAGS = re.I\nif runtime_condition():\n    FLAGS = re.M\n', None),
    ('FLAGS = re.I\nFLAGS |= runtime_flags()\n', None),
    ('FLAGS = re.I\nfrom runtime import FLAGS\n', None),
    ('FLAGS = re.I\nfrom runtime import *\n', None),
):
    result = probe('import re\n' + declarations
                   + 'config = {"windows": {"exe": ["game.exe"], "title": re.compile("^game$", FLAGS)}}\n'
                   + 'raise AssertionError("project code must not execute during probe")\n')
    check(result.get("title") == "^game$" and result.get("title_is_regex") is True,
          "已知的正则标题不因未知 flags 被丢弃")
    check(result.get("title_resolved") is (expected is not None)
          and result.get("title_regex_flags") == expected,
          f"静态常量可解析，动态或条件赋值保持未解析：{declarations!r}")
unknown_flags = probe('config = {"windows": {"title": re.compile("^game$", runtime_flags)}}\n')
check(unknown_flags.get("title") == "^game$" and unknown_flags.get("title_resolved") is False,
      "动态 flags 保留标题约束未解析状态，不降级为无标题/无 flags 匹配")
for expression in ('runtime_title', 'runtime_title()', 're.compile(runtime_title, re.I)',
                   're.compile("^game$", **runtime_options)', 'custom.compile("^game$")', '42'):
    result = probe('config = {"windows": {"exe": ["game.exe"], "title": ' + expression + '}}\n')
    check(result.get("title_resolved") is False, f"动态或非法标题不能退化为纯 exe 匹配：{expression}")
for fields in ('', ', "title": None', ', "title": ""'):
    result = probe('config = {"windows": {"exe": ["game.exe"]' + fields + '}}\n')
    check(result.get("title_resolved") is True and result.get("exe") == ["game.exe"],
          f"未声明或明确禁用标题允许合法 exe-only：{fields!r}")
literal_marker = probe('config = {"windows": {"exe": ["game.exe"], "title": "<ref:Game>"}}\n')
check(literal_marker.get("title") == "<ref:Game>" and literal_marker.get("title_resolved") is True,
      "真实字面量标题不能被内部动态表达式标记清理逻辑丢弃")
check(regex_title.get("top_hwnd_class") == "LauncherWnd", "top_hwnd_class 正常提取")


launch = probe('raise RuntimeError("probe must not import config")\n'
               'config = {"windows": {"exe": "a.exe", "launch_arguments": "--native", "args": "--legacy"}}\n')
check(launch.get("launch_arguments") == "--native" and launch.get("args") == "--legacy",
      "探针保留正式启动参数与旧字段，不导入项目配置")
callback = probe('config = {"windows": {"exe": "a.exe", "launch_arguments": lambda: "--dynamic"}}\n')
check(callback.get("ok") is True and callback.get("exe") == "a.exe" and callback.get("launch_arguments") is None,
      "动态启动参数不在窗口探针中求值，也不影响窗口匹配字段")

whitelist = probe('config = {"windows": {"exe": ["a.exe"], "unknown_key": 1}}\n')
check(whitelist.get("unknown_key") is None, "windows 下不在白名单里的键仍然被丢掉（与改动前一致）")

nested = probe('if True:\n    config = {"windows": {"title": "nested"}}\n')
check(nested.get("title") == "nested", "字面量 True 分支中的无条件 config 仍可解析")

no_config = probe('config = {"windows": {}}\n', at="nothing/here.py")
check(no_config.get("ok") is False, "找不到 config.py 时 ok=false（插件据此走兜底，不报错）")

# ── 4. 找不到 config.py 与模块路径转换 ───────────────────────────────
print("\n找不到 config.py 与模块路径转换")

empty_dir = make_tmp_dir("ok-probe-empty")
check(mod._resolve_config_path(empty_dir) is None, "目录里没有 config.py 时返回 None（不抛异常）")
check(
    mod._config_path_to_module("/proj", "/proj/app/custom_cfg.py") == "app.custom_cfg",
    "自定义路径正确反推模块名 app.custom_cfg",
)
check(
    mod._config_path_to_module("/proj", "/proj/src/config.py") == "src.config",
    "标准路径正确反推模块名 src.config",
)
for location in ("src/config/__init__.py", "config/__init__.py"):
    package = probe('config = {"windows": {"title": "package"}}\n', at=location)
    check(package.get("ok") is True and package.get("title") == "package", f"包形式配置可探测：{location}")
    expected_module = location.replace("/__init__.py", "").replace("/", ".")
    package_project = Path(package["config_path"]).parents[len(location.split("/")) - 1]
    check(mod._config_path_to_module(str(package_project), package["config_path"]) == expected_module,
          f"包形式配置还原模块名：{expected_module}")

for main_text in ('from app.settings import config\n', 'import app.config\n'):
    project = Path(make_tmp_dir("ok-probe-package"))
    module_parts = ("app", "settings" if main_text.startswith("from") else "config")
    package_path = project.joinpath(*module_parts, "__init__.py")
    package_path.parent.mkdir(parents=True)
    package_path.write_text('config = {"windows": {"title": "selected"}}\n', encoding="utf-8")
    (project / "main.py").write_text(main_text, encoding="utf-8")
    (project / "config.py").write_text('config = {"windows": {"title": "fallback"}}\n', encoding="utf-8")
    check(mod._resolve_config_path(str(project)) == str(package_path), "main.py 指定的包配置优先于常规回退")

project = Path(make_tmp_dir("ok-probe-package-priority"))
(project / "src" / "config").mkdir(parents=True)
(project / "src" / "config" / "__init__.py").write_text('config = {}\n', encoding="utf-8")
(project / "config.py").write_text('config = {}\n', encoding="utf-8")
check(mod._resolve_config_path(str(project)) == str(project / "config.py"), ".py 配置的既有回退优先级保持不变")

# Compare the probe with Python's actual import result in a fresh process for
# each fixture. Only these generated fixtures are imported, never user code.
print("\n入口定位与真实 Python 导入一致")


def config_source(title):
    return f'config = {{"windows": {{"title": {title!r}}}}}\n'


def check_import_resolution(label, statement, files, module_expr, config_expr, entrypoint="main.py"):
    project = Path(make_tmp_dir("ok-probe-import"))
    for relative, content in files.items():
        destination = project / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(content, encoding="utf-8")
    (project / entrypoint).write_text(statement + "\n", encoding="utf-8")
    (project / "config.py").write_text(config_source("fallback"), encoding="utf-8")
    imported = subprocess.run(
        [sys.executable, "-c",
         "import json, sys\n" + statement + "\n"
         + f"selected_module = {module_expr}\nselected_config = {config_expr}\n"
         + 'print(json.dumps({"config_path": selected_module.__file__, '
         '"module": selected_module.__name__, "title": selected_config["windows"]["title"]}))'],
        cwd=project, capture_output=True, text=True, encoding="utf-8", check=True,
    )
    actual_import = json.loads(imported.stdout.splitlines()[-1])
    probed = subprocess.run(
        [sys.executable, str(SCRIPT), str(project)],
        capture_output=True, text=True, encoding="utf-8", check=True,
    )
    result = json.loads(probed.stdout.splitlines()[-1])
    check(result.get("ok") is True and result.get("title") == actual_import["title"],
          f"{label}：探针标题与真实导入一致")
    check(Path(result.get("config_path", "")).resolve() == Path(actual_import["config_path"]).resolve(),
          f"{label}：定位真实导入的源文件")
    check(mod._config_path_to_module(str(project), result.get("config_path")) == actual_import["module"],
          f"{label}：源文件还原真实模块名")


package_files = {
    "app/__init__.py": "",
    "app/config.py": config_source("same-name-module"),
    "app/config/__init__.py": config_source("exact-package"),
    "app/config/config.py": config_source("nested-module"),
    "app/config/config/__init__.py": config_source("nested-package"),
}
check_import_resolution(
    "直接 import 的命名包优先嵌套 config 包", "import app.config",
    {key: value for key, value in package_files.items() if key.endswith("__init__.py")},
    "app.config", "app.config.config",
)
check_import_resolution(
    "直接 import 选择命名包，不追加 config", "import app.config", package_files,
    "app.config", "app.config.config",
)
check_import_resolution(
    "run.py 的带别名 import 选择同一命名包", "import app.config as selected", package_files,
    "selected", "selected.config", entrypoint="run.py",
)
check_import_resolution(
    "from 父包导入 config 子包，包优先同名模块", "from app import config", package_files,
    "config", "config.config",
)
check_import_resolution(
    "from 配置包读取其字典，不进入更深的 config", "from app.config import config", package_files,
    'sys.modules["app.config"]', "config",
)
check_import_resolution(
    "父包自己导出的 config 字典优先子模块", "from app import config",
    {**package_files, "app/__init__.py": config_source("parent-export")},
    'sys.modules["app"]', "config",
)
check_import_resolution(
    "父包函数内的 config 字典不遮蔽子模块", "from app import config",
    {**package_files, "app/__init__.py": "def unused():\n    " + config_source("function-local")},
    "config", "config.config",
)

module_files = {key: value for key, value in package_files.items() if key != "app/config/__init__.py"}
check_import_resolution(
    "直接 import 的 .py 优先同名 namespace 目录", "import app.config", module_files,
    "app.config", "app.config.config", entrypoint="run_task.py",
)
check_import_resolution(
    "from 父包导入 config.py，不进入 namespace 目录", "from app import config", module_files,
    "config", "config.config",
)
check_import_resolution(
    "父模块 .py 优先同名 namespace 目录", "from app import config",
    {"app.py": config_source("parent-module"), "app/config.py": config_source("unreachable-child")},
    'sys.modules["app"]', "config",
)
check_import_resolution(
    "自定义 settings.py 优先同名 namespace 目录", "from app.settings import config",
    {"app/__init__.py": "", "app/settings.py": config_source("custom-module"),
     "app/settings/config.py": config_source("unreachable-child")},
    'sys.modules["app.settings"]', "config",
)
check_import_resolution(
    "namespace 父包仍可导入 config 子模块", "from app import config",
    {"app/config.py": config_source("namespace-child")}, "config", "config.config",
)

print("\n父包重导出与真实 Python 导入一致")
reexport_files = {
    "app/__init__.py": "from .settings import config\n",
    "app/settings.py": config_source("exported-settings"),
    "app/config.py": config_source("wrong-child"),
}
for label, files, entrypoint, module_expr in (
    ("相对重导出优先同名子模块", reexport_files, "main.py", 'sys.modules["app.settings"]'),
    ("绝对重导出优先同名子模块", {**reexport_files, "app/__init__.py":
        "from app.settings import config\n"}, "run.py", 'sys.modules["app.settings"]'),
    ("多级重导出定位最终字典来源", {**reexport_files, "app/__init__.py":
        "from .bridge import config\n", "app/bridge.py": "from .settings import config\n"},
        "run_task.py", 'sys.modules["app.settings"]'),
    ("重导出覆盖父包旧字典", {**reexport_files, "app/__init__.py":
        config_source("old-parent") + "from .settings import config\n"},
        "main.py", 'sys.modules["app.settings"]'),
    ("父包后续字典覆盖重导出", {**reexport_files, "app/__init__.py":
        "from .settings import config\n" + config_source("final-parent")},
        "main.py", 'sys.modules["app"]'),
    ("删除父包绑定后允许同名子模块", {**reexport_files, "app/__init__.py":
        config_source("deleted-parent") + "del config\n"}, "main.py", "config"),
):
    check_import_resolution(label, "from app import config", files, module_expr,
                            "config.config" if module_expr == "config" else "config", entrypoint)
check_import_resolution(
    "嵌套包的相对重导出保持层级", "from app.nested import config",
    {**reexport_files, "app/__init__.py": "", "app/nested/__init__.py":
     "from ..settings import config\n", "app/nested/config.py": config_source("wrong-nested")},
    'sys.modules["app.settings"]', "config",
)
check_import_resolution(
    "父包类内配置不覆盖真实子模块", "from app import config",
    {**reexport_files, "app/__init__.py": "class Local:\n    " + config_source("local")},
    "config", "config.config",
)


def check_resolution_error(label, files, entrypoint="main.py", statement="from app import config",
                           actual=None, import_failure=False):
    project = Path(make_tmp_dir("ok-probe-resolution-error"))
    for relative, content in files.items():
        destination = project / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(content, encoding="utf-8")
    (project / entrypoint).write_text(statement + "\n", encoding="utf-8")
    if actual is not None or import_failure:
        imported = subprocess.run([sys.executable, "-c", statement + "\n" + (actual or "")],
                                  cwd=project, capture_output=True, text=True, encoding="utf-8")
        if import_failure:
            check(imported.returncode != 0 and any(kind in imported.stderr for kind in
                  ("ImportError", "ModuleNotFoundError")), f"{label}：真实 Python 导入也拒绝该声明")
        else:
            check(imported.returncode == 0, f"{label}：真实 Python 绑定对照成立")
    try:
        mod._resolve_config_path(str(project))
    except ValueError as error:
        check(getattr(error, "error_code", None) == "CONFIG_RESOLUTION_FAILED",
              f"{label}：resolver 通过专门异常拒绝猜测")
    else:
        check(False, f"{label}：resolver 必须拒绝猜测")
    completed = subprocess.run([sys.executable, str(SCRIPT), str(project)],
                               capture_output=True, text=True, encoding="utf-8")
    lines = completed.stdout.strip().splitlines()
    result = json.loads(lines[-1]) if lines else {}
    check(completed.returncode == 1 and result.get("ok") is False
          and result.get("error_code") == "CONFIG_RESOLUTION_FAILED" and result.get("error"),
          f"{label}：CLI 返回明确失败，不能退回默认配置或手输")


for entrypoint in ("main.py", "run.py", "run_task.py"):
    for statement in ("from app.settings import config", "import app.config", "from app import config"):
        for fallback in (False, True):
            files = {"app/__init__.py": ""}
            if fallback:
                files["config.py"] = config_source("wrong-fallback")
            check_resolution_error(f"{entrypoint} 缺失显式导入 {statement}，fallback={fallback}",
                                   files, entrypoint, statement, import_failure=True)
for source in (
    "def make_config():\n    return {'windows': {'title': 'dynamic'}}\nconfig = make_config()\n",
    "condition = True\nif condition:\n    config = {'windows': {'title': 'dynamic'}}\n",
    "from .settings import config\nconfig = dict(config)\n",
    "def __getattr__(name):\n    return {'windows': {'title': 'dynamic'}}\n",
    "from .settings import *\n",
):
    check_resolution_error("未知父包绑定不得选择同名子模块", {**reexport_files,
        "app/__init__.py": source, "config.py": config_source("wrong-fallback")},
        actual="if not isinstance(config, dict): raise AssertionError('binding')")
check_resolution_error("重导出循环必须中止且不回落", {
    **{name: source for name, source in reexport_files.items() if name != "app/config.py"},
    "app/settings.py": "from app import config\n", "config.py": config_source("wrong-fallback")},
    import_failure=True)
check_resolution_error("循环中的同名子模块不能被当作确定的重导出", {**reexport_files,
    "app/settings.py": "from app import config\n"},
    actual='if config.config["windows"]["title"] != "wrong-child": raise AssertionError("binding")')
check_resolution_error("自身重导出不能覆盖父包已有字典", {**reexport_files,
    "app/__init__.py": config_source("parent") + "from . import config\n"},
    actual='if not (isinstance(config, dict) and config["windows"]["title"] == "parent"): raise AssertionError("binding")')
check_resolution_error("入口延迟导入仍是显式声明", {"app/__init__.py": ""},
    statement="def load():\n    from app.settings import config\n    return config")
missing = mod.probe_project_config(make_tmp_dir("ok-probe-no-declaration"))
check(missing.get("ok") is False and "error_code" not in missing,
      "完全未声明配置仍是普通未找到，保留手动目标路径")

print("\n最终模块绑定与作用域")
initial = config_source("Launcher")
for suffix, expected in (
    (config_source("Game"), "Game"),
    ('config: dict = {"windows": {"title": "Annotated"}}\n', "Annotated"),
    ('config: dict\n', "Launcher"),
    ('if False:\n    config = {"windows": {"title": "unused"}}\n', "Launcher"),
    ('def unused():\n    config = {"windows": {"title": "local"}}\n', "Launcher"),
    ('class Local:\n    config = {"windows": {"title": "local"}}\n', "Launcher"),
    ('config = None\n' + config_source("Recovered"), "Recovered"),
):
    namespace = {}
    exec(initial + suffix, namespace)
    result = probe(initial + suffix)
    check(result.get("title_resolved") is True
          and result.get("title") == namespace["config"]["windows"]["title"] == expected,
          f"最终绑定与真实 Python 一致：{suffix!r}")
for suffix in (
    'def runtime_title():\n    return "Game"\nconfig = {"windows": {"title": runtime_title()}}\n',
    'config = dict(windows={"title": "Game"})\n',
    'condition = True\nif condition:\n    config = {"windows": {"title": "Game"}}\n',
    'config["windows"]["title"] = "Game"\n',
    'config.update(windows={"title": "Game"})\n',
    'config |= {"windows": {"title": "Game"}}\n',
    'match {"item": {"windows": {"title": "Game"}}}:\n    case {"item": config}:\n        pass\n',
):
    namespace = {}
    exec(initial + suffix, namespace)
    check(namespace["config"]["windows"]["title"] == "Game", "真实 Python 已不再使用旧 Launcher 标题")
    result = probe(initial + suffix)
    check(result.get("title_resolved") is False,
          f"后续未知绑定/写入不返回旧标题：{suffix!r}")
for source in ('def unused():\n    ' + initial, 'class Local:\n    ' + initial,
               initial + 'del config\n'):
    result = probe(source)
    check(result.get("title_resolved") is False and result.get("template_folder_resolved") is False,
          "没有最终模块字典时窗口与模板都保持未解析")
latest_regex = probe('import re\nFLAGS = 0\nconfig = {"windows": {"title": re.compile("old", FLAGS)}}\n'
                     'FLAGS = re.I\nconfig: dict = {"windows": {"title": re.compile("^game$", FLAGS)}}\n'
                     'FLAGS = 0\n')
check(latest_regex.get("title") == "^game$" and latest_regex.get("title_regex_flags") == int(re.I),
      "最终字典使用创建时的 flags，不取旧字典或之后的重新绑定")

print("\n正则参数绑定与真实 re.compile 对照")
for expression in ('re.compile(pattern="^game$", flags=re.I)',
                   're.compile(flags=re.I, pattern="^game$")',
                   're.compile(pattern="^game$")', 're.compile("^game$", flags=re.I)'):
    actual = eval(expression, {"re": re})
    result = probe('import re\nconfig = {"windows": {"title": ' + expression + '}}\n')
    check(result.get("title_is_regex") is True, f"关键字参数形式仍被标记为正则标题：{expression}")
    restored = re.compile(result.get("title") or "", result.get("title_regex_flags", 0))
    check(result.get("title_resolved") is True and restored.pattern == actual.pattern
          and restored.flags == actual.flags and bool(restored.search("GAME")) == bool(actual.search("GAME")),
          f"合法参数完整保留真实正则行为：{expression}")
for expression in ('re.compile("^game$", pattern="other")',
                   're.compile("^game$", re.I, flags=re.M)',
                   're.compile(pattern="^game$", pattern="other")',
                   're.compile("^game$", re.I, re.M)', 're.compile(flags=re.I)'):
    try:
        eval(expression, {"re": re})
    except (TypeError, SyntaxError):
        pass
    else:
        check(False, f"重复或缺失参数必须被 Python 拒绝：{expression}")
    result = probe('import re\nconfig = {"windows": {"title": ' + expression + '}}\n')
    check(result.get("title_resolved") is False, f"非法参数不能被探针标记已解析：{expression}")
for expression in ('re.compile(pattern="^game$", **{"flags": re.I})',
                   're.compile(*["^game$"], flags=re.I)'):
    check(eval(expression, {"re": re}).search("GAME") is not None, "展开参数的运行时对照合法")
    result = probe('import re\nconfig = {"windows": {"title": ' + expression + '}}\n')
    check(result.get("title_resolved") is False, "探针仍拒绝不支持的参数展开，不猜测 flags")

print("\nmatch 捕获会覆盖旧常量，局部捕获不会")
for subject, pattern, expected in (
    ('{"flags": re.I}', '{"flags": FLAGS}', re.I),
    ('re.I', 'FLAGS', re.I),
    ('[re.I]', '[*FLAGS]', [re.I]),
    ('{"flags": re.I}', '{**FLAGS}', {"flags": re.I}),
    ('[re.I]', '[FLAGS]', re.I),
    ('{"flags": re.I}', '{"flags": FLAGS} | {"other": FLAGS}', re.I),
):
    declarations = f'import re\nFLAGS = 0\nmatch {subject}:\n    case {pattern}:\n        pass\n'
    namespace = {}
    exec(declarations, namespace)
    check(namespace["FLAGS"] == expected, f"真实 Python 捕获名发生绑定：{pattern}")
    tail = 'config = {"windows": {"title": re.compile("^game$", FLAGS)}}\n'
    result = probe(declarations + tail)
    check(result.get("title_resolved") is False and "title_regex_flags" not in result,
          f"捕获清除旧 FLAGS，不误报 0：{pattern}")
    recovered = probe(declarations + 'FLAGS = re.I\n' + tail)
    check(recovered.get("title_resolved") is True and recovered.get("title_regex_flags") == int(re.I),
          f"捕获后的无条件赋值可恢复：{pattern}")
for local_scope in ('def unused():\n    match {"flags": re.I}:\n        case {"flags": FLAGS}:\n            pass\n',
                    'class Local:\n    FLAGS = re.I\n',
                    'local = [FLAGS for FLAGS in [re.I]]\n'):
    result = probe('import re\nFLAGS = 0\n' + local_scope
                   + 'config = {"windows": {"title": re.compile("^game$", FLAGS)}}\n')
    check(result.get("title_resolved") is True and result.get("title_regex_flags") == 0,
          "函数/类/推导式的局部绑定不污染模块常量")

print("\n" + ("失败 %d 项" % len(failures) if failures else "全部通过"))
sys.exit(1 if failures else 0)
