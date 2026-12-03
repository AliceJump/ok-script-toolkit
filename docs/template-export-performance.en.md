# Template export performance measurements

Measured on **2026-12-03, Beijing time**. This report compares v1.29.0 with a performance candidate. The version number was unchanged and the candidate had not been released when measured.

Across three datasets on this machine, median repeated-export time in the real VS Code export service fell by **15.2%–56.4%**. All 96 uninstrumented calls succeeded, source contents remained unchanged, and baseline/candidate PNG and JSON output digests matched for every dataset and format. First-export gains varied; Endfield Packed improved by only about 1%, which does not establish a meaningful speedup.

[Export behavior and limits](template-export.en.md) · [Chinese version](template-export-performance.md) · [Sanitized per-round JSON](benchmarks/template-export-20261203.json)

## Versions and measured scope

| Role | Code revision |
| --- | --- |
| Baseline, v1.29.0 | [`8a1182ce9e0b0da69be8fced736920e00ab18ebe`](https://github.com/AliceJump/ok-script-toolkit/commit/8a1182ce9e0b0da69be8fced736920e00ab18ebe) |
| Performance candidate | [`a7ac0cc8fcf7bc56161246e232f77cc4b44a3f86`](https://github.com/AliceJump/ok-script-toolkit/commit/a7ac0cc8fcf7bc56161246e232f77cc4b44a3f86) |

The changes are tracked in [parent PR #55](https://github.com/AliceJump/ok-script-toolkit/pull/55) and [JetBrains PR #48](https://github.com/AliceJump/ok-script-toolkit-jetbrains/pull/48). The 96-call main comparison below uses the compiled VS Code `TemplateAssetData.saveToAssets` service, its default production renderer, and the project's actual Python, framework, and image dependencies. Only the VS Code configuration/localization shell is stubbed; the exporter and codecs are not replaced. This does not measure a complete IDE UI interaction. JetBrains service-level measurements are reported separately.

## Environment and datasets

The machine has an Intel Core i7-12700H (14 cores, 20 threads), 15.7 GiB RAM, and Windows 11 build 22631. Runtimes: Node 22.15.1, Python 3.12.14, ok-script 3.0.14, OpenCV 4.12.0.88, NumPy 2.2.6, and Pillow 12.3.0. Both revisions use the same project interpreter and dependencies.

| Short name / dataset identifier | Input type | Used images / annotations | Referenced image bytes |
| --- | --- | ---: | ---: |
| GF / `gf2-small` | Existing Girls' Frontline 2 packed pages: two 1080p, one 1440p | 3 / 13 | 60,198 |
| AP / `azur-authoring` | Original OK-AzurPromilia screenshots, all 1920×1080; 41 of 50 images are referenced | 41 / 59 | 79,452,979 |
| EF / `endfield-packed-source` | Existing Endfield packed pages: thirteen 1080p, three 1440p, four 4K | 20 / 292 | 2,591,729 |

Packed pages and original screenshots differ in compression and useful-pixel distribution. Annotation counts or encoded byte counts alone do not predict export time. COCO and per-batch source snapshot digests are included in the JSON; public records contain no personal paths or original screenshots.

## Method

1. Prepare identical input copies and separately compile the two exact revisions. Use an independent empty output directory for each batch, with enum generation disabled.
2. For each dataset/format pair, run four batches in **baseline, candidate, candidate, baseline (ABBA)** order. Each batch starts a new Node process and performs four exports. Its service instance and host dimension cache are reused; every export still starts a real Python child process.
3. Each revision/case contributes **two first-export samples** and **six repeated-export samples** from rounds 2–4. Report their medians separately. The total is `3 × 2 × 4 × 4 = 96` calls.
4. Time only `saveToAssets` wall time, including Python startup, staging, validation, and publication. Exclude input copying/loading, the benchmark's integrity hashes, and UI interaction. The main comparison has no phase instrumentation.
5. Outside timing, verify source file lists and complete content digests, plus output file lists and complete PNG/JSON digests. All 96 calls succeeded, sources remained unchanged, and baseline/candidate output digests matched within each case.

A separate integrity check compared 76 files in the three original projects and 76 isolated copies with their initial records. All 152 complete SHA checks matched.

“First” means the first export in a fresh Node process. Integrity reads before timing warm the filesystem cache, so this is not a cold-disk test. Repeated rounds include handling existing output. The sample is small: medians describe this run rather than statistical significance, and the JSON retains individual values and repeat ranges. Recorded Node CPU time excludes Python CPU; conclusions use wall time.

## Uninstrumented results

Times are in milliseconds. Repeat reduction is `1 - candidate repeat median / baseline repeat median`.

| Case | Baseline first | Candidate first | Baseline repeat | Candidate repeat | Repeat reduction |
| --- | ---: | ---: | ---: | ---: | ---: |
| GF Split | 534.5615 | 406.263 | 523.547 | 382.977 | 26.8% |
| GF Packed | 667.991 | 646.7175 | 639.4135 | 486.205 | 24.0% |
| AP Split | 5277.015 | 3751.0925 | 5280.310 | 2304.059 | 56.4% |
| AP Packed | 3596.817 | 3188.463 | 3551.0575 | 3010.398 | 15.2% |
| EF Split | 3332.7285 | 2311.5465 | 3606.344 | 1976.321 | 45.2% |
| EF Packed | 4025.236 | 3980.8945 | 3949.822 | 2732.026 | 30.8% |

AP and EF Split first-export times fell by about 28.9% and 30.6%. Later exports can also reuse verified dimensions and retain unchanged PNG files. EF Packed's first-export difference is only about 44 ms (1.1%); GF Packed also has a small first-export difference. Their repeated-export gains should not be applied to those first exports.

## Changes under test

| Scope | Change | Checks and behavior retained |
| --- | --- | --- |
| VS Code and JetBrains hosts | At most 1,024 cached dimensions from successful full decodes, without retained pixels | Read complete bytes and hash every time; fully decode new content; compare actual RGB for duplicate non-`box_` labels |
| Split publication in both hosts | Keep native PNGs whose names match exactly and whose contents are unchanged | Full revision checks after the final callback and after a mixed commit; renames, stale removal, enums, and actual changes retain transactions and rollback |
| VS Code Split | Overlap host validation and native staging after source digests and quick preflight checks | Publish only after both succeed; wait for child exit on failure/cancellation; add no async gap at the end of a successful commit |
| Shared Python Packed helper | Up to 128 MiB of copied preflight pixels, consumed once by the corresponding native temporary file | Complete SHA, stable file reads, matching flags and ASCII/Unicode reading routes; misses use the original decoder |

Native export still runs every time. PNG compression parameters, metadata, page assignment, and JSON formatting are unchanged. Dimension caches retain no pixels; the Packed pixel cache lives only within one Python request. Source checks, enum revisions, physical-path checks, and existing recovery behavior remain in place. Path checks do not provide cross-process atomic isolation; see the export documentation for the boundaries.

Implementation entry points: [Split host](../src/splitTemplateExport.ts), [dimension validation cache](../src/templateImageValidation.ts), and [shared Python helper](../python/export_templates.py).

## Phase diagnostics and the cache budget

These are separate instrumented diagnostic runs used to locate bottlenecks and choose a budget. They are **not included in the 96-call comparison above**. Some timings include other phases and must not be added to obtain total duration.

The following phase observations are recorded in the JSON's `phase_diagnostics`, using one baseline round-2 sample for each case, separately from the main comparison and budget experiment:

- AP Split baseline host decoding totaled about **2820 ms**, with a Python child duration of about **1784 ms**. Overlap mainly applies to source validation and native generation; native output validation still waits for generation to finish.
- EF Packed native PNG encoding took about **1577 ms**, or **59.8%** of the **2636 ms** Python child-process duration in that run. Preserving native encoded bytes leaves this work even after duplicate decoding is reduced.

The Packed pixel-budget comparison ran the baseline and candidate budgets of 0, 64, 128, and 256 MiB on AP and EF, with two exports each (the first and one repeat): 20 calls with matching native output digests. The table selects the baseline and the 128/256 MiB decision points; all records are in the JSON's `packed_cache_diagnostics`. Round-2 duration is a single observation. The working-set column takes the higher Python process peak from the two rounds for that configuration. Actual decode counts include preflight and native reads.

| Dataset | Cache budget | Round-2 duration (ms) | Actual decodes | Python peak working set (MiB) |
| --- | ---: | ---: | ---: | ---: |
| AP | Uncached baseline | 3573.658 | 82 | 71.1 |
| AP | 128 MiB | 3088.947 | 61 | 178.2 |
| AP | 256 MiB | 2585.106 | 41 | 293.7 |
| EF | Uncached baseline | 3961.829 | 40 | 149.3 |
| EF | 128 MiB | 2716.170 | 31 | 248.9 |
| EF | 256 MiB | 2600.337 | 20 | 328.2 |

In this round-2 comparison, the 256 MiB budget saved a further roughly 504 ms for AP while increasing peak working set by about 115.4 MiB. EF gained only about 116 ms while peak working set increased by about 79.3 MiB. This candidate uses **128 MiB** to limit extra memory. The limit covers only pixels retained by the cache, excluding the current decoded image, native canvas, and temporary copies; it is not a process-memory limit.

## Editing one annotation box

AP and EF each ran four additional rounds per revision: original state → increase the width of one uniquely named non-`box_` annotation by one pixel → restore → apply the same edit again. Each round reloads the original data before applying its intended edit, without saving source COCO. Editing and integrity checks are outside export timing. The edit entry points differ:

- AP changes in-memory annotations through the UI's `CocoAnnotationData.setAnnotationsForImage` API.
- EF uses nested `images/N.png` source paths, which the current basename-oriented UI setter does not accept. After the production `readTemplateSourceImage` path and file-identity checks, the experiment changes only the selected annotation's bbox/area in the public in-memory model, leaves other fields unchanged, and calls the same default `saveToAssets`. This is a real export after a model edit, not a UI-setter test.

| Split dataset / phase | Baseline (ms) | Candidate (ms) |
| --- | ---: | ---: |
| AP, round 1, original state | 5231.371 | 3708.864 |
| AP, median of rounds 2–4, state transitions | 5238.232 | 2318.009 |
| EF, round 1, original state | 3444.744 | 2308.131 |
| EF, median of rounds 2–4, state transitions | 3765.557 | 2024.878 |

Each AP transition changes exactly one of 59 PNGs, leaving 58 byte-identical files; EF changes one of 292 PNGs, leaving 291 unchanged. The baseline replaces every unchanged PNG's old inode each time. The candidate retains all 58 and 291 respectively. Complete output digests agree between revisions for the same state, and restoring the original state restores the same bytes. Source images and on-disk COCO remain unchanged. Median state-transition time fell by about 55.7% for AP and 46.2% for EF. These 16 additional calls are separate from the main 96-call ABBA comparison.

## JetBrains service-level measurements

This experiment uses `TemplateAssetDataService → FrameworkTemplateExport.run → PythonScriptRunner.runSync` from the real plugin JAR and invokes the actual project Python. The harness explicitly selects the same project interpreter and each revision's Python export helper, bypassing IDE interpreter discovery. Only six required platform APIs use small shells: `Project`, `Logger`, `Application`, `ApplicationManager`, `DynamicBundle`, and the `Service` annotation. Business implementations, source/destination guards, image codecs, native rendering, and transactional publication are unchanged.

The baseline JAR comes from the official v1.29.0 child revision [`9f3ccf3`](https://github.com/AliceJump/ok-script-toolkit-jetbrains/commit/9f3ccf310be42dce7dacc09f22b935cd950496e5); the candidate is [`0fafbef`](https://github.com/AliceJump/ok-script-toolkit-jetbrains/commit/0fafbefa69ffcc2ef5079a6172c003b19623e8d9). Both use JDK **23.0.1**, Kotlin stdlib **2.2.0**, Jackson **2.20.2**, and a **1 GiB** maximum JVM heap. This is recorded separately from the official JDK 21 CI environment.

AP/EF × Split/Packed × baseline/candidate uses eight independent JVMs with four consecutive exports each, totaling **32 calls**. Each case runs baseline then candidate, providing **one first-export sample and three repeat samples** per revision. This is neither ABBA nor a complete IDE UI timing. The timer covers the complete production `saveToAssets`; service loading, benchmark hashes, cross-version file comparisons, and report writes are excluded. Filesystem caches are not flushed. These samples are not pooled with the VS Code 96-call comparison.

Times are in milliseconds. First-export values are single observations; repeat columns are medians of three rounds.

| Case | Baseline first | Candidate first | Baseline repeat | Candidate repeat | Repeat reduction |
| --- | ---: | ---: | ---: | ---: | ---: |
| AP Split | 5766.1315 | 5449.9431 | 5482.682 | 2084.5365 | 61.98% |
| AP Packed | 3359.6719 | 2939.0569 | 3203.8053 | 2734.4713 | 14.65% |
| EF Split | 3163.1152 | 3355.2815 | 3162.1909 | 1914.3591 | 39.46% |
| EF Packed | 3468.0035 | 3328.1884 | 3258.8841 | 2535.5731 | 22.20% |

All 32 exports succeeded, all eight JVM processes exited with code 0, and source digests stayed unchanged. Every case's eight baseline/candidate outputs match in content, including Packed JSON. File manifests, the digest format, JAR identities, and per-round records are in the JSON's `jetbrains_service_measurements`. The two hosts use different manifest encodings, so their aggregate digest strings cannot be compared directly.

EF Split's candidate first export was about **6.1% slower** in this single-sample observation. JetBrains first exports therefore did not all improve. Repeat gains also describe only this service-level environment with fixed dependencies; they exclude full IDE discovery, UI scheduling, and other plugin overhead.

## Validation scope and verification

Windows regression runs passed **67 Split tests** and **47 shared Python tests with no skips**. Parent candidate `a7ac0cc` passed [six CI jobs](https://github.com/AliceJump/ok-script-toolkit/actions/runs/47022338336); JetBrains candidate `0fafbef` passed [four CI jobs](https://github.com/AliceJump/ok-script-toolkit-jetbrains/actions/runs/47022346660), including the JDK 21 build and PyCharm 2026.3 Plugin Verifier. These establish the contracts and compatibility they cover, not performance results. Later changes require validation for their own HEAD.

JetBrains PR #48 was merged as [`f2cde4a`](https://github.com/AliceJump/ok-script-toolkit-jetbrains/commit/f2cde4a668aa48a4e5e1d03358ec1a944e72ea2d), with the same file tree as validated revision `0fafbef`. An independent package audit also checked the parent candidate VSIX and that JetBrains candidate ZIP: all 15 shared Python runtime files match byte for byte across packages and against Git source, and test files, `AGENTS.md`, and other development resources are excluded. Both packages still identify as 1.29.0; package verification does not mean a new version has been released.

Medians can be independently recalculated from the [per-round JSON](benchmarks/template-export-20261203.json). `paired_cases` contains 24 batches of four rounds. Group by dataset, format, and variant, then aggregate `first` and `repeat` separately. Check `success`, `source_unchanged`, child-exit records, and output digests within each case, not timing alone.

To repeat the experiment, prepare the same two revisions, fixed interpreter, and input copies; call the compiled `saveToAssets` service in the ABBA order above, using a fresh process and independent empty output for each batch. Retain raw round records and exclude input loading, editing, and integrity checks from timing. Temporary research scripts are not a supported repository interface. The source datasets are not public; tests on other inputs should record their dimensions, annotation counts, digests, and whether they are original screenshots or packed pages.

The repository's supported regression entry points can be run from its root using project Python with the required dependencies. Native comparisons also require a fixed framework-source checkout:

```powershell
npm ci
npm run compile
node scripts/test_image_decode.js
node scripts/test_split_template_export.js
node scripts/test_framework_template_export.js
$env:OK_SCRIPT_FRAMEWORK_SOURCE = Join-Path $FrameworkCheckout "ok/feature/FeatureSet.py"
& $ProjectPython python/tests/test_export_templates.py
```

Set `$FrameworkCheckout` and `$ProjectPython` to the actual framework checkout and project interpreter. Skips caused by an unset native-source path do not count as successful native comparisons.
