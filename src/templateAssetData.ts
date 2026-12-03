import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { createHash } from 'crypto';
import { decodeRgba, encodePngRgb } from './pngCrop';
import { hasPngSignature } from './imageDecode';
import { validatedTemplateImageSize } from './templateImageValidation';
import { tr } from './localization';
import { labelEnumNameSetting, templatesDirectory } from './projectConfig';
import { PYTHON_KEYWORDS, writableClassName } from './labelEnumGuard';
import { isPathInsideRoot } from './saveToAssetsPure';
import { authoringReadErrors, captureAuthoring, removeImageBoxes, restoreAuthoring } from './boxResourceStore';
import { capturePointAuthoring, removeImagePoints, restorePointAuthoring } from './pointResourceStore';
import { CocoAnnotationData, CocoData, filenameKey, parseCocoData } from './cocoAnnotationData';
import { AUTHORING_FILE_NAME, parseBoxCoco } from './boxResourcePure';
import { exportSplitTemplates, readTemplateSourceImage, requireTemplateSourceHashes, SplitTemplateExportCancelledError } from './splitTemplateExport';
import { TemplateExportFormat } from './splitTemplateFormat';
import { FrameworkTemplateExportCancelledError, FrameworkTemplateRenderer, renderFrameworkTemplates } from './frameworkTemplateExport';
import { enumRevisionChanged, readTemplateFileRevision, readTemplateFileSnapshot, requireEnumRevision, requireTemplateFileMetadata, requireTemplateFileRevision, TemplateFileRevision } from './templateFileRevision';
import { commitTemplateFile, discardPreparedTemplateFile, prepareTemplateFileMove, prepareTemplateFileWorkspace, probeTemplateFileRestoration, resolveTemplatePhysicalPath, rollbackTemplateFile, templatePathLinkInside, TemplateExportRolledBackError, TemplateFileMove, TemplateRollbackCapture, verifyTemplateBackups } from './templateFileTransaction';
export { CocoImage, CocoAnnotation, CocoCategory, CocoData, filenameKey } from './cocoAnnotationData';

const COCO_JSON = 'coco_annotations.json';

function containsPath(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Native Packed keeps source identities even when several images share one page. */
function validatePackedOutput(source: CocoData, output: CocoData, directory: string): void {
  const invalid = () => new Error(tr('Packed template output is incomplete or inconsistent with the annotation source.'));
  const usedImages = new Set(source.annotations.map(annotation => annotation.image_id));
  const annotations = new Map(source.annotations.map(annotation => [annotation.id, annotation]));
  const categories = new Map(source.categories.map(category => [category.id, category]));
  if (output.images.length !== usedImages.size || output.images.some(image => !usedImages.has(image.id))
    || output.annotations.length !== annotations.size || output.annotations.some(annotation => {
      const original = annotations.get(annotation.id);
      return !original || original.image_id !== annotation.image_id || original.category_id !== annotation.category_id;
    }) || output.categories.length !== categories.size || output.categories.some(category => categories.get(category.id)?.name !== category.name)) {
    throw invalid();
  }
  const pages = new Map<string, { width: number; height: number }>();
  for (const image of output.images) {
    if (!/^images\/[0-9]+\.png$/.test(image.file_name)) throw invalid();
    let page = pages.get(image.file_name);
    if (!page) {
      const file = path.join(directory, image.file_name);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.isSymbolicLink()) throw invalid();
      try {
        const bytes = fs.readFileSync(file);
        if (!hasPngSignature(bytes)) throw invalid();
        page = validatedTemplateImageSize(bytes);
      } catch { throw invalid(); }
      pages.set(image.file_name, { width: page.width, height: page.height });
    }
    if (image.width !== page.width || image.height !== page.height) throw invalid();
  }
  const entries = fs.readdirSync(path.join(directory, 'images'), { withFileTypes: true });
  if (entries.length !== pages.size || entries.some(entry => !entry.isFile() || entry.isSymbolicLink() || !pages.has(`images/${entry.name}`))) throw invalid();
}

export class TemplateAssetData extends CocoAnnotationData {
  constructor(root: vscode.WorkspaceFolder | string | undefined, fileName = 'coco_annotations.json',
    private readonly renderTemplates: FrameworkTemplateRenderer = renderFrameworkTemplates) {
    const rootDir = typeof root === 'string' ? root : root ? root.uri.fsPath : '';
    super(rootDir, templatesDirectory(rootDir), fileName, fileName === AUTHORING_FILE_NAME
      ? text => parseBoxCoco(text, name => this.resolveImageSize(path.join(this.templatesDir, name)))
      : undefined);
  }

