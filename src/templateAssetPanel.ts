import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { buildPublishPreview, readPublishedTemplateNames } from './publishPreview';
import { TemplateAssetData } from './templateAssetData';
import { TemplateExportFormat } from './splitTemplateFormat';
import { EnumRevisionChangedError, readTemplateFileRevision, readTemplateFileSnapshot, requireEnumRevision, sameTemplateFileRevision, TemplateFileRevision } from './templateFileRevision';
import { PublishedTemplateBackupsChangedError, resolveTemplatePhysicalPath, templatePathLinkInside, TemplateExportRolledBackError } from './templateFileTransaction';
import { resolveSplitFeatureFolders } from './splitFeaturePathPure';
import { readSplitTemplateSource } from './featureData';
import { AnnotationPanel } from './annotationPanel';
import { cropTemplateThumbFileAsync, THUMB_HEIGHT } from './pngCrop';
import { injectWebviewLocalization, tr } from './localization';
import { TempScreenshotStore } from './tempScreenshotStore';
import { captureGameWindow, getProjectConfig, probeWindowConfig, prewarmScreenshotCapture } from './screenshotCapture';
import { takePendingDrag } from './tempDrag';
import { ideSetting, labelEnumClassName, labelEnumPathInputError, labelEnumPathSetting, normalizeLabelEnumPathInput, setIdeSetting, templatesDirectory } from './projectConfig';
import { labelEnumRenameImpact, labelEnumRenameMessage, referencingFiles, writableClassName } from './labelEnumGuard';
import { derivedEnumPath, isPathInsideRoot, needsEnumPathPrompt, SaveTarget, saveToAssetsItems } from './saveToAssetsPure';
import { onAnnotationDataChanged, sameAnnotationFile } from './cocoAnnotationData';
import { isSameSize, scaleBoxes, SwapBox } from './annotationSwapPure';
import { boxAnnotationData } from './boxResourceStore';
import { readPoints } from './pointResourceStore';
import { positionResources } from './resourceAuthoring';
import { applySharedAssets, getNonce } from './webviewHtml';
import {
  collectPositionRuntime,
  PositionPublishFormat,
  PositionPublishOptions,
  PositionPublishResult,
  publishPositionsByFormat,
  positionPublishOutputFiles,
} from './positionPublishStore';
import {
  editPositionPublishTarget,
  PositionPublishTargetKind,
  positionPublishTargetSetting,
} from './positionPublishSettings';

interface PositionPublishPlan {
  root: string;
  format: PositionPublishFormat;
  options: PositionPublishOptions;
  expectedPhysicalOutputs?: readonly string[];
}

interface TemplatePublishPlan {
  projectRoot: string;
  folderUri: vscode.Uri;
  targetFolder: string;
  targetLabel: string;
  generateEnum: boolean;
  absEnumPath?: string;
  expectedEnumRevision?: TemplateFileRevision;
  enumPhysicalPath?: string;
  enumClassName?: string;
  format: TemplateExportFormat;
  packedWarning?: string;
  combinedPositions?: PositionPublishPlan;
  positionProtectedPaths?: readonly string[];
  approvedPositionSources?: readonly string[];
}

interface PublishPreviewApproval { signature?: string; confirmationVersion?: number }

class TemplatePublishPlanChangedError extends Error {
  constructor(readonly status: 'retry' | 'cancel') { super('Template publication options changed'); }
}

type PublishResource = 'template' | 'rect' | 'point';
type PublishResourceItem = vscode.QuickPickItem & { resource: PublishResource };

function publishableResourceItems(data: TemplateAssetData, folder: vscode.WorkspaceFolder): { resources: PublishResourceItem[]; invalid: boolean } {
  const root = data.root || folder.uri.fsPath;
  const directory = templatesDirectory(root);
  const resources: PublishResourceItem[] = [];

  // Keep the first picker cheap: only parse the authoring data and check that it contains
  // publishable annotations. Expensive image/header/output validation stays in the selected flow.
  data.load();
  if (!data.readErrors.length && data.data.annotations.length > 0) {
    resources.push({ label: tr('Template'), resource: 'template', picked: true });
  }

  const rectData = boxAnnotationData(root, directory);
  if (!rectData.readErrors.length && rectData.data.annotations.length > 0) {
    resources.push({ label: tr('Box'), resource: 'rect', picked: true });
  }

  const pointData = readPoints(root, directory);
  if (!pointData.errors.length && pointData.file.points.length > 0) {
    resources.push({ label: tr('Point'), resource: 'point', picked: true });
  }

  return { resources, invalid: !!(data.readErrors.length || rectData.readErrors.length || pointData.errors.length) };
}

/* ---------------- 控制器 ---------------- */

const liveControllers = new Set<AssetGalleryController>();
const publishingTemplateResources = new Set<string>();

function templatePublishResourceKey(file: string): string {
  return templatePublishPhysicalKey(resolveTemplatePhysicalPath(file));
}

function templatePublishPhysicalKey(physical: string): string {
  return process.platform === 'win32' ? physical.toLowerCase() : physical;
}

