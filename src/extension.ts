import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { setCaptureLogger, disposeCaptureWorker } from './screenshotCapture';
import { LangData, poDirectorySetting } from './langData';
import { tr } from './localization';
import { findReferencesInText } from './templateReferences';
import { configSourceRelPaths, cocoFeatureRelPaths, refreshCocoFeaturePath, splitFeatureRelPaths } from './cocoFeaturePath';
import { effectsFileSetting, i18nLangDirectorySetting, resolveProjectDir, templatesDirectory } from './projectConfig';
import { showConventionSources } from './conventionSources';
import { FeatureData } from './featureData';
import { EffectData } from './effectData';
import { clearCropCache, clearSourceCropCache, clearCropCacheForImage, removeTemplateThumbFile, clearThumbDir, warmCropCache, initCropWorkerPool, disposeCropWorkerPool, setCropLogger, setTemplatesDirName, THUMB_HEIGHT, thumbDirForSource, thumbSourceSubdir, clearSourceThumbs, purgeLegacyThumbFiles, invalidateImageContentHash } from './pngCrop';
import { initAssetPackPool, disposeAssetPackPool } from './assetPack';
import {
  featureAliases,
  LangCompletionProvider,
  LangHoverProvider,
  LangInlayHintsProvider,
} from './providers';
import { EffectCompletionProvider, EffectHoverProvider, EffectInlayHintsProvider } from './effectProvider';
import {
  TemplateGalleryPanel,
  TemplateGalleryViewProvider,
  repaintAllGalleries,
} from './templatePanel';
import { ConsoleViewProvider } from './consolePanel';
import { CharacterManagerPanel } from './characterPanel';
import { GameConnectService } from './toolboxConnect';
import { TemplateAssetData } from './templateAssetData';
import {
  TemplateAssetViewProvider,
  TemplateAssetPanel,
  repaintAllAssetGalleries,
} from './templateAssetPanel';
import { TempScreenshotStore } from './tempScreenshotStore';
import { TempScreenshotViewProvider } from './tempScreenshotPanel';
import { notifyAnnotationDataChanged } from './cocoAnnotationData';

/** 缩略图缓存 key 版本：内容 hash 化后旧命名（t_/a_）需要清理一次 */
const THUMB_KEY_VERSION = 'content-hash-v2';
const LEGACY_THUMB_PURGE_KEY = 'okScriptToolkit.legacyThumbPurgeVersion';

