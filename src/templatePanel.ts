import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ensureEditorTracker, insertIntoPythonEditor } from './pythonEditor';
import { FeatureData, FeatureTemplate, findRuntimeTemplateSource } from './featureData';
import { cropTemplateThumbFileAsync, THUMB_HEIGHT } from './pngCrop';
import { featureAliases } from './providers';
import { injectWebviewLocalization, tr } from './localization';
import { applySharedAssets, getNonce } from './webviewHtml';
import { readAuthoringFile } from './boxResourceStore';
import { readPoints } from './pointResourceStore';
import { templatesDirectory } from './projectConfig';
import { findAuthoringResource } from './resourceAuthoring';
import { AnnotationPanel } from './annotationPanel';
import { TemplateAssetData } from './templateAssetData';
import { sameAnnotationFile } from './cocoAnnotationData';
import { cocoFeatureRelPaths, splitFeatureRelPaths } from './cocoFeaturePath';

export type ResourcePreviewMode = 'template' | 'rect' | 'point';

export interface ResourceMeta {
  name: string;
  width: number;
  height: number;
  bbox: [number, number, number, number];
  imagePath: string;
  kind: ResourcePreviewMode;
  expression: string;
  sourceIdentity?: string;
}

function templateSourceIdentity(feature: FeatureTemplate): string {
  const geometry = feature.referenceGeometry;
  return JSON.stringify([feature.imagePath, feature.bbox, feature.width, feature.height, feature.sourceRoot,
    geometry ? [geometry.name, geometry.referenceWidth, geometry.referenceHeight, geometry.x, geometry.y] : null]);
}

export function primaryFeatureAlias(): string {
  const aliases = featureAliases();
  return aliases.length ? aliases[0] : 'fL';
}

const liveControllers = new Set<GalleryController>();
const resourceListeners = new Set<() => void>();

/** Both the editor gallery and the sidebar use the same resource refresh signal. */
export function onResourcePreviewChanged(listener: () => void): vscode.Disposable {
  resourceListeners.add(listener);
  return new vscode.Disposable(() => resourceListeners.delete(listener));
}

export function repaintAllGalleries(): void {
  for (const c of [...liveControllers]) void c.update();
  for (const listener of [...resourceListeners]) listener();
}

function clampContextBox(
  x: number,
  y: number,
  width: number,
  height: number,
): [number, number, number, number] {
  const contextW = Math.max(64, Math.round(width * 0.12));
  const contextH = Math.max(48, Math.round(height * 0.12));
  const left = Math.max(0, Math.min(width - contextW, Math.round(x - contextW / 2)));
  const top = Math.max(0, Math.min(height - contextH, Math.round(y - contextH / 2)));
  return [left, top, Math.min(contextW, width), Math.min(contextH, height)];
}

