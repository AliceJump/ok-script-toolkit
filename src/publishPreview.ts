import * as fs from 'fs';
import * as path from 'path';
import { parseSplitTemplateFilename, TemplateExportFormat } from './splitTemplateFormat';

/** Compare names only within the selected output; authoring/runtime coordinates differ. */
export interface PublishPreviewInput {
  template?: {
    format: TemplateExportFormat;
    targetLabel: string;
    enumPath?: string;
    draftNames: string[];
    publishedNames?: string[];
  };
  position?: {
    format: 'json' | 'python';
    files: string[];
    rect: boolean;
    point: boolean;
  };
}

export type PreviewRowKind = 'file' | 'add' | 'keep' | 'remove';

export interface PreviewRow {
  kind: PreviewRowKind;
  label: string;
}

export interface PublishPreview {
  files: PreviewRow[];
  templates: PreviewRow[];
  counts: { add: number; keep: number; remove: number };
  comparisonAvailable: boolean;
}

/** Missing output is empty; unreadable existing output has an unknown name set. */
export function readPublishedTemplateNames(targetFolder: string, format: TemplateExportFormat): string[] | undefined {
  const target = path.join(targetFolder, format === 'split' ? 'templates' : 'coco_annotations.json');
  try {
    if (format === 'split') {
      const names: string[] = [];
      for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        if (entry.isDirectory()) continue; // Split replaces top-level crops, preserving subfolders.
        const parsed = entry.isFile() ? parseSplitTemplateFilename(entry.name) : undefined;
        if (!parsed) return undefined;
        names.push(parsed.name);
      }
      return [...new Set(names)].sort();
    }
    const coco = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!Array.isArray(coco.annotations) || !Array.isArray(coco.categories)) return undefined;
    const used = new Set(coco.annotations.map((annotation: { category_id: unknown }) => annotation.category_id));
    const names = coco.categories.filter((category: { id: unknown }) => used.has(category.id))
      .map((category: { name: unknown }) => category.name);
    return names.every((name: unknown) => typeof name === 'string') ? [...new Set<string>(names)].sort() : undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : undefined;
  }
}

export function buildPublishPreview(input: PublishPreviewInput): PublishPreview {
  const files: PreviewRow[] = [];
  const templates: PreviewRow[] = [];
  const counts = { add: 0, keep: 0, remove: 0 };
  if (input.template) {
    const t = input.template;
    const target = t.targetLabel.replace(/[\\/]+$/, '');
    if (t.format === 'split') files.push({ kind: 'file', label: `${target}/templates/` });
    else {
      files.push({ kind: 'file', label: `${target}/coco_annotations.json` });
      files.push({ kind: 'file', label: `${target}/images/` });
    }
    if (t.enumPath) files.push({ kind: 'file', label: t.enumPath });
    const draft = [...new Set(t.draftNames)].sort((a, b) => a.localeCompare(b));
    const published = new Set(t.publishedNames);
    const draftSet = new Set(draft);
    for (const name of t.publishedNames === undefined ? [] : draft) {
      const kind: PreviewRowKind = published.has(name) ? 'keep' : 'add';
      counts[kind] += 1;
      templates.push({ kind, label: name });
    }
    for (const name of [...published].sort((a, b) => a.localeCompare(b))) {
      if (draftSet.has(name)) continue;
      counts.remove += 1;
      templates.push({ kind: 'remove', label: name });
    }
  }
  if (input.position) {
    for (const f of input.position.files) files.push({ kind: 'file', label: f });
  }
  return { files, templates, counts, comparisonAvailable: !input.template || input.template.publishedNames !== undefined };
}
