# Template export and original-image navigation

Publish **Template** resources from the annotation manager, choose a format, then select `assets` or `ok_tasks/assets` and an enum path. Original screenshots and `coco_annotations.json` in the authoring directory remain the editable source; publishing produces runtime assets.

## Split templates

**Split templates (recommended)** uses the same format as ok-script's `generate_templates` and `read_feature_crops`. For a 1920×1080 screenshot and a `confirm` box of `[1480, 920, 160, 48]`, the exported file is:

```text
assets/templates/confirm_1920x1080_1480_920.png
```

The PNG itself is 160×48. Each template has its own image: reference dimensions and position are in the filename, while crop dimensions come from the image. There is no per-image JSON. Do not rename these files or put JSON, enum modules, or other ordinary files in `templates`; the framework validates every ordinary file there.

- Feature names are preserved, including Unicode, spaces, and underscores. Invalid filenames fail instead of silently renaming features.
- Fractional boxes use Python's endpoint rounding, including ties-to-even. Reference dimensions come from the actual screenshot.
- Names beginning with `box_` produce white images of the same crop size to retain region geometry.
- Duplicate names are deduplicated only when filename, dimensions, and pixels agree. Other duplicates and case-folding collisions block export.
- Re-export replaces current templates and removes obsolete crops while preserving subdirectories. Cancellation is available during validation and staging; once committing starts, publication finishes or attempts rollback. If rollback also fails, some new output may remain and the error identifies retained backups for recovery.
- The filesystems holding Split output and enum files must support hard links. Publication checks each actual destination directory before changing existing output; a failed check preserves existing files and reports an error. External changes detected during commit stop replacement. Files that cannot be restored automatically are retained, with their locations included in the error.
- After a failed publication, rollback attempts to restore previous output and retains captured new files. Captured files are retained even when they still match this export, preserving later writes through other processes' open handles. Successful restoration is reported explicitly, along with the captured files' locations. Externally substituted directories, links, and other entries are also preserved. A captured entry that cannot be returned safely remains in quarantine, with its original and retained paths reported. Successful publication still cleans up staging files normally.
- After committing, old crop and enum backups are checked again before cleanup. Changed or unverifiable backups are retained with a warning that templates have already been published; the new output is not rolled back. Pause external tools that keep old file handles open for writing during publication. Arbitrarily late writes after the final check cannot be coordinated atomically and are outside this commit boundary's protection.
- Original screenshots, authoring COCO, and legacy runtime COCO assets remain intact. Enum files must stay outside both the Split directory and the authoring directory.

The framework defaults to `assets/templates` for the main application. A project can declare its runtime path:

```python
'template_matching': {
    'template_folder': 'assets/templates',
}
```

IDE readers honor this declaration; explicit `None` or an empty string disables the main Split source. `ok_tasks/assets/templates` remains a separate custom-script source. Split overrides COCO within a source, and the main application takes precedence over custom scripts. The publishing dialog offers `assets` and `ok_tasks/assets`, and re-reads configuration before writing to verify the selected destination. If the main Split source is disabled or its declared path does not resolve to the same physical directory as `assets/templates`, choosing `assets` shows an explanation and returns to destination selection. Directory links resolving to that same directory are accepted. Otherwise, choose `ok_tasks/assets`, or first align the main project's configuration with the publication path.

A failed configuration probe also blocks main-project Split publication rather than assuming the default path. Fix the interpreter or configuration, or select the fixed custom-script target. Every ordinary file in a Split source must satisfy the framework's rules, including hidden files, and images must decode fully. Invalid sources produce a diagnostic and their Split templates are not loaded; invalid files are not silently ignored. A corrupt image cannot override an available same-name COCO template.

Both export formats check the enum path and prevent writes into an active main or custom-script Split directory. Publication uses the enum class name reviewed during configuration. If the enum file changes after confirmation, the flow asks you to review the export options again. JetBrains background publication loads the selected project and authoring directory independently, so a late refresh in another panel cannot replace the publication's source data.

Runtime configuration is probed again after staging and restoration preflights finish and before the first published file is replaced, so a source changed during rendering stops the old destination's commit. Reconfiguring an invalid plan also offers the format choice again. The final configuration check and filesystem commit do not share a cross-process lock; external tools must pause runtime-configuration writes during publication. Combined Template and position publication checks the whole group's project and options before the first write and after a position overwrite confirmation. If templates become invalid after positions have published, the remaining publication stops with an explicit partial-completion message; templates are never independently switched to another project. Combined publication does not provide cross-resource rollback.

