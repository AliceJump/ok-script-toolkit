<div align="center">

[![简体中文](https://img.shields.io/badge/Language-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-6E7681?style=for-the-badge)](README.md) [![English](https://img.shields.io/badge/Language-English%20%E2%9C%93-2EA043?style=for-the-badge)](README.en.md)

<img src="icon.png" alt="ok-script Toolkit" width="128" height="128">

# ok-script Toolkit

**Bring ok-script's language keys, OCR fixes, templates, skills and task data straight into your VS Code workflow.**

Language key completion · OCR fix hints · Run / Parameters / Resources (inbox→draft→published) · Character skill management

[![VS Code Marketplace](https://img.shields.io/badge/VS%20Code%20Marketplace-ok--script%20Toolkit-007ACC?logo=visualstudiocode&logoColor=white)](https://marketplace.visualstudio.com/items?itemName=AliceJump.ok-script-toolkit)
[![JetBrains Marketplace](https://img.shields.io/badge/JetBrains%20Marketplace-ok--script%20Toolkit-000000?logo=jetbrains&logoColor=white)](https://plugins.jetbrains.com/plugin/34091-ok-script-toolkit)
[![Version](https://img.shields.io/badge/version-1.28.0-blue)](package.json)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![VS Code](https://img.shields.io/badge/VS%20Code-%5E1.85.0-007ACC)](package.json)
[![Ask DeepWiki](https://img.shields.io/badge/Ask%20DeepWiki-000000)](https://deepwiki.com/AliceJump/ok-script-toolkit)

[Install](#installation) · [Features](#features) · [Data Sources](#data-sources) · [Configuration](#configuration) · [Commands](#commands) · [FAQ](#update-not-taking-effect)

</div>

---

A VS Code extension that brings ok-script language keys, OCR fixes, templates, skill effects, and task data directly into your Python development workflow. It also includes a **Run** tree, **Parameters** inspector, unified **Resources** workbench (inbox / draft / published), and Character & Skill Manager.

> [!TIP]
> The demo images at the beginning of each feature section below are clickable — if the GIFs don't load, click the links to view them.

<p align="center">
  <a href="screenshots/hero.gif"><img src="screenshots/hero.gif" alt="ok-script Toolkit demo" width="900"></a>
</p>

## Installation

| Method | Steps |
|---|---|
| **In VS Code** | `Ctrl+Shift+X` to open the Extensions view, search for `ok-script Toolkit`, and click **Install** |
| **On the web** | Open the [VS Code Marketplace page](https://marketplace.visualstudio.com/items?itemName=AliceJump.ok-script-toolkit) and click **Install** |
| **CLI** | `code --install-extension AliceJump.ok-script-toolkit` |

Requires VS Code **1.85.0** or later. If the extension doesn't take effect after installation, see [Update not taking effect](#update-not-taking-effect).

For PyCharm / IntelliJ IDEA users, install the JetBrains version: [ok-script Toolkit for JetBrains](https://github.com/AliceJump/ok-script-toolkit-jetbrains) ([Marketplace page](https://plugins.jetbrains.com/plugin/34091-ok-script-toolkit)).

## Features

See [feature and documentation parity](docs/feature-parity.en.md) for current host implementations and remaining differences.

| Module | Description |
|---|---|
| [Code development assistance](#code-development-assistance) | Complete and explain `self.lang`, OCR regex, and skill effect IDs in the editor |
| [Template management](#template-management) | Browse templates in a grid, click to insert `fL.<name>`, with thumbnail preview |
| [Resources](#resources-inbox--draft--published) | A shared inbox with up to 10 screenshots, authoring drafts, and published templates |
| [Run](#run-task-tree) | Auto-generate parameter forms from `config.py` and run tasks, without writing to the target project's config |
| [Character skill management](#character-skill-management) | Visual management and diagnostics for characters / skills / effects / enhancement groups |
| [Multi-language support](#multi-language-support) | UI supports 6 languages; data hints follow the target project |

### Code Development Assistance

When editing Python code, the extension automatically detects ok-script-specific API contexts and provides precise data hints and completions:

<p align="center">
  <a href="screenshots/code-hints.gif"><img src="screenshots/code-hints.gif" alt="self.lang key completion and multi-language hover" width="900"></a>
</p>

- **`self.lang` language keys**
  Type `self.lang.` to complete language modules and keys. Completion details and inline ghost hints show the current language's value (`string` types use `「value」`, `pattern` types use `~value~`). Hover to see values for all languages: `zh_CN`, `zh_TW`, `en_US`, `ja_JP`, `ko_KR`, `es_ES`.

- **OCR fixes**
  At the `match` parameter of functions like `ocr`, `wait_ocr`, `wait_click_ocr`, `find_boxes`, hover to see all language correction mappings for the regex pattern in `ocr.po`. Inline hints display corrected values (e.g., `→ 体力[0-9]+`). Type inside quotes to complete keys from `ocr.po`.

- **Skill effect IDs**
  Hover over `EffectType.XXX` or `"effect_id": "XXX"` to see the effect ID, category, and Chinese description. Inline ghost hints show the Chinese description (e.g., `「敌人被施加寒冷元素」`). Type inside `effect_id: "` to complete all effect IDs, grouped by category. Data is auto-parsed from `src/data/effects.py` — no manual maintenance needed.

### Template Management

<p align="center">
  <a href="screenshots/template-panel.gif"><img src="screenshots/template-panel.gif" alt="Resource Preview: search, thumbnail preview, and quick insert" width="900"></a>
</p>

- **Resource Preview**: Open via the sidebar icon or `Ctrl+Alt+T` shortcut (requires focus on a Python editor). Displays published template / box / point resources in a thumbnail grid with real-time name search and filtering. When there is nothing to show, it lists the COCO and split-template sources it actually checked and offers an **Open Annotation Management** button.
- **Quick insert**: Thumbnail cards behave the same in Resource Preview, Annotation Management and Temp Screenshots — **click = select**, **double-click / Enter = primary action** (in Resource Preview: insert `fL.<template_name>` at the editor cursor), `Ctrl+C` copies the reference; the insert / copy / view-original buttons on the card act immediately. Cards are reachable with Tab and move with the arrow keys / Home / End.
- **Template code hints**: Type `fL.` or `FeatureList.` to complete template names with size info. Hover shows thumbnail preview, dimensions, and source info.
- You can also open a larger grid view in the editor area via the command **ok-script Toolkit: Open Resource Preview in Editor**.
- Supports both sidebar (Resource Preview and Annotation Management views) and large editor window browsing modes.
- **Split template export**: publishing Template resources offers **Split templates (recommended)** alongside the existing packed COCO format. Split writes one PNG per template into `assets/templates` or `ok_tasks/assets/templates`, with reference dimensions and coordinates encoded in the filename, matching ok-script's Split format. Original screenshots and authoring COCO remain available for editing and source navigation. See [Template export and original-image navigation](docs/template-export.en.md).
- **Reveal / Find References**: hovering `fL.xxx` in Python shows **Reveal in Resources** and **Find References** links under the preview (only these two extension commands are trusted). **Find Template References…** (editor context menu or Command Palette) searches the configured project’s Python files for `fL.xxx`, `self.pos.xxx` and complete string keys `"xxx"`, using current unsaved editor contents when available. Pick a result to jump to it. Comments, docstrings and code examples inside strings are skipped; results are textual candidates, not Python semantic analysis.
- **Explorer "Open with Annotation Editor"**: shown only on `.png/.jpg/.jpeg/.bmp`. The image must already be registered in Annotation Management.
- **Publish preview**: after choosing options and before writing output, a read-only list shows the selected target’s `templates/` for Split or its COCO and `images/` for Packed, together with the actual enum and position output paths. New, overwritten and removed template names are compared only with that target and format, excluding other packages. Project, destination and name changes during preview are rechecked; a reconfigured destination requires another preview. Enter on **Publish** continues; Esc writes no output files.
- **Annotation Management**: double-click / Enter / `E` opens the annotation editor, `Delete` deletes (after a confirmation). The delete button sits alone in the card's top-right corner, apart from view / swap. The **Open Annotation Editor…** command lets you pick an image directly.
- **Swap annotations**: in Annotation Management, the **Swap annotations** button (codicon `arrow-swap`) at the bottom-right of a thumbnail card swaps that image's whole annotation set with another image in the same list — the fix for "annotated the wrong image / images are in the wrong order". The target is picked from thumbnails (template names are mostly numeric, so names alone are not enough). When the two images differ in size, box coordinates are **scaled proportionally** and the confirmation dialog spells out both sizes. The swap is written in one go and always asks before saving; the completion notification has an **Undo** button that restores both images' original annotations as long as neither image changed since.

```python
self.wait_click_feature(feature=fL.give_gift, time_out=10)
```

Hover over `fL.give_gift` to see the cropped template image; type `fL.` to select from the template name list.

### Box Resources

Box resource management reuses source annotation images and the COCO editor. Edit boxes, generate enclosing boxes from templates, and explicitly publish normalized position tables. The box gallery provides cropped previews, source navigation, and insertion/copy/completion/Hover for `self.pos` references. Working and runtime files are separate; business projects own game loading. See [Box Resource Design](docs/box-resources.en.md).

### Resources (Inbox → Draft → Published)

<p align="center">
  <a href="screenshots/temp-shots.gif"><img src="screenshots/temp-shots.gif" alt="Temp screenshots: carousel and box-select to copy normalized coordinates" width="900"></a>
</p>

The single **ok-script** activity bar container includes a **Resources** view with an **Inbox** at the top (up to 10 screenshots, evicting the oldest when full) and a **Draft / Published** template library below.

- `Ctrl+Alt+S` (`Cmd+Alt+S` on macOS) captures into the inbox. The Windows global hotkey uses the same inbox. Double-click an inbox image to start annotating it.
- Template drafts are listed by annotation name; unannotated source images remain editable. Rect / Point show current authoring resources. Published Templates retain exact source navigation for Split and COCO output; press `E` to edit the original annotation.
- Name indicators identify new or existing runtime names; they do not establish that image content is synchronized. Publish again after changing a draft. **Manage images…** opens the complete import, swap, delete, and publish interface.
- **Open scratchpad…** opens the full temporary screenshot workspace in the editor area:

| Capability | Description |
|---|---|
| Enqueue | `Ctrl+V` to paste a clipboard image, click "Screenshot" to capture the game window, or drag image files in directly |
| 0.1s carousel | Cycles through all screenshots at 100ms intervals, useful for observing buttons with movement boundaries |
| Box-select copy | In "Box Select Coords" mode, box-select to copy `x,y,tox,toy` normalized coordinates to the clipboard |
| Import to annotation | The **Add to Annotation Management** button (codicon `arrow-right`) at the bottom-right of a thumbnail card imports that shot into Annotation Management (copies into `ok_templates` and registers COCO); delete is in the top-right corner |

Details:

- The carousel and box-select are independent — the carousel keeps playing during box-select, and the selection box stays in place after release, making it easy to compare and fine-tune repeatedly.
- Normalized coordinates are scaled to 0..1 based on image width/height, with 4 decimal places. Scroll zoom and middle-click/blank-area drag panning are also supported.
- After box-select, the **box remains and can be adjusted** (with 8-directional handles and full drag support, same interaction as the template annotation box): **coordinates are re-copied on creation and after each adjustment**; the box itself is never written to annotation data or saved to disk. Click outside the box (beyond the frame and handles) to clear it.
- Note: Cross-Webview drag-and-drop is not available in VS Code (each webview is an iframe with a different origin, `dataTransfer` is blocked), so the **Add to Annotation Management** button is the reliable entry point for import.
- The **annotation editor** also supports this mode: click "Coords (C)" in the toolbar or press `C` to enter box-select mode, copying the same `x,y,tox,toy` normalized coordinates without creating an annotation box or modifying COCO. The resulting box also has handles for fine-tuning, with coordinates re-copied after each adjustment; clicking outside the box in non-interactive areas clears it. Override with `copyCoords` in `okScriptToolkit.annotationKeybindings`.

### Run (Task Tree)

<p align="center">
  <a href="screenshots/task-launcher.gif"><img src="screenshots/task-launcher.gif" alt="Console: parameter form and run log" width="900"></a>
</p>

- Automatically parses all one-time tasks and trigger tasks from the target project's `src/config.py` / `config.py`, generating complete parameter configuration forms.
- Development mode preserves all registered framework tasks, including tasks hidden in the project UI or not declaring support for the current locale; injects the selected `displayLocale` into the executor before launch.
- Supports multiple parameter types: boolean, number, text, multiline text, dropdown, multi-select, list, cascading dropdown, and structured condition sequences.
- Task names, descriptions, parameter names, and option labels are automatically read from the target project's i18n translations; supports recursively collapsible sub-task configuration trees.
- **Single persistent executor**: Only one process per project — after connecting to the game once, the ok-script framework's native `TaskExecutor` polls all enabled trigger tasks in rotation, enabling multi-trigger task chained polling (the old per-task launch would narrow the trigger task list to a single task).
- **Explicit executor start**: Checking a trigger task only records "which tasks I want to run" — it does **not** auto-launch the executor. Click "Start Executor" in the toolbar to begin; toggling while running still takes effect immediately. When the executor is not running, checked tasks show "Enabled" rather than "Enqueued", so you don't mistake them for actively polling.
- **Trigger task toggle**: The "Enable" checkbox on each card enqueues/dequeues the task. Check state is persisted per project — reopening the panel or restarting the IDE restores it, and the set is applied when you next start the executor.
- **One-time task enqueue**: Click "Launch" to send the task into the same executor's queue; it auto-dequeues after one execution, without spawning a separate process competing for the game window.
- Each project and task has independent parameter overrides. Changes are auto-saved and instantly pushed to the running executor; overrides only affect the executor process's memory and are never written back to the target project's config file.
- **No target-project config pollution**: While the executor runs, all ok-framework reads/writes to `configs/` and screenshots are redirected into the workspace sandbox `.vscode/ok-script-toolkit/`, so **the target project's config files and screenshots stay untouched** (`devices.json` is bridged by copy so the game connection is reused). Tweak parameters freely while debugging without dirtying the project.
- The executor can be paused/resumed at any time (globally suspending polling and tasks), and you can "stop the current task" without closing the executor. Run logs are output to a dedicated output channel.
- **Global config takeover**: the target project's global config groups (visible groups of the ok framework's GlobalConfig) are parsed by the probe as well and shown as parameter snapshots in the console's "Config" segment — edits save instantly and can be reset to defaults; changes are pushed live to the running executor via `gparams`, and the full snapshot is injected as `OK_TOOLKIT_GCONFIG` at executor launch. Still sandbox-only — the target project's config is never touched.
- **Run view**: a native tree shows the game connection, executor, trigger checkboxes, grouped one-time tasks, global configuration, and accounts. Select a task or global group to edit its typed configuration in **Parameters**.
- **Complete Console**: the same activity bar keeps a collapsed-by-default **Console** with four segments (Tasks / Game / Config / Accounts), preserving account overrides and debug-overlay controls. A health bar reflects executor state; task rows expose a summary on hover and navigation adapts to a narrow sidebar.
- **Status bar and commands**: the status bar shows the executor state (idle / starting / running task + queued count / paused) and opens the Console on click. The Console view title bar and the Command Palette offer Run Task… / Start / Pause / Resume / Stop Current Task / Stop Executor / Show Logs / Connect Game, shown or hidden by executor state. The number of running + queued tasks appears as the view badge.
- **Errors in place**: a missing project path, a missing Python interpreter or an executor crash is shown in the Console banner with next-step buttons (Set Project Path / Set Python Path / Show Logs / Retry). Only when the Console is hidden does it fall back to a notification (with the same buttons).
- The **Character & Skill Manager** entry lives in the Config segment. It is hidden, together with its Command Palette command, when no character data is detected (neither `characterMasterFile` nor `characterSkillsDirectory` exists).

### Character Skill Management

<p align="center">
  <a href="screenshots/character-manager.gif"><img src="screenshots/character-manager.gif" alt="Character skill management: filter, edit, and data diagnostics" width="900"></a>
</p>

Run the command **ok-script Toolkit: Open Character & Skill Manager** to open the character database overview in the editor area:

- **Filter & View**: Filter characters by star rating, element, profession, skill type, enhancement group, and diagnostic status. View basic info, multi-language names, skill descriptions, multipliers, stagger, cooldown, and SP data.
- **Skill & Enhancement Group Management**: Add, modify, and delete custom skills; configure enhancement groups for any skill with base effects, trigger conditions, and output effects, all selected by category from the effect definitions.
- **Effect Index**: Summarize effects by category and reverse-reference which characters, skills, and enhancement groups use each effect; supports adding new effect categories and definitions.
- **Name Localization Matrix**: Compare character names across all locales side-by-side, highlighting missing translations.
- **Data Diagnostics**: Check for character master table and skill file coverage, duplicate skill IDs, unknown effect IDs, inconsistent enhancement declarations, and missing languages. Diagnostic results can jump to the corresponding file with one click.
- Auto-generates backups before writing, validates via temp files, then atomically replaces source files; the panel auto-refreshes after source file saves.

### Multi-language Support

- The extension UI (notifications, output channel, hover, Resource Preview, Annotation Management, Console, and the Character & Skill Manager) supports Simplified Chinese, Traditional Chinese, English, Japanese, Korean, and Spanish, defaulting to the VS Code display language.
- One **ok-script** activity bar container holds **Run** (tree), **Parameters** (inspector), **Resources** (inbox and draft/published library), and the collapsed-by-default complete **Console**. UI icons use VS Code codicons throughout.
- Language data in code hints always uses the target project's own locale and original protocol values, unaffected by the plugin UI language.

> [!NOTE]
> Language and template hints only apply to `python` files; effect ID hints (hover, completion, ghost hints) also cover `json` and `jsonc` files. The extension does not modify source code or generate stub files.

## Data Sources

Reads from the current workspace by default:

| Path | Purpose |
|---|---|
| `assets/lang/*.json` | Language data; node format: `{ "string": "..." }` or `{ "pattern": "..." }` |
| `i18n/<locale>/LC_MESSAGES/*.po` | gettext PO data (controlled by `okScriptToolkit.enablePoData`, enabled by default) |
| `assets/coco_annotations.json` | Template names, source images, and `bbox` |
| `assets/images/*.png` | Source images for template previews |
| `assets/templates/*.png` | Split runtime templates; honors `template_matching.template_folder` in `config.py` |
| `ok_tasks/assets/coco_annotations.json` | Optional; read when present |
| `ok_tasks/assets/images/*.png` | Optional; read when present |
| `ok_tasks/assets/templates/*.png` | Split custom-script templates; Split takes precedence over COCO within the same source |
| `src/data/effects.py` | Skill effect ID data source (`EffectType` enum + `EFFECT_DESCRIPTIONS` Chinese descriptions) |
| `assets/lang/effect_names.json` | Localized effect names for the character skill management panel; falls back to effect descriptions and raw IDs when missing |

About PO data: Only loads domains within the `okScriptToolkit.poDomains` whitelist (default `ocr`, excluding UI strings like `ok.po`), automatically skipping unverified `#, fuzzy` entries. `msgid` (e.g., `借 款 金 额`, `体力.*`) serves as the key, `msgstr` as the corresponding language's `string` value. `msgid` values containing spaces automatically generate space-stripped copies (e.g., `借款金额`). This data is used for OCR function `match` parameter hints, not as a `self.lang` module.

After saving JSON (including effect names), COCO annotations, PNG, or `effects.py`, the extension auto-refreshes — no project restart needed.

## Build, Install & Release

See [DEVELOPMENT.en.md](DEVELOPMENT.en.md) for project structure, JetBrains version, local installation, and CI/CD release workflow.

## Configuration

In the Settings UI the options are grouped into 5 categories: **ok-script: Code Hints**, **Resources & Annotation**, **Screenshots**, **Console & Tasks**, and **Character Data**.

| Setting | Default | Description |
|---|---|---|
| `okScriptToolkit.langDirectory` | `assets/lang` | lang JSON directory (relative to workspace root) |
| `okScriptToolkit.poDirectory` | `i18n` | gettext PO directory (relative to workspace root), scanned by `<locale>/LC_MESSAGES/*.po` |
| `okScriptToolkit.enablePoData` | `true` | Enable gettext PO data source, merged with lang JSON |
| `okScriptToolkit.poDomains` | `["ocr"]` | PO domain whitelist to load (default: only `ocr`, excluding UI strings like `ok.po`) |
| `okScriptToolkit.displayLocale` | `auto` | Language for ghost hints, task names, and executor runtime; `auto` follows VS Code UI language |
| `okScriptToolkit.enableInlayHints` | `true` | Enable ghost hints |
| `okScriptToolkit.featureAliases` | `["fL", "FeatureList", "Labels"]` | Template alias list; aliases are used for template completion and hover detection |
| `okScriptToolkit.labelEnumPath` | empty | Path of the generated `LabelEnum.py` (relative to workspace root, with or without `.py`); empty follows the project convention and `config.py`. Maps to `labelEnum.path` |
| `okScriptToolkit.labelEnumName` | empty | Class name of the generated enum; empty derives it from the file name. Maps to `labelEnum.name`. ⚠️ Project code imports this class by name, so renaming it breaks those imports — you will be asked to confirm before an existing file is overwritten |
| `okScriptToolkit.positionJsonPath` | `src/scene/positions.json` | Project-relative output path for Position JSON publishing; maps to `position.jsonPath` |
| `okScriptToolkit.positionPythonDirectory` | `src/scene` | Project-relative directory for generated `ScreenRatio.py` and `PositionMap.py`; maps to `position.pythonDirectory` |
| `okScriptToolkit.effectsFile` | `src/data/effects.py` | Skill effect ID definition file (`EffectType` enum + `EFFECT_DESCRIPTIONS`), relative to workspace root |
| `okScriptToolkit.okScriptProjectPath` | empty | ok-script project root used by the Console to run tasks; tries the current workspace when empty |
| `okScriptToolkit.okScriptPython` | empty | Python used by the Console; prefers `<project>/.venv/Scripts/python.exe` when empty |
| `okScriptToolkit.captureMethod` | `auto` | Game window capture method: `auto` / `wgc` / `bitblt` / `foreground` |
| `okScriptToolkit.characterProjectPath` | empty | Data project for the character skill management panel; uses `okScriptProjectPath` or current workspace when empty |
| `okScriptToolkit.characterMasterFile` | `assets/data/characters.json` | Character master table JSON |
| `okScriptToolkit.characterSkillsDirectory` | `assets/data/character_skills` | Character skills JSON directory |
| `okScriptToolkit.characterLocaleFile` | `assets/lang/characters.json` | Character name multi-language JSON |
| `okScriptToolkit.characterAvatarTemplateRegex` | `^battle[_-]?icon[_-]?` | Character avatar template name regex; uses the first capture group if present, otherwise the name after the matched prefix, matched against the character master table's English slug; defaults to `battleicon`, `battle_icon`, and `battle-icon` prefixes |
| `okScriptToolkit.okTemplatesDirectory` | `ok_templates` | ok_templates folder name (relative to workspace root), used by annotation management |
| `okScriptToolkit.copyCoordsSpace` | `true` | Add a space after each comma when copying normalized coordinates (`x, y, tox, toy`); application scope only |
| `okScriptToolkit.annotationKeybindings` | see defaults | Unified annotation editor keyboard shortcuts; values are key names with modifier prefixes like `ctrl+z` |

### Project Convention File `ok-script-toolkit.json`

Put **project-scoped** conventions in the **root of the debugged project**: the label
enum's path and class name, the templates directory, Position publishing paths, executor startup hooks, i18n
(language / PO directories and the gettext toggle), character data locations, the
effects definition file, and so on.
Commit it to the repository and teammates — plus the other IDE (the JetBrains plugin
reads the same file) — get it for free, with no per-machine reconfiguration.

Precedence (high → low):
**personal preference (IDE settings) > project convention file > facts already declared in the project's `config.py` > built-in defaults**.

- When the file is absent, behaviour is **identical to not having it at all** (purely additive)
- The plugins **only read** this file and **never write** to it
- Hover docs and completion are provided in the editor via [`schemas/ok-script-toolkit.schema.json`](schemas/ok-script-toolkit.schema.json)

Settings that take part in the precedence chain ↔ the field they map to:

| IDE setting | Project file field |
|---|---|
| `okTemplatesDirectory` | `templates.directory` |
| `featureAliases` | `labelEnum.aliases` |
| `labelEnumPath` / `labelEnumName` | `labelEnum.path` / `labelEnum.name` (**deliberately the same names**: both mean the same thing, and different names would just be one more word to remember) |
| `positionJsonPath` / `positionPythonDirectory` | `position.jsonPath` / `position.pythonDirectory` |
| `langDirectory` / `poDirectory` / `poDomains` | `i18n.langDirectory` / `i18n.poDirectory` / `i18n.poDomains` |
| `enablePoData` | `i18n.enabled` (**deliberately different names**: the setting is "does this machine read it", the field is "what this project's i18n looks like") |
| `characterProjectPath` / `characterMasterFile` / `characterSkillsDirectory` / `characterLocaleFile` / `characterAvatarTemplateRegex` | `characters.projectPath` / `characters.masterFile` / `characters.skillsDirectory` / `characters.localeFile` / `characters.avatarTemplateRegex` |
| `effectsFile` | `effects.file` |

> `templates.cocoAnnotations` has no corresponding IDE setting (so no personal preference layer):
> it declares the **runtime template library** loaded by ok-script, resolved via
> `templates.cocoAnnotations` → `template_matching.coco_feature_json` in `config.py`
> → fallback discovery (`assets/coco_annotations.json`, `ok_tasks/assets/coco_annotations.json`).
>
> ⚠️ The asset panel's own `<templates_dir>/coco_annotations.json` is a **separate working file**
> controlled by `templates.directory`, unaffected by `cocoAnnotations`.

> ⚠️ **Personal preference wins** has a side effect: once you change something yourself,
> the project's declaration for that item is **permanently shadowed** for you, silently.
> The **`okScriptToolkit.showConventionSources`** command ("Project Convention vs My Settings")
> lists which layer each effective value comes from and lets you revert to the project convention.

See [`docs/project-config.en.md`](docs/project-config.en.md) for the full field list and design notes,
and [`docs/ok-script-toolkit.example.json`](docs/ok-script-toolkit.example.json) for a copy-paste example.
For **what the plugin actually reads at runtime, what each setting does, and the precedence rules**,
see [`docs/config-reads.en.md`](docs/config-reads.en.md) (six read-path types, per-item purpose, the invariants, and a troubleshooting list).

### Configuration Example

In the workspace's `.vscode/settings.json`:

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

`displayLocale` supports `auto`, `zh_CN`, `zh_TW`, `en_US`, `ja_JP`, `ko_KR`, and `es_ES`. Hover still shows the full language table; this setting only affects inline hints and language completion details.

If your project uses a different variable name, such as `featureList`, you can configure:

```json
{
	"okScriptToolkit.featureAliases": ["fL", "FeatureList", "featureList"]
}
```

**Example effect** — in code:

```python
self.wait_click_ocr(match=self.lang.zip_line_mixin.k_2f4f4a2f, ...)
```

The ghost hint will display `「向目标移动」` after `k_2f4f4a2f`; hover will show a table with values for zh_CN / zh_TW / en_US / ja_JP / ko_KR / es_ES.

## Commands

Command categories display as "ok-script 工具箱" / "ok-script Toolkit" depending on the UI language.

| Command | Shortcut | Description |
|---|---|---|
| `ok-script Toolkit: Getting Started` | — | Open the interactive walkthrough (load project → create visual resources → publish resources → run and debug) |
| `ok-script Toolkit: Capture to Inbox` | `Ctrl+Alt+S` (macOS `Cmd+Alt+S`) | Save a game screenshot to the Resources inbox |
| `ok-script Toolkit: Open Resource Preview` | `Ctrl+Alt+T` (macOS `Cmd+Alt+T`, requires Python editor focus) | Focus the Resources view in the activity bar |
| `ok-script Toolkit: Find Template References…` | — | Find `fL.xxx` / `self.pos.xxx` / `"xxx"` usages in the configured project’s Python files and jump; also in the Python editor context menu |
| `ok-script Toolkit: Open with Annotation Editor` | — | Explorer image context menu (png/jpg/jpeg/bmp only); without an argument it asks for an image |
| `ok-script Toolkit: Open Resource Preview in Editor` | — | Open a large grid view in the editor area |
| `ok-script Toolkit: Open Console` | — | Focus the Console view in the activity bar |
| `ok-script Toolkit: Console: Run Task…` | — | Pick a loaded one-time task and queue it (starts the executor first if needed) |
| `ok-script Toolkit: Console: Start / Pause / Resume Executor, Stop Current Task, Stop Executor` | — | Same logic as the Console buttons; shown in the Command Palette and view title bar according to executor state |
| `ok-script Toolkit: Console: Refresh Tasks / Show Logs / Connect Game / Disconnect Game` | — | Re-parse the task list, open the output channel, connect or disconnect the game window |
| `ok-script Toolkit: Open Character & Skill Manager` | — | Open the character, skill, effect, enhancement group, and name localization management page; hidden in the Command Palette when no character data is detected |
| `ok-script Toolkit: Open Annotation Management` | — | Open Annotation Management in the editor area |
| `ok-script Toolkit: Open Annotation Editor…` | — | Pick an image from Annotation Management (with annotation counts) and open the COCO annotation editor directly |
| `ok-script Toolkit: Publish Resources…` | — | Open Annotation Management and go straight into publishing: choose Template / Rect / Point, then publish |
| `ok-script Toolkit: Open Temp Screenshots` | — | Open the complete screenshot scratchpad in the editor area |
| `ok-script Toolkit: Screenshot to Annotation Management` | `Ctrl+Alt+S` (macOS `Cmd+Alt+S`) | Open Annotation Management and take a screenshot immediately. Reuses the panel's own screenshot action; the shot is registered into COCO. Rebindable in Keyboard Shortcuts |
| `ok-script Toolkit: Project Convention vs My Settings` | — | List all 16 settings that take part in the precedence chain and show **which layer each effective value comes from** (my settings / project convention / built-in default). Overridden rows carry a Revert button to drop your override and return to the project convention |

## Update Not Taking Effect

After installing or directly overwriting extension files, run:

`Ctrl+Shift+P` → **Developer: Reload Window**

If you just modified the extension's `package.json` configuration declarations, you must reload the window for the settings to appear in the Settings UI.

---

<div align="center">

**Related**

[ok-script Toolkit for JetBrains](https://github.com/AliceJump/ok-script-toolkit-jetbrains) · [Development Guide](DEVELOPMENT.en.md) · [Release Process](RELEASING.en.md)

</div>
