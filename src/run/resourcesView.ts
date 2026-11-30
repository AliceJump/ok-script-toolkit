import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { FeatureData } from '../featureData';
import { injectWebviewLocalization, tr } from '../localization';
import { AnnotationPanel } from '../annotationPanel';
import { TemplateAssetData } from '../templateAssetData';
import { TemplateAssetPanel } from '../templateAssetPanel';
import { TempScreenshotStore } from '../tempScreenshotStore';
import { applySharedAssets, errorPage, getNonce } from '../webviewHtml';
import { countUnpublished, diffPublishSets } from './publishDiff';
import {
  onResourcePreviewChanged, openResourceOriginal, pointMetas, primaryFeatureAlias,
  rectMetas, ResourceMeta, templateMetas,
} from '../templatePanel';
import { onAnnotationDataChanged, sameAnnotationFile } from '../cocoAnnotationData';
import { cropTemplateThumbFileAsync, THUMB_HEIGHT } from '../pngCrop';
import { captureInboxScreenshotInBackground } from '../backgroundScreenshot';

type LibraryMode = 'draft' | 'published';
interface LibraryItem extends ResourceMeta {
  id: string;
  annotationId?: number;
  unannotated?: boolean;
}

/** Inbox and authoring resources share the existing editor/publisher source model. */
export class ResourcesViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewType = 'okScriptToolkit.resources';
  private view?: vscode.WebviewView;
  private mode: LibraryMode = 'draft';
  private readonly subs: vscode.Disposable[] = [];
  private generation = 0;
  private items = new Map<string, LibraryItem>();
  private disposed = false;
  private contextKey = '';
  private ready = false;
  private pendingReveal?: { name: string; root: string };

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly assets: TemplateAssetData,
    private readonly features: FeatureData,
    private readonly tempStore: TempScreenshotStore,
    private readonly thumbDir: string,
  ) {
    this.subs.push(tempStore.onChange(() => void this.pushInbox()));
    this.subs.push(onResourcePreviewChanged(() => void this.refresh()));
    this.subs.push(onAnnotationDataChanged(file => {
      if (sameAnnotationFile(path.dirname(file), this.assets.templatesDir)) void this.refresh();
    }));
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    this.updateRoots();
    view.webview.html = this.buildHtml(view.webview);
    this.subs.push(view.onDidChangeVisibility(() => {
      if (view.visible) void this.refresh();
      else this.generation++;
    }));
    this.subs.push(view.onDidDispose(() => {
      if (this.view === view) this.view = undefined;
      this.generation++;
    }));
    this.subs.push(view.webview.onDidReceiveMessage(async msg => {
      switch (msg?.type) {
        case 'ready': this.ready = true; await this.refresh(); break;
        case 'setMode':
          this.mode = msg.mode === 'published' ? 'published' : 'draft';
          await this.pushLibrary();
          break;
        case 'annotateInbox': if (msg.id) await this.annotateInbox(String(msg.id)); break;
        case 'deleteInbox': if (msg.id) this.tempStore.remove(String(msg.id)); break;
        case 'openAnnotation': case 'insert': case 'copy': {
          // Only act on an item in the current project/view generation.
          if (msg.generation !== this.generation) break;
          const item = this.items.get(String(msg.id));
          if (!item) break;
          if (msg.type === 'openAnnotation') await this.openAnnotation(item);
          else if (item.expression && msg.type === 'insert') {
            await vscode.commands.executeCommand('okScriptToolkit.insertResourceReference', item.expression);
          } else if (item.expression) await vscode.env.clipboard.writeText(item.expression);
          break;
        }
        case 'openManagement':
          TemplateAssetPanel.show(this.assets, this.thumbDir, this.extensionUri, this.tempStore);
          break;
        case 'openInbox':
          await vscode.commands.executeCommand('okScriptToolkit.showTempScreenshots');
          break;
        case 'publish':
          await TemplateAssetPanel.publish(this.assets, this.thumbDir, this.extensionUri, this.tempStore);
          await this.refresh();
          break;
      }
    }));
  }

  private updateRoots(): void {
    if (!this.view) return;
    this.view.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.extensionUri, 'media', 'resources'),
        vscode.Uri.joinPath(this.extensionUri, 'media', 'shared'),
        vscode.Uri.file(this.tempStore.directory),
        vscode.Uri.file(this.thumbDir),
        ...(this.assets.root ? [vscode.Uri.file(this.assets.root)] : []),
      ],
    };
  }

  async refresh(): Promise<void> {
    const contextKey = JSON.stringify([this.assets.root, this.assets.templatesDir]);
    if (contextKey !== this.contextKey) {
      this.contextKey = contextKey;
      this.generation++;
      this.items.clear();
      if (this.pendingReveal?.root !== this.assets.root) this.pendingReveal = undefined;
    }
    this.updateRoots();
    if (this.disposed || !this.ready || !this.view?.visible) return;
    await this.pushInbox();
    await this.pushLibrary();
  }

  /** 在资源视图里定位某个资源：切到已发布并把搜索框填成名字 */
  reveal(name: string): void {
    this.mode = 'published';
    this.pendingReveal = { name, root: this.assets.root };
    void this.refresh();
  }

  async captureToInbox(): Promise<void> {
    if (await captureInboxScreenshotInBackground()) {
      await vscode.commands.executeCommand(`${ResourcesViewProvider.viewType}.focus`);
      await this.pushInbox();
    }
  }

  private async annotateInbox(id: string): Promise<void> {
    const shot = this.tempStore.get(id);
    if (!shot) return;
    if (!this.assets.root) {
      void vscode.window.showWarningMessage(tr('No workspace folder open.'));
      return;
    }
    try {
      // The shared import path converts BMP and allocates a collision-free name.
      this.assets.load();
      const dest = this.assets.importImageFile(shot.filePath, true);
      if (!dest) throw new Error(tr('Unable to read image'));
      AnnotationPanel.show(this.extensionUri, this.assets, this.thumbDir, dest, this.assets.listImages(), () => {
        void this.refresh();
      });
      await this.pushLibrary();
    } catch (e) {
      void vscode.window.showErrorMessage(tr('Failed to add screenshot to drafts: {error}', {
        error: e instanceof Error ? e.message : String(e),
      }));
    }
  }

  private async openAnnotation(item: LibraryItem): Promise<void> {
    if (this.mode === 'published' || item.kind !== 'template') {
      await openResourceOriginal(item, this.features, this.thumbDir, this.extensionUri, () => void this.refresh());
      return;
    }
    this.assets.load();
    const images = this.assets.listImages();
    const image = images.find(file => sameAnnotationFile(file, item.imagePath));
    const valid = image && (item.unannotated || this.assets.getAnnotationsForImage(image, true)
      .some(annotation => annotation.id === item.annotationId && annotation.categoryName === item.name));
    if (!valid || !image) {
      void vscode.window.showWarningMessage(tr('The resource was not found in current annotations: {name}', { name: item.name }));
      return;
    }
    AnnotationPanel.show(this.extensionUri, this.assets, this.thumbDir, image, images,
      () => void this.refresh(), 'template', item.unannotated ? undefined : item.name, item.annotationId);
  }

  private async pushInbox(): Promise<void> {
    const webview = this.view?.webview;
    if (!webview) return;
    const items = this.tempStore.list().map(shot => ({
      id: shot.id, name: shot.name,
      url: webview.asWebviewUri(vscode.Uri.file(shot.filePath)).toString(true),
    }));
    await webview.postMessage({ type: 'inbox', items });
    if (this.view) this.view.badge = items.length ? { value: items.length, tooltip: tr('Inbox screenshots') } : undefined;
  }

  private draftItems(): LibraryItem[] {
    if (!this.assets.root) return [];
    const items: LibraryItem[] = [];
    for (const imagePath of this.assets.listImages()) {
      const annotations = this.assets.getAnnotationsForImage(imagePath, true);
      for (const ann of annotations) {
        items.push({
          id: `template:${imagePath}:${ann.id}`, name: ann.categoryName, imagePath,
          kind: 'template', expression: `${primaryFeatureAlias()}.${ann.categoryName}`,
          bbox: [...ann.bbox], width: ann.bbox[2], height: ann.bbox[3], annotationId: ann.id,
        });
      }
      if (!annotations.length) {
        const size = this.assets.resolveImageSize(imagePath);
        if (!size) continue;
        items.push({ id: `image:${imagePath}`, name: path.basename(imagePath), imagePath, kind: 'template',
          expression: '', bbox: [0, 0, size.width, size.height], ...size, unannotated: true });
      }
    }
    return items;
  }

  private async pushLibrary(): Promise<void> {
    const webview = this.view?.webview;
    if (!webview || this.disposed) return;
    const generation = ++this.generation;
    this.assets.load();
    const drafts = this.draftItems();
    const published = templateMetas(this.features).map(item => ({ ...item, id: `published:${item.name}` }));
    // Runtime coordinates differ after packing. Name matches do not establish equality.
    const diffs = diffPublishSets(drafts.filter(item => !item.unannotated), published);
    const statuses = Object.fromEntries(diffs.map(item => [item.name, item.status]));
    const positions = (this.assets.root ? [...rectMetas(this.features), ...pointMetas(this.features)] : [])
      .map(item => ({ ...item, id: `${item.kind}:${item.name}` }));
    const items: LibraryItem[] = [...(this.mode === 'draft' ? drafts : published), ...positions];
    this.items = new Map(items.map(item => [item.id, item]));
    const reveal = this.pendingReveal?.root === this.assets.root ? this.pendingReveal : undefined;
    const posted = await webview.postMessage({ type: 'library', mode: this.mode, generation, items, statuses,
      unpublished: countUnpublished(diffs), reveal: reveal?.name });
    if (posted && generation === this.generation && this.pendingReveal === reveal) this.pendingReveal = undefined;
    for (let offset = 0; offset < items.length; offset += 6) {
      const thumbs: { id: string; url: string }[] = [];
      for (const item of items.slice(offset, offset + 6)) {
        if (generation !== this.generation || this.disposed) return;
        const file = await cropTemplateThumbFileAsync(item.imagePath, item.bbox, this.thumbDir, THUMB_HEIGHT);
        if (generation !== this.generation || this.disposed) return;
        if (file) thumbs.push({ id: item.id, url: webview.asWebviewUri(vscode.Uri.file(file)).toString(true) });
      }
      if (thumbs.length) await webview.postMessage({ type: 'thumbs', generation, items: thumbs });
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }

  private buildHtml(webview: vscode.Webview): string {
    const nonce = getNonce();
    const htmlPath = path.join(this.extensionUri.fsPath, 'media', 'resources', 'index.html');
    let html = '';
    try {
      html = fs.readFileSync(htmlPath, 'utf-8');
    } catch (e) {
      return errorPage(tr('Error'), tr('Unable to read view file: {error}', {
        error: e instanceof Error ? e.message : String(e),
      }));
    }
    const resource = (name: string) => webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'media', 'resources', name),
    ).toString(true);
    return injectWebviewLocalization(applySharedAssets(webview, this.extensionUri, html
      .split('__CSP_NONCE__').join(nonce)
      .split('__CSP_SOURCE__').join(webview.cspSource)
      .split('__STYLE_URI__').join(resource('resources.css'))
      .split('__APP_SCRIPT_URI__').join(resource('app.js')),
    ));
  }


  dispose(): void {
    this.disposed = true;
    this.generation++;
    for (const sub of this.subs) sub.dispose();
  }
}
