# 模板导出与原图定位

在标注管理中发布 **Template**，先选择格式，再选择 `assets` 或 `ok_tasks/assets` 以及枚举路径。工作文件始终是模板目录中的原图和 `coco_annotations.json`；发布只生成运行时资源。

## 拆分模板

「拆分模板（推荐）」与 ok-script 的 `generate_templates` / `read_feature_crops` 使用相同格式。例如原图为 1920×1080，`confirm` 标注框为 `[1480, 920, 160, 48]`，导出文件为：

```text
assets/templates/confirm_1920x1080_1480_920.png
```

PNG 本身为 160×48。每个模板一张图，原图尺寸和左上角坐标在文件名中，裁切宽高在图片中；没有逐图 JSON。不要重命名这些文件，也不要把 JSON、枚举或其他普通文件放进 `templates`。框架会校验目录中的每个普通文件。

- 标签保持原名，支持中文、空格和下划线；不合法的文件名会报错，不会自动改写标签。
- 非整数框按 Python `round` 分别计算两个端点，`.5` 使用取偶规则；参考尺寸来自实际原图。
- `box_` 标签输出同尺寸白图，用于保存区域位置。
- 同名标注只有位置、尺寸和像素完全相同时才能去重；其他重名或文件名大小写冲突会阻止导出。
- 重新导出会更新本次模板并移除过期拆分图，保留子目录。校验、取消或提交失败会保留或恢复旧模板与枚举。
- 源截图、源 COCO 和旧版 COCO 运行时资产均保留。枚举必须放在拆分目录和源标注目录之外。

框架主项目默认读取 `assets/templates`。自定义路径可在项目中声明：

```python
'template_matching': {
    'template_folder': 'assets/templates',
}
```

IDE 读取端遵循这个声明；显式 `None` 或空字符串禁用主项目拆分源。`ok_tasks/assets/templates` 是独立的自定义脚本来源。同一来源的拆分模板覆盖同名 COCO 模板，主项目优先于自定义脚本。发布对话框提供 `assets` 和 `ok_tasks/assets` 两个目标。如果主项目禁用了拆分源，或声明的路径不是 `assets/templates`，选择 `assets` 时会提示并要求重新选择目标。可以改选 `ok_tasks/assets`，或先调整项目配置使主项目路径与发布位置一致。

## 原图、预览与重新编辑

运行时小图预览使用 `[0, 0, 裁切宽, 裁切高]`，不会再次套用原图坐标。查看原图和打开标注器通过模板名称查当前源 COCO，而不是把拆分图当成原图。

原图可能位于主项目或 `ok_tasks` 的模板目录。只有一个同名来源时采用当前标注；有多个同名来源时，按拆分文件中的原图尺寸、位置及裁切大小消歧。仍不能唯一定位时提示找不到明确来源，不打开猜测的图片。此规则也支持从主项目标注目录导出到 `ok_tasks/assets`。修改源标注后会立即更新反查，源标注不存在时仍可预览运行时图，但无法重新编辑原图标注。

VS Code 可以进入匹配来源的标注目录编辑。JetBrains 的统一标注器绑定当前项目；原图属于另一份 `ok_tasks` 标注目录时，用 IDE 图片查看器打开原图，编辑需要打开其所属项目。主项目原图导出到 `ok_tasks/assets` 不受此限制。

## COCO 合图兼容

「COCO 合图（旧版）」继续生成 `images/*.png` 和一份 `coco_annotations.json`。适用于仍使用旧框架或既有 COCO 资源的项目。切换导出格式不修改游戏代码、框架配置或源标注。

旧拆分文件不会因发布 COCO 合图而被删除。所选来源的运行时拆分目录中已有模板时，发布前会明确提示同名 Split 模板仍然优先，并让用户选择继续或取消。相反，发布 Split 后如果仍启用旧 COCO 来源，Split 中不存在的标签仍可能从 COCO 加载；完全迁移时需按项目需要调整 `coco_feature_json` 配置。

格式依据：[ok-script 拆分模板说明](https://github.com/ok-oldking/ok-script/blob/a25fb610d4fe8203099134403f6501b1ed579fcc/docs/feature-crops.md) 与 [导出及加载实现](https://github.com/ok-oldking/ok-script/blob/a25fb610d4fe8203099134403f6501b1ed579fcc/ok/feature/FeatureSet.py)。
