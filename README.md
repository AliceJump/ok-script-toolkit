<div align="center">

[![简体中文](https://img.shields.io/badge/Language-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87%20%E2%9C%93-2EA043?style=for-the-badge)](README.md) [![English](https://img.shields.io/badge/Language-English-6E7681?style=for-the-badge)](README.en.md)

<img src="icon.png" alt="ok-script Toolkit" width="128" height="128">

# ok-script Toolkit

**把 ok-script 的语言、OCR、模板、技能和任务数据，直接搬进 VS Code 的开发流程。**

语言键补全 · OCR 修正提示 · 运行 / 参数 / 资源（收件箱→草稿→已发布）· 角色技能管理

[![VS Code Marketplace](https://img.shields.io/badge/VS%20Code%20Marketplace-ok--script%20Toolkit-007ACC?logo=visualstudiocode&logoColor=white)](https://marketplace.visualstudio.com/items?itemName=AliceJump.ok-script-toolkit)
[![JetBrains Marketplace](https://img.shields.io/badge/JetBrains%20Marketplace-ok--script%20Toolkit-000000?logo=jetbrains&logoColor=white)](https://plugins.jetbrains.com/plugin/34091-ok-script-toolkit)
[![Version](https://img.shields.io/badge/version-1.28.0-blue)](package.json)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.85.0-007ACC)](package.json)
[![Ask DeepWiki](https://img.shields.io/badge/Ask%20DeepWiki-000000)](https://deepwiki.com/AliceJump/ok-script-toolkit)

[安装](#安装) · [功能](#功能) · [数据来源](#数据来源) · [配置](#配置) · [命令](#命令) · [常见问题](#更新后不生效)

</div>

---

VS Code 扩展，为 ok-script 项目的 Python 开发提供语言键、OCR 修正、模板和技能效果的数据提示，同时内置**运行**（原生任务树）、**参数**检查器、**资源**工作台（收件箱 / 草稿 / 已发布）和角色技能管理，让 ok-script 的语言、OCR、模板、技能和任务数据直接进入开发流程。

> [!TIP]
> 下面每个功能章节开头的演示图都是可点的——如果动图没加载出来，直接点开链接看。

<p align="center">
  <a href="screenshots/hero.gif"><img src="screenshots/hero.gif" alt="ok-script Toolkit 整体演示" width="900"></a>
</p>

## 安装

| 方式 | 操作 |
|---|---|
| **VS Code 内** | `Ctrl+Shift+X` 打开扩展视图，搜索 `ok-script Toolkit`，点 **Install** |
| **网页** | 打开 [VS Code Marketplace 页面](https://marketplace.visualstudio.com/items?itemName=AliceJump.ok-script-toolkit)，点 **Install** |
| **命令行** | `code --install-extension AliceJump.ok-script-toolkit` |

需要 VS Code **1.85.0** 或更高版本。安装后若提示不生效，见 [更新后不生效](#更新后不生效)。

PyCharm / IntelliJ IDEA 用户请装 JetBrains 版：[ok-script Toolkit for JetBrains](https://github.com/AliceJump/ok-script-toolkit-jetbrains)（[Marketplace 页面](https://plugins.jetbrains.com/plugin/34091-ok-script-toolkit)）。

## 功能

当前两端实现及保留差异见 [功能与文档对齐表](docs/feature-parity.md)。

| 模块 | 一句话说明 |
|---|---|
| [代码开发辅助](#代码开发辅助) | 在编辑器内补全和解释 `self.lang`、OCR 正则与技能效果 ID |
| [模板管理](#模板管理) | 网格浏览模板，单击插入 `fL.<名称>`，支持缩略图预览 |
| [资源](#资源收件箱草稿已发布) | 单一「资源」视图：收件箱（原临时截图）+ 草稿 / 已发布 |
| [运行](#运行任务树) | 原生 TreeView：游戏 / 执行器 / 触发与一次性任务；参数在「参数」视图 |
| [角色技能管理](#角色技能管理) | 角色 / 技能 / 效果 / 强化组的可视化管理与诊断 |
| [多语言支持](#多语言支持) | 界面支持 6 种语言，数据提示跟随目标项目 |

### 代码开发辅助

在编辑 Python 代码时，扩展自动识别 ok-script 特有的 API 上下文，提供精准的数据提示和补全：

<p align="center">
  <a href="screenshots/code-hints.gif"><img src="screenshots/code-hints.gif" alt="self.lang 语言键补全与多语言 hover" width="900"></a>
</p>

- **`self.lang` 语言键**
  输入 `self.lang.` 补全语言模块和语言键，补全详情和行内幽灵注释显示当前语言的值（`string` 类型用 `「值」`、`pattern` 类型用 `~值~` 标记），悬停可查看 `zh_CN`、`zh_TW`、`en_US`、`ja_JP`、`ko_KR`、`es_ES` 全部语言的值。

- **OCR 修正**
  在 `ocr`、`wait_ocr`、`wait_click_ocr`、`find_boxes` 等函数的 `match` 参数处，悬停可查看正则 pattern 在 `ocr.po` 中的全部语言修正映射，行内显示修正后的值（如 `→ 体力[0-9]+`），引号内输入可补全 `ocr.po` 中的 key。

- **技能效果 ID**
  悬停 `EffectType.XXX` 或 `"effect_id": "XXX"` 显示效果 ID、分类和中文描述，行内幽灵注释显示中文说明（如 `「敌人被施加寒冷元素」`），在 `effect_id: "` 的引号内输入可补全全部效果 ID，按分类展示。数据从 `src/data/effects.py` 自动解析，无需手动维护。

### 模板管理

<p align="center">
  <a href="screenshots/template-panel.gif"><img src="screenshots/template-panel.gif" alt="资源预览：搜索、缩略图预览与快速插入" width="900"></a>
</p>

- **资源预览**：通过侧边栏图标或 `Ctrl+Alt+T` 快捷键（需聚焦 Python 编辑器时生效）打开，网格展示已发布的模板 / 框 / 点资源缩略图，支持按名称实时搜索和过滤。没有资源时会列出实际检查过的 COCO 与拆分模板来源，并提供「打开标注管理」按钮。
- **快速插入**：缩略图卡片的手势在资源预览、标注管理、临时截图三处一致——**单击 = 选中**，**双击 / Enter = 主操作**（资源预览里是把 `fL.<模板名>` 插入编辑器光标处），`Ctrl+C` 复制引用；卡片右下角的「插入 / 复制 / 查看原图」按钮立即执行。卡片可用 Tab 进入、方向键 / Home / End 移动。
- **模板代码提示**：输入 `fL.` 或 `FeatureList.` 补全模板名称并显示尺寸，悬停显示缩略图预览、尺寸和来源信息。
- 也可通过命令 **ok-script 工具箱: 在编辑器中打开资源预览** 在编辑器区打开更大的网格视图。
- 支持侧边栏（「资源预览」和「标注管理」两个视图）和编辑器大窗口两种浏览方式。
- **拆分模板导出**：发布 Template 时可选「拆分模板（推荐）」或原有 COCO 合图。拆分输出到 `assets/templates` 或 `ok_tasks/assets/templates`，每个模板一张 PNG，文件名保存原图尺寸与坐标，与 ok-script 的 Split 格式一致。原图和源 COCO 保留供继续标注、反查及编辑。详见 [模板导出与原图定位](docs/template-export.md)。
- **标注管理**：双击 / Enter / `E` 打开标注编辑器，`Delete` 删除（会先确认）；删除按钮单独放在卡片右上角，与查看 / 交换分开。也可以用命令 **打开标注编辑器…** 从图片列表里直接选图。
- **交换标注**：在标注管理里，缩略图卡片右下角的「交换标注」按钮（codicon `arrow-swap`）可以把这张图与同一列表内另一张图的标注**整套互换** —— 修"标错了图 / 图片顺序反了"用。选择目标时按缩略图挑（模板名多是数字序号，光看名字选不出来）。两张图尺寸不同时，框坐标会**按比例缩放**，并在确认框里写明缩放前后的尺寸。交换是整体写盘，落盘前一定会先确认；完成后的通知里有「撤销」按钮，只要两张图在此之后没被改过，就能一键恢复原来的标注。

```python
self.wait_click_feature(feature=fL.give_gift, time_out=10)
```

悬停 `fL.give_gift` 可查看对应模板裁剪图；输入 `fL.` 可从模板名称列表中选择。

### 框资源

框资源管理复用标注原图与 COCO 编辑器，支持编辑框、从模板生成包围框，并显式发布归一化位置表。框画廊提供裁剪预览、来源定位及 `self.pos` 引用的插入、复制、补全和 Hover。工作文件与运行时文件分开，游戏中的加载由业务项目负责。详见 [框资源设计](docs/box-resources.md)。

### 资源（收件箱 → 草稿 → 已发布）

<p align="center">
  <a href="screenshots/temp-shots.gif"><img src="screenshots/temp-shots.gif" alt="临时截图：轮播与框选复制归一化坐标" width="900"></a>
</p>

活动栏只保留一个 **ok-script** 容器。其中的 **资源** 视图上部是**收件箱**（原「临时截图」，最多 10 张，超出淘汰最早一张），下部是**草稿 / 已发布**切换：

- `Ctrl+Alt+S`（macOS `Cmd+Alt+S`）把截图送入收件箱；Windows 全局快捷键也使用同一收件箱。双击收件箱图片进入标注。
- Template 草稿按标注名称显示，未标注图片仍可打开继续标注；Rect / Point 显示当前位置草稿。已发布 Template 保留 Split / COCO 的原图反查，`E` 打开准确的标注来源。
- 名称状态只提示新增或已有的运行时名称，不代表图像内容已同步；修改草稿后仍需发布。点击「管理图片…」打开完整的导入、交换、删除与发布界面。
- 点击收件箱的「打开截图工作台…」在编辑器区使用完整临时截图功能：

| 能力 | 说明 |
|---|---|
| 入列 | `Ctrl+V` 粘贴剪贴板图片、点「截屏」截取游戏窗口，或直接把图片文件拖进来 |
| 0.1s 轮播 | 按 100ms 间隔循环播放全部截图，方便观察有移动界限的按钮等目标 |
| 框选复制 | 在「框选坐标」模式下框选，把 `x,y,tox,toy` 归一化坐标复制到剪贴板 |
| 导入标注 | 缩略图卡片右下角的「添加到标注管理」按钮（codicon `arrow-right`）把该张导入「标注管理」（即复制进 `ok_templates` 并登记 COCO）；删除按钮在右上角 |

细节说明：

- 轮播与框选相互独立——框选期间轮播不停，选框松手后保留在原位，便于反复比对微调。
- 归一化坐标按图片宽高归一化到 0..1，保留 4 位小数，同样支持滚轮缩放、中键/空白拖拽平移。
- 框选完成后**框会保留并可继续调整**（带 8 向手柄、可整体拖动，交互与模板标注框一致）：**创建时与每次调整结束都会重新复制一次当前框的坐标**；框本身不写入标注数据、不落盘。点击图片的非交互部分（框体与手柄之外）即清除。
- 注：VS Code 的跨 Webview 拖拽不可用（各 webview 是不同 origin 的 iframe，`dataTransfer` 被屏蔽），所以「添加到标注管理」按钮是导入的可靠入口。
- **在资源中定位 / 查找引用**：Python 里悬停 `fL.xxx` 时，预览下方有「在资源中定位」「查找引用」两个链接（只放行这两条本插件命令）。「查找模板引用…」也可从编辑器右键或命令面板运行：在当前配置项目的 Python 文件里查找 `fL.xxx`、`self.pos.xxx` 和完整字符串键 `"xxx"`，优先使用编辑器中尚未保存的内容，列在 QuickPick 里并回车跳转。查找跳过注释、文档字符串和字符串中的代码示例；这些是文本候选引用，不是 Python 语义分析结果。
- **资源管理器右键「用标注编辑器打开」**：只在 `.png/.jpg/.jpeg/.bmp` 上出现。图片需已在标注管理里登记，否则会提示先导入。
- **发布预览**：选完发布选项、写入输出前，会弹出只读列表。Split 显示选定目标的 `templates/`，Packed 显示该目标的 COCO 与 `images/`，并列出实际的枚举和位置输出路径；模板新增、覆盖和移除只与该目标、该格式的现有名字比较，不混入其他包的资源。预览期间项目、目标或模板名字变化时重新检查，目标重新配置后必须再次预览。在「发布」上回车才继续，Esc 不写输出文件。
- **标注编辑器**同样支持该模式：工具栏「坐标 (C)」或按 `C` 键后框选，直接复制同样的 `x,y,tox,toy` 归一化坐标，不会创建标注框、不改动 COCO。得到的框同样带手柄可继续微调，每次调整结束重新复制；点击图片非交互部分清除。快捷键可用 `okScriptToolkit.annotationKeybindings` 的 `copyCoords` 覆盖。

### 运行（任务树）

<p align="center">
  <a href="screenshots/task-launcher.gif"><img src="screenshots/task-launcher.gif" alt="控制台：参数表单与运行日志" width="900"></a>
</p>

- 从目标项目的 `src/config.py` / `config.py` 自动解析所有一次性任务和触发任务，生成完整的参数配置表单。
- 开发模式保留框架注册的全部任务，包括项目 UI 中隐藏或未声明支持当前语言的任务；运行前将 `displayLocale` 选定的语言注入执行器。
- 支持布尔、数字、文本、多行文本、下拉、多选、列表、项目级联下拉和结构化条件序列等多种参数类型。
- 任务名、说明、参数名和选项标签自动读取目标项目 i18n 翻译显示；支持递归可折叠的子任务配置树。
- **单一常驻执行器**：整个项目只维持一个进程——连接一次游戏后，由 ok-script 框架原生的 `TaskExecutor` 循环轮询全部已启用的触发任务，实现多触发任务串连轮询（旧版逐个启动会让框架把触发任务列表收窄成单个）。
- **执行器显式启动**：勾选触发任务只是「记录我要跑哪些」，**不会**自动拉起执行器；点工具栏的「启动执行器」按钮才开始运行，运行中勾选依然即时生效。执行器未运行时，已勾选的任务显示「已启用」而非「已入列」，避免误以为正在轮询。
- **触发任务勾选启用**：卡片上的「启用」勾选框即入列 / 出列，勾选状态按项目持久化，重开面板或重启 IDE 后仍是勾选状态，下次启动执行器时按此集合入列。
- **一次性任务入队**：点「启动」把任务送进同一个执行器的队列，执行一次后自动出队，不会另起进程争抢游戏窗口。
- 每个项目、每个任务独立保存参数覆盖，参数修改后自动保存并即时推送给运行中的执行器；覆盖只作用于执行器进程的内存，不写回目标项目配置文件。
- **不污染目标项目配置**：执行器运行时，ok 框架对 `configs/` 与截图的读写全部改道到工作区的沙箱目录 `.vscode/ok-script-toolkit/`，**目标项目的配置文件与截图全程保持原样**（`devices.json` 做桥接拷贝以复用游戏连接）。调试时可以放心地改参数试跑，不会弄脏项目。
- 执行器可随时暂停/恢复（全局挂起轮询与任务），也可以「停止当前任务」而不关闭执行器；运行日志输出到专属输出频道。
- **全局配置接管**：目标项目的全局配置组（ok 框架 GlobalConfig 的可见分组）由探针一并解析，在控制台「配置」分段以参数快照呈现——修改即保存、可一键恢复默认；改动经 `gparams` 即时推送给运行中的执行器，执行器启动时以 `OK_TOOLKIT_GCONFIG` 注入全量快照。同样只写沙箱、不碰目标项目配置。
- **运行视图**：原生 TreeView，展示游戏连接、执行器、触发任务（勾选=启用）、一次性任务（按组）、全局配置与账号；行内可运行 / 打开参数 / 停止。
- **参数视图**：跟随「运行」里的选中项，编辑沙箱覆盖（自动保存并在执行器运行时推送）。
- **完整控制台**：同一活动栏中保留默认折叠的「控制台」，继续提供任务、游戏、配置、账号分段，以及账号覆盖与浮层调试入口。
- **状态栏与命令**：状态栏左侧显示执行器状态，点击打开「运行」；标题栏和命令面板提供启动 / 暂停 / 停止 / 日志 / 连接游戏等，按状态显隐。运行中 + 排队数显示为视图徽标。
- **角色技能管理入口**在「配置」分段；未检测到角色数据（`characterMasterFile` / `characterSkillsDirectory` 都不存在）时隐藏，命令面板里的同名命令也一并隐藏。

### 角色技能管理

<p align="center">
  <a href="screenshots/character-manager.gif"><img src="screenshots/character-manager.gif" alt="角色技能管理：筛选、编辑与数据诊断" width="900"></a>
</p>

执行命令 **ok-script 工具箱: 打开角色技能管理面板**，在编辑器区打开角色数据库总览：

- **筛选与查看**：按星级、元素、职业、技能类型、强化组和诊断状态筛选角色，查看角色基础信息、多语言名称、技能说明、倍率、失衡、冷却和技力等数据。
- **技能与强化组管理**：添加、修改、删除自定义技能；为任意技能配置强化组的基础效果、触发条件和产出效果，均从效果定义中按类别多选。
- **效果索引**：按效果分类汇总，并反向列出每个效果被哪些角色、技能和强化组引用；支持添加新的效果类别和效果定义。
- **名称本地化矩阵**：横向比较全部 locale 的角色名称，突出显示缺失翻译。
- **数据诊断**：检查角色主表与技能文件覆盖、重复技能 ID、未知效果 ID、强化声明不一致和缺失语言等问题，诊断结果可一键跳转到对应文件。
- 写入前自动生成备份，通过临时文件校验后原子替换源文件；源文件保存后面板自动刷新。

### 多语言支持

- 扩展界面（通知、输出频道、hover、资源预览、标注管理、控制台和角色技能管理面板）支持简体中文、繁体中文、英文、日文、韩文和西班牙文，默认跟随 VS Code 显示语言。
- 侧边栏只有一个 **ok-script** 活动栏容器，内含 **运行**（TreeView）、**参数**（检查器）、**资源**（收件箱 + 草稿/已发布）及默认折叠的完整 **控制台**。界面图标统一使用 VS Code codicons。
- 代码提示中的语言数据始终使用目标项目自身的 locale 和原始协议值，不受插件界面语言影响。

> [!NOTE]
> 语言与模板提示只针对 `python` 文件生效；效果 ID 提示（hover、补全、幽灵注释）额外覆盖 `json` 和 `jsonc` 文件。扩展不修改源代码，也不生成存根文件。

## 数据来源

默认从当前工作区读取：

| 路径 | 用途 |
|---|---|
| `assets/lang/*.json` | 语言数据，节点格式为 `{ "string": "..." }` 或 `{ "pattern": "..." }` |
| `i18n/<locale>/LC_MESSAGES/*.po` | gettext PO 数据（`okScriptToolkit.enablePoData` 控制，默认开启） |
| `assets/coco_annotations.json` | 模板名称、原图和 `bbox` |
| `assets/images/*.png` | 模板预览使用的原图 |
| `assets/templates/*.png` | 拆分运行时模板；支持 `config.py` 中的 `template_matching.template_folder` 覆盖路径 |
| `ok_tasks/assets/coco_annotations.json` | 可选，存在时一并读取 |
| `ok_tasks/assets/images/*.png` | 可选，存在时一并读取 |
| `ok_tasks/assets/templates/*.png` | 自定义脚本的拆分模板；同来源的拆分图优先于 COCO |
| `src/data/effects.py` | 技能效果 ID 数据源（`EffectType` 枚举 + `EFFECT_DESCRIPTIONS` 中文描述） |
| `assets/lang/effect_names.json` | 角色技能管理面板中的效果本地化名称；缺失时回退到效果描述和原始 ID |

关于 PO 数据：仅加载 `okScriptToolkit.poDomains` 白名单内的 domain（默认 `ocr`，排除 `ok.po` 等 UI 通用文案），自动跳过 `#, fuzzy` 未确认译文。`msgid`（如 `借 款 金 额`、`体力.*`）作为 key，`msgstr` 作为对应语言的 `string` 值；含空格的 `msgid` 会自动生成去空格副本（`借款金额`）。该数据用于 OCR 函数 `match` 参数的提示，不作为 `self.lang` 模块。

保存 JSON（包括效果名称）、COCO 标注、PNG 或 `effects.py` 后，扩展会自动刷新，无需重启项目。

## 构建、安装与发布

项目结构、JetBrains 版本、本地安装和 CI/CD 发布流程详见 [DEVELOPMENT.md](DEVELOPMENT.md)。

## 配置

设置界面按用途分为 5 个分类：**ok-script：代码提示**、**资源与标注**、**截图**、**控制台与任务**、**角色数据**。

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `okScriptToolkit.langDirectory` | `assets/lang` | lang JSON 目录（相对工作区根） |
| `okScriptToolkit.poDirectory` | `i18n` | gettext PO 目录（相对工作区根），按 `<locale>/LC_MESSAGES/*.po` 扫描 |
| `okScriptToolkit.enablePoData` | `true` | 是否启用 gettext PO 数据源，与 lang JSON 合并 |
| `okScriptToolkit.poDomains` | `["ocr"]` | 要加载的 PO domain 白名单（默认只加载 ocr，排除 ok 等 UI 文案） |
| `okScriptToolkit.displayLocale` | `auto` | 幽灵注释、任务名称和任务执行器使用的语言；`auto` 跟随 VS Code UI 语言 |
| `okScriptToolkit.enableInlayHints` | `true` | 是否启用幽灵注释 |
| `okScriptToolkit.featureAliases` | `["fL", "FeatureList", "Labels"]` | 模板别名列表；别名会用于模板补全和 hover 识别 |
| `okScriptToolkit.labelEnumPath` | 空 | 生成 `LabelEnum.py` 的路径（相对目标项目根，带不带 `.py` 都可以）；留空则跟随项目约定和 `config.py`。对应项目文件的 `labelEnum.path` |
| `okScriptToolkit.labelEnumName` | 空 | 生成枚举的类名；留空则由文件名推导。对应项目文件的 `labelEnum.name`。⚠️ 项目代码按这个名字 import，改名会让那些 import 失效 —— 覆盖已有文件前会先请你确认 |
| `okScriptToolkit.positionJsonPath` | `src/scene/positions.json` | Position JSON 发布的项目相对路径；对应项目文件的 `position.jsonPath` |
| `okScriptToolkit.positionPythonDirectory` | `src/scene` | 生成 `ScreenRatio.py` 和 `PositionMap.py` 的项目相对目录；对应项目文件的 `position.pythonDirectory` |
| `okScriptToolkit.effectsFile` | `src/data/effects.py` | 技能效果 ID 定义文件（`EffectType` 枚举与 `EFFECT_DESCRIPTIONS`），相对工作区根目录 |
| `okScriptToolkit.okScriptProjectPath` | 空 | 控制台运行任务使用的 ok-script 项目根目录；为空时尝试使用当前工作区 |
| `okScriptToolkit.okScriptPython` | 空 | 控制台运行任务使用的 Python；为空时优先使用目标项目 `.venv/Scripts/python.exe` |
| `okScriptToolkit.captureMethod` | `auto` | 游戏窗口截图方式：`auto` / `wgc` / `bitblt` / `foreground` |
| `okScriptToolkit.characterProjectPath` | 空 | 角色技能管理面板的数据项目；为空时使用 `okScriptProjectPath` 或当前工作区 |
| `okScriptToolkit.characterMasterFile` | `assets/data/characters.json` | 角色主表 JSON |
| `okScriptToolkit.characterSkillsDirectory` | `assets/data/character_skills` | 角色技能 JSON 目录 |
| `okScriptToolkit.characterLocaleFile` | `assets/lang/characters.json` | 角色名称多语言 JSON |
| `okScriptToolkit.characterAvatarTemplateRegex` | `^battle[_-]?icon[_-]?` | 角色头像模板名正则；有捕获组时使用第一组，否则使用匹配前缀后的剩余名称，与角色主表英文 slug 匹配；默认兼容 `battleicon`、`battle_icon` 和 `battle-icon` 前缀 |
| `okScriptToolkit.okTemplatesDirectory` | `ok_templates` | ok_templates 文件夹名（相对工作区根），供标注管理使用 |
| `okScriptToolkit.copyCoordsSpace` | `true` | 复制框选归一化坐标时在逗号后加空格（`x, y, tox, toy`）；仅全局（application）作用域 |
| `okScriptToolkit.annotationKeybindings` | 见默认值 | 统一标注编辑器的键盘快捷键；值为按键名，支持 `ctrl+z` 等修饰符前缀 |

### 项目约定文件 `ok-script-toolkit.json`

把**随项目走**的约定写在被调试项目的**根目录**：枚举文件路径与类名、模板目录、Position 发布路径、
执行器启动钩子、i18n（语言 / PO 目录与开关）、角色数据位置、效果定义文件等。
提交进仓库后，团队成员、以及另一个 IDE（JetBrains 插件读同一份）
都能直接用，不必各自在 IDE 设置里重配一遍。

取值优先级（高 → 低）：
**个人偏好（IDE 设置）> 项目约定文件 > 项目 `config.py` 已声明的事实 > 内置默认**。

- 文件**缺席时行为与不引入它时完全一致**（纯增量）
- 插件**只读**本文件，**绝不写入**
- 编辑器里对它提供悬浮说明与补全（来自 [`schemas/ok-script-toolkit.schema.json`](schemas/ok-script-toolkit.schema.json)）

已经接入取值链的设置项 ↔ 文件里的字段：

| IDE 设置 | 项目文件字段 |
|---|---|
| `okTemplatesDirectory` | `templates.directory` |
| `featureAliases` | `labelEnum.aliases` |
| `labelEnumPath` / `labelEnumName` | `labelEnum.path` / `labelEnum.name`（**同名**：两边语义相同，分名反而要用户多记一个词） |
| `positionJsonPath` / `positionPythonDirectory` | `position.jsonPath` / `position.pythonDirectory` |
| `langDirectory` / `poDirectory` / `poDomains` | `i18n.langDirectory` / `i18n.poDirectory` / `i18n.poDomains` |
| `enablePoData` | `i18n.enabled`（**名字不同是刻意的**：前者是"我这台机器要不要读它"，后者是"这个项目的 i18n 长什么样"） |
| `characterProjectPath` / `characterMasterFile` / `characterSkillsDirectory` / `characterLocaleFile` / `characterAvatarTemplateRegex` | `characters.projectPath` / `characters.masterFile` / `characters.skillsDirectory` / `characters.localeFile` / `characters.avatarTemplateRegex` |
| `effectsFile` | `effects.file` |

> `templates.cocoAnnotations` 没有对应的 IDE 设置（所以没有"个人偏好"层）：它声明的是
> **运行时模板库**（ok 框架加载的那份 COCO）的路径，取值链为
> `templates.cocoAnnotations` → 项目 `config.py` 的 `template_matching.coco_feature_json`
> → 依次探测 `assets/coco_annotations.json`、`ok_tasks/assets/coco_annotations.json`（即旧行为）。
> 实测 6 个 ok 系项目全都在 `config.py` 里声明了它，其中一个的文件名是 `coco_detection.json`
> —— 没有这条链时插件在那类项目上找不到模板库。
>
> ⚠️ 素材面板自己的 `<模板目录>/coco_annotations.json` 是**另一个文件**，路径由
> `templates.directory` 决定，不受 `cocoAnnotations` 影响。

> ⚠️ **个人偏好排最高**有个副作用：一旦你手动改过某一项，项目声明的那一项就对你
> **永久失效**，界面上毫无提示。命令 **`okScriptToolkit.showConventionSources`**
> （「项目约定 vs 我的设置」）会把每一项的生效值来自哪一层列出来，并支持一键恢复为项目约定。

完整字段清单与设计说明见 [`docs/project-config.md`](docs/project-config.md)，
可直接复制的示例见 [`docs/ok-script-toolkit.example.json`](docs/ok-script-toolkit.example.json)。
**「运行时到底读了哪些配置、每一项是干什么的、按什么规则取值」见
[`docs/config-reads.md`](docs/config-reads.md)**（六型分类的全景 + 逐项用途 + 不变量清单 + 排查步骤）。

### 配置示例

在工作区的 `.vscode/settings.json` 中：

```json
{
	"okScriptToolkit.langDirectory": "assets/lang",
	"okScriptToolkit.poDirectory": "i18n",
	"okScriptToolkit.poDomains": ["ocr"],
	"okScriptToolkit.displayLocale": "zh_CN",
	"okScriptToolkit.enableInlayHints": true,
	"okScriptToolkit.featureAliases": ["fL", "FeatureList"]
}
```

`displayLocale` 支持 `auto`、`zh_CN`、`zh_TW`、`en_US`、`ja_JP`、`ko_KR` 和 `es_ES`。hover 仍会显示完整语言表格；该设置只影响行内提示和语言补全详情。

如果项目使用了其他变量名，例如 `featureList`，可以配置：

```json
{
	"okScriptToolkit.featureAliases": ["fL", "FeatureList", "featureList"]
}
```

**示例效果**——在代码中：

```python
self.wait_click_ocr(match=self.lang.zip_line_mixin.k_2f4f4a2f, ...)
```

幽灵注释会在 `k_2f4f4a2f` 后面显示 `「向目标移动」`；hover 会弹出包含 zh_CN / zh_TW / en_US / ja_JP / ko_KR / es_ES 全部值的表格。

## 命令

命令分类随界面语言显示为「ok-script 工具箱」/「ok-script Toolkit」。

| 命令 | 快捷键 | 说明 |
|---|---|---|
| `ok-script 工具箱: 入门指南` | — | 打开交互式入门引导（加载项目 → 制作视觉资源 → 发布资源 → 运行和调试） |
| `ok-script 工具箱: 截到收件箱` | `Ctrl+Alt+S`（macOS `Cmd+Alt+S`） | 将游戏截图保存到资源收件箱 |
| `ok-script 工具箱: 打开资源预览` | `Ctrl+Alt+T`（macOS `Cmd+Alt+T`，需聚焦 Python 编辑器） | 聚焦活动栏中的资源视图 |
| `ok-script 工具箱: 在编辑器中打开资源预览` | — | 在编辑器区打开大窗口网格视图 |
| `ok-script 工具箱: 打开控制台` | — | 聚焦活动栏中的控制台视图 |
| `ok-script 工具箱: 控制台：运行任务…` | — | 从已加载的一次性任务里选一个入队（执行器未启动时会先启动） |
| `ok-script 工具箱: 控制台：启动执行器 / 暂停执行器 / 继续执行器 / 停止当前任务 / 关闭执行器` | — | 与控制台按钮同一套逻辑；按执行器状态在命令面板和视图标题栏里显隐 |
| `ok-script 工具箱: 控制台：刷新任务 / 查看日志 / 连接游戏 / 断开游戏` | — | 重新解析任务列表、打开输出频道、连接或断开游戏窗口 |
| `ok-script 工具箱: 打开角色技能管理` | — | 打开角色、技能、效果、强化组和名称本地化管理页；未检测到角色数据时在命令面板中隐藏 |
| `ok-script 工具箱: 打开标注管理` | — | 在编辑器区打开标注管理大窗口面板 |
| `ok-script 工具箱: 打开标注编辑器…` | — | 从标注管理的图片列表中选一张（显示标注数），直接打开 COCO 标注编辑器 |
| `ok-script 工具箱: 发布资源…` | — | 打开标注管理并直接进入发布流程：选择 Template / Rect / Point 后发布 |
| `ok-script 工具箱: 打开临时截图` | — | 在编辑器区打开完整截图工作台 |
| `ok-script 工具箱: 截图并打开标注管理` | —（`Ctrl+Alt+S` 已改给「截到收件箱」） | 打开标注管理面板并立即截图。复用面板自己的截图动作，截图会登记进 COCO。键位可在「键盘快捷方式」里改 |
| `ok-script 工具箱: 查找模板引用…` | — | 在当前配置项目的 Python 文件里查找 `fL.xxx` / `self.pos.xxx` / `"xxx"` 的引用并跳转；也在 Python 编辑器右键菜单里 |
| `ok-script 工具箱: 用标注编辑器打开` | — | 资源管理器图片右键（仅 png/jpg/jpeg/bmp）；命令面板里不带参数时先选图片 |
| `ok-script 工具箱: 项目约定 vs 我的设置` | — | 列出参与取值链的设置项，显示每一项的**生效值来自哪一层**（我的设置 / 项目约定 / 内置默认）。被个人设置覆盖过的项带一个「恢复」按钮，一键回到项目约定。用于解决"我改过一次就再也看不到团队改了什么" |

## 更新后不生效

安装或直接覆盖扩展文件后执行：

`Ctrl+Shift+P` → **Developer: Reload Window**

如果刚修改了扩展的 `package.json` 配置声明，必须 reload 窗口后设置项才会出现在设置界面中。
---

<div align="center">

**相关项目**

[ok-script Toolkit for JetBrains](https://github.com/AliceJump/ok-script-toolkit-jetbrains) · [开发指南](DEVELOPMENT.md) · [发布流程](RELEASING.md)

</div>