export function templateMetas(features: FeatureData): ResourceMeta[] {
    features.refresh(true);
    return [...features.all()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((ft) => ({
        name: ft.name,
        width: ft.width,
        height: ft.height,
        bbox: [...ft.bbox],
        imagePath: ft.imagePath,
        kind: 'template' as const,
        expression: `${primaryFeatureAlias()}.${ft.name}`,
        sourceIdentity: templateSourceIdentity(ft),
      }));
  }

export function rectMetas(features: FeatureData): ResourceMeta[] {
    const root = features.root;
    const directory = templatesDirectory(root);
    const authoring = readAuthoringFile(root, directory);
    const sizeByFile = new Map(authoring.images.map(image => [image.file.toLowerCase(), image]));
    return authoring.boxes
      .map((box): ResourceMeta | undefined => {
        const image = sizeByFile.get(box.image.toLowerCase());
        if (!image) return undefined;
        return {
          name: box.path,
          width: box.bbox[2],
          height: box.bbox[3],
          bbox: box.bbox,
          imagePath: path.join(root, directory, box.image),
          kind: 'rect',
          expression: `self.pos.${box.path}.to_box()`,
        };
      })
      .filter((item): item is ResourceMeta => item !== undefined)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

export function pointMetas(features: FeatureData): ResourceMeta[] {
    const root = features.root;
    const directory = templatesDirectory(root);
    const result = readPoints(root, directory);
    if (result.errors.length) return [];
    const sizeByFile = new Map(result.file.images.map(image => [image.file.toLowerCase(), image]));
    return result.file.points
      .map((point): ResourceMeta | undefined => {
        const image = sizeByFile.get(point.image.toLowerCase());
        if (!image) return undefined;
        return {
          name: point.path,
          width: image.width,
          height: image.height,
          bbox: clampContextBox(point.x, point.y, image.width, image.height),
          imagePath: path.join(root, directory, point.image),
          kind: 'point',
          expression: `self.pos.${point.path}`,
        };
      })
      .filter((item): item is ResourceMeta => item !== undefined)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

export async function openResourceOriginal(
  meta: Pick<ResourceMeta, 'kind' | 'name'> & Partial<Pick<ResourceMeta, 'imagePath' | 'sourceIdentity'>>,
  features: FeatureData, thumbDir: string, extensionUri: vscode.Uri,
  onChanged: () => void = repaintAllGalleries,
): Promise<void> {
    if (meta.kind === 'template') features.refresh(true);
    const runtime = meta.kind === 'template' ? features.entry(meta.name) : undefined;
    if (meta.kind === 'template' && (!runtime || meta.imagePath !== runtime.imagePath
      || meta.sourceIdentity !== templateSourceIdentity(runtime))) {
      void vscode.window.showWarningMessage(tr('This resource changed since the gallery was loaded. Refresh the gallery and try again: {name}', { name: meta.name }));
      return;
    }
    const split = runtime?.referenceGeometry;
    const source = split
      ? findRuntimeTemplateSource(features.root, meta.name, runtime!.imagePath, split)
      : undefined;
    const sourceRoot = source?.sourceRoot ?? features.root;
    // Split already selected an exact original by name and geometry. A second
    // name-only lookup would discard that choice when source images share a label.
    const resource = split
      ? source && { name: meta.name, kind: 'template' as const, imagePath: source.imagePath, bbox: source.bbox }
      : findAuthoringResource(features.root, meta.kind, meta.name);
    if (!resource || !fs.existsSync(resource.imagePath)) {
      void vscode.window.showWarningMessage(tr('The resource was not found in current annotations: {name}', { name: meta.name }));
      return;
    }
    const data = new TemplateAssetData(sourceRoot);
    data.load();
    const images = data.listImages();
    const imagePath = images.find(item => sameAnnotationFile(item, resource.imagePath));
    if (split && source && (!imagePath || !sameAnnotationFile(data.annotationFile, source.sourceCocoPath)
      || data.getAnnotationsForImage(imagePath, true).filter(ann => ann.id === source.annotationId && ann.categoryName === meta.name).length !== 1)) {
      // The editor reads/writes basename image entries. Relative external references
      // cannot be added to its image list without risking a different COCO image row.
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(resource.imagePath));
      void vscode.window.showWarningMessage(tr('Opened the original in the image viewer because this image reference is not supported by the annotation editor. Annotation source: {path}', { path: source.sourceCocoPath }));
      return;
    }
    if (!imagePath) {
      void vscode.window.showWarningMessage(tr('The resource was not found in current annotations: {name}', { name: meta.name }));
      return;
    }
    AnnotationPanel.show(extensionUri, data, thumbDir, imagePath, images,
      onChanged, resource.kind, resource.name, split ? source?.annotationId : undefined);
  }

class GalleryController {
  private generation = 0;
  private disposed = false;
  private mode: ResourcePreviewMode = 'template';
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly webview: vscode.Webview,
    private readonly features: FeatureData,
    private readonly thumbDir: string,
    private readonly isVisible: () => boolean,
    private readonly extensionUri: vscode.Uri,
  ) {
    ensureEditorTracker();
    liveControllers.add(this);
    this.disposables.push(webview.onDidReceiveMessage((msg) => { void this.onMessage(msg); }));
  }

  attachHtml(): void {
    this.webview.html = galleryHtml(this.webview, this.extensionUri);
  }

  private templateMetas(): ResourceMeta[] {
    return templateMetas(this.features);
  }

  private rectMetas(): ResourceMeta[] {
    return rectMetas(this.features);
  }

  private pointMetas(): ResourceMeta[] {
    return pointMetas(this.features);
  }

  private metas(mode: ResourcePreviewMode = this.mode): ResourceMeta[] {
    if (mode === 'rect') return this.rectMetas();
    if (mode === 'point') return this.pointMetas();
    return this.templateMetas();
  }

  async update(): Promise<void> {
    if (this.disposed || !this.isVisible()) return;
    const gen = ++this.generation;
    const mode = this.mode;
    const metas = this.metas(mode);
    // 空态列出实际查找的合图与拆分模板来源。
    const sources = mode === 'template'
      ? [...cocoFeatureRelPaths(this.features.root), ...splitFeatureRelPaths(this.features.root)]
      : [];
    await this.webview.postMessage({ type: 'resources', mode, resources: metas, sources });
    if (gen !== this.generation || this.disposed || mode !== this.mode) return;

    const batchSize = 6;
    for (let i = 0; i < metas.length; i += batchSize) {
      if (gen !== this.generation || this.disposed || mode !== this.mode) return;
      const items: { name: string; url: string }[] = [];
      for (const meta of metas.slice(i, i + batchSize)) {
        const file = await cropTemplateThumbFileAsync(meta.imagePath, meta.bbox, this.thumbDir, THUMB_HEIGHT);
        if (gen !== this.generation || this.disposed || mode !== this.mode) return;
        if (!file) continue;
        items.push({ name: meta.name, url: this.webview.asWebviewUri(vscode.Uri.file(file)).toString(true) });
      }
      if (items.length) {
        if (gen !== this.generation || this.disposed || mode !== this.mode) return;
        await this.webview.postMessage({ type: 'thumbs', mode, items });
      }
      if (gen !== this.generation || this.disposed || mode !== this.mode) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (gen === this.generation && !this.disposed && mode === this.mode) {
      void this.webview.postMessage({ type: 'thumbDone', mode });
    }
  }

  private async onMessage(msg: {
    type?: string;
    mode?: ResourcePreviewMode;
    name?: string;
    expression?: string;
    imagePath?: string;
    sourceIdentity?: string;
    bbox?: string;
  }): Promise<void> {
    switch (msg.type) {
      case 'ready':
        await this.update();
        break;
      case 'switchMode':
        if (msg.mode && ['template', 'rect', 'point'].includes(msg.mode)) {
          this.mode = msg.mode;
          await this.update();
        }
        break;
      case 'openAnnotationManagement':
        await vscode.commands.executeCommand('okScriptToolkit.openTemplateAssets');
        break;
      case 'copy':
        if (typeof msg.expression === 'string' && msg.expression) {
          await vscode.env.clipboard.writeText(msg.expression);
          void vscode.window.showInformationMessage(tr('Copied: {text}', { text: msg.expression }));
        }
        break;
      case 'insert':
        if (typeof msg.expression === 'string' && msg.expression) {
          ensureEditorTracker();
          await insertIntoPythonEditor(msg.expression);
        }
        break;
      case 'open':
        if (typeof msg.name === 'string') {
          const kind = msg.mode ?? this.mode;
          if (['template', 'rect', 'point'].includes(kind)) {
            await this.openOriginal({ kind, name: msg.name, imagePath: msg.imagePath, sourceIdentity: msg.sourceIdentity });
          }
        }
        break;
      default:
        break;
    }
  }

  private async openOriginal(meta: Pick<ResourceMeta, 'kind' | 'name'> & Partial<Pick<ResourceMeta, 'imagePath' | 'sourceIdentity'>>): Promise<void> {
    await openResourceOriginal(meta, this.features, this.thumbDir, this.extensionUri);
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    liveControllers.delete(this);
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
  }
}

export class TemplateGalleryViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'okScriptToolkit.templateGallery';

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly features: FeatureData,
    private readonly thumbDir: string,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.file(this.thumbDir), this.extensionUri],
    };
    const controller = new GalleryController(view.webview, this.features, this.thumbDir, () => view.visible, this.extensionUri);
    controller.attachHtml();
    view.onDidChangeVisibility(() => { if (view.visible) void controller.update(); });
    view.onDidDispose(() => controller.dispose());
  }
}

