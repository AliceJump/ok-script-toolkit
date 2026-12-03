# 模板导出性能实测

测量日期：**2026-12-03，北京时间**。本文记录 v1.29.0 与性能候选的比较；测量时版本号未变，候选尚未发布。

在本机三个数据集的 VS Code 真实导出服务中，重复导出的中位耗时下降 **15.2%–56.4%**。96 次未插桩调用全部成功，源文件内容未变，相同数据集及格式的新旧 PNG/JSON 输出摘要完全一致。首次导出的收益差异较大，终末地 Packed 仅约 1%，不能据此称为明显提速。

[导出行为与限制](template-export.md) · [英文版](template-export-performance.en.md) · [脱敏逐轮数据 JSON](benchmarks/template-export-20261203.json)

## 版本与测量范围

| 角色 | 代码版本 |
| --- | --- |
| 基线，v1.29.0 | [`8a1182ce9e0b0da69be8fced736920e00ab18ebe`](https://github.com/AliceJump/ok-script-toolkit/commit/8a1182ce9e0b0da69be8fced736920e00ab18ebe) |
| 性能候选 | [`a7ac0cc8fcf7bc56161246e232f77cc4b44a3f86`](https://github.com/AliceJump/ok-script-toolkit/commit/a7ac0cc8fcf7bc56161246e232f77cc4b44a3f86) |

对应 [主仓 PR #55](https://github.com/AliceJump/ok-script-toolkit/pull/55) 与 [JetBrains PR #48](https://github.com/AliceJump/ok-script-toolkit-jetbrains/pull/48)。下文 96 轮主对照来自编译后的 VS Code `TemplateAssetData.saveToAssets`，使用默认原生导出入口和项目真实 Python、框架及图像依赖。仅 VS Code 配置与本地化外壳使用桩；没有替换导出器或编解码器。它不是完整 IDE 界面的点击到完成耗时；JetBrains 服务级测量单独列出。

## 环境与数据

机器为 Intel Core i7-12700H（14 核、20 线程）、15.7 GiB 内存，Windows 11 build 22631。运行环境为 Node 22.15.1、Python 3.12.14、ok-script 3.0.14、OpenCV 4.12.0.88、NumPy 2.2.6、Pillow 12.3.0。两个版本共用相同项目解释器与依赖。

| 简称 / 数据标识 | 输入性质 | 使用图数 / 标注数 | 引用图像字节数 |
| --- | --- | ---: | ---: |
| GF / `gf2-small` | 少前 2 已合图页面：2 张 1080p、1 张 1440p | 3 / 13 | 60,198 |
| AP / `azur-authoring` | OK-AzurPromilia 原始截图，全部为 1920×1080；50 张中实际引用 41 张 | 41 / 59 | 79,452,979 |
| EF / `endfield-packed-source` | 终末地已合图页面：13 张 1080p、3 张 1440p、4 张 4K | 20 / 292 | 2,591,729 |

已合图页面与完整原始截图的压缩率、有效像素分布不同，不能仅按框数或输入文件字节数外推耗时。数据集的 COCO 摘要和各批输入快照摘要保存在逐轮 JSON 中；公开记录不含个人路径或原始截图。

## 方法

1. 在隔离目录准备相同输入副本和两个精确提交，分别编译；每批使用独立的空输出目录，枚举关闭。
2. 对每个“数据集 × 格式”按 **旧、新、新、旧（ABBA）** 跑四批；每批启动新的 Node 进程，连续导出四轮。批内服务实例和宿主尺寸缓存复用，每次导出仍启动真实 Python 子进程。
3. 每个版本、每个案例有 **2 个首轮样本**，以及各批后 3 轮组成的 **6 个重复样本**，分别取中位数。总数为 `3 × 2 × 4 × 4 = 96`。
4. 只计 `saveToAssets` 从开始到完成的实际耗时，包含 Python 启动、暂存、校验和发布；输入复制、加载、基准自己的 SHA 校验及界面交互不计时。主表没有启用阶段插桩。
5. 计时外核对源文件清单与完整内容摘要、输出文件清单与 PNG/JSON 的完整摘要。所有 96 轮均成功、源内容未变，且同一案例的新旧输出摘要一致。

另将三个原项目的 76 个文件及 76 个隔离副本分别与开始时的记录对照，152 次完整 SHA 核对均一致。

“首轮”表示新 Node 进程的第一次导出。计时前的完整性读取会预热文件系统缓存，所以不是冷磁盘测试。重复轮包含对既有输出的处理。样本数较少，中位数描述这次运行，不是统计显著性结论；JSON 同时保留逐轮值和重复轮范围。记录中的 Node CPU 时间不包括 Python CPU，性能结论使用整体实际耗时。

## 未插桩结果

单位为毫秒；“重复减少”按 `1 - 新重复中位数 / 旧重复中位数` 计算。

| 案例 | 旧首轮 | 新首轮 | 旧重复 | 新重复 | 重复减少 |
| --- | ---: | ---: | ---: | ---: | ---: |
| GF Split | 534.5615 | 406.263 | 523.547 | 382.977 | 26.8% |
| GF Packed | 667.991 | 646.7175 | 639.4135 | 486.205 | 24.0% |
| AP Split | 5277.015 | 3751.0925 | 5280.310 | 2304.059 | 56.4% |
| AP Packed | 3596.817 | 3188.463 | 3551.0575 | 3010.398 | 15.2% |
| EF Split | 3332.7285 | 2311.5465 | 3606.344 | 1976.321 | 45.2% |
| EF Packed | 4025.236 | 3980.8945 | 3949.822 | 2732.026 | 30.8% |

AP、EF Split 的首轮分别减少约 28.9%、30.6%；后续导出还能复用已经验证的尺寸，并保留未变化的 PNG。EF Packed 首轮只减少约 44 ms（1.1%），GF Packed 首轮差值也较小，不应把重复轮收益套到这些首次导出上。

## 做了哪些优化

| 范围 | 改动 | 保留的检查与行为 |
| --- | --- | --- |
| VS Code、JetBrains 宿主 | 最多 1024 项完整解码后的尺寸缓存，仅保存尺寸 | 每次读取完整字节并计算 SHA；新内容完整解码，重复非 `box_` 标签仍比较 RGB |
| 两端 Split 发布 | 精确同名且内容相同的原生 PNG 保留原文件 | 最终回调后的完整文件版本检查、混合提交后的复查；改名、过期删除、枚举及实际变更仍走事务和回滚 |
| VS Code Split | 源摘要和快速预检后，宿主校验与原生暂存生成并行 | 两侧均成功才发布；失败或取消时等待子进程退出后清理；成功提交末尾不新增异步间隙 |
| 共享 Python Packed | 最多 128 MiB 的预检像素副本，交给对应原生临时文件单次使用 | 完整 SHA、稳定文件读取、相同解码参数与 ASCII/Unicode 读取路径；未命中仍用原解码器 |

原生导出每轮仍然执行，没有调整 PNG 压缩参数、元数据、分页或 JSON 格式。尺寸缓存不保留像素；Packed 像素缓存只在当次 Python 请求中存在。来源检查、枚举版本、路径复查和既有失败恢复语义继续生效；路径检查并不提供跨进程原子隔离，具体边界见导出说明。

实现入口：[Split 宿主](../src/splitTemplateExport.ts)、[尺寸校验缓存](../src/templateImageValidation.ts)、[共享 Python 导出脚本](../python/export_templates.py)。

## 分阶段诊断与缓存预算

以下来自另外的插桩诊断轮，用于定位瓶颈和选择预算，**不混入上面的 96 次结果**。部分计时互相包含，不能将各阶段直接相加作为总耗时。

以下两条阶段定位观察来自 JSON 的 `phase_diagnostics`，各取基线的一个第 2 轮样本，与主对照及预算实验分别记录：

- AP Split 基线的宿主解码累计约 **2820 ms**，Python 子进程约 **1784 ms**。并行优化主要重叠源图校验与原生生成；原生产物校验仍需等待生成完成。
- EF Packed 的原生 PNG 编码约 **1577 ms**，约占同轮 Python 子进程总时间 **2636 ms** 的 **59.8%**。减少重复解码后，保持相同编码字节仍需承担这部分工作。

比较 Packed 像素缓存预算时，基线及候选的 0、64、128、256 MiB 配置在 AP、EF 上各导出两次（首轮及一次重复），共 20 轮，原生输出摘要均一致。下表列出基线及选型相关的 128 / 256 MiB 结果；完整记录见 JSON 的 `packed_cache_diagnostics`。第 2 轮耗时是单次观察值；工作集列取该配置两轮中较高的 Python 进程峰值。“实际解码数”包含预检和原生读取。

| 数据 | 缓存预算 | 第 2 轮耗时（ms） | 实际解码数 | Python 工作集峰值（MiB） |
| --- | ---: | ---: | ---: | ---: |
| AP | 无缓存基线 | 3573.658 | 82 | 71.1 |
| AP | 128 MiB | 3088.947 | 61 | 178.2 |
| AP | 256 MiB | 2585.106 | 41 | 293.7 |
| EF | 无缓存基线 | 3961.829 | 40 | 149.3 |
| EF | 128 MiB | 2716.170 | 31 | 248.9 |
| EF | 256 MiB | 2600.337 | 20 | 328.2 |

这次第 2 轮对照中，256 MiB 在 AP 上进一步省约 504 ms，但工作集峰值增加约 115.4 MiB；EF 仅再省约 116 ms，峰值增加约 79.3 MiB。本轮选择 **128 MiB**，以限制额外内存。该值只限制缓存自己持有的像素，当前解码数组、原生合图画布和临时副本不包含在内，因此不能把它理解为进程内存上限。

## 只修改一个标注框

AP、EF 分别另跑新旧各四轮：原始状态 → 唯一非 `box_` 标注宽度加 1 → 还原 → 再次加 1。每轮重新加载原始数据，再施加所需修改，不保存源 COCO；编辑与校验不计入导出计时。两组采用的编辑入口不同：

- AP 通过 UI 使用的 `CocoAnnotationData.setAnnotationsForImage` 修改内存标注。
- EF 的源图使用嵌套的 `images/N.png`，当前按 basename 定位的 UI setter 不接受这一布局。实验在生产 `readTemplateSourceImage` 路径与文件身份检查后，仅修改公开内存数据模型中目标 annotation 的 bbox/area，其余字段保持不变，再调用相同的默认 `saveToAssets`。这是模型编辑后的真实导出测试，不是 UI setter 测试。

| Split 数据 / 阶段 | 旧版（ms） | 候选（ms） |
| --- | ---: | ---: |
| AP，第 1 轮原始状态 | 5231.371 | 3708.864 |
| AP，第 2–4 轮状态切换中位数 | 5238.232 | 2318.009 |
| EF，第 1 轮原始状态 | 3444.744 | 2308.131 |
| EF，第 2–4 轮状态切换中位数 | 3765.557 | 2024.878 |

AP 每次切换恰好改变 59 张 PNG 中的一张，其余 58 张内容未变；EF 为 292 张中改变一张，其余 291 张未变。旧版每次替换全部未变 PNG 的旧 inode，候选分别保留全部 58 / 291 个 inode。两版本在相同状态下的完整输出摘要一致，恢复原始状态也恢复相同字节；源图与磁盘 COCO 均未变。AP、EF 的状态切换中位数分别减少约 55.7%、46.2%。这额外的 16 轮不属于主表的 ABBA 96 轮。

## JetBrains 服务级测量

此项使用正式插件 JAR 中的 `TemplateAssetDataService → FrameworkTemplateExport.run → PythonScriptRunner.runSync`，调用真实项目 Python。测试显式指定同一项目解释器及各版本对应的 Python 导出脚本，跳过 IDE 的解释器发现。仅六个必要的平台 API 使用小型外壳：`Project`、`Logger`、`Application`、`ApplicationManager`、`DynamicBundle` 和 `Service` 注解；业务实现、来源/目标检查、图像编解码、原生渲染及事务发布均未替换。

基线 JAR 来自正式 v1.29.0 的子仓提交 [`9f3ccf3`](https://github.com/AliceJump/ok-script-toolkit-jetbrains/commit/9f3ccf310be42dce7dacc09f22b935cd950496e5)，候选为 [`0fafbef`](https://github.com/AliceJump/ok-script-toolkit-jetbrains/commit/0fafbefa69ffcc2ef5079a6172c003b19623e8d9)。两者均使用 JDK **23.0.1**、Kotlin stdlib **2.2.0**、Jackson **2.20.2**，JVM 最大堆 **1 GiB**；这与正式 CI 的 JDK 21 环境分别记录。

对 AP、EF 的 Split/Packed 各运行新旧版本，八个独立 JVM 每个连续导出四轮，共 **32 次**。每个案例按旧版再候选的顺序执行，有 **1 个首轮样本、3 个重复样本**；这不是 ABBA，也不是完整 IDE 界面计时。计时覆盖完整生产 `saveToAssets`，服务加载、基准摘要、跨版本文件比较和报告写入在计时外，文件系统缓存没有清空。这些样本不与 VS Code 的 96 轮混合。

单位为毫秒；首轮是单次观察，重复列取三轮中位数。

| 案例 | 旧首轮 | 新首轮 | 旧重复 | 新重复 | 重复减少 |
| --- | ---: | ---: | ---: | ---: | ---: |
| AP Split | 5766.1315 | 5449.9431 | 5482.682 | 2084.5365 | 61.98% |
| AP Packed | 3359.6719 | 2939.0569 | 3203.8053 | 2734.4713 | 14.65% |
| EF Split | 3163.1152 | 3355.2815 | 3162.1909 | 1914.3591 | 39.46% |
| EF Packed | 3468.0035 | 3328.1884 | 3258.8841 | 2535.5731 | 22.20% |

32 次导出全部成功，八个 JVM 进程全部以 0 退出，源文件摘要保持一致。每个案例的新旧八轮输出内容均一致，包括 Packed JSON；对应的文件清单、摘要算法、JAR 身份和逐轮数据见 JSON 的 `jetbrains_service_measurements`。两种宿主的摘要封装格式不同，不能直接把它们的摘要字符串互相比对。

EF Split 候选首轮在这次单样本观察中反而慢约 **6.1%**，因此不能声称 JetBrains 首轮全部提速。重复轮收益也仅代表该服务级、固定依赖环境；它不包括完整 IDE 的发现、界面调度或其他插件开销。

## 验证范围与复核

本机 Windows 回归通过 Split **67 项**及共享 Python **47 项，0 跳过**。主仓候选 `a7ac0cc` 的 [六项 CI 作业](https://github.com/AliceJump/ok-script-toolkit/actions/runs/47022338336)通过，JetBrains 候选 `0fafbef` 的 [四项 CI 作业](https://github.com/AliceJump/ok-script-toolkit-jetbrains/actions/runs/47022346660)通过，其中包括 JDK 21 构建与 PyCharm 2026.3 Plugin Verifier。这些检查验证各自覆盖的契约与兼容性，不替代实际性能测量；后续修改需按对应 HEAD 重新验证。

JetBrains PR #48 已通过 [合并提交 `f2cde4a`](https://github.com/AliceJump/ok-script-toolkit-jetbrains/commit/f2cde4a668aa48a4e5e1d03358ec1a944e72ea2d) 落地，文件树与已验证的 `0fafbef` 相同。另对主仓候选 VSIX 和该 JetBrains 候选 ZIP 做了独立安装包检查：15 个共享 Python 运行文件逐字节一致，并与 Git 源码一致；包内没有测试、`AGENTS.md` 等开发资源。两个包的版本号仍为 1.29.0，安装包验证不代表已发布新版本。

复核可以从仓库中的 [逐轮 JSON](benchmarks/template-export-20261203.json) 重新计算中位数：`paired_cases` 有 24 批、每批 4 轮；按 dataset、format、variant 分组，再分别汇总 `first` 与 `repeat`。核对 `success`、`source_unchanged`、子进程退出记录及同案例的 output 摘要，不应只比较耗时。

重新计时时，准备同样的两个提交、固定解释器与输入副本，按上面的 ABBA 顺序调用编译后的 `saveToAssets`，每批使用新进程和独立空输出。保留原始逐轮记录，将输入加载、编辑和完整性校验放在计时外。临时研究脚本不作为仓库正式接口；源数据未公开，换用其他数据应记录其尺寸、框数、输入摘要和数据性质。

正式回归入口可在仓库根目录运行，使用含相应依赖的项目 Python；原生对照测试还需提供固定版本的框架源码路径：

```powershell
npm ci
npm run compile
node scripts/test_image_decode.js
node scripts/test_split_template_export.js
node scripts/test_framework_template_export.js
$env:OK_SCRIPT_FRAMEWORK_SOURCE = Join-Path $FrameworkCheckout "ok/feature/FeatureSet.py"
& $ProjectPython python/tests/test_export_templates.py
```

`$FrameworkCheckout` 与 `$ProjectPython` 由复核者设置为实际框架检出目录及项目解释器。未配置原生源码导致的 skipped 不能当成原生对照通过。