## Originals, previews, and editing

Runtime previews crop `[0, 0, crop width, crop height]` from the exported PNG. They never apply original screenshot coordinates a second time. Original-image navigation and annotation editing resolve the feature name against current authoring COCO.

Originals may belong to the main project or `ok_tasks`. Every named candidate must match actual original dimensions, encoded position and crop size, even if only one candidate remains. Repeated reads of the same record in one physical authoring COCO through path aliases count as one source; independent annotation records remain distinct even when their original or rounded boxes match; an unresolved ambiguity reports that a source cannot be located instead of opening a guessed image. This also supports publishing main-project annotations into `ok_tasks/assets`. Source edits update reverse lookup immediately. If a changed box no longer matches the old runtime template, export again before navigating from that template, or edit the original directly through annotation management. Runtime previews remain available without authoring files, but editing the original annotation requires those files.

Split navigation focuses the source annotation by ID, so multiple boxes with the same name on one original remain distinct. If that annotation no longer exists, the editor does not fall back to the first box with the same name.

This resolves the **unique matching annotation in the current authoring COCO**. Native Split files contain names, dimensions, coordinates, and crop pixels, but no export-time COCO identity or historical annotation ID. If an original annotation is deleted and another image later has the same feature name, actual dimensions, box position, and box size, this format alone cannot distinguish the two historical sources; navigation can resolve to the later matching entry. Preserve the corresponding version of the originals and authoring COCO when historical provenance matters, and export again after changing sources. Stale-card checks prevent opening a different current index entry; they do not establish provenance across historical versions.

VS Code can edit the matched authoring directory. References outside that directory, such as `../` image paths, open in the image viewer with the annotation source shown, avoiding writes to a different same-name image record. The JetBrains unified editor is bound to the current project’s authoring COCO: when a matching annotation belongs to another COCO file, its original opens in the IDE image viewer even if both files reference the same image. Editing requires opening the annotation’s owning project. Main-project originals published into `ok_tasks/assets` are unaffected by this restriction.

## Packed COCO compatibility

**Packed COCO (legacy)** still creates `images/*.png` and one `coco_annotations.json` for existing COCO consumers or older framework versions. Selecting a format does not rewrite game code, framework configuration, or authoring data.

With the default directory layout, Packed COCO leaves the separate Split directory intact. Publication is blocked if any active Split source overlaps the `images` or `coco_annotations.json` paths that Packed replaces, including path aliases. Choose another target or adjust the runtime source. For example, `template_folder = 'assets/images/runtime'` prevents Packed publication into `assets`. When the directories do not overlap and the selected Split source contains templates, the dialog explains that matching Split names still take precedence and offers to continue or cancel. Conversely, after publishing Split, names missing from Split may still load from COCO while that legacy source remains enabled. A complete migration requires adjusting `coco_feature_json` as appropriate for the project.

Packed also preflights hard-link support and restoration of an existing enum when generating the optional enum outside `images`, such as the default `assets/LabelEnum.py`. A failed check stops publication and preserves old output. Leave the enum path empty to skip enum generation and this preflight. Existing configurations that install the enum with a regular `images` directory also skip that hard-link preflight, while still checking the reviewed enum version. Aliases are classified by their physical location. If `images` itself is a directory link and the enum is physically inside it, publication stops before writing; choose another enum path or a regular directory. An enum path that traverses a link inside `images` is also blocked because replacing that directory would break the configured path; select the enum's actual path instead. Verifiably stable aliases outside `images` remain supported. When JetBrains cannot inspect an intermediate directory reparse target, such as a Windows junction, it requires the actual enum path because it cannot establish that the path avoids links removed by replacement. This does not restrict junctions used as Split output directories.

If the main configuration probe fails, Packed publication stops for every target. Fix the interpreter or configuration and probe again to establish that the main Split source does not overlap the output. Split publication into the fixed `ok_tasks/assets` target remains available. A known invalid active Split directory must be repaired first; it is not treated as an absent Split source.

Format references: [ok-script Split documentation](https://github.com/ok-oldking/ok-script/blob/a25fb610d4fe8203099134403f6501b1ed579fcc/docs/feature-crops.md) and [exporter and loader](https://github.com/ok-oldking/ok-script/blob/a25fb610d4fe8203099134403f6501b1ed579fcc/ok/feature/FeatureSet.py).
