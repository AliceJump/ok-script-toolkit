import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { cocoFeatureFiles, cocoFeaturePlan, resourceProbeStatus, splitFeatureFolders } from './cocoFeaturePath';
import { isSupportedProject, templatesDirectory } from './projectConfig';
import { readImageHeaderSize } from './cocoAnnotationData';
import { decodeRgba, requireUnorientedSplitImage } from './imageDecode';
import { parseSplitTemplateFilename, roundTemplateCoordinate, SplitTemplateFilename } from './splitTemplateFormat';
import { tr } from './localization';

/** COCO 中一个 feature 模板条目：来源原图 + 裁剪框 */
export interface FeatureTemplate {
  name: string;
  imagePath: string; // Runtime image: an atlas page or a complete Split crop.
  bbox: [number, number, number, number]; // Crop coordinates within imagePath, never authoring coordinates.
  width: number;
  height: number;
  /** Runtime source group; exports may originate from a different authoring root. */
  sourceRoot?: string;
  /** Present only for entries loaded from a Split source, never inferred from a COCO image name. */
  referenceGeometry?: SplitTemplateFilename;
}

function splitTemplateFiles(folder: string): string[] {
  try {
    if (!fs.statSync(folder).isDirectory()) return [];
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
  return fs.readdirSync(folder, { withFileTypes: true }).filter(entry => {
    if (entry.isFile()) return true;
    if (!entry.isSymbolicLink()) return false;
    // Python's DirEntry.is_file follows links to ordinary files as well.
    try { return fs.statSync(path.join(folder, entry.name)).isFile(); }
    catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
      throw error;
    }
  }).map(entry => path.join(folder, entry.name)).sort();
}

interface DecodedImageSize {
  width: number;
  height: number;
}
interface DecodedImageVersion {
  version: string;
  size: DecodedImageSize;
}

class TemplateImageReadError extends Error {
  constructor(file: string, readonly retryable: boolean) {
    super(tr('Could not read template source image: {file}', { file }));
  }
}

function imageVersion(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
}

/** Cache only successfully decoded, stable file versions; failed reads remain retryable. */
function readDecodedImageSize(file: string, cache?: Map<string, DecodedImageVersion>): DecodedImageSize {
  let version: string;
  try {
    const stat = fs.statSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error('Not a regular image');
    version = imageVersion(stat);
  } catch { throw new TemplateImageReadError(file, true); }
  const hit = cache?.get(file);
  if (hit?.version === version) return hit.size;
  cache?.delete(file);
  let bytes: Buffer;
  try { bytes = fs.readFileSync(file); }
  catch { throw new TemplateImageReadError(file, true); }
  let size: DecodedImageSize | undefined;
  try {
    requireUnorientedSplitImage(bytes);
    const decoded = decodeRgba(bytes);
    size = { width: decoded.width, height: decoded.height };
  } catch { /* A stable but invalid image is distinct from an unavailable read. */ }
  try {
    if (imageVersion(fs.statSync(file, { bigint: true })) !== version) throw new Error('Image changed while reading');
  } catch { throw new TemplateImageReadError(file, true); }
  if (!size) throw new TemplateImageReadError(file, false);
  cache?.set(file, { version, size });
  return size;
}

function readSplitTemplateFiles(files: readonly string[], sourceRoot: string,
  imageSizes?: Map<string, DecodedImageVersion>): Map<string, FeatureTemplate> {
  const entries = new Map<string, FeatureTemplate>();
  for (const imagePath of files) {
    const info = parseSplitTemplateFilename(path.basename(imagePath));
    if (!info) throw new Error(tr('Split template folder contains an unsupported file: {file}', { file: imagePath }));
    // Only decodable pixels may shadow this source's usable Packed fallback.
    const size = readDecodedImageSize(imagePath, imageSizes);
    if (size.width < 1 || size.height < 1 ||
        info.x + size.width > info.referenceWidth || info.y + size.height > info.referenceHeight) {
      throw new Error(tr('Invalid split template geometry: {name}', { name: info.name }));
    }
    if (entries.has(info.name)) {
      throw new Error(tr('Multiple different split templates use the same name: {name}', { name: info.name }));
    }
    entries.set(info.name, { name: info.name, imagePath,
      bbox: [0, 0, size.width, size.height], width: size.width, height: size.height, sourceRoot, referenceGeometry: info });
  }
  return entries;
}