export class TemplateGalleryPanel {
  static current: TemplateGalleryPanel | undefined;

  static show(features: FeatureData, thumbDir: string, extensionUri: vscode.Uri): void {
    if (TemplateGalleryPanel.current) {
      TemplateGalleryPanel.current.panel.reveal();
      void TemplateGalleryPanel.current.controller.update();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'okScriptToolkitTemplates',
      tr('Resource Preview'),
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: false,
        localResourceRoots: [vscode.Uri.file(thumbDir), extensionUri],
      },
    );
    const controller = new GalleryController(panel.webview, features, thumbDir, () => panel.visible, extensionUri);
    TemplateGalleryPanel.current = new TemplateGalleryPanel(panel, controller);
  }

  private constructor(private readonly panel: vscode.WebviewPanel, readonly controller: GalleryController) {
    controller.attachHtml();
    panel.onDidChangeViewState((e) => { if (e.webviewPanel.visible) void this.controller.update(); });
    panel.onDidDispose(() => {
      this.controller.dispose();
      TemplateGalleryPanel.current = undefined;
    });
  }
}

function galleryHtml(webview: vscode.Webview, extensionUri: vscode.Uri): string {
  const file = path.join(extensionUri.fsPath, 'media', 'templatePanel', 'index.html');
  const nonce = getNonce();
  const resource = (name: string) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', 'templatePanel', name)).toString(true);
  return injectWebviewLocalization(applySharedAssets(webview, extensionUri,
    fs.readFileSync(file, 'utf-8')
      .split('__CSP_NONCE__').join(nonce)
      .split('__CSP_SOURCE__').join(webview.cspSource)
      .split('__STYLE_URI__').join(resource('style.css'))
      .split('__APP_SCRIPT_URI__').join(resource('app.js')),
  ));
}