function templatePublishResourcesOverlap(left: string, right: string): boolean {
  return [path.relative(left, right), path.relative(right, left)].some(relative =>
    relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`)));
}

function templatePublishPathsOverlap(left: string, right: string): boolean {
  return templatePublishResourcesOverlap(templatePublishPhysicalKey(path.resolve(left)), templatePublishPhysicalKey(path.resolve(right))) ||
    templatePublishResourcesOverlap(templatePublishResourceKey(left), templatePublishResourceKey(right));
}

function templatePublishResources(plan: TemplatePublishPlan): string[] {
  const enumFile = plan.generateEnum
    ? path.resolve(plan.projectRoot, plan.absEnumPath || path.join(plan.targetFolder, 'LabelEnum.py')) : undefined;
  const splitDirectory = plan.format === 'split' ? [path.join(plan.targetFolder, 'templates')] : [];
  return [...new Set([plan.targetFolder, ...splitDirectory, ...(enumFile ? [enumFile] : [])].map(templatePublishResourceKey))].sort();
}

function acquireTemplatePublishResources(plan: TemplatePublishPlan): string[] | undefined {
  const resources = templatePublishResources(plan);
  const busy = resources.find(resource => [...publishingTemplateResources].some(held => templatePublishResourcesOverlap(resource, held)));
  if (busy) {
    void vscode.window.showWarningMessage(tr('Templates are already being published to {path}. Wait for that export to finish.', { path: busy }));
    return undefined;
  }
  // Register the whole group synchronously, before any publication can await.
  for (const resource of resources) publishingTemplateResources.add(resource);
  return resources;
}

function requireTemplatePublishReservation(plan: TemplatePublishPlan, reserved: readonly string[]): void {
  const current = templatePublishResources(plan);
  if (current.length !== reserved.length || current.some((resource, index) => resource !== reserved[index])) {
    throw new TemplatePublishPlanChangedError('retry');
  }
}

function requirePositionPublishOutputs(plan: PositionPublishPlan, files: readonly string[]): void {
  const expected = plan.expectedPhysicalOutputs;
  if (!expected || files.length !== expected.length || files.some((file, index) =>
    templatePublishResourceKey(file) !== templatePublishPhysicalKey(expected[index]))) {
    throw new TemplatePublishPlanChangedError('retry');
  }
}

function publicationRootMatches(data: TemplateAssetData, root: string): boolean {
  const current = data.root || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return !!current && sameAnnotationFile(current, root);
}

async function checkTemplatePublishTarget(
  projectRoot: string, targetFolder: string, format: TemplateExportFormat, acceptedWarning?: string,
  enumFile?: string,
  allowConfirmation = true,
  positionFiles?: readonly string[],
  approvedPositionSources?: readonly string[],
): Promise<{ status: 'ready' | 'retry' | 'cancel'; packedWarning?: string; positionProtectedPaths?: readonly string[]; positionSources?: readonly string[] }> {
  for (;;) {
    const { pythonPath } = getProjectConfig();
    const config = await probeWindowConfig(projectRoot, pythonPath);
    const sources = resolveSplitFeatureFolders(projectRoot, config?.templateFolder, config?.templateFolderDeclared, config?.templateFolderResolved);
    const mainTarget = sameAnnotationFile(targetFolder, path.join(projectRoot, 'assets'));
    if (config?.templateFolderResolved === false && (format === 'packed' || mainTarget || enumFile || positionFiles)) {
      void vscode.window.showWarningMessage(tr('Main Split template folder could not be determined statically from config.py. Use a literal path or a supported static path expression.'));
      return { status: 'retry' };
    }
    let positionProtectedPaths: readonly string[] | undefined;
    let positionSources: readonly string[] | undefined;
    if (format === 'packed' && !config) {
      void vscode.window.showWarningMessage(tr('The runtime template configuration could not be read. Fix the interpreter or configuration before publishing Packed COCO.'));
      return { status: 'retry' };
    }
    if (enumFile && !config) {
      void vscode.window.showWarningMessage(tr('The runtime template configuration could not be read. Fix the interpreter or configuration, or publish Split without an enum file.'));
      return { status: 'retry' };
    }
    if (positionFiles) {
      if (!config) {
        void vscode.window.showWarningMessage(tr('The runtime template configuration could not be read. Fix the interpreter or configuration before publishing templates and positions together.'));
        return { status: 'retry' };
      }
      positionSources = [sources.main, sources.custom].filter((directory): directory is string => !!directory)
        .map(directory => templatePublishPhysicalKey(path.resolve(directory)));
      if (approvedPositionSources && (positionSources.length !== approvedPositionSources.length ||
        positionSources.some((directory, index) => directory !== approvedPositionSources[index]))) return { status: 'retry' };
      const splitFolders = [sources.main, sources.custom,
        ...(format === 'split' ? [path.join(targetFolder, 'templates')] : [])].filter((directory): directory is string => !!directory);
      const templateOutputs = [
        ...(format === 'packed' ? ['images', 'coco_annotations.json'].map(name => path.join(targetFolder, name)) : []),
        ...(enumFile ? [enumFile] : []),
      ];
      positionProtectedPaths = [...splitFolders, ...templateOutputs];
      for (const output of positionFiles) {
        const conflict = splitFolders.find(directory => templatePublishResourcesOverlap(
          templatePublishResourceKey(output), templatePublishResourceKey(directory)));
        if (conflict) {
          void vscode.window.showWarningMessage(tr('The position output conflicts with an active Split template folder: {path}. Choose a different position output path.', { path: conflict }));
          return { status: 'retry' };
        }
        const ownedConflict = templateOutputs.find(templateOutput => templatePublishPathsOverlap(output, templateOutput) ||
          templatePathLinkInside(output, resolveTemplatePhysicalPath(templateOutput)));
        if (ownedConflict) {
          void vscode.window.showWarningMessage(tr('The position output {position} conflicts with the template output {template}. Choose different output paths.', {
            position: output, template: ownedConflict,
          }));
          return { status: 'retry' };
        }
      }
    }
    if (enumFile) {
      const enumResource = templatePublishResourceKey(enumFile);
      const conflict = [sources.main, sources.custom].find(directory => directory &&
        templatePublishResourcesOverlap(enumResource, templatePublishResourceKey(directory)));
      if (conflict) {
        void vscode.window.showErrorMessage(tr('The enum file conflicts with an active Split template folder: {path}. Choose a different enum path.', { path: conflict }));
        return { status: 'retry' };
      }
    }
    if (format === 'packed') {
      const replacedPaths = ['images', 'coco_annotations.json'].map(name => path.join(targetFolder, name));
      const conflict = [sources.main, sources.custom].find(directory => directory &&
        replacedPaths.some(output => templatePublishPathsOverlap(output, directory) ||
          templatePathLinkInside(directory, resolveTemplatePhysicalPath(output)) ||
          templatePathLinkInside(directory, path.join(resolveTemplatePhysicalPath(path.dirname(output)), path.basename(output)))));
      if (conflict) {
        void vscode.window.showWarningMessage(tr('Packed export would replace an active Split template folder: {path}. Choose a different export target or runtime folder.', { path: conflict }));
        return { status: 'retry' };
      }
    }
    if (format === 'split' && mainTarget) {
      let warning: string | undefined;
      if (!config) warning = tr('Could not read the project template configuration. Choose ok_tasks/assets or fix the project interpreter/configuration before publishing Split templates.');
      else if (!sources.main) warning = tr('The main Split source is disabled. Choose ok_tasks/assets or enable template_matching.template_folder before publishing Split templates.');
      else if (templatePublishResourceKey(sources.main) !== templatePublishResourceKey(path.join(targetFolder, 'templates'))) {
        warning = tr('The main project reads Split templates from {path}. Choose ok_tasks/assets or set template_matching.template_folder to assets/templates before publishing here.', { path: sources.main });
      }
      if (warning) {
        void vscode.window.showWarningMessage(warning);
        return { status: 'retry' };
      }
    }
    let warning: string | undefined;
    let warningIdentity: string | undefined;
    if (format === 'packed') {
      const directory = mainTarget ? sources.main : sources.custom;
      if (directory) {
        try {
          if (readSplitTemplateSource(directory).size > 0) {
            warning = tr('Split templates in {path} take precedence over Packed COCO templates with the same names. Continue publishing Packed COCO while keeping those Split files?', { path: directory });
            warningIdentity = JSON.stringify(['active-split', templatePublishResourceKey(directory)]);
          }
        } catch (error) {
          void vscode.window.showErrorMessage(tr('Could not load Split templates from {path}: {error}', { path: directory, error: String(error) }));
          return { status: 'retry' };
        }
      }
      if (warning && warningIdentity !== acceptedWarning) {
        if (!allowConfirmation) return { status: 'retry' };
        const proceed = tr('Continue publishing');
        if (await vscode.window.showWarningMessage(warning, { modal: true }, proceed) !== proceed) return { status: 'cancel' };
        acceptedWarning = warningIdentity;
        // Configuration may have changed while the confirmation was open.
        continue;
      }
    }
    return { status: 'ready', packedWarning: warningIdentity, positionProtectedPaths, positionSources };
  }
}

/**
 * 扫项目里的 `.py`，找出**按旧类名 import** 的文件（相对项目根）。
 *
 * 只在"类名真的变了"时才调用（罕见），所以不做缓存、也不做增量。
 * 排除目录照抄 VS Code 自己的默认值加 `__pycache__` —— 扫进虚拟环境里的几千个文件
 * 既慢又没意义（那些不是项目代码）。
 *
 * 返回**全部**命中；文案里只列前几个，但总数照实报。
 */
async function findLabelEnumReferences(className: string, projectRoot: string): Promise<string[]> {
  if (!projectRoot || !className) return [];
  let uris: vscode.Uri[];
  try {
    uris = await vscode.workspace.findFiles(
      new vscode.RelativePattern(projectRoot, '**/*.py'),
      new vscode.RelativePattern(projectRoot, '**/{node_modules,.venv,venv,.git,__pycache__}/**'),
      LABEL_ENUM_REFERENCE_SCAN_LIMIT,
    );
  } catch {
    return [];
  }
  const sources: Array<{ path: string; source: string }> = [];
  for (const uri of uris) {
    try {
      sources.push({
        path: path.relative(projectRoot, uri.fsPath).split(path.sep).join('/'),
        source: fs.readFileSync(uri.fsPath, 'utf-8'),
      });
    } catch {
      // 读不了就跳过 —— 这是"提示"不是"校验"，不能因为一个文件读不了就少报或误报
    }
  }
  return referencingFiles(sources, className);
}

/** 引用扫描的文件数上限。项目代码远小于这个数，设它只为兜住"工作区开错根"这种情形。 */
const LABEL_ENUM_REFERENCE_SCAN_LIMIT = 2000;

export function repaintAllAssetGalleries(): void {
  for (const c of [...liveControllers]) void c.update();
}

class AssetGalleryController {
  private generation = 0;
  private disposed = false;
  /** 上次刷新时 authoring 是否不可读（用于只在状态翻转时弹一次提示） */
  private lastReadErrors = false;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly webview: vscode.Webview,
    private readonly data: TemplateAssetData,
    private readonly thumbDir: string,
    private readonly isVisible: () => boolean,
    private readonly extensionUri: vscode.Uri,
    private readonly tempStore?: TempScreenshotStore,
  ) {
    liveControllers.add(this);
    this.disposables.push(onAnnotationDataChanged(file => {
      if (sameAnnotationFile(path.dirname(file), this.data.templatesDir)) void this.update();
    }));
    this.disposables.push(
      webview.onDidReceiveMessage((msg) => { void this.onMessage(msg); }),
    );
  }

  attachHtml(): void {
    this.webview.html = assetGalleryHtml(this.webview, this.extensionUri);
  }

  async update(): Promise<void> {
    if (this.disposed || !this.isVisible()) return;
    const gen = ++this.generation;

    this.data.load();
    const imageFiles = this.data.listImages();

    const authoringErrors = this.data.readErrors;
    if (authoringErrors.length && !this.lastReadErrors) {
      void vscode.window.showErrorMessage(tr('The annotation source is invalid. Fix the source file before saving or exporting.'));
    }
    this.lastReadErrors = authoringErrors.length > 0;
    const positions = positionResources(this.data.root);
    const searchIndex = new Map<string, string[]>();
    const imageKey = (imagePath: string) => process.platform === 'win32' ? path.resolve(imagePath).toLowerCase() : path.resolve(imagePath);
    for (const item of positions) {
      const key = imageKey(item.imagePath);
      const names = searchIndex.get(key) ?? [];
      names.push(item.name);
      searchIndex.set(key, names);
    }
    void this.webview.postMessage({
      type: 'sourceError',
      text: authoringErrors.length
        ? tr('The annotation source is invalid. Fix the source file before saving or exporting.')
        : '',
    });
    const metas = imageFiles.map((imgPath) => {
      const size = this.imagePixelSize(imgPath);
      const cats = this.data.getCategoriesForImage(imgPath);
      return {
        name: path.basename(imgPath),
        imagePath: imgPath,
        width: size.width,
        height: size.height,
        categories: cats,
        searchNames: searchIndex.get(imageKey(imgPath)) ?? [],
        annotations: this.data.getAnnotationsForImage(imgPath, true).length,
      };
    });

    await this.webview.postMessage({ type: 'templates', templates: metas });
    if (gen !== this.generation) return;

    const batchSize = 8;
    for (let i = 0; i < metas.length; i += batchSize) {
      if (gen !== this.generation || this.disposed) return;
      await this.pushThumbs(metas.slice(i, i + batchSize).map((meta) => meta.imagePath), gen);
      if (gen !== this.generation || this.disposed) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (gen === this.generation && !this.disposed) {
      void this.webview.postMessage({ type: 'thumbDone' });
    }
  }

  private imagePixelSize(imagePath: string): { width: number; height: number } {
    return this.data.resolveImageSize(imagePath) ?? { width: 0, height: 0 };
  }

  private async pushThumbs(imagePaths: readonly string[], generation = this.generation): Promise<number> {
    const items: { name: string; url: string }[] = [];
    for (const imagePath of imagePaths) {
      if (generation !== this.generation || this.disposed) return 0;
      const size = this.imagePixelSize(imagePath);
      const bbox: [number, number, number, number] = [0, 0, size.width > 0 ? size.width : 100, size.height > 0 ? size.height : 100];
      const file = await cropTemplateThumbFileAsync(imagePath, bbox, this.thumbDir, THUMB_HEIGHT);
      if (generation !== this.generation || this.disposed) return 0;
      if (!file) continue;
      items.push({
        name: path.basename(imagePath),
        url: this.webview.asWebviewUri(vscode.Uri.file(file)).toString(true),
      });
    }
    if (items.length) await this.webview.postMessage({ type: 'thumbs', items });
    return items.length;
  }

  private async onMessage(msg: {
    type?: string;
    name?: string;
    imagePath?: string;
    targetPath?: string;
    imagePaths?: string[];
    command?: string;
    base64Png?: string;
    tempId?: string;
    dragKind?: string;
    hardForeground?: boolean;
  }): Promise<void> {
    switch (msg.type) {
      case 'ready':
        await this.update();
        break;
      case 'openAnnotation': {
        if (msg.imagePath) {
          const imageList = this.data.listImages();
          AnnotationPanel.show(this.extensionUri, this.data, this.thumbDir, msg.imagePath, imageList, () => {
            void this.update();
          });
        }
        break;
      }
      case 'openAnnotationSource': {
        const file = this.data.annotationFile;
        if (file && fs.existsSync(file)) await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file));
        break;
      }
      case 'openSource': {
        if (msg.imagePath && this.data.listImages().includes(msg.imagePath)) {
          await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(msg.imagePath));
        }
        break;
      }
      case 'screenshot': {
        await this.handleScreenshot(msg.hardForeground);
        break;
      }
      case 'saveToAssets': {
        await this.handlePublish();
        break;
      }
      case 'deleteImage': {
        if (msg.imagePath) {
          await this.handleDeleteImage(msg.imagePath);
        }
        break;
      }
      case 'swapAnnotations': {
        if (msg.imagePath && msg.targetPath) {
          await this.handleSwapAnnotations(msg.imagePath, msg.targetPath);
        }
        break;
      }
      case 'requestThumbs': {
        const requested = Array.isArray(msg.imagePaths) ? msg.imagePaths : [];
        if (requested.length > 0) {
          const allowed = new Set(this.data.listImages());
          await this.pushThumbs(requested.filter((imagePath) => typeof imagePath === 'string' && allowed.has(imagePath)));
        }
        break;
      }
      case 'importFile': {
        await this.handleImportFile();
        break;
      }
      case 'dropTemp': {
        const id = msg.tempId || takePendingDrag();
        if (id) await this.handleDropTemp(id);
        break;
      }
    }
  }

  /* ---------- 截图处理 ---------- */

  async handleScreenshot(hardForeground?: boolean): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      void vscode.window.showWarningMessage(tr('No workspace folder open.'));
      return;
    }

    const projectRoot = this.data.root || folder.uri.fsPath;
    const outputDir = path.join(projectRoot, templatesDirectory(projectRoot));
    fs.mkdirSync(outputDir, { recursive: true });

    const now = new Date();
    const ts = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
    const outputPath = path.join(outputDir, `screenshot_${ts}.png`);

    const outcome = await captureGameWindow(outputPath, hardForeground ? 'foreground' : undefined);
    if (!outcome.ok) {
      if (outcome.reason === 'noScript') {
        void vscode.window.showErrorMessage(tr('Screenshot script not found. capture_game_window.py is missing from the extension.'));
      } else if (outcome.reason === 'failed') {
        void vscode.window.showErrorMessage(tr('Screenshot failed: {error}', { error: outcome.error || '' }));
      }
      return;
    }

    void vscode.window.showInformationMessage(tr('Screenshot saved: {name}', { name: path.basename(outputPath) }));
    await this.update();
  }

  /* ---------- 统一发布 ---------- */

  async handlePublish(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      void vscode.window.showWarningMessage(tr('No workspace folder open.'));
      return;
    }
    const selectedRoot = this.data.root || folder.uri.fsPath;
    const { resources: candidates, invalid } = publishableResourceItems(this.data, folder);
    if (!candidates.length) {
      if (invalid) void vscode.window.showErrorMessage(tr('The annotation source is invalid. Fix the source file before saving or exporting.'));
      else void vscode.window.showWarningMessage(tr('No annotations available to publish.'));
      return;
    }

    const resources = await vscode.window.showQuickPick(
      candidates,
      {
        canPickMany: true,
        placeHolder: tr('Select resources to publish'),
      },
    );
    if (!resources?.length) return;

    const selected = new Set(resources.map(item => item.resource));
    const wantsTemplate = selected.has('template');
    const positionSelection = {
      rect: selected.has('rect'),
      point: selected.has('point'),
    };
    const wantsPosition = positionSelection.rect || positionSelection.point;

    // Gather every user decision first. Cancelling the second resource configuration must not leave
    // the first resource already published.
    let templatePlan = wantsTemplate ? await this.prepareTemplatePublish() : undefined;
    if (wantsTemplate && !templatePlan) return;
    const positionPlan = wantsPosition ? await this.preparePositionPublish(positionSelection) : undefined;
    if (wantsPosition && !positionPlan) return;
    const approval: PublishPreviewApproval = {};
    if (!(await this.confirmPublishPreview(templatePlan, positionPlan, approval))) return;

    const combined = !!templatePlan && !!positionPlan;
    if (combined) templatePlan = { ...templatePlan!, combinedPositions: positionPlan };
    let reserved: string[] | undefined;
    try { reserved = combined ? acquireTemplatePublishResources(templatePlan!) : undefined; }
    catch (error) {
      void vscode.window.showErrorMessage(tr('Save failed: {error}', { error: String(error) }));
      return;
    }
    if (combined && !reserved) return;
    try {
      const beforePositionWrite = async () => {
        for (;;) {
          if (combined && !(await this.validateCombinedPublish(selectedRoot, templatePlan!, positionPlan!, reserved!))) return false;
          const confirmationVersion = approval.confirmationVersion ?? 0;
          if (!(await this.confirmPublishPreview(templatePlan, positionPlan, approval))) return false;
          // Every newly accepted modal can outlive a runtime-source change, including
          // an A → B → A preview whose final signature equals its initial signature.
          // Re-probe before allowing the synchronous Position output guard to write.
          if ((approval.confirmationVersion ?? 0) === confirmationVersion) return true;
        }
      };
      const checkPositionOutputs = combined
        ? (files: readonly string[]) => this.validateCombinedPositionOutputs(selectedRoot, templatePlan!, positionPlan!, reserved!, files) : undefined;
      if (positionPlan && !(await this.executePositionPublish(positionPlan, beforePositionWrite, checkPositionOutputs))) return;
      if (templatePlan && !(await this.executeTemplatePublish(templatePlan, !combined, reserved, approval, positionPlan)) && combined) {
        void vscode.window.showWarningMessage(tr('Positions were published, but template publishing did not complete. Review the project before publishing templates again.'));
      }
    } finally {
      for (const resource of reserved ?? []) publishingTemplateResources.delete(resource);
    }
  }

  private async confirmPublishPreview(template: TemplatePublishPlan | undefined,
    positions: PositionPublishPlan | undefined, approval: PublishPreviewApproval = {}): Promise<boolean> {
    try {
      for (;;) {
        const root = template?.projectRoot ?? positions?.root;
        if (!root || !publicationRootMatches(this.data, root) || (positions && !sameAnnotationFile(positions.root, root))) {
          void vscode.window.showWarningMessage(tr('The project changed before publishing. Start publishing again for the current project.'));
          return false;
        }
        const relative = (file: string) => path.relative(root, file).split(path.sep).join('/') || '.';
        this.data.load();
        if (template && this.data.readErrors.length) throw new Error(tr('The annotation source is invalid. Fix the source file before saving or exporting.'));
        const used = new Set(this.data.data.annotations.map(annotation => annotation.category_id));
        const positionFiles = positions ? positionPublishOutputFiles(root, positions.format, positions.options) : [];
        if (positions && !positionFiles.length) throw new Error(tr('Could not publish positions: {error}', { error: 'target' }));
        const preview = buildPublishPreview({
          template: template ? {
            format: template.format,
            targetLabel: relative(template.targetFolder),
            enumPath: template.generateEnum && template.absEnumPath ? relative(template.absEnumPath) : undefined,
            draftNames: this.data.data.categories.filter(category => used.has(category.id)).map(category => category.name),
            publishedNames: readPublishedTemplateNames(template.targetFolder, template.format),
          } : undefined,
          position: positions ? {
            format: positions.format, rect: positions.options.rect, point: positions.options.point,
            files: positionFiles.map(relative),
          } : undefined,
        });
        const physicalOutputs = preview.files.map(file => templatePublishResourceKey(path.resolve(root, file.label)));
        const signature = JSON.stringify([root, template?.format, template?.enumClassName, physicalOutputs, preview]);
        if (approval.signature === signature) {
          if (positions) positions.expectedPhysicalOutputs = positionFiles.map(resolveTemplatePhysicalPath);
          return true;
        }
        type Row = vscode.QuickPickItem & { publish?: boolean };
        const icons = { file: '$(file)', add: '$(diff-added)', keep: '$(circle-filled)', remove: '$(diff-removed)' } as const;
        const descriptions = { file: '', add: tr('new'), keep: tr('overwrite'), remove: tr('removed from published') } as const;
        const items: Row[] = [
          { label: `$(cloud-upload) ${tr('Publish')}`, description: root, detail: tr('Write the files below'), publish: true, alwaysShow: true },
          { label: tr('Files to write'), kind: vscode.QuickPickItemKind.Separator },
          ...preview.files.map(row => ({ label: `${icons.file} ${row.label}` })),
        ];
        if (!preview.comparisonAvailable) items.push({ label: tr('Existing template names could not be read; the selected output will be replaced.') });
        if (preview.templates.length) {
          items.push({ label: tr('Templates: {add} new · {keep} overwrite · {remove} removed', preview.counts), kind: vscode.QuickPickItemKind.Separator });
          items.push(...preview.templates.map(row => ({ label: `${icons[row.kind]} ${row.label}`, description: descriptions[row.kind] })));
        }
        const confirmed = await new Promise<boolean>(resolve => {
          const picker = vscode.window.createQuickPick<Row>();
          picker.title = tr('Publish preview');
          picker.placeholder = tr('Review what will be written. Enter on “Publish” to continue, Esc to cancel.');
          picker.items = items;
          picker.activeItems = [items[0]];
          let accepted = false;
          picker.onDidAccept(() => {
            if (!picker.selectedItems[0]?.publish) return;
            accepted = true;
            picker.hide();
          });
          picker.onDidHide(() => { picker.dispose(); resolve(accepted); });
          picker.show();
        });
        if (!confirmed) return false;
        approval.signature = signature;
        approval.confirmationVersion = (approval.confirmationVersion ?? 0) + 1;
        // The modal can outlive changes to the project, target aliases, or template names.
        // Rebuild before returning and ask again if the reviewed output changed.
      }
    } catch (error) {
      void vscode.window.showErrorMessage(tr('Save failed: {error}', { error: String(error) }));
      return false;
    }
  }

  private validatePositionPreviewOutputs(plan: PositionPublishPlan, files: readonly string[]): boolean {
    try {
      if (!publicationRootMatches(this.data, plan.root)) return false;
      requirePositionPublishOutputs(plan, files);
      return true;
    } catch {
      void vscode.window.showWarningMessage(tr('Template publishing options changed. Review the selected resources and publish again.'));
      return false;
    }
  }

  private async validateCombinedPublish(root: string, template: TemplatePublishPlan, positions: PositionPublishPlan, reserved: readonly string[]): Promise<boolean> {
    const matches = () => publicationRootMatches(this.data, root) &&
      sameAnnotationFile(template.projectRoot, root) && sameAnnotationFile(positions.root, root);
    if (!matches()) {
      void vscode.window.showWarningMessage(tr('The project changed before publishing. Start publishing again for the current project.'));
      return false;
    }
    try {
      const positionFiles = positionPublishOutputFiles(root, positions.format, positions.options);
      if (!positionFiles.length) {
        void vscode.window.showErrorMessage(tr('Could not publish positions: {error}', { error: 'target' }));
        return false;
      }
      const physicalOutputs = positionFiles.map(resolveTemplatePhysicalPath);
      const status = await this.validateTemplatePublishPlan(template, true, positionFiles);
      if (status === 'ready') {
        positions.expectedPhysicalOutputs ??= physicalOutputs;
        if (!this.validateCombinedPositionOutputs(root, template, positions, reserved,
          positionPublishOutputFiles(root, positions.format, positions.options))) return false;
      }
      if (!matches()) {
        void vscode.window.showWarningMessage(tr('The project changed before publishing. Start publishing again for the current project.'));
        return false;
      }
      if (status === 'ready') return true;
      if (status === 'retry') void vscode.window.showWarningMessage(tr('Template publishing options changed. Review the selected resources and publish again.'));
    } catch (error) {
      if (error instanceof TemplatePublishPlanChangedError) {
        void vscode.window.showWarningMessage(tr('Template publishing options changed. Review the selected resources and publish again.'));
      } else if (error instanceof EnumRevisionChangedError) void vscode.window.showWarningMessage(error.message);
      else if (error instanceof vscode.CancellationError) {
        void vscode.window.showWarningMessage(tr('The project changed before publishing. Start publishing again for the current project.'));
      } else void vscode.window.showErrorMessage(tr('Save failed: {error}', { error: String(error) }));
    }
    return false;
  }

  private validateCombinedPositionOutputs(root: string, template: TemplatePublishPlan, positions: PositionPublishPlan,
    reserved: readonly string[], files: readonly string[]): boolean {
    try {
      if (!publicationRootMatches(this.data, root) || !sameAnnotationFile(template.projectRoot, root) || !sameAnnotationFile(positions.root, root)) {
        void vscode.window.showWarningMessage(tr('The project changed before publishing. Start publishing again for the current project.'));
        return false;
      }
      requireTemplatePublishReservation(template, reserved);
      if (template.generateEnum && template.absEnumPath && template.expectedEnumRevision) this.requireReviewedEnum(template);
      requirePositionPublishOutputs(positions, files);
      // A source alias can move onto an unchanged Position destination during collection.
      // Recheck the folders from the same approved probe without another await or image scan.
      if (files.some(file => (template.positionProtectedPaths ?? []).some(protectedPath =>
        templatePublishPathsOverlap(file, protectedPath) || templatePathLinkInside(file, resolveTemplatePhysicalPath(protectedPath)) ||
        templatePathLinkInside(protectedPath, resolveTemplatePhysicalPath(file))))) {
        throw new TemplatePublishPlanChangedError('retry');
      }
      return true;
    } catch (error) {
      if (error instanceof TemplatePublishPlanChangedError) {
        void vscode.window.showWarningMessage(tr('Template publishing options changed. Review the selected resources and publish again.'));
      } else if (error instanceof EnumRevisionChangedError) void vscode.window.showWarningMessage(error.message);
      else void vscode.window.showErrorMessage(tr('Save failed: {error}', { error: String(error) }));
      return false;
    }
  }

  private async handlePublishPositions(selection: { rect: boolean; point: boolean }): Promise<void> {
    const plan = await this.preparePositionPublish(selection);
    const approval: PublishPreviewApproval = {};
    if (plan) await this.executePositionPublish(plan, () => this.confirmPublishPreview(undefined, plan, approval));
  }

  private async preparePositionPublish(
    selection: { rect: boolean; point: boolean },
  ): Promise<PositionPublishPlan | undefined> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      void vscode.window.showWarningMessage(tr('No workspace folder open.'));
      return undefined;
    }
    const root = this.data.root || folder.uri.fsPath;
    const folderUri = folder.uri;
    let format: PositionPublishFormat | undefined;
    let jsonTarget = positionPublishTargetSetting('json', folderUri, root);
    let pythonTarget = positionPublishTargetSetting('python', folderUri, root);

    for (;;) {
      jsonTarget = positionPublishTargetSetting('json', folderUri, root);
      pythonTarget = positionPublishTargetSetting('python', folderUri, root);
      const pythonDir = pythonTarget.value.replace(/\/+$/, '');
      const items: Array<vscode.QuickPickItem & {
        format?: PositionPublishFormat;
        edit?: PositionPublishTargetKind;
      }> = [
        {
          label: 'JSON',
          description: `${jsonTarget.value} · ${tr(jsonTarget.source)}`,
          format: 'json',
        },
        {
          label: tr('Python data + parser'),
          description: `${pythonDir}/ScreenRatio.py + PositionMap.py · ${tr(pythonTarget.source)}`,
          format: 'python',
        },
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        {
          label: '$(settings-gear) ' + tr('JSON output path'),
          description: `${jsonTarget.value} · ${tr(jsonTarget.source)}`,
          edit: 'json',
        },
        {
          label: '$(settings-gear) ' + tr('Python output directory'),
          description: `${pythonTarget.value} · ${tr(pythonTarget.source)}`,
          edit: 'python',
        },
      ];
      const choice = await vscode.window.showQuickPick(items, {
        placeHolder: tr('Position export format — paths can be configured below'),
      });
      if (!choice) return undefined;
      if (choice.edit) {
        await editPositionPublishTarget(choice.edit, folderUri, root);
        continue;
      }
      if (!choice.format) continue;
      format = choice.format;
      break;
    }

    if (selection.rect !== selection.point) {
      const publishSelected = tr('Publish selected positions');
      const confirm = await vscode.window.showWarningMessage(
        tr('Publishing only the selected position type replaces the complete Position output and removes unselected positions.'),
        { modal: true },
        publishSelected,
      );
      if (confirm !== publishSelected) return undefined;
    }
    if (!format) return undefined;

    return {
      root,
      format,
      options: {
        ...selection,
        jsonTarget: jsonTarget.value,
        pythonTargetDir: pythonTarget.value,
      },
    };
  }

  private async executePositionPublish(plan: PositionPublishPlan, beforeWrite?: () => Promise<boolean>,
    checkOutputs?: (files: readonly string[]) => boolean): Promise<boolean> {
    checkOutputs ??= files => !plan.expectedPhysicalOutputs || this.validatePositionPreviewOutputs(plan, files);
    const rootStillMatches = () => {
      if (publicationRootMatches(this.data, plan.root)) return true;
      void vscode.window.showWarningMessage(tr('The project changed before publishing. Start publishing again for the current project.'));
      return false;
    };
    if (beforeWrite && !(await beforeWrite())) return false;
    if (!rootStillMatches()) return false;
    const directory = templatesDirectory(plan.root);
    const publish = async (options: PositionPublishOptions): Promise<PositionPublishResult | undefined> => {
      if (!rootStillMatches()) return undefined;
      // Collection may take long enough for the runtime configuration to change.
      // Revalidate afterwards, then write this detached projection without collecting again.
      const prepared = beforeWrite ? collectPositionRuntime(plan.root, directory, options) : undefined;
      if (prepared) {
        if (prepared.errors.length || !prepared.file.positions.length) {
          return { ok: false, errors: prepared.errors.length ? prepared.errors : ['empty'], files: [] };
        }
        if (!(await beforeWrite!()) || !rootStillMatches()) return undefined;
      }
      return publishPositionsByFormat(plan.root, directory, plan.format, options, checkOutputs, prepared);
    };
    const confirmedManualFiles = new Set(plan.options.confirmedManualFiles ?? []);
    let result = await publish(plan.options);
    if (!result) return false;
    while (!result.ok && result.errors.includes('manual') && result.protectedFiles?.length) {
      const unconfirmedFiles = result.protectedFiles.filter(file => !confirmedManualFiles.has(file));
      if (!unconfirmedFiles.length) break;
      const names = unconfirmedFiles.map(file => path.relative(plan.root, file)).join('\n');
      const overwrite = await vscode.window.showWarningMessage(
        tr('These existing files require explicit overwrite confirmation:\n{files}', { files: names }),
        { modal: true },
        tr('Overwrite'),
      );
      if (overwrite !== tr('Overwrite')) return false;
      for (const file of unconfirmedFiles) confirmedManualFiles.add(file);
      result = await publish({
        ...plan.options,
        confirmedManualFiles: [...confirmedManualFiles],
      });
      if (!result) return false;
    }

    if (!result.ok) {
      const detail = result.errors.join(', ') || 'unknown';
      void vscode.window.showErrorMessage(tr('Could not publish positions: {error}', { error: detail }));
      return false;
    }
    const files = result.files.map(file => path.relative(plan.root, file).replace(/\\/g, '/')).join(', ');
    void vscode.window.showInformationMessage(tr('Published positions: {files}', { files }));
    return true;
  }

  /* ---------- Template 发布 ---------- */

  private async handleSaveToAssets(): Promise<void> {
    const plan = await this.prepareTemplatePublish();
    if (plan) await this.executeTemplatePublish(plan);
  }

  private async prepareTemplatePublish(selectedFormat?: TemplateExportFormat): Promise<TemplatePublishPlan | undefined> {
    this.data.load();
    if (this.data.readErrors.length) {
      void vscode.window.showErrorMessage(tr('The annotation source is invalid. Fix the source file before saving or exporting.'));
      return undefined;
    }
    if (!this.data.listImages().some(image => this.data.getAnnotationsForImage(image, true).length > 0)) {
      void vscode.window.showWarningMessage(tr('No Template annotations to publish.'));
      return undefined;
    }
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      void vscode.window.showWarningMessage(tr('No workspace folder open.'));
      return undefined;
    }
    const projectRoot = this.data.root || folder.uri.fsPath;
    const formatItems = [
      { label: tr('Split templates (recommended)'),
        description: tr('One cropped PNG per template; geometry is stored in its filename.'), format: 'split' as const },
      { label: tr('Packed COCO (legacy)'),
        description: tr('Combined images with one COCO annotation file.'), format: 'packed' as const },
    ];
    // A resumed plan keeps its preferred format first, but the user can switch it
    // when the previous runtime configuration no longer supports that format.
    if (selectedFormat === 'packed') formatItems.reverse();
    const formatPick = await vscode.window.showQuickPick(formatItems, { placeHolder: tr('Template export format') });
    if (!formatPick) return undefined;
    let format = formatPick.format;
    const { pythonPath } = getProjectConfig();
    const windowConfig = await probeWindowConfig(projectRoot, pythonPath);
    const targets: SaveTarget[] = [
      { label: 'assets', description: tr('saveToAssetsStandaloneApp'), folder: path.join(projectRoot, 'assets') },
      { label: 'ok_tasks/assets', description: tr('saveToAssetsCustomScripts'), folder: path.join(projectRoot, 'ok_tasks', 'assets') },
    ];

    const folderUri = folder.uri;
    const rememberEnumPath = (value: string) => setIdeSetting('labelEnumPath', value, folderUri);
    const rememberEnumName = (value: string) => setIdeSetting('labelEnumName', value, folderUri);
    const validateEnumPathInput = (value: string): string | undefined =>
      labelEnumPathInputError(value)
        ? tr('Enum file path must be relative and stay within the workspace root.')
        : undefined;
    let enumPath = labelEnumPathSetting(folderUri, projectRoot);
    if (!enumPath) {
      const discovered = windowConfig?.labelEnumRelativePath;
      if (discovered) {
        try { enumPath = normalizeLabelEnumPathInput(discovered); } catch { /* invalid project path */ }
      }
    }
    let enumName = ideSetting<string>('labelEnumName', folderUri) ?? '';

    let targetFolder = '';
    let targetLabel = '';
    let packedWarning: string | undefined;
    let enumPathDecided = false;
    for (;;) {
      const quickPickItems = saveToAssetsItems({
        targets,
        enumPath,
        enumName,
        labels: {
          path: tr('Enum file path'),
          name: tr('Enum class name'),
          notSet: tr('Not set — click to set'),
          derived: tr('Not set — follows the project convention'),
        },
      }).map((item) => item.separator
        ? { ...item, kind: vscode.QuickPickItemKind.Separator }
        : item);
      const pick = await vscode.window.showQuickPick(
        [...quickPickItems, { label: tr('Change export format…'), changeFormat: true as const }],
        { placeHolder: tr('Save templates to...') },
      );
      if (!pick) return undefined;
      if ('changeFormat' in pick) {
        const choices = [...formatItems].sort((left, right) => Number(right.format === format) - Number(left.format === format));
        const changed = await vscode.window.showQuickPick(choices, { placeHolder: tr('Template export format') });
        if (changed) format = changed.format;
        continue;
      }
      if (pick.separator) continue;
      if (pick.target) {
        const check = await checkTemplatePublishTarget(projectRoot, pick.target, format);
        if (check.status === 'retry') continue;
        if (check.status === 'cancel') return undefined;
        packedWarning = check.packedWarning;
        targetFolder = pick.target;
        targetLabel = pick.label;
        break;
      }
      if (pick.edit === 'enumName') {
        const edited = await vscode.window.showInputBox({
          prompt: tr('LabelEnum class name (leave empty to follow the project convention)'),
          placeHolder: enumPath ? labelEnumClassName(path.join(projectRoot, enumPath)) : '',
          value: enumName,
        });
        if (edited === undefined) continue;
        enumName = edited.trim();
        await rememberEnumName(enumName);
        continue;
      }
      const edited = await vscode.window.showInputBox({
        prompt: tr('LabelEnum.py file path (relative to workspace root, leave empty to skip)'),
        placeHolder: tr('e.g. assets/data/LabelEnum.py or src/label_enum.py'),
        value: enumPath,
        validateInput: validateEnumPathInput,
      });
      if (edited === undefined) continue;
      enumPath = normalizeLabelEnumPathInput(edited);
      enumPathDecided = true;
      await rememberEnumPath(enumPath);
    }

    if (needsEnumPathPrompt(enumPath, enumPathDecided)) {
      const edited = await vscode.window.showInputBox({
        prompt: tr('LabelEnum.py file path (relative to workspace root, leave empty to skip)'),
        placeHolder: tr('e.g. assets/data/LabelEnum.py or src/label_enum.py'),
        value: derivedEnumPath(targetLabel),
        validateInput: validateEnumPathInput,
      });
      if (edited === undefined) return undefined;
      enumPath = normalizeLabelEnumPathInput(edited);
      await rememberEnumPath(enumPath);
    }

    const generateEnum = enumPath.length > 0;
    const absEnumPath = generateEnum ? path.join(projectRoot, enumPath) : undefined;
    if (absEnumPath && !isPathInsideRoot(projectRoot, absEnumPath)) {
      void vscode.window.showErrorMessage(tr('Enum file path must be relative and stay within the workspace root.'));
      return undefined;
    }

    // The enum picker can choose a path after the destination was checked, and the
    // runtime configuration may have changed while either dialog was open.
    const finalTarget = await checkTemplatePublishTarget(projectRoot, targetFolder, format, packedWarning, absEnumPath);
    if (finalTarget.status === 'cancel') return undefined;
    if (finalTarget.status === 'retry') return this.prepareTemplatePublish(format);
    packedWarning = finalTarget.packedWarning;
    const enumClassName = absEnumPath
      ? writableClassName(labelEnumClassName(absEnumPath, projectRoot, folderUri)) : undefined;
    const enumReview = absEnumPath
      ? await this.confirmLabelEnumRename(absEnumPath, projectRoot, enumClassName!) : undefined;
    if (absEnumPath && !enumReview) return undefined;

    return {
      projectRoot,
      folderUri,
      targetFolder,
      targetLabel,
      generateEnum,
      absEnumPath,
      expectedEnumRevision: enumReview?.revision,
      enumPhysicalPath: enumReview?.physicalPath,
      enumClassName,
      format,
      packedWarning,
    };
  }

  private async validateTemplatePublishPlan(plan: TemplatePublishPlan, allowConfirmation: boolean, positionFiles?: readonly string[]): Promise<'ready' | 'retry' | 'cancel'> {
    const positions = plan.combinedPositions;
    if (positions) {
      positionFiles ??= positionPublishOutputFiles(positions.root, positions.format, positions.options);
      if (!positionFiles.length) throw new TemplatePublishPlanChangedError('retry');
      if (positions.expectedPhysicalOutputs) requirePositionPublishOutputs(positions, positionFiles);
    }
    const check = await checkTemplatePublishTarget(plan.projectRoot, plan.targetFolder, plan.format, plan.packedWarning,
      plan.generateEnum ? plan.absEnumPath : undefined, allowConfirmation, positionFiles, plan.approvedPositionSources);
    if (!publicationRootMatches(this.data, plan.projectRoot)) throw new vscode.CancellationError();
    if (check.status === 'ready') {
      if (positions?.expectedPhysicalOutputs) requirePositionPublishOutputs(positions,
        positionPublishOutputFiles(positions.root, positions.format, positions.options));
      this.requireReviewedEnum(plan);
      plan.packedWarning = check.packedWarning;
      plan.positionProtectedPaths = check.positionProtectedPaths;
      plan.approvedPositionSources ??= check.positionSources;
    }
    return check.status;
  }

  private requireReviewedEnum(plan: TemplatePublishPlan): void {
    if (!plan.generateEnum || !plan.absEnumPath || !plan.expectedEnumRevision) return;
    if (plan.enumPhysicalPath && templatePublishResourceKey(plan.absEnumPath) !== templatePublishPhysicalKey(plan.enumPhysicalPath)) {
      throw new EnumRevisionChangedError(plan.absEnumPath);
    }
    requireEnumRevision(plan.absEnumPath, plan.expectedEnumRevision);
  }

  private async executeTemplatePublish(plan: TemplatePublishPlan, allowReconfigure = true, reserved?: readonly string[],
    approval: PublishPreviewApproval = {}, positions?: PositionPublishPlan): Promise<boolean> {
    let acquired: string[] = [];
    const currentRootMatches = () => {
      const root = this.data.root || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
      return !!root && sameAnnotationFile(root, plan.projectRoot);
    };
    try {
      for (;;) {
        if (!currentRootMatches()) {
          if (!allowReconfigure) throw new vscode.CancellationError();
          const revised = await this.prepareTemplatePublish(plan.format);
          if (!revised) return false;
          plan = revised;
          continue;
        }
        let status: 'ready' | 'retry' | 'cancel';
        try { status = await this.validateTemplatePublishPlan(plan, allowReconfigure); }
        catch (error) {
          if (error instanceof vscode.CancellationError && allowReconfigure && !currentRootMatches()) continue;
          throw error;
        }
        if (status === 'ready') break;
        if (status === 'cancel') return false;
        if (!allowReconfigure) throw new TemplatePublishPlanChangedError(status);
        const revised = await this.prepareTemplatePublish(plan.format);
        if (!revised) return false;
        plan = revised;
      }
      if (!(await this.confirmPublishPreview(plan, positions, approval))) return false;
      if (reserved) {
        requireTemplatePublishReservation(plan, reserved);
      } else {
        const resources = acquireTemplatePublishResources(plan);
        if (!resources) return false;
        acquired = resources;
      }
      this.data.ensureTemplateFolder();
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: tr('Saving to assets…'),
          cancellable: true,
        },
        async (progress, token) => {
          if (!currentRootMatches()) throw new vscode.CancellationError();
          const publicationToken: vscode.CancellationToken = {
            get isCancellationRequested() { return token.isCancellationRequested || !currentRootMatches(); },
            onCancellationRequested: token.onCancellationRequested,
          };
          await this.data.saveToAssets(
            plan.targetFolder,
            plan.generateEnum,
            plan.absEnumPath,
            (done, total) => {
              progress.report({ message: plan.format === 'split'
                ? tr('Exporting templates {done}/{total}…', { done, total })
                : tr('Packing pages {done}/{total}…', { done, total }) });
            },
            publicationToken,
            plan.folderUri,
            plan.format,
            plan.expectedEnumRevision,
            plan.enumClassName,
            async () => {
              // Recheck after rendering finishes, immediately before the exporter
              // touches any published output. Reconfiguration happens only after cleanup.
              if (publicationToken.isCancellationRequested) throw new vscode.CancellationError();
              const status = await this.validateTemplatePublishPlan(plan, false);
              if (status !== 'ready') throw new TemplatePublishPlanChangedError(status);
              requireTemplatePublishReservation(plan, reserved ?? acquired);
            },
          );
        },
      );
      void vscode.window.showInformationMessage(tr('Saved to: {path}', {
        path: plan.format === 'split' ? `${plan.targetLabel}/templates` : plan.targetLabel,
      }));
      return true;
    } catch (e) {
      if (e instanceof PublishedTemplateBackupsChangedError) {
        void vscode.window.showWarningMessage(e.message);
        return true;
      } else if (e instanceof TemplateExportRolledBackError && e.cause instanceof EnumRevisionChangedError) {
        // A complete rollback may retain installed files for recovery. Show their
        // locations before offering an independent export a new enum review.
        void vscode.window.showWarningMessage(e.message);
      } else if (e instanceof EnumRevisionChangedError) {
        void vscode.window.showWarningMessage(String(e.message));
      } else if (e instanceof TemplatePublishPlanChangedError) {
        if (e.status === 'cancel') return false;
        void vscode.window.showWarningMessage(tr('Template publishing options changed. Review the selected resources and publish again.'));
      } else if (e instanceof vscode.CancellationError) {
        void vscode.window.showInformationMessage(tr('Save to assets cancelled.'));
        return false;
      } else {
        void vscode.window.showErrorMessage(tr('Save failed: {error}', { error: String(e) }));
        return false;
      }
    } finally {
      for (const resource of acquired) publishingTemplateResources.delete(resource);
    }
    // Release the old resource group before reopening configuration or publishing again.
    if (!allowReconfigure) return false;
    const revised = await this.prepareTemplatePublish(plan.format);
    return revised ? this.executeTemplatePublish(revised, true, undefined, approval, positions) : false;
  }

  private async confirmLabelEnumRename(
    absEnumPath: string,
    projectRoot: string,
    newClassName: string,
  ): Promise<{ revision: TemplateFileRevision; physicalPath: string } | undefined> {
    try {
      for (;;) {
        const physicalPath = resolveTemplatePhysicalPath(absEnumPath);
        const snapshot = readTemplateFileSnapshot(physicalPath);
        const revision = snapshot.revision;
        const unchanged = () => templatePublishResourceKey(absEnumPath) === templatePublishPhysicalKey(physicalPath) &&
          sameTemplateFileRevision(revision, readTemplateFileRevision(physicalPath));
        const existingSource = revision.exists ? snapshot.bytes.toString('utf-8') : undefined;
        const impact = labelEnumRenameImpact({ existingSource, newClassName });
        if (impact) {
          const refs = await findLabelEnumReferences(impact.existingClassName, projectRoot);
          if (!unchanged()) {
            void vscode.window.showWarningMessage(tr('The enum file changed before publishing: {file}. Review the export options and try again.', { file: absEnumPath }));
            continue;
          }
          const overwrite = tr('Overwrite anyway');
          const choice = await vscode.window.showWarningMessage(
            labelEnumRenameMessage(impact, refs, tr), { modal: true }, overwrite,
          );
          if (choice !== overwrite) return undefined;
        }
        if (unchanged()) return { revision, physicalPath };
        void vscode.window.showWarningMessage(tr('The enum file changed before publishing: {file}. Review the export options and try again.', { file: absEnumPath }));
      }
    } catch (error) {
      void vscode.window.showErrorMessage(tr('Save failed: {error}', { error: String(error) }));
      return undefined;
    }
  }

  /* ---------- 删除图片 ---------- */
  private async handleDeleteImage(imagePath: string): Promise<void> {
    const name = path.basename(imagePath);
    const confirm = await vscode.window.showWarningMessage(
      tr("Delete '{name}'? This cannot be undone.", { name }),
      { modal: true },
      tr('Delete'),
    );
    if (confirm !== tr('Delete')) return;

    const deleted = this.data.deleteImage(imagePath);
    if (deleted === true) {
      void vscode.window.showInformationMessage(tr('Deleted: {name}', { name }));
      await this.update();
    } else if (typeof deleted === 'string') {
      void vscode.window.showErrorMessage(tr('Deleted the record for {name}, but the temporary file is still at {path}.', { name, path: deleted }));
      await this.update();
    } else {
      void vscode.window.showErrorMessage(tr('Failed to delete: {name}', { name }));
    }
  }

  /* ---------- 交换两张图的标注 ---------- */

  private async handleSwapAnnotations(sourcePath: string, targetPath: string): Promise<void> {
    if (!sourcePath || !targetPath || sourcePath === targetPath) return;
    const allowed = new Set(this.data.listImages());
    if (!allowed.has(sourcePath) || !allowed.has(targetPath)) {
      void vscode.window.showErrorMessage(tr('Failed to swap annotations.'));
      return;
    }
    const sourceEntry = this.data.getSwapImageEntry(sourcePath);
    const targetEntry = this.data.getSwapImageEntry(targetPath);
    if (sourceEntry && targetEntry && sourceEntry.id === targetEntry.id) {
      void vscode.window.showErrorMessage(tr('Failed to swap annotations.'));
      return;
    }

    const sourceSize = this.data.resolveImageSize(sourcePath);
    const targetSize = this.data.resolveImageSize(targetPath);
    if (!sourceSize || !targetSize) {
      void vscode.window.showErrorMessage(tr('Cannot read image size, so annotations cannot be swapped.'));
      return;
    }

    const sourceBoxes = this.boxesOf(sourcePath);
    const targetBoxes = this.boxesOf(targetPath);
    if (sourceBoxes.length === 0 && targetBoxes.length === 0) {
      void vscode.window.showInformationMessage(tr('Neither image has annotations, nothing to swap.'));
      return;
    }

    const first = path.basename(sourcePath);
    const second = path.basename(targetPath);
    const scaled = !isSameSize(sourceSize, targetSize);
    const detail = [
      scaled
        ? tr('Sizes differ ({from} → {to}); boxes are scaled proportionally.', {
            from: `${sourceSize.width}×${sourceSize.height}`,
            to: `${targetSize.width}×${targetSize.height}`,
          })
        : '',
      tr('{first}: {firstCount} boxes, {second}: {secondCount} boxes', {
        first,
        second,
        firstCount: String(sourceBoxes.length),
        secondCount: String(targetBoxes.length),
      }),
    ].filter((line) => line.length > 0).join('\n');

    const swap = tr('Swap');
    const choice = await vscode.window.showWarningMessage(
      tr("Swap annotations between '{first}' and '{second}'?", { first, second }),
      { modal: true, detail },
      swap,
    );
    if (choice !== swap) return;

    this.data.load();
    const currentImages = new Set(this.data.listImages());
    if (!currentImages.has(sourcePath) || !currentImages.has(targetPath)) {
      void vscode.window.showWarningMessage(tr('Annotations changed while confirming. Retry the swap.'));
      return;
    }
    const currentSourceSize = this.data.resolveImageSize(sourcePath);
    const currentTargetSize = this.data.resolveImageSize(targetPath);
    if (this.data.getSwapImageEntry(sourcePath)?.id !== sourceEntry?.id
      || this.data.getSwapImageEntry(targetPath)?.id !== targetEntry?.id
      || !currentSourceSize || !currentTargetSize
      || !isSameSize(currentSourceSize, sourceSize) || !isSameSize(currentTargetSize, targetSize)
      || JSON.stringify(this.boxesOf(sourcePath)) !== JSON.stringify(sourceBoxes)
      || JSON.stringify(this.boxesOf(targetPath)) !== JSON.stringify(targetBoxes)) {
      void vscode.window.showWarningMessage(tr('Annotations changed while confirming. Retry the swap.'));
      return;
    }

    let ok: boolean;
    try {
      ok = this.data.swapAnnotationsForImages(
        sourcePath,
        targetPath,
        scaleBoxes(targetBoxes, targetSize, sourceSize),
        scaleBoxes(sourceBoxes, sourceSize, targetSize),
        sourceSize,
        targetSize,
      );
    } catch {
      void vscode.window.showErrorMessage(tr('Failed to swap annotations.'));
      return;
    }
    if (!ok) {
      void vscode.window.showErrorMessage(tr('Failed to swap annotations.'));
      return;
    }
    // 从刚保存的数据取同一规范形状；scaleBoxes 的属性顺序与 boxesOf 不同，不能直接 stringify 比较。
    const swappedSource = this.boxesOf(sourcePath);
    const swappedTarget = this.boxesOf(targetPath);
    const swappedSourceId = this.data.getSwapImageEntry(sourcePath)?.id;
    const swappedTargetId = this.data.getSwapImageEntry(targetPath)?.id;
    const swappedRoot = this.data.root;
    const swappedAnnotationFile = this.data.annotationFile;
    await this.update();
    AnnotationPanel.current?.controller.reloadIfShowing([sourcePath, targetPath]);
    // 等待通知期间允许继续编辑；撤销前重查项目、图片身份、尺寸与框，避免覆盖后续操作。
    const undo = tr('Undo');
    const picked = await vscode.window.showInformationMessage(
      tr("Swapped annotations between '{first}' and '{second}'.", { first, second }),
      undo,
    );
    if (picked !== undo) return;
    this.data.load();
    const undoImages = new Set(this.data.listImages());
    if (this.data.root !== swappedRoot || this.data.annotationFile !== swappedAnnotationFile
      || !undoImages.has(sourcePath) || !undoImages.has(targetPath)
      || this.data.getSwapImageEntry(sourcePath)?.id !== swappedSourceId
      || this.data.getSwapImageEntry(targetPath)?.id !== swappedTargetId
      || !isSameSize(this.data.resolveImageSize(sourcePath), sourceSize)
      || !isSameSize(this.data.resolveImageSize(targetPath), targetSize)
      || JSON.stringify(this.boxesOf(sourcePath)) !== JSON.stringify(swappedSource)
      || JSON.stringify(this.boxesOf(targetPath)) !== JSON.stringify(swappedTarget)) {
      void vscode.window.showWarningMessage(tr('Annotations changed after the swap, so it cannot be undone automatically.'));
      return;
    }
    let restored = false;
    try {
      restored = this.data.swapAnnotationsForImages(sourcePath, targetPath, sourceBoxes, targetBoxes, sourceSize, targetSize);
    } catch {
      restored = false;
    }
    if (!restored) {
      void vscode.window.showErrorMessage(tr('Failed to undo the swap.'));
      return;
    }
    await this.update();
    AnnotationPanel.current?.controller.reloadIfShowing([sourcePath, targetPath]);
    void vscode.window.showInformationMessage(tr("Swap undone: '{first}' and '{second}' have their original annotations again.", { first, second }));
  }

  private boxesOf(imagePath: string): SwapBox[] {
    return this.data.getAnnotationsForImage(imagePath, true).map((ann) => ({
      category: ann.categoryName,
      x: ann.bbox[0],
      y: ann.bbox[1],
      w: ann.bbox[2],
      h: ann.bbox[3],
    }));
  }

  /* ---------- 导入文件 ---------- */
  private async handleImportFile(): Promise<void> {
    const uris = await vscode.window.showOpenDialog({
      canSelectFiles: true,
      canSelectFolders: false,
      canSelectMany: true,
      filters: { [tr('importImagesFilter')]: ['png', 'jpg', 'jpeg', 'bmp'] },
      title: tr('Import images to {dir}', { dir: templatesDirectory(this.data.root) }),
    });
    if (!uris || uris.length === 0) return;

    this.data.ensureTemplateFolder();
    let count = 0;
    for (const uri of uris) {
      if (this.data.importImageFile(uri.fsPath)) count++;
    }
    if (count > 0) {
      void vscode.window.showInformationMessage(tr('Imported {count} image(s)', { count: String(count) }));
      await this.update();
    }
  }

  /* ---------- 接收临时截图拖拽 ---------- */
  private async handleDropTemp(tempId: string): Promise<void> {
    if (!this.tempStore) return;
    const target = this.tempStore.get(tempId);
    if (!target) {
      void vscode.window.showWarningMessage(tr('The dragged screenshot is no longer available.'));
      return;
    }
    const dst = this.data.importImageFile(target.filePath, true);
    if (!dst) {
      void vscode.window.showErrorMessage(tr('Failed to add to Annotation Management: {error}', { error: target.name }));
      return;
    }
    void vscode.window.showInformationMessage(tr('Added to Annotation Management: {name}', { name: path.basename(dst) }));
    await this.update();
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    liveControllers.delete(this);
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
  }
}

/* ---------------- 侧边栏视图 ---------------- */

export class TemplateAssetViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'okScriptToolkit.templateAssets';

  constructor(
    private readonly data: TemplateAssetData,
    private readonly thumbDir: string,
    private readonly extensionUri: vscode.Uri,
    private readonly tempStore?: TempScreenshotStore,
  ) { }

  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.file(this.thumbDir), this.extensionUri],
    };
    const controller = new AssetGalleryController(
      view.webview,
      this.data,
      this.thumbDir,
      () => view.visible,
      this.extensionUri,
      this.tempStore,
    );
    controller.attachHtml();
    if (view.visible) void prewarmScreenshotCapture();
    view.onDidChangeVisibility(() => {
      if (view.visible) { void prewarmScreenshotCapture(); void controller.update(); }
    });
    view.onDidDispose(() => controller.dispose());
  }
}

/* ---------------- 编辑器面板 ---------------- */

export class TemplateAssetPanel {
  static current: TemplateAssetPanel | undefined;

  static show(data: TemplateAssetData, thumbDir: string, extensionUri: vscode.Uri, tempStore?: TempScreenshotStore): void {
    if (TemplateAssetPanel.current) {
      TemplateAssetPanel.current.panel.reveal();
      void prewarmScreenshotCapture();
      void TemplateAssetPanel.current.controller.update();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'okScriptToolkitTemplateAssets',
      tr('Annotation Management'),
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.file(thumbDir), extensionUri],
      },
    );
    const controller = new AssetGalleryController(
      panel.webview,
      data,
      thumbDir,
      () => panel.visible,
      extensionUri,
      tempStore,
    );
    TemplateAssetPanel.current = new TemplateAssetPanel(panel, controller);
  }

  static showScreenshot(
    data: TemplateAssetData,
    thumbDir: string,
    extensionUri: vscode.Uri,
    tempStore?: TempScreenshotStore,
  ): void {
    TemplateAssetPanel.show(data, thumbDir, extensionUri, tempStore);
    void TemplateAssetPanel.current?.controller.handleScreenshot();
  }

  /** 「发布资源…」命令：打开标注管理（让发布结果可见）并直接进入发布选择流程。 */
  static async publish(
    data: TemplateAssetData,
    thumbDir: string,
    extensionUri: vscode.Uri,
    tempStore?: TempScreenshotStore,
  ): Promise<void> {
    TemplateAssetPanel.show(data, thumbDir, extensionUri, tempStore);
    await TemplateAssetPanel.current?.controller.handlePublish();
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    readonly controller: AssetGalleryController,
  ) {
    controller.attachHtml();
    if (panel.visible) void prewarmScreenshotCapture();
    panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.visible) { void prewarmScreenshotCapture(); void this.controller.update(); }
    });
    panel.onDidDispose(() => {
      this.controller.dispose();
      TemplateAssetPanel.current = undefined;
    });
  }
}

function assetGalleryHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const file = path.join(extensionUri.fsPath, 'media', 'templateAssetPanel', 'index.html');
  const nonce = getNonce();
  const resource = (name: string) => webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, 'media', 'templateAssetPanel', name),
  ).toString(true);
  return injectWebviewLocalization(applySharedAssets(webview, extensionUri,
    fs.readFileSync(file, 'utf-8')
      .split('__CSP_NONCE__').join(nonce)
      .split('__CSP_SOURCE__').join(webview.cspSource)
      .split('__STYLE_URI__').join(resource('style.css'))
      .split('__APP_SCRIPT_URI__').join(resource('app.js'))
      .split('__ASSET_MODE__').join('annotations'),
  ));
}
