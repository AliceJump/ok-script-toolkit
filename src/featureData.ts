import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { cocoFeatureFiles, splitFeatureFolders } from './cocoFeaturePath';
import { templatesDirectory } from './projectConfig';
import { readImageHeaderSize } from './cocoAnnotationData';
import { parseSplitTemplateFilename, roundTemplateCoordinate } from './splitTemplateFormat';

/** COCO 中一个 feature 模板条目：来源原图 + 裁剪框 */
export interface FeatureTemplate {
  name: string;
  imagePath: string; // Runtime image: an atlas page or a complete Split crop.
  bbox: [number, number, number, number]; // Crop coordinates within imagePath, never authoring coordinates.
  width: number;
  height: number;
  /** Runtime source group; exports may originate from a different authoring root. */
  sourceRoot?: string;
}

/**
 * 访问器侧刷新的最小扫描间隔（ms）。
 * 补全/hover 会对每个模板名各调一次 entry()，不节流时每次按键产生
 * 上千次 existsSync/statSync；文件变化由 watcher 的 force 刷新保证。
 */
const ACCESSOR_SCAN_INTERVAL_MS = 300;

/** 解析 assets/coco_annotations.json（COCO 格式）为 feature -> 模板映射 */
export class FeatureData {
  private rootDir: string;
  private cache = new Map<string, FeatureTemplate>();
  private sourceSignature = '';
  private lastScanMs = 0;

  constructor(root: vscode.WorkspaceFolder | string | undefined) {
    this.rootDir = typeof root === 'string' ? root : root ? root.uri.fsPath : '';
  }

  setRoot(rootDir: string): void {
    this.rootDir = rootDir;
    this.cache.clear();
    this.sourceSignature = '';
    this.lastScanMs = 0;
  }

  /** 需要扫描的 coco 标注文件列表（运行时模板库） */
  private cocoFiles(): string[] {
    // 取值链：项目约定 `templates.cocoAnnotations` > config.py 的
    // `template_matching.coco_feature_json` > 依次探测两个候选（改动前的行为）。
    // 见 `cocoFeaturePathPure.ts`：config.py 的值才是 ok 框架真正加载的那份库，
    // 实测有项目把它放在 `assets/coco_detection.json`（旧硬编码探测找不到）。
    return cocoFeatureFiles(this.rootDir);
  }

  refresh(force = false): void {
    if (!this.rootDir) return;
    const now = Date.now();
    if (!force && now - this.lastScanMs < ACCESSOR_SCAN_INTERVAL_MS) return;
    this.lastScanMs = now;
    const folders = splitFeatureFolders(this.rootDir);
    const customRoot = path.join(this.rootDir, 'ok_tasks');
    const customCoco = path.join(customRoot, 'assets', 'coco_annotations.json');
    // Apply lower-priority custom assets first, then the main application. Within
    // each source, Split replaces COCO without changing the feature's identity.
    const sources = [
      { root: customRoot, coco: [customCoco], folder: folders.custom },
      { root: this.rootDir, coco: this.cocoFiles().filter(file => path.resolve(file) !== path.resolve(customCoco)), folder: folders.main },
    ];
    const version = (file: string): string => {
      try { const s = fs.statSync(file); return `${file}:${s.mtimeMs}:${s.ctimeMs}:${s.size}`; }
      catch { return `${file}:missing`; }
    };
    const snapshots = sources.map(source => {
      let images: string[] = [];
      if (source.folder) {
        try { images = fs.readdirSync(source.folder, { withFileTypes: true })
          .filter(entry => entry.isFile()).map(entry => path.join(source.folder!, entry.name)).sort(); }
        catch { /* The first export may not exist yet. */ }
      }
      return { ...source, images };
    });
    const signature = JSON.stringify(snapshots.map(source => [source.root, source.folder,
      ...source.coco.map(version), ...source.images.map(version)]));
    if (!force && signature === this.sourceSignature) return;
    this.sourceSignature = signature;
    this.cache.clear();
    for (const source of snapshots) {
      for (const cocoPath of source.coco) {
        try { this.loadCoco(cocoPath, JSON.parse(fs.readFileSync(cocoPath, 'utf-8')), source.root); }
        catch { /* Invalid/missing runtime COCO must not disable Split previews. */ }
      }
      this.loadSplit(source.images, source.root);
    }
  }