  override setRoot(rootDir: string): void {
    super.setRoot(rootDir, templatesDirectory(rootDir));
  }

  /** Preserve export metadata from the loaded revision, without changing authoring saves. */
  private exportSnapshot(): CocoData {
    const raw = this.revision === undefined ? undefined : JSON.parse(this.revision);
    const metadata = raw && typeof raw === 'object' && !Array.isArray(raw)
      && ['images', 'annotations', 'categories'].every(key => Array.isArray(raw[key])) ? raw : {};
    // The current arrays include unsaved edits; old revision arrays must never replace them.
    return structuredClone({ ...metadata, ...this.cocoData });
  }

  /* ---------- 删除图片文件和COCO数据 ---------- */

  deleteImage(imagePath: string): true | false | string {
    if (this.fileName === AUTHORING_FILE_NAME) {
      const templates = new TemplateAssetData(this.root);
      templates.load();
      return templates.deleteImage(imagePath);
    }
    const templates = templatesDirectory(this.rootDir);
    this.load();
    if (this.readErrors.length || authoringReadErrors(this.rootDir, templates).length) return false;
    const snapshot = captureAuthoring(this.rootDir, templates);
    const pointSnapshot = capturePointAuthoring(this.rootDir, templates);
    if (!snapshot || !pointSnapshot) return false;
    const staged = `${imagePath}.${process.pid}.ok-delete`;
    let moved = false;
    let committed = false;
    let pointsRemoved = false;
    try {
      if (!removeImageBoxes(this.rootDir, templates, path.basename(imagePath))) return false;
      if (!removeImagePoints(this.rootDir, templates, path.basename(imagePath))) throw new Error('points');
      pointsRemoved = true;
      // 挪走文件后，大小写不同的记录不能再靠 realpath 对上，所以先记下 id。
      const imageId = this.getSwapImageEntry(imagePath)?.id;
      if (fs.existsSync(imagePath)) {
        fs.renameSync(imagePath, staged);
        moved = true;
      }
      if (imageId !== undefined) {
        this.cocoData.images = this.cocoData.images.filter((img) => img.id !== imageId);
        this.cocoData.annotations = this.cocoData.annotations.filter((ann) => ann.image_id !== imageId);
        this._cleanupCategories();
        this._dirty = true;
      }
      if (imageId !== undefined || fs.existsSync(this.cocoPath)) this.save();
      committed = true;
      if (moved && !this.removeStagedImage(staged)) return staged;
      return true;
    } catch {
      if (committed) return moved && fs.existsSync(staged) ? staged : false;
      if (moved && fs.existsSync(staged) && !fs.existsSync(imagePath)) {
        try { fs.renameSync(staged, imagePath); } catch { /* 原路径占着时留给下面的框恢复判断 */ }
      }
      if (fs.existsSync(imagePath)) {
        restoreAuthoring(this.rootDir, templates, snapshot);
        if (pointsRemoved) restorePointAuthoring(this.rootDir, templates, pointSnapshot);
      }
      try { this.load(); } catch { /* 标注写盘没成功时，内存仍可能是删过的那份 */ }
      return false;
    }
  }