export function activate(context: vscode.ExtensionContext): void {
  const folder = vscode.workspace.workspaceFolders?.[0];
  let targetRoot = resolveProjectDir() || folder?.uri.fsPath || '';
  // 模板目录名可配，但 `pngCrop` **刻意不自己读配置**（它被纯 Node 沙箱测试直接 require，
  // 见 `setTemplatesDirName` 的注释），由宿主注入；配置变更时在下面重新注入一次。
  // 记住当前值：配置变更时只有它**真的变了**才需要清缩略图目录（见下面 onDidChangeConfiguration）。
  const currentTemplatesDir = templatesDirectory(targetRoot);
  let templatesDir = currentTemplatesDir;
  setTemplatesDirName(currentTemplatesDir);
  const data = new LangData(targetRoot);
  const features = new FeatureData(targetRoot);
  const effects = new EffectData(targetRoot);
  const inlay = new LangInlayHintsProvider(data, features, effects);
  const jsonInlay = new EffectInlayHintsProvider(effects);
  // 模板缩略图 PNG 落盘目录（按工作区隔离，避免多工作区共享缓存冲突）
  // hash 第一个工作区路径作为子目录，不同工作区 → 不同目录
  // 临时截图及缩略图属于当前 IDE 工作区；切换 ok-script 目标项目时
  // 这两个存储保持同一工作区桶，已打开的视图也继续使用有效的资源根。
  const wsHash = crypto.createHash('sha1')
    .update(folder?.uri.fsPath || 'default')
    .digest('hex').slice(0, 12);
  const thumbDir = path.join(context.globalStorageUri.fsPath, 'template-thumbs', wsHash);

  // 性能日志输出通道：查看 → 输出 → ok-script-toolkit
  const cropLog = vscode.window.createOutputChannel('ok-script-toolkit');
  setCropLogger((msg) => cropLog.appendLine(msg));
  setCaptureLogger((msg) => cropLog.appendLine(msg));
  context.subscriptions.push(cropLog);
  context.subscriptions.push({ dispose: disposeCaptureWorker });

  // 初始化 worker 线程池（纯 JS 图像处理，主线程零阻塞）
  initCropWorkerPool(context.extensionPath);
  // saveToAssets 打包渲染专用池（PNG 解码 + level-6 deflate 全在 worker）
  initAssetPackPool(context.extensionPath);

  // 后台预热：把全部模板缩略图裁进缓存，后续 hover/补全直接命中
  const prewarm = () => {
    const reqs = features.all().map((ft) => ({
      imagePath: ft.imagePath,
      bbox: ft.bbox,
      targetHeight: THUMB_HEIGHT,
      thumbDir: thumbDirForSource(thumbDir, ft.imagePath),
    }));
    void warmCropCache(reqs);
  };

  // ---- 各数据源独立防抖刷新（300ms） ----
  type RefreshTarget = { lang: boolean; features: boolean; effects: boolean; coco: boolean; annotations: boolean };

  const DEBOUNCE_MS = 300;

  let langTimer: NodeJS.Timeout | undefined;
  const refreshLang = () => {
    if (langTimer) clearTimeout(langTimer);
    langTimer = setTimeout(() => {
      data.refresh(true);
      inlay.fire();
    }, DEBOUNCE_MS);
  };

  let featTimer: NodeJS.Timeout | undefined;
  const refreshFeatures = (changedUris?: vscode.Uri[]) => {
    if (featTimer) clearTimeout(featTimer);
    featTimer = setTimeout(() => {
      features.refresh(true);
      let cacheInvalidated = false;
      if (changedUris && changedUris.length > 0) {
        const sources = new Set<string>();
        for (const uri of changedUris) {
          sources.add(thumbSourceSubdir(uri.fsPath));
        }
        const tplDir = templatesDirectory(targetRoot);
        for (const src of sources) {
          if (src === tplDir) {
            // Refresh may already have removed a deleted or invalid Split entry.
            // Repaint from the source event even when the rebuilt index is empty.
            cacheInvalidated = true;
            const pngRe = /\.png$/i;
            const tplPrefix = `${tplDir}/`;
            const pngUris = changedUris.filter(u => {
              const normalized = u.fsPath.replace(/[\\/]+/g, '/');
              return (normalized.startsWith(tplPrefix) || normalized.includes(`/${tplPrefix}`)) && pngRe.test(u.fsPath);
            });
            for (const uri of pngUris) {
              for (const ft of features.all()) {
                if (ft.imagePath === uri.fsPath) {
                  removeTemplateThumbFile(ft.imagePath, ft.bbox, thumbDir);
                }
              }
              clearCropCacheForImage(uri.fsPath);
              invalidateImageContentHash(uri.fsPath);
            }
            continue;
          }
          clearSourceCropCache(src);
          clearSourceThumbs(thumbDir, src);
          cacheInvalidated = true;
        }
      } else if (changedUris === undefined) {
        clearCropCache();
        clearThumbDir(thumbDir);
        cacheInvalidated = true;
      } else {
        cacheInvalidated = true;
      }
      if (cacheInvalidated) {
        prewarm();
        repaintAllGalleries();
        CharacterManagerPanel.refreshCurrent();
      }
    }, DEBOUNCE_MS);
  };

  let effectTimer: NodeJS.Timeout | undefined;
  const refreshEffects = () => {
    if (effectTimer) clearTimeout(effectTimer);
    effectTimer = setTimeout(() => {
      effects.refresh(true);
      jsonInlay.fire();
    }, DEBOUNCE_MS);
  };

  const escapeGlobSeg = (s: string) => s.replace(/([\\*?[\]{}()!])/g, '\\$1');

  /** Watch authoring resources directly. Published position output is no longer an IDE data source. */
  const langWatchPattern = () => {
    const poGlob = poDirectorySetting().split('/').map(escapeGlobSeg).join('/');
    const tplGlob = templatesDirectory(targetRoot).split('/').map(escapeGlobSeg).join('/');
    const langGlob = i18nLangDirectorySetting().split('/').map(escapeGlobSeg).join('/');
    const effectsFile = effectsFileSetting();
    const cocoGlobs = [...cocoFeatureRelPaths(targetRoot), ...configSourceRelPaths(targetRoot)]
      .map((rel) => rel.split('/').map(escapeGlobSeg).join('/'));
    const splitFolders = splitFeatureRelPaths(targetRoot);
    const splitGlobs = splitFolders.filter(rel => rel !== '.')
      .map(rel => `${rel.split('/').map(escapeGlobSeg).join('/')}/*`);
    const recursive = [`${langGlob}/*.json`, `${poGlob}/**/*.po`, ...cocoGlobs, ...splitGlobs,
      `${tplGlob}/coco_annotations.json`, `${tplGlob}/boxes.json`, `${tplGlob}/points.json`,
      'assets/images/*.png', 'ok_tasks/assets/images/*.png', `${tplGlob}/*.png`, effectsFile, 'ok-script-toolkit.json'];
    // VS Code's glob parser does not support nested brace groups.
    return splitFolders.includes('.')
      ? `{*.[pP][nN][gG],${recursive.map(glob => `**/${glob}`).join(',')}}`
      : `**/{${recursive.join(',')}}`;
  };

  const getAffectedSources = (uri: vscode.Uri): RefreshTarget => {
    const empty: RefreshTarget = { lang: false, features: false, effects: false, coco: false, annotations: false };
    const rel = (targetRoot ? path.relative(targetRoot, uri.fsPath) : uri.fsPath)
      .replace(/[\\/]+/g, '/')
      .replace(/^\/+/, '');
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) return empty;

    const poDir = poDirectorySetting();
    const effectsFile = effectsFileSetting();
    const langDir = i18nLangDirectorySetting();
    const normalizeFile = (value: string) => {
      const normalized = value.replace(/[\\/]+/g, '/');
      return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    };
    const affected: RefreshTarget = {
      ...empty,
      effects: rel === effectsFile || !!targetRoot &&
        normalizeFile(uri.fsPath) === normalizeFile(path.resolve(targetRoot, effectsFile)),
    };

    if (rel.startsWith(`${langDir}/`) && rel.endsWith('.json')) {
      return { ...affected, lang: true };
    }
    if (rel.startsWith(`${poDir}/`) && rel.endsWith('.po')) {
      return { ...affected, lang: true };
    }
    const sourceDirectory = templatesDirectory(targetRoot);
    if ([
      `${sourceDirectory}/coco_annotations.json`,
      `${sourceDirectory}/boxes.json`,
      `${sourceDirectory}/points.json`,
    ].includes(rel)) {
      return { ...affected, annotations: true };
    }
    const pngRe = /\.png$/i;
    // A configured Split directory may also contain config.py; configuration
    // changes must re-probe before the broad runtime-directory match returns.
    if (configSourceRelPaths(targetRoot).includes(rel) || rel === 'ok-script-toolkit.json') {
      return { ...affected, coco: true };
    }
    if (cocoFeatureRelPaths(targetRoot).includes(rel)) {
      return { ...affected, features: true };
    }
    if (splitFeatureRelPaths(targetRoot).some(folder => folder === '.'
      ? !rel.includes('/') && pngRe.test(rel) : rel.startsWith(`${folder}/`))) {
      return { ...affected, features: true };
    }
    if (
      (rel.startsWith('assets/images/') && pngRe.test(rel)) ||
      (rel.startsWith('ok_tasks/assets/images/') && pngRe.test(rel)) ||
      (rel.startsWith(`${templatesDirectory(targetRoot)}/`) && pngRe.test(rel))
    ) {
      return { ...affected, features: true };
    }
    return affected;
  };

  const dispatchRefresh = (target: RefreshTarget, uri?: vscode.Uri) => {
    if (target.annotations && uri) notifyAnnotationDataChanged(uri.fsPath);
    if (target.lang) refreshLang();
    if (target.effects) refreshEffects();
    if (target.coco) {
      if (uri && path.basename(uri.fsPath) === 'ok-script-toolkit.json') rebindAuthoring(false);
      const requestedRoot = targetRoot;
      void refreshCocoFeaturePath(requestedRoot, true).then(() => {
        setTimeout(() => {
          if (targetRoot !== requestedRoot) return;
          recreateWatcher();
          refreshFeatures(uri ? [uri] : undefined);
        }, 0);
      });
      return;
    }
    if (target.features) refreshFeatures(uri ? [uri] : undefined);
  };

  let watcher: vscode.FileSystemWatcher | undefined;
  const recreateWatcher = () => {
    if (watcher) watcher.dispose();
    watcher = vscode.workspace.createFileSystemWatcher(
      targetRoot ? new vscode.RelativePattern(targetRoot, langWatchPattern()) : langWatchPattern(),
    );
    watcher.onDidChange((uri) => dispatchRefresh(getAffectedSources(uri), uri));
    watcher.onDidCreate((uri) => dispatchRefresh(getAffectedSources(uri), uri));
    watcher.onDidDelete((uri) => dispatchRefresh(getAffectedSources(uri), uri));
    return watcher;
  };
  recreateWatcher();
  const initialRoot = targetRoot;
  void refreshCocoFeaturePath(initialRoot).then(() => {
    if (targetRoot !== initialRoot) return;
    recreateWatcher();
    refreshFeatures([]);
  });
  context.subscriptions.push({
    dispose: () => {
      disposeCropWorkerPool();
      disposeAssetPackPool();
      watcher?.dispose();
      watcher = undefined;
      if (langTimer) clearTimeout(langTimer);
      if (featTimer) clearTimeout(featTimer);
      if (effectTimer) clearTimeout(effectTimer);
    },
  });

  const characterManagerDependencies = {
    extensionUri: context.extensionUri,
    features,
    thumbDir,
  };
  const gameConnect = new GameConnectService(context.extensionUri);
  const okConsole = new ConsoleViewProvider(
    context.extensionUri,
    gameConnect,
    () => CharacterManagerPanel.show(characterManagerDependencies),
  );
  gameConnect.overlayForwarder = (enabled) => okConsole.setOverlayEnabled(enabled);

  const templateAssetData = new TemplateAssetData(targetRoot);
  const rebindAuthoring = (rootChanged: boolean) => {
    const next = templatesDirectory(targetRoot);
    if (!rootChanged && next === templatesDir) return;
    if (next !== templatesDir) {
      templatesDir = next;
      setTemplatesDirName(next);
      clearCropCache();
      clearThumbDir(thumbDir);
    }
    templateAssetData.setRoot(targetRoot);
    repaintAllAssetGalleries();
  };
  const tempScreenshotStore = new TempScreenshotStore(
    path.join(context.globalStorageUri.fsPath, 'temp-screenshots', wsHash),
  );
  tempScreenshotStore.ensure();
  const tempThumbDir = path.join(context.globalStorageUri.fsPath, 'temp-thumbs', wsHash);
  if (context.globalState.get<string>(LEGACY_THUMB_PURGE_KEY) !== THUMB_KEY_VERSION) {
    purgeLegacyThumbFiles(thumbDir);
    purgeLegacyThumbFiles(tempThumbDir);
    void context.globalState.update(LEGACY_THUMB_PURGE_KEY, THUMB_KEY_VERSION);
  }
  context.subscriptions.push(gameConnect, okConsole);

  context.subscriptions.push(
    vscode.languages.registerInlayHintsProvider(
      { language: 'python', scheme: 'file' },
      inlay,
    ),
    vscode.languages.registerHoverProvider(
      { language: 'python', scheme: 'file' },
      new LangHoverProvider(data, features, effects),
    ),
    vscode.languages.registerCompletionItemProvider(
      { language: 'python', scheme: 'file' },
      new LangCompletionProvider(data, features, effects),
      '.', "'", '"',
    ),
    vscode.languages.registerHoverProvider(
      { language: 'json', scheme: 'file' },
      new EffectHoverProvider(effects),
    ),
    vscode.languages.registerHoverProvider(
      { language: 'jsonc', scheme: 'file' },
      new EffectHoverProvider(effects),
    ),
    vscode.languages.registerCompletionItemProvider(
      { language: 'json', scheme: 'file' },
      new EffectCompletionProvider(effects),
      '"',
    ),
    vscode.languages.registerCompletionItemProvider(
      { language: 'jsonc', scheme: 'file' },
      new EffectCompletionProvider(effects),
      '"',
    ),
    vscode.languages.registerInlayHintsProvider(
      { language: 'json', scheme: 'file' },
      jsonInlay,
    ),
    vscode.languages.registerInlayHintsProvider(
      { language: 'jsonc', scheme: 'file' },
      jsonInlay,
    ),
    vscode.window.registerWebviewViewProvider(
      TemplateGalleryViewProvider.viewType,
      new TemplateGalleryViewProvider(context.extensionUri, features, thumbDir),
    ),
    vscode.window.registerWebviewViewProvider(
      ConsoleViewProvider.viewType,
      okConsole,
    ),
    vscode.window.registerWebviewViewProvider(
      TemplateAssetViewProvider.viewType,
      new TemplateAssetViewProvider(templateAssetData, thumbDir, context.extensionUri, tempScreenshotStore),
    ),
    vscode.window.registerWebviewViewProvider(
      TempScreenshotViewProvider.viewType,
      new TempScreenshotViewProvider(tempScreenshotStore, templateAssetData, tempThumbDir, context.extensionUri),
    ),
    vscode.commands.registerCommand('okScriptToolkit.showTemplates', () => {
      void vscode.commands.executeCommand(`${TemplateGalleryViewProvider.viewType}.focus`);
    }),
    vscode.commands.registerCommand('okScriptToolkit.openTemplatesEditor', () => {
      TemplateGalleryPanel.show(features, thumbDir, context.extensionUri);
    }),
    vscode.commands.registerCommand('okScriptToolkit.showTaskLauncher', () => {
      void vscode.commands.executeCommand(`${ConsoleViewProvider.viewType}.focus`);
    }),
    vscode.commands.registerCommand('okScriptToolkit.openCharacterManager', () => {
      CharacterManagerPanel.show(characterManagerDependencies);
    }),
    vscode.commands.registerCommand('okScriptToolkit.openTemplateAssets', () => {
      TemplateAssetPanel.show(templateAssetData, thumbDir, context.extensionUri, tempScreenshotStore);
    }),
    vscode.commands.registerCommand('okScriptToolkit.screenshotToTemplate', () => {
      TemplateAssetPanel.showScreenshot(templateAssetData, thumbDir, context.extensionUri, tempScreenshotStore);
    }),
    vscode.commands.registerCommand('okScriptToolkit.showTempScreenshots', () => {
      void vscode.commands.executeCommand(`${TempScreenshotViewProvider.viewType}.focus`);
    }),
    vscode.commands.registerCommand('okScriptToolkit.openAnnotationEditor', () => {
      void vscode.window.showInformationMessage(tr('Please click an image in the Template Assets panel to open the annotation editor.'));
    }),
    vscode.commands.registerCommand('okScriptToolkit.findTemplateReferences', async (name?: string) => {
      const root = features.root;
      if (!root) return;
      const current = () => features.root === root;
      let target = typeof name === 'string' ? name : '';
      if (!target) {
        const picked = await vscode.window.showQuickPick(
          [...features.all()].map((ft) => ({ label: ft.name, description: `${ft.width}×${ft.height}` })),
          { placeHolder: tr('Select a template to find references') },
        );
        target = picked?.label || '';
      }
      if (!target || !current()) return;
      const files = await vscode.workspace.findFiles(new vscode.RelativePattern(root, '**/*.py'), '**/{.venv,venv,node_modules,.git,__pycache__}/**');
      if (!current()) return;
      const openDocuments = new Map(vscode.workspace.textDocuments.filter(document => document.uri.scheme === 'file')
        .map(document => [document.uri.toString(), document]));
      const aliases = featureAliases();
      const items: (vscode.QuickPickItem & { location: vscode.Location })[] = [];
      for (const uri of files) {
        if (!current()) return;
        let text = '';
        try { text = openDocuments.get(uri.toString())?.getText() ?? Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8'); } catch { continue; }
        for (const ref of findReferencesInText(text, target, aliases)) {
          items.push({
            label: `$(${ref.kind === 'position' ? 'symbol-field' : ref.kind === 'key' ? 'symbol-string' : 'symbol-constant'}) ${ref.preview}`,
            description: `${vscode.workspace.asRelativePath(uri)}:${ref.line + 1}`,
            location: new vscode.Location(uri, new vscode.Range(ref.line, ref.column, ref.line, ref.column + ref.length)),
          });
        }
      }
      if (!current()) return;
      if (!items.length) {
        void vscode.window.showInformationMessage(tr('No references to “{name}” found in Python files.', { name: target }));
        return;
      }
      const choice = await vscode.window.showQuickPick(items, {
        placeHolder: tr('{count} reference(s) to “{name}”', { count: items.length, name: target }),
        matchOnDescription: true,
      });
      if (choice && current()) await vscode.window.showTextDocument(choice.location.uri, { selection: choice.location.range });
    }),
    vscode.commands.registerCommand('okScriptToolkit.showConventionSources', () => {
      showConventionSources();
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('okScriptToolkit')) {
        const nextRoot = resolveProjectDir() || folder?.uri.fsPath || '';
        const rootChanged = nextRoot !== targetRoot;
        if (rootChanged) {
          targetRoot = nextRoot;
          data.setRoot(targetRoot);
          features.setRoot(targetRoot);
          effects.setRoot(targetRoot);
        }
        rebindAuthoring(rootChanged);
        if (rootChanged || e.affectsConfiguration('okScriptToolkit.okScriptPython')) {
          const requestedRoot = targetRoot;
          void refreshCocoFeaturePath(requestedRoot, true).then(() => {
            if (targetRoot !== requestedRoot) return;
            recreateWatcher();
            refreshFeatures([]);
          });
        }
        recreateWatcher();
        data.refresh(true);
        features.refresh(true);
        effects.refresh(true);
        prewarm();
        inlay.fire();
        jsonInlay.fire();
        repaintAllGalleries();
        CharacterManagerPanel.refreshCurrent();
      }
    }),
  );

  data.refresh(true);
  features.refresh(true);
  effects.refresh(true);
  prewarm();
}

export function deactivate(): void {
  // nothing to do
}