/** Validate the complete Split source before returning any entries. Missing folders are empty. */
export function readSplitTemplateSource(folder: string, sourceRoot = folder): Map<string, FeatureTemplate> {
  return readSplitTemplateFiles(splitTemplateFiles(folder), sourceRoot);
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
  private invalidCoco = new Set<string>();
  private reportedSplitErrors = new Map<string, string>();
  private reportedUnresolvedSplit = false;
  private decodedImageSizes = new Map<string, DecodedImageVersion>();

  constructor(root: vscode.WorkspaceFolder | string | undefined) {
    this.rootDir = typeof root === 'string' ? root : root ? root.uri.fsPath : '';
  }

  setRoot(rootDir: string): void {
    this.rootDir = rootDir;
    this.cache.clear();
    this.invalidCoco.clear();
    this.sourceSignature = '';
    this.lastScanMs = 0;
    this.reportedSplitErrors.clear();
    this.reportedUnresolvedSplit = false;
    this.decodedImageSizes.clear();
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
    if (folders.mainResolved === false && !this.reportedUnresolvedSplit) {
      void vscode.window.showWarningMessage(tr('Main Split template folder could not be determined statically from config.py. Use a literal path or a supported static path expression.'));
    }
    this.reportedUnresolvedSplit = folders.mainResolved === false;
    const customRoot = path.join(this.rootDir, 'ok_tasks');
    const customCoco = path.join(customRoot, 'assets', 'coco_annotations.json');
    const preferredCoco = cocoFeaturePlan(this.rootDir).preferred;
    // Apply lower-priority custom assets first, then the main application. Within
    // each source, Split replaces COCO without changing the feature's identity.
    const sources = [
      { root: customRoot, coco: [customCoco], folder: folders.custom },
      { root: this.rootDir, coco: this.cocoFiles().filter(file =>
        path.resolve(file) !== path.resolve(customCoco) ||
        (preferredCoco !== undefined && path.resolve(file) === path.resolve(preferredCoco))), folder: folders.main },
    ];
    let retryNeeded = false;
    const version = (file: string): string => {
      try {
        const s = fs.statSync(file, { bigint: true });
        return `${file}:${imageVersion(s)}`;
      }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') retryNeeded = true;
        return `${file}:${code ?? 'unavailable'}`;
      }
    };
    const snapshots = sources.map(source => {
      let images: string[] = [];
      let error: unknown;
      if (source.folder) {
        try { images = splitTemplateFiles(source.folder); }
        catch (failure) { error = failure; retryNeeded = true; }
      }
      return { ...source, images, error };
    });
    const signature = JSON.stringify(snapshots.map(source => [source.root, source.folder, String(source.error ?? ''),
      ...source.coco.map(version), ...source.images.map(version)]));
    if (!retryNeeded && signature === this.sourceSignature) return;
    const currentImages = new Set(snapshots.flatMap(source => source.images));
    for (const image of this.decodedImageSizes.keys()) {
      if (!currentImages.has(image)) this.decodedImageSizes.delete(image);
    }
    this.cache.clear();
    this.invalidCoco.clear();
    for (const folder of this.reportedSplitErrors.keys()) {
      if (!snapshots.some(source => source.folder === folder)) this.reportedSplitErrors.delete(folder);
    }
    for (const source of snapshots) {
      for (const cocoPath of source.coco) {
        try { this.loadCoco(cocoPath, JSON.parse(fs.readFileSync(cocoPath, 'utf-8')), source.root); }
        catch (error) {
          // Invalid/missing runtime COCO must not disable Split previews. Other IO failures may recover.
          const code = (error as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'ENOTDIR') this.invalidCoco.add(cocoPath);
          if (code && code !== 'ENOENT' && code !== 'ENOTDIR') retryNeeded = true;
        }
      }
      if (source.folder) {
        try {
          if (source.error) throw source.error;
          for (const [name, entry] of readSplitTemplateFiles(source.images, source.root, this.decodedImageSizes)) this.cache.set(name, entry);
          this.reportedSplitErrors.delete(source.folder);
        } catch (error) {
          if (error instanceof TemplateImageReadError && error.retryable) retryNeeded = true;
          const message = error instanceof Error ? error.message : String(error);
          if (this.reportedSplitErrors.get(source.folder) !== message) {
            this.reportedSplitErrors.set(source.folder, message);
            void vscode.window.showWarningMessage(tr('Could not load Split templates from {path}: {error}', {
              path: source.folder, error: message,
            }));
          }
        }
      }
    }
    // Accessors retry transient IO after the normal scan interval. Confirmed bad
    // content keeps its processed signature until that file's version changes.
    this.sourceSignature = retryNeeded ? '' : signature;
  }

  /** Match the actual fallback/override rules used by refresh, including independent custom assets. */
  previewStatus() {
    const root = this.rootDir;
    const { preferred, probeCandidates } = cocoFeaturePlan(root);
    const folders = splitFeatureFolders(root);
    const fallback = !!preferred && !fs.existsSync(preferred);
    const { failed, splitDeclared } = resourceProbeStatus(root);
    const splitMissing = splitDeclared && !!folders.main && !fs.existsSync(folders.main);
    const unresolved = !folders.mainResolved;
    if (this.cache.size && !failed && !unresolved && !fallback && !splitMissing &&
        !this.invalidCoco.size && !this.reportedSplitErrors.size) return undefined;
    const checked = new Set([preferred, ...(!preferred || fallback ? probeCandidates : []),
      path.join(root, 'ok_tasks', 'assets', 'coco_annotations.json'), folders.main, folders.custom]);
    const paths = root ? [...checked].filter((file): file is string => !!file).map(file => ({
      path: path.relative(root, file) || '.',
      exists: fs.existsSync(file),
      invalid: this.invalidCoco.has(file) || this.reportedSplitErrors.has(file),
    })) : [];
    return { root, paths, wrongRoot: !isSupportedProject(root), failed, unresolved, fallback, splitMissing };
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
  sourceCocoPath: string;
  sourceAnnotationIndex: number;
  annotationId?: number;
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
      for (const [sourceAnnotationIndex, ann] of (data['annotations'] ?? []).entries()) {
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
        entries.push({ imagePath, bbox: [x, y, w, h], sourceRoot, sourceCocoPath: cocoPath, sourceAnnotationIndex,
          annotationId: Number.isInteger(ann.id) ? ann.id : undefined });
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
  referenceGeometry?: SplitTemplateFilename | null,
): OkTemplateCocoEntry | undefined {
  if (!rootDir) return undefined;
  // Existing path-only callers can recognize Split only inside an actual configured
  // source. A COCO page elsewhere may legitimately use a Split-shaped filename.
  let split = referenceGeometry ?? undefined;
  if (referenceGeometry === undefined && runtimeImagePath) {
    const folderKey = (folder: string): string => {
      let resolved = path.resolve(folder);
      try { resolved = fs.realpathSync(resolved); } catch { /* A removed source must still keep its identity. */ }
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const folders = splitFeatureFolders(rootDir);
    if ([folders.main, folders.custom].some(folder => folder && folderKey(folder) === folderKey(path.dirname(runtimeImagePath)))) {
      split = parseSplitTemplateFilename(path.basename(runtimeImagePath));
    }
  }
  // Packed exports keep the existing main-project-first name lookup.
  if (!split || split.name !== name) return findOkTemplateCocoEntry(rootDir, name);
  const seen = new Set<string>();
  const candidates = (getOkTemplateCocoIndex(rootDir, true, true).get(name) ?? []).filter(entry => {
    try {
      // A rounded crop does not identify an authoring row. Only repeated reads
      // of the same row through aliases of its COCO and image can collapse.
      const key = JSON.stringify([physicalFileIdentity(entry.sourceCocoPath), entry.sourceAnnotationIndex,
        physicalFileIdentity(entry.imagePath)]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    } catch { return false; }
  });
  if (!runtimeImagePath) return undefined;
  const crop = readImageHeaderSize(runtimeImagePath);
  if (!crop || crop.width <= 0 || crop.height <= 0
    || split.x + crop.width > split.referenceWidth || split.y + crop.height > split.referenceHeight) return undefined;
  const matches = candidates.filter(entry => {
    const source = readImageHeaderSize(entry.imagePath);
    const [x, y, w, h] = entry.bbox;
    return source?.width === split.referenceWidth && source.height === split.referenceHeight
      && x === split.x && y === split.y && w === crop.width && h === crop.height;
  });
  if (matches.length !== 1 || !Number.isInteger(matches[0].annotationId)) return undefined;
  const match = matches[0];
  try {
    const size = readDecodedImageSize(match.imagePath, originalImageSizes);
    return size.width === split.referenceWidth && size.height === split.referenceHeight ? match : undefined;
  } catch { return undefined; }
}

const originalImageSizes = new Map<string, DecodedImageVersion>();

function physicalFileIdentity(file: string): string {
  const stat = fs.statSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error('Not a regular source file');
  // realpath resolves symlinks but not hard links. If this filesystem has no
  // usable inode, retain path identity rather than collapse independent files.
  return stat.ino !== 0n ? `inode:${stat.dev}:${stat.ino}` : `path:${fs.realpathSync(file)}`;
}