  private removeStagedImage(staged: string): boolean {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.unlinkSync(staged);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (attempt >= 3 || !['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '')) return false;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
  }

  /* ---------- 保存到项目assets（bin-packing + 枚举） ---------- */

  /**
   * Generate Split or Packed resources with the bound project's native ok-script exporter.
   * Only private staging files are passed to Python; this host owns enum generation,
   * destination checks, publication, and rollback. The source COCO remains untouched.
   */
  async saveToAssets(
    targetFolder: string,
    generateEnum = false,
    enumPath?: string,
    onProgress?: (done: number, total: number) => void,
    cancellationToken?: vscode.CancellationToken,
    folderUri?: vscode.Uri,
    format: TemplateExportFormat = 'packed',
    expectedEnumRevision?: TemplateFileRevision,
    enumClassName?: string,
    beforeCommit?: () => Promise<void>,
  ): Promise<void> {
    if (this.readErrors.length) throw new Error(tr('The annotation source is invalid. Fix the source file before saving or exporting.'));
    if (cancellationToken?.isCancellationRequested) throw new vscode.CancellationError();
    const sourceData = this.exportSnapshot();
    const requestedSourceDirectory = this.templateFolder;
    const sourceDirectory = resolveTemplatePhysicalPath(requestedSourceDirectory);
    const sourceRoot = this.rootDir;
    const enumFile = generateEnum
      ? path.resolve(sourceRoot, enumPath || path.join(targetFolder, 'LabelEnum.py'))
      : undefined;
    if (enumFile && !isPathInsideRoot(sourceRoot, enumFile)) {
      throw new Error(tr('Enum file path must be relative and stay within the workspace root.'));
    }
    const originalEnumRevision = enumFile ? expectedEnumRevision ?? readTemplateFileRevision(enumFile) : undefined;
    if (enumFile && originalEnumRevision) requireEnumRevision(enumFile, originalEnumRevision);
    const approvedEnumClassName = enumFile ? enumClassName ?? writableClassName(labelEnumNameSetting(enumFile, sourceRoot, folderUri).value) : undefined;
    const sourceCocoPath = this.cocoPath;
    const physicalSourceCoco = resolveTemplatePhysicalPath(sourceCocoPath);
    const sourceRevision = this.revision;
    const sourceState = JSON.stringify(sourceData);
    const sourceDisk = readTemplateFileSnapshot(physicalSourceCoco);
    const sourceChanged = () => new Error(tr('The annotation source changed during export. Reload it and try again.'));
    if ((sourceDisk.revision.exists ? sourceDisk.bytes.toString('utf8') : undefined) !== sourceRevision) throw sourceChanged();
    const requireSourceUnchanged = () => {
      if (resolveTemplatePhysicalPath(requestedSourceDirectory) !== sourceDirectory
        || resolveTemplatePhysicalPath(sourceCocoPath) !== physicalSourceCoco) throw sourceChanged();
      // Switching the shared editor to another project must not rebind this export.
      // In-memory edits matter only while it still edits the frozen authoring source.
      if (resolveTemplatePhysicalPath(this.cocoPath) === physicalSourceCoco
        && resolveTemplatePhysicalPath(this.templateFolder) === sourceDirectory
        && (this.revision !== sourceRevision || JSON.stringify(this.exportSnapshot()) !== sourceState)) throw sourceChanged();
      requireTemplateFileRevision(physicalSourceCoco, sourceDisk.revision, sourceChanged);
    };
    if (format === 'split') {
      try {
        await exportSplitTemplates({
          data: sourceData,
          sourceDirectory,
          projectRoot: sourceRoot,
          renderTemplates: this.renderTemplates,
          targetDirectory: path.join(targetFolder, 'templates'),
          enumFile,
          expectedEnumRevision: originalEnumRevision,
          writeEnum: (stagedFile, labels) => this.generateLabelEnum(stagedFile, labels, folderUri, enumFile, approvedEnumClassName),
          onProgress,
          isCancelled: () => cancellationToken?.isCancellationRequested ?? false,
          beforeCommit,
          validateSource: requireSourceUnchanged,
        });
      } catch (error) {
        if (error instanceof SplitTemplateExportCancelledError || error instanceof FrameworkTemplateExportCancelledError) throw new vscode.CancellationError();
        throw error;
      }
      return;
    }
    const requestedImagesDir = path.join(targetFolder, 'images');
    const physicalTargetFolder = resolveTemplatePhysicalPath(targetFolder);
    const physicalSourceDirectory = resolveTemplatePhysicalPath(sourceDirectory);
    const targetImagesDir = path.join(physicalTargetFolder, 'images');
    const physicalImages = resolveTemplatePhysicalPath(targetImagesDir);
    const enumTarget = enumFile ? resolveTemplatePhysicalPath(enumFile) : undefined;
    const relativeEnum = enumTarget ? path.relative(physicalImages, enumTarget) : undefined;
    const enumInImages = relativeEnum !== undefined && relativeEnum !== '' && relativeEnum !== '..'
      && !relativeEnum.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeEnum);
    const requireMovableImages = () => {
      if (enumInImages && fs.lstatSync(targetImagesDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(tr('Packed export cannot safely publish an enum inside a linked images folder: {path}. Choose another enum path or replace the link with a regular directory.', { path: targetImagesDir }));
      }
      const movingLink = enumFile && templatePathLinkInside(enumFile, physicalImages);
      if (movingLink) throw new Error(tr('Packed enum path depends on a link inside the images folder: {path}. Choose the actual enum path before publishing.', { path: movingLink }));
    };
    requireMovableImages();

    const cocoTarget = path.join(physicalTargetFolder, COCO_JSON);
    const sourceFiles = [sourceCocoPath, ...sourceData.images.map(image => path.resolve(sourceDirectory, image.file_name.replace(/\\/g, '/')))];
    const requireSourceFilesPreserved = () => {
      for (const source of sourceFiles) {
        const physicalSource = resolveTemplatePhysicalPath(source);
        if ([targetImagesDir, physicalImages].some(directory => containsPath(directory, source) || containsPath(directory, physicalSource))
          || [cocoTarget, enumTarget].some(file => file && resolveTemplatePhysicalPath(file) === physicalSource)
          || templatePathLinkInside(source, targetImagesDir)) {
          throw new Error(tr('Packed template output must not replace annotation source files: {file}', { file: source }));
        }
      }
    };
    requireSourceFilesPreserved();

    // Read the approved source bytes once and require the Python snapshot to match them.
    const usedImageIds = new Set(sourceData.annotations.map(annotation => annotation.image_id));
    const sourceHashes: Record<string, string> = {};
    for (const image of sourceData.images) {
      if (!usedImageIds.has(image.id)) continue;
      try {
        const relative = image.file_name.replace(/\\/g, '/');
        if (path.isAbsolute(relative) || path.win32.parse(image.file_name).root) throw new Error();
        const source = path.resolve(sourceDirectory, relative);
        const resolved = resolveTemplatePhysicalPath(source);
        if (!containsPath(path.resolve(sourceDirectory), source) || !containsPath(physicalSourceDirectory, resolved)) throw new Error();
        const version = fs.lstatSync(resolved, { bigint: true });
        if (!version.isFile()) throw new Error();
        sourceHashes[String(image.id)] = createHash('sha256')
          .update(readTemplateSourceImage(source, resolved, version, sourceDirectory, physicalSourceDirectory)).digest('hex');
      } catch {
        throw new Error(tr('Could not read template source image: {file}', { file: image.file_name }));
      }
    }
    const previousOutput = readTemplateFileSnapshot(cocoTarget);
    const previousCoco = previousOutput.revision.exists ? previousOutput.bytes.toString('utf8') : null;
    fs.mkdirSync(physicalTargetFolder, { recursive: true });
    const stagingRoot = fs.mkdtempSync(path.join(physicalTargetFolder, '.ok-toolkit-export-'));
    let nativeWorkspace: string | undefined;
    const stagedImagesDir = path.join(stagingRoot, 'images');
    const stagedCoco = path.join(stagingRoot, COCO_JSON);
    let enumStagingRoot: string | undefined;
    let enumWorkspace: string | undefined;
    let protectedEnum: TemplateFileMove | undefined;
    let preserveStaging = false;
    try {
    if (containsPath(physicalSourceDirectory, stagingRoot) || containsPath(stagingRoot, physicalSourceDirectory)) {
      // A legal assets subdirectory must not make Python snapshot its own output.
      // This workspace owns the helper's sibling snapshots as well as its output.
      const temporaryParent = resolveTemplatePhysicalPath(os.tmpdir());
      const parent = containsPath(physicalSourceDirectory, temporaryParent) ? path.dirname(physicalSourceDirectory) : temporaryParent;
      if (containsPath(physicalSourceDirectory, parent)) {
        throw new Error(tr('Packed template output must not replace annotation source files: {file}', { file: sourceDirectory }));
      }
      nativeWorkspace = fs.mkdtempSync(path.join(parent, '.ok-toolkit-native-'));
    }
    const generatedDirectory = path.join(nativeWorkspace ?? stagingRoot, 'native');
    try {
      await this.renderTemplates({ format: 'packed', sourceDirectory, outputDirectory: generatedDirectory,
        data: sourceData, previousCoco, sourceHashes }, {
        projectRoot: sourceRoot, isCancelled: () => cancellationToken?.isCancellationRequested ?? false,
      });
    } catch (error) {
      if (error instanceof FrameworkTemplateExportCancelledError) throw new vscode.CancellationError();
      throw error;
    }
    if (cancellationToken?.isCancellationRequested) throw new vscode.CancellationError();
    requireSourceUnchanged();
    const generatedCoco = path.join(generatedDirectory, COCO_JSON);
    const generatedImages = path.join(generatedDirectory, 'images');
    const parsed = parseCocoData(fs.readFileSync(generatedCoco, 'utf8'));
    if (parsed.errors.length || !fs.lstatSync(generatedImages).isDirectory()
      || fs.lstatSync(generatedImages).isSymbolicLink()) {
      throw new Error(tr('The annotation source is invalid. Fix the source file before saving or exporting.'));
    }
    const croppedCoco = parsed.data;
    validatePackedOutput(sourceData, croppedCoco, generatedDirectory);
    // Keep the existing transaction layout: only validated images and the exact native JSON move.
    if (nativeWorkspace) {
      // Native staging may be on another volume; publication still uses local renames.
      fs.mkdirSync(stagedImagesDir);
      for (const file of fs.readdirSync(generatedImages)) fs.copyFileSync(path.join(generatedImages, file), path.join(stagedImagesDir, file), fs.constants.COPYFILE_EXCL);
      fs.copyFileSync(generatedCoco, stagedCoco, fs.constants.COPYFILE_EXCL);
    } else {
      fs.renameSync(generatedImages, stagedImagesDir);
      fs.renameSync(generatedCoco, stagedCoco);
    }
    const total = new Set(croppedCoco.images.map(image => image.file_name)).size;
    onProgress?.(total, total);

    let stagedEnum: string | undefined;
    if (enumFile && enumTarget) {
      const usedCategoryIds = new Set(croppedCoco.annotations.map(annotation => annotation.category_id));
      const labels = croppedCoco.categories.filter(category => usedCategoryIds.has(category.id)).map(category => category.name).sort();
      if (!enumInImages) {
        // enumFile 可能经挂载点指向另一卷，必须在它自己的父目录暂存与备份。
        const enumParent = path.dirname(enumTarget);
        fs.mkdirSync(enumParent, { recursive: true });
        enumStagingRoot = fs.mkdtempSync(path.join(enumParent, '.ok-toolkit-enum-'));
      }
      stagedEnum = enumInImages
        ? path.join(stagedImagesDir, relativeEnum!)
        : path.join(enumStagingRoot!, 'new', path.basename(enumTarget));
      this.generateLabelEnum(stagedEnum, labels, folderUri, enumFile, approvedEnumClassName);
    }
    if (enumTarget && originalEnumRevision) requireEnumRevision(enumTarget, originalEnumRevision);

    // 逐项保留旧产物，失败时按相反顺序恢复。提交开始后不再响应取消。
    type ExportMove = { destination: string; staged: string; backup: string; hadOriginal: boolean; installed: boolean; protectedFile?: TemplateFileMove };
    const moves: ExportMove[] = [
      { destination: targetImagesDir, staged: stagedImagesDir, backup: path.join(stagingRoot, 'old-images'), hadOriginal: false, installed: false },
      { destination: cocoTarget, staged: stagedCoco, backup: path.join(stagingRoot, 'old-coco.json'), hadOriginal: false, installed: false },
    ];
    if (enumFile && enumTarget && stagedEnum && !enumInImages) {
      const backup = path.join(enumStagingRoot!, 'old', path.basename(enumTarget));
      enumWorkspace = prepareTemplateFileWorkspace(path.dirname(enumTarget));
      if (originalEnumRevision!.exists) probeTemplateFileRestoration(enumTarget, enumWorkspace);
      protectedEnum = { destination: enumTarget, staged: stagedEnum, backup, expected: originalEnumRevision!, changed: () => enumRevisionChanged(enumFile) };
      prepareTemplateFileMove(protectedEnum, enumWorkspace);
      moves.push({ destination: enumTarget, staged: stagedEnum, backup, hadOriginal: false, installed: false, protectedFile: protectedEnum });
    }
    for (const move of moves) {
      fs.mkdirSync(path.dirname(move.destination), { recursive: true });
      fs.mkdirSync(path.dirname(move.backup), { recursive: true });
    }
    await beforeCommit?.();
    // Keep source validation and publication in the same synchronous continuation.
    requireSourceUnchanged();
    requireTemplateSourceHashes(sourceData, sourceDirectory, sourceHashes);
    if (cancellationToken?.isCancellationRequested) throw new vscode.CancellationError();
    if (resolveTemplatePhysicalPath(targetFolder) !== physicalTargetFolder || resolveTemplatePhysicalPath(requestedImagesDir) !== physicalImages) {
      throw new Error(tr('Template publishing options changed. Review the selected resources and publish again.'));
    }
    if (enumFile && resolveTemplatePhysicalPath(enumFile) !== enumTarget) throw enumRevisionChanged(enumFile);
    requireMovableImages();
    requireSourceFilesPreserved();
    if (enumTarget && originalEnumRevision) requireTemplateFileMetadata(enumTarget, originalEnumRevision, () => enumRevisionChanged(enumFile!));
    try {
      for (const move of moves) {
        if (move.protectedFile) {
          commitTemplateFile(move.protectedFile, enumWorkspace!);
          continue;
        }
        const movingEnumDirectory = enumInImages && move.destination === targetImagesDir;
        if (movingEnumDirectory) requireTemplateFileMetadata(enumTarget!, originalEnumRevision!, () => enumRevisionChanged(enumFile!));
        if (fs.existsSync(move.destination)) {
          fs.renameSync(move.destination, move.backup);
          move.hadOriginal = true;
          if (movingEnumDirectory) requireTemplateFileRevision(path.join(move.backup, relativeEnum!), originalEnumRevision!, () => enumRevisionChanged(enumFile!));
        }
        fs.renameSync(move.staged, move.destination);
        move.installed = true;
      }
    } catch (error) {
      const rollbackErrors: string[] = [];
      const retained: TemplateRollbackCapture[] = [];
      for (const move of [...moves].reverse()) {
        try {
          if (move.protectedFile) {
            const captured = rollbackTemplateFile(move.protectedFile, enumWorkspace!);
            if (captured) retained.push(captured);
            continue;
          }
          if (move.installed) {
            fs.renameSync(move.destination, move.staged);
          }
          if (move.hadOriginal) fs.renameSync(move.backup, move.destination);
          if (move.installed && enumInImages && move.destination === targetImagesDir) {
            retained.push({ file: enumFile!, captured: stagedEnum! });
          }
        } catch (rollbackError) {
          rollbackErrors.push(String(rollbackError));
        }
      }
      if (rollbackErrors.length) {
        preserveStaging = true;
        const backupLocations = [stagingRoot, enumStagingRoot, enumWorkspace].filter(Boolean).join(', ');
        throw new Error(`Export failed and rollback was incomplete; backups remain at ${backupLocations}: ${[...rollbackErrors, ...retained.map(item => `${item.file} → ${item.captured}`)].join('; ')}`);
      }
      if (retained.length) {
        preserveStaging = true;
        throw new TemplateExportRolledBackError(retained, error);
      }
      throw error;
    }
    const enumBackups: Array<{ file: string; expected: TemplateFileRevision }> = [];
    for (const move of moves) {
      if (move.protectedFile?.hadOriginal) enumBackups.push({ file: move.backup, expected: move.protectedFile.expected });
      if (enumInImages && move.destination === targetImagesDir && move.hadOriginal) {
        enumBackups.push({ file: path.join(move.backup, relativeEnum!), expected: originalEnumRevision! });
      }
    }
    try { verifyTemplateBackups(enumBackups, [stagingRoot, enumStagingRoot, enumWorkspace].filter((value): value is string => value !== undefined)); }
    catch (error) { preserveStaging = true; throw error; }
    } finally {
      if (protectedEnum) discardPreparedTemplateFile(protectedEnum);
      if (nativeWorkspace) {
        try { fs.rmSync(nativeWorkspace, { recursive: true, force: true }); } catch { /* Native staging holds no publication backups. */ }
      }
      // 回滚不完整时保留旧产物备份，供人工恢复。
      if (!preserveStaging) {
        try { fs.rmSync(stagingRoot, { recursive: true, force: true }); } catch { /* 清理失败不改变提交结果 */ }
        if (enumStagingRoot) {
          try { fs.rmSync(enumStagingRoot, { recursive: true, force: true }); } catch { /* 同上 */ }
        }
        if (enumWorkspace) {
          try { fs.rmSync(enumWorkspace, { recursive: true, force: true }); } catch { /* 同上 */ }
        }
      }
    }
  }

  /**
   * Generate a Python enum file from category labels.
   *
   * 标签来自用户输入的分类名，会**直接拼进 Python 源码**，所以两处都必须处理：
   *
   * 1. **值**用 `JSON.stringify` 序列化 —— JSON 字符串字面量与 Python 单引号字符串在
   *    转义规则上不完全等价（`'` 在 JSON 里不必转义、在 Python 里必须转义），所以这里
   *    保留单引号外壳、只替换会破坏字面量的字符，并统一走显式转义函数。
   * 2. **成员名**必须是合法 Python 标识符。分类名带空格 / 连字符 / 中文时，
   *    `   洗手 台 = '...'` 这种行会让整个文件 `SyntaxError`，用户拿到的枚举文件直接不能用。
   */
  private generateLabelEnum(filePath: string, labels: string[], folderUri?: vscode.Uri, originalFilePath = filePath, enumClassName?: string): void {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    // 类名走取值链：**IDE 设置 labelEnumName > 项目约定 labelEnum.name > 文件名推导**。
    // 解耦的意义：文件可以叫 feature_labels.py，而类叫 FeatureList。
    // （旧写法只有 basename 一条路，想叫 FeatureList 就必须把文件命名成 FeatureList.py。）
    //
    // 配置从**本对象自己的 rootDir** 读 —— 与构造函数里 `templatesDirectory(this.rootDir)`
    // 同一个根。模板数据可能来自另一个仓库，用错根会读到别人的约定文件。
    //
    // ⚠️ 个人覆盖会改掉写进源码的类名，而项目的代码按名字 import。那道闸不在这一层：
    // 覆盖前的确认在 `templateAssetPanel.ts`（UI 层）做，见 `labelEnumGuard.ts`。
    const rawClassName = enumClassName ?? labelEnumNameSetting(originalFilePath, this.rootDir, folderUri).value;
    // 类名同样进源码：非法标识符直接退回一个安全的默认名，而不是生成坏文件。
    // 走 `writableClassName` 而**不是**内联一个正则 —— 面板的写入前校验要用**同一个**函数
    // 算"将要写入的类名"，两处各写一遍会让警告内容与实际写进去的东西不符。
    const className = writableClassName(rawClassName);
    // 发布先写临时文件；引号风格必须从实际覆盖的目标读取。
    const quote = labelEnumQuote(fs.existsSync(originalFilePath) ? fs.readFileSync(originalFilePath, 'utf-8') : '');
    let content = 'from enum import Enum\n\n\n';
    content += `class ${className}(str, Enum):\n`;
    if (labels.length === 0) {
      // 空枚举的类体不能什么都没有 —— 否则是 `IndentationError: expected an indented block`
      content += '    pass\n';
    }
    const usedMemberNames = new Set<string>();
    for (const label of labels) {
      // 值沿用原文件的引号，并转义相应的定界符。
      const baseName = memberNameFor(label);
      let memberName = baseName;
      let suffix = 2;
      while (usedMemberNames.has(memberName)) memberName = `${baseName}_${suffix++}`;
      usedMemberNames.add(memberName);
      content += `    ${memberName} = ${pythonStringLiteral(label, quote)}\n`;
    }
    fs.writeFileSync(filePath, content, 'utf-8');
  }

  /* ---------- 导入外部图片文件 ---------- */

  /**
   * 把外部图片文件复制进模板目录。文件名使用 nextImageName() 生成的序号
   * （保持与面板导入一致的行为）。返回落盘后的绝对路径，失败返回 undefined。
   *
   * **不写 `coco_annotations.json`**：导入只是把文件放进模板目录。图片条目由
   * **标注保存流程**按需补登记（`setAnnotationsForImage` → `ensureSwapImage`）——
   * 否则"导进来但一张框都没标"的图会立刻在标注文件里占一条空记录。
   * 模板序号占位同时看磁盘与 COCO（见 `nextImageName`），所以不登记也不会撞名。
   */
  importImageFile(srcPath: string, convertBmp = false): string | undefined {
    try {
      this.ensureTemplateFolder();
      const convert = convertBmp && path.extname(srcPath).toLowerCase() === '.bmp';
      const ext = convert ? '.png' : path.extname(srcPath);
      const name = this.nextImageName() + ext;
      const dst = path.join(this.templateFolder, name);
      if (convert) {
        const image = decodeRgba(fs.readFileSync(srcPath));
        fs.writeFileSync(dst, encodePngRgb(image.width, image.height, image.rgba));
      } else {
        fs.copyFileSync(srcPath, dst);
      }
      return dst;
    } catch {
      return undefined;
    }
  }
}

/* ---------------- Python 源码生成助手 ---------------- */

/**
 * 把一段用户输入变成合法的 Python 字符串字面量（含选定的引号）。
 *
 * 为什么不用 `JSON.stringify`：JSON 与 Python 的字符串转义规则**不完全重合**。
 * JSON 里单引号无需转义（`"\u0027"` 反而可选），而 Python 单引号字面量里 `\'` 是必需的；
 * 反之 JSON 允许裸的 `\/`，Python 也接受但语义微妙。所以这里逐字符显式转义，
 * 只保留两边都安全的表示，避免"看起来能跑、换一个标签就炸"。
 */
export function pythonStringLiteral(value: string, quote: "'" | '"' = "'"): string {
  let out: string = quote;
  for (const ch of value) {
    switch (ch) {
      case '\\': out += '\\\\'; break;
      case '\'': case '"': out += ch === quote ? `\\${ch}` : ch; break;
      case '\n': out += '\\n'; break;
      case '\r': out += '\\r'; break;
      case '\t': out += '\\t'; break;
      default: {
        const code = ch.codePointAt(0)!;
        // 控制字符（含 \x00-\x1f 与 \x7f）一律走 \xNN，避免源文件里出现裸控制字符
        if (code < 0x20 || code === 0x7f) {
          // 代理对不需要处理：上面已按码点判断，控制字符都是单码元
          out += `\\x${code.toString(16).padStart(2, '0')}`;
        } else {
          out += ch;
        }
      }
    }
  }
  return `${out}${quote}`;
}

/** 沿用已有成员值的主要引号风格；数量相同时取首个，空文件默认单引号。 */
export function labelEnumQuote(source: string): "'" | '"' {
  // 按字符串和注释扫描，避免把文档字符串中的赋值示例当成成员。
  const tokens = /#[^\r\n]*|("""|''')(?:\\[\s\S]|(?!\1)[^\\])*\1|(["'])(?:\\[\s\S]|(?!\2)[^\\\r\n])*\2/g;
  const quotes: ("'" | '"')[] = [];
  for (const token of source.matchAll(tokens)) {
    if (!token[2]) continue;
    const prefix = source.slice(source.lastIndexOf('\n', token.index! - 1) + 1, token.index);
    if (/^[ \t]+[_\p{ID_Start}][_\p{ID_Continue}]*[ \t]*(?::[^=\r\n]+)?=[ \t]*[rRuU]?$/u.test(prefix)) {
      quotes.push(token[2] as "'" | '"');
    }
  }
  const singles = quotes.filter(quote => quote === "'").length;
  const doubles = quotes.length - singles;
  return singles === doubles ? quotes[0] ?? "'" : singles > doubles ? "'" : '"';
}

/**
 * 把分类名转成合法的 Python 枚举成员名。
 *
 * Python 标识符不允许空格、连字符、数字开头；非 ASCII 中文虽然**语法上**能当标识符，
 * 但枚举成员会被 `LabelEnum.洗手台` 这样引用，中文成员名在大多数工具链里都是坑，
 * 因此统一规范化成 `cat_<hex>` 形式的纯 ASCII 名。
 *
 * **成员名与值相互独立**：值保留原始标签（`pythonStringLiteral(label)`），
 * 所以 `LabelEnum.cat_6d17_53f0.value == '洗手台'` 依然成立 —— 规范化不丢信息。
 */
export function memberNameFor(label: string): string {
  // 逐码点替换，避免非 BMP 字符在 JS 与 JVM 上分别变成两个和一个下划线。
  const ascii = [...label].map((ch) => /^[A-Za-z0-9_]$/.test(ch) ? ch : '_').join('');
  if (/^[A-Za-z][A-Za-z0-9_]*$/.test(ascii)) {
    // Enum.mro 是内建方法名，不能用作成员名。
    return PYTHON_KEYWORDS.has(ascii) || ascii === 'mro' ? `${ascii}_` : ascii;
  }

  // 数字开头、前导下划线（Enum 的私有/保留名）及全非 ASCII 标签统一编码。
  // 保留原始值，编码只影响源码中的成员名。
  const codepoints = [...label].map((c) => c.codePointAt(0)!);
  const suffix = codepoints.map((c) => c.toString(16)).join('_');
  const prefix = /^[0-9]/.test(ascii) ? 'n' : 'cat';
  const candidate = suffix ? `${prefix}_${suffix}` : prefix;
  return candidate;
}