  private loadCoco(cocoPath: string, data: any, sourceRoot: string): void {
    if (!data || typeof data !== 'object') return;
    const cocoFolder = path.dirname(cocoPath);
    const imageMap = new Map<number, string>();
    for (const img of data['images'] ?? []) {
      if (img && typeof img.id === 'number' && typeof img.file_name === 'string') {
        imageMap.set(img.id, path.join(cocoFolder, img.file_name));
      }
    }
    const categoryMap = new Map<number, string>();
    for (const cat of data['categories'] ?? []) {
      if (cat && typeof cat.id === 'number' && typeof cat.name === 'string') {
        categoryMap.set(cat.id, cat.name);
      }
    }
    for (const ann of data['annotations'] ?? []) {
      const name = categoryMap.get(ann?.category_id);
      const imagePath = imageMap.get(ann?.image_id);
      if (!name || !imagePath || !Array.isArray(ann?.bbox) || ann.bbox.length < 4) continue;
      const [x, y, w, h] = ann.bbox.map((n: number) => Math.round(n));
      if (w <= 0 || h <= 0) continue;
      this.cache.set(name, {
        name,
        imagePath,
        bbox: [x, y, w, h],
        width: w,
        height: h,
        sourceRoot,
      });
    }
  }

  private loadSplit(files: readonly string[], sourceRoot: string): void {
    const entries = new Map<string, FeatureTemplate>();
    for (const imagePath of files) {
      const info = parseSplitTemplateFilename(path.basename(imagePath));
      const size = info ? readImageHeaderSize(imagePath) : undefined;
      if (!info || !size || size.width < 1 || size.height < 1 ||
          info.x + size.width > info.referenceWidth || info.y + size.height > info.referenceHeight ||
          entries.has(info.name)) return; // The framework rejects this entire split source.
      entries.set(info.name, { name: info.name, imagePath,
        bbox: [0, 0, size.width, size.height], width: size.width, height: size.height, sourceRoot });
    }
    for (const [name, entry] of entries) this.cache.set(name, entry);
  }

  names(): string[] {
    this.refresh();
    return [...this.cache.keys()].sort();
  }

  entry(name: string): FeatureTemplate | undefined {
    this.refresh();
    return this.cache.get(name);
  }

  /** 返回全部模板（供后台预热裁剪缓存） */
  all(): FeatureTemplate[] {
    this.refresh();
    return [...this.cache.values()];
  }

  /** 工作区根目录（供原图映射等使用） */
  get root(): string {
    return this.rootDir;
  }
}

/* ---------------- ok_templates/coco_annotations.json 反查（原图 + 标注） ---------------- */

export interface OkTemplateCocoEntry {
  imagePath: string; // ok_templates 下的原图绝对路径
  bbox: [number, number, number, number]; // [x, y, w, h] — ok_templates COCO 中的标注坐标
  sourceRoot: string;
}

const okTplCocoIndexes = new Map<string, okTplCocoIndexData>();
const OK_TPL_COCO_TTL_MS = 30_000;

interface okTplCocoIndexData {
  builtAt: number;
  signature: string;
  byName: Map<string, OkTemplateCocoEntry[]>;
}

/**
 * 读取 `<模板目录>/coco_annotations.json`，按模板名反查原图路径 + bbox。
 * 同时扫描 `ok_tasks/<模板目录>/coco_annotations.json`（扩展库）。
 * 模板目录名可配（默认 `ok_templates`，见 `projectConfig.templatesDirectory`）。
 * 结果按 TTL 缓存过期，避免标注修改后一直用旧索引。
 */
function getOkTemplateCocoIndex(rootDir: string, includeCustom: boolean, splitGeometry = false): Map<string, OkTemplateCocoEntry[]> {
  // 目录名可配，所以缓存键必须带上它 —— 否则改了 `templates.directory` 后
  // 仍会命中按旧目录名建的索引，表现为"改了设置不生效"（静默）。
  const roots = includeCustom ? [rootDir, path.join(rootDir, 'ok_tasks')] : [rootDir];
  const sources = roots.map(sourceRoot => ({ sourceRoot, directory: path.join(sourceRoot, templatesDirectory(sourceRoot)) }));
  const cacheKey = JSON.stringify([sources, splitGeometry]);
  const signature = JSON.stringify(sources.map(({ directory }) => {
    try {
      const stat = fs.statSync(path.join(directory, 'coco_annotations.json'));
      return [directory, stat.mtimeMs, stat.ctimeMs, stat.size];
    } catch { return [directory, 'missing']; }
  }));
  const hit = okTplCocoIndexes.get(cacheKey);
  if (hit && hit.signature === signature && Date.now() - hit.builtAt < OK_TPL_COCO_TTL_MS) return hit.byName;
  if (hit) okTplCocoIndexes.delete(cacheKey);

  const byName = new Map<string, OkTemplateCocoEntry[]>();
  for (const { sourceRoot, directory: dir } of sources) {
    const cocoPath = path.join(dir, 'coco_annotations.json');
    try {
      if (!fs.existsSync(cocoPath)) continue;
      const data = JSON.parse(fs.readFileSync(cocoPath, 'utf-8'));
      if (!data || typeof data !== 'object') continue;

      const imageMap = new Map<number, string>();
      for (const img of data['images'] ?? []) {
        if (img && typeof img.id === 'number' && typeof img.file_name === 'string') {
          imageMap.set(img.id, path.join(dir, img.file_name));
        }
      }
      const categoryMap = new Map<number, string>();
      for (const cat of data['categories'] ?? []) {
        if (cat && typeof cat.id === 'number' && typeof cat.name === 'string') {
          categoryMap.set(cat.id, cat.name);
        }
      }
      for (const ann of data['annotations'] ?? []) {
        const name = categoryMap.get(ann?.category_id);
        const imagePath = imageMap.get(ann?.image_id);
        if (!name || !imagePath || !Array.isArray(ann?.bbox) || ann.bbox.length < 4) continue;
        if (!ann.bbox.every((n: unknown) => typeof n === 'number' && Number.isFinite(n))) continue;
        const [bx, by, bw, bh] = ann.bbox as number[];
        const [x, y, w, h] = splitGeometry
          ? [roundTemplateCoordinate(bx), roundTemplateCoordinate(by),
            roundTemplateCoordinate(bx + bw) - roundTemplateCoordinate(bx),
            roundTemplateCoordinate(by + bh) - roundTemplateCoordinate(by)]
          : [bx, by, bw, bh].map(Math.round);
        if ((splitGeometry && (x < 0 || y < 0)) || w <= 0 || h <= 0) continue;
        const entries = byName.get(name) ?? [];
        entries.push({ imagePath, bbox: [x, y, w, h], sourceRoot });
        byName.set(name, entries);
      }
    } catch {
      // 坏文件跳过
    }
  }
  okTplCocoIndexes.set(cacheKey, { builtAt: Date.now(), signature, byName });
  return byName;
}

/**
 * 按模板名从 ok_templates/coco_annotations.json 反查原图路径和标注 bbox。
 * 返回 undefined 表示该模板在 ok_templates 中没有对应标注。
 */
export function findOkTemplateCocoEntry(
  rootDir: string,
  name: string,
  sourceRoot?: string,
): OkTemplateCocoEntry | undefined {
  if (!rootDir) return undefined;
  return getOkTemplateCocoIndex(sourceRoot ?? rootDir, sourceRoot === undefined).get(name)?.[0];
}

/** Resolve the current original without assuming that a runtime output folder owns its authoring data. */
export function findRuntimeTemplateSource(
  rootDir: string,
  name: string,
  runtimeImagePath?: string,
): OkTemplateCocoEntry | undefined {
  if (!rootDir) return undefined;
  const split = runtimeImagePath ? parseSplitTemplateFilename(path.basename(runtimeImagePath)) : undefined;
  // Packed exports keep the existing main-project-first name lookup.
  if (!split || split.name !== name) return findOkTemplateCocoEntry(rootDir, name);
  const seen = new Set<string>();
  const candidates = (getOkTemplateCocoIndex(rootDir, true, true).get(name) ?? []).filter(entry => {
    try {
      if (!fs.statSync(entry.imagePath).isFile()) return false;
      const key = JSON.stringify([fs.realpathSync(entry.imagePath), entry.bbox]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    } catch { return false; }
  });
  // A single original remains editable after its source box changes, even before re-exporting.
  if (candidates.length <= 1) return candidates[0];
  const crop = readImageHeaderSize(runtimeImagePath!);
  if (!crop || crop.width <= 0 || crop.height <= 0
    || split.x + crop.width > split.referenceWidth || split.y + crop.height > split.referenceHeight) return undefined;
  const matches = candidates.filter(entry => {
    const source = readImageHeaderSize(entry.imagePath);
    const [x, y, w, h] = entry.bbox;
    return source?.width === split.referenceWidth && source.height === split.referenceHeight
      && x === split.x && y === split.y && w === crop.width && h === crop.height;
  });
  return matches.length === 1 ? matches[0] : undefined;
}
