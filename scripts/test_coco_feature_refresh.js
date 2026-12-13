'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');
const out = path.resolve(__dirname, '../out');
const roots = ['a', 'b'].map(name => path.join(os.tmpdir(), `ok-probe-project-${name}`));
const [rootA, rootB] = roots;
const noop = () => {};
const disposable = () => ({ dispose: noop });
const settle = () => new Promise(resolve => setImmediate(resolve));

function load(name, dependencies, globals = {}) {
  const filename = path.join(out, name + '.js');
  const exports = {};
  const realRequire = createRequire(filename);
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    exports, Buffer, process,
    require: key => Object.hasOwn(dependencies, key) ? dependencies[key] : realRequire(key),
    ...globals,
  }, { filename });
  return exports;
}

function harness() {
  let selectedRoot = rootA;
  let directory = 'ok_templates';
  const assetRoots = [];
  const commands = new Map();
  let onConfiguration;
  let nextTimer = 0;
  const timers = new Map();
  const requests = [];
  const watchers = [];
  const refreshes = { features: 0, effects: 0, galleries: 0 };
  let featureEntries = [];
  let deletedImage;
  const clearedImages = [];
  const removedThumbs = [];
  const capture = {
    getProjectConfig: () => ({ projectDir: selectedRoot, pythonPath: `${selectedRoot}/python` }),
    probeWindowConfig: (root, python) => new Promise((resolve, reject) => {
      requests.push({ root, python, resolve, reject });
    }),
    setCaptureLogger: noop, disposeCaptureWorker: noop,
  };
  const projectConfig = {
    resolveProjectDir: () => selectedRoot,
    templatesDirectory: () => directory,
    templatesCocoAnnotationsSetting: () => undefined,
    effectsFileSetting: () => 'src/data/effects.py',
    i18nLangDirectorySetting: () => 'assets/lang',
  };
  const featurePaths = load('cocoFeaturePath', {
    './projectConfig': projectConfig, './screenshotCapture': capture,
  });
  class Stub {
    static refreshCurrent() {}
    constructor(root) { this.root = root; }
    setRoot(root) { this.root = root; }
    all() { return []; }
    refresh() {}
    fire() {}
    ensure() {}
    dispose() {}
  }
  const vscode = {
    RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: rootA } }],
      onDidChangeConfiguration: callback => { onConfiguration = callback; return disposable(); },
      createFileSystemWatcher: pattern => {
        const watcher = {
          pattern, disposed: false,
          dispose() { this.disposed = true; },
          onDidChange(callback) { this.change = callback; return disposable(); },
          onDidCreate: disposable,
          onDidDelete(callback) { this.delete = callback; return disposable(); },
        };
        watchers.push(watcher);
        return watcher;
      },
    },
    window: {
      createOutputChannel: () => ({ appendLine: noop, dispose: noop }),
      registerWebviewViewProvider: disposable,
    },
    languages: {
      registerInlayHintsProvider: disposable, registerHoverProvider: disposable,
      registerCompletionItemProvider: disposable,
    },
    commands: { registerCommand: (name, fn) => { commands.set(name, fn); return disposable(); } },
    Range: class { constructor(line, column) { this.line = line; this.column = column; } },
    Location: class { constructor(uri, range) { this.uri = uri; this.range = range; } },
  };
  const dependencies = {
    vscode, './cocoFeaturePath': featurePaths, './projectConfig': projectConfig,
    './screenshotCapture': capture, './localization': { tr: value => value },
    './langData': { LangData: Stub, poDirectorySetting: () => 'i18n' },
    './featureData': { FeatureData: class extends Stub {
      all() { return featureEntries; }
      refresh() {
        refreshes.features++;
        if (deletedImage) featureEntries = featureEntries.filter(entry => entry.imagePath !== deletedImage);
      }
    } },
    './effectData': { EffectData: class extends Stub { refresh() { refreshes.effects++; } } },
    './providers': { featureAliases: () => ['fL'], LangCompletionProvider: Stub, LangHoverProvider: Stub, LangInlayHintsProvider: Stub },
    './effectProvider': { EffectCompletionProvider: Stub, EffectHoverProvider: Stub, EffectInlayHintsProvider: Stub },
    './templatePanel': { TemplateGalleryPanel: Stub, TemplateGalleryViewProvider: Stub, repaintAllGalleries: () => { refreshes.galleries++; } },
    './consolePanel': { ConsoleViewProvider: Stub }, './characterPanel': { CharacterManagerPanel: Stub },
    './toolboxConnect': { GameConnectService: Stub }, './templateAssetData': { TemplateAssetData: class extends Stub {
      setRoot(root) { assetRoots.push([root, directory]); super.setRoot(root); }
    } },
    './templateAssetPanel': { TemplateAssetViewProvider: Stub, TemplateAssetPanel: Stub, repaintAllAssetGalleries: noop },
    './tempScreenshotStore': { TempScreenshotStore: Stub }, './tempScreenshotPanel': { TempScreenshotViewProvider: Stub },
    './conventionSources': { showConventionSources: noop },
    './cocoAnnotationData': { notifyAnnotationDataChanged: noop },
    './assetPack': { initAssetPackPool: noop, disposeAssetPackPool: noop },
    './pngCrop': new Proxy({
      thumbSourceSubdir: imagePath => imagePath.replace(/\\/g, '/').includes('/ok_templates/') ? 'ok_templates' : 'assets',
      clearCropCacheForImage: imagePath => clearedImages.push(imagePath),
      removeTemplateThumbFile: imagePath => removedThumbs.push(imagePath),
    }, { get: (target, key) => target[key] || noop }),
  };
  const extension = load('extension', dependencies, {
    setTimeout: (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout: id => timers.delete(id),
  });
  const context = {
    globalStorageUri: { fsPath: os.tmpdir() }, extensionPath: out, extensionUri: { fsPath: out },
    globalState: { get: () => 'content-hash-v2', update: noop }, subscriptions: [],
  };
  extension.activate(context);
  return {
    featurePaths, requests, watchers, refreshes, clearedImages, removedThumbs,
    vscode, commands, assetRoots,
    changeDirectory(next) {
      directory = next;
      onConfiguration({ affectsConfiguration: key => key === 'okScriptToolkit' });
    },
    deleteOnRefresh(imagePath) {
      featureEntries = [{ imagePath, bbox: [0, 0, 5, 5] }];
      deletedImage = imagePath;
    },
    switchTo(root) { selectedRoot = root; onConfiguration({ affectsConfiguration: () => true }); },
    runImmediateTimers(includeDelayed = false) {
      for (const [id, timer] of timers) {
        if (timer.delay !== 0 && !includeDelayed) continue;
        timers.delete(id);
        timer.callback();
      }
    },
    dispose() { for (const subscription of context.subscriptions) subscription.dispose(); },
  };
}

const run = (async () => {
  let probeJson = { ok: true, exe: ['game.exe'], coco_feature_json: 'data/coco.json',
    template_folder: null, template_folder_declared: true, template_folder_resolved: false };
  const realCapture = load('screenshotCapture', {
    vscode: {}, './localization': { tr: value => value }, './projectConfig': {}, './screenshotWorker': {},
    child_process: { execFile(_python, _args, _options, callback) { callback(null, JSON.stringify(probeJson), ''); } },
  }, { __dirname: out });
  const unresolved = await realCapture.probeWindowConfig(rootA, 'python');
  assert.strictEqual(unresolved.templateFolderResolved, false, 'the actual probe parser retains unknown independently from null');
  assert.strictEqual(unresolved.templateFolderDeclared, true);
  assert.strictEqual(unresolved.cocoFeatureJson, 'data/coco.json');
  assert.deepStrictEqual(Array.from(unresolved.exe), ['game.exe'], 'unknown Split configuration does not disable window matching');
  for (const value of [null, '']) {
    probeJson = { ok: true, template_folder: value, template_folder_declared: true, template_folder_resolved: true };
    const disabled = await realCapture.probeWindowConfig(rootA, 'python');
    assert.strictEqual(disabled.templateFolder, value);
    assert.strictEqual(disabled.templateFolderResolved, true, 'explicit disabled values remain resolved');
  }
  probeJson = { ok: true };
  assert.strictEqual((await realCapture.probeWindowConfig(rootA, 'python')).templateFolderResolved, true,
    'old probe responses without the new flag retain their prior behavior');

  const unknown = harness();
  try {
    const pending = unknown.featurePaths.refreshCocoFeaturePath(rootA);
    unknown.requests[0].resolve(unresolved);
    await pending;
    await settle();
    const folders = unknown.featurePaths.splitFeatureFolders(rootA);
    assert.strictEqual(folders.main, undefined, 'the runtime cache never converts an unknown main source to the default');
    assert.strictEqual(folders.mainResolved, false);
    assert.strictEqual(folders.custom, path.join(rootA, 'ok_tasks/assets/templates'));
    assert.strictEqual(unknown.featurePaths.probedCocoFeatureJson(rootA), 'data/coco.json');
    assert.deepStrictEqual(Array.from(unknown.featurePaths.splitFeatureRelPaths(rootA)), ['ok_tasks/assets/templates']);
  } finally { unknown.dispose(); }

  for (const failure of ['empty-result', 'rejection']) {
    const failed = harness();
    try {
      const initial = failed.featurePaths.refreshCocoFeaturePath(rootA);
      assert.strictEqual(failed.featurePaths.splitFeatureFolders(rootA).main, path.join(rootA, 'assets/templates'),
        'initial pending state retains its existing default until a probe actually completes');
      failed.requests[0].resolve({ cocoFeatureJson: 'data/coco.json', templateFolder: 'runtime/crops', templateFolderDeclared: true });
      await initial;
      await settle();
      assert.strictEqual(failed.featurePaths.splitFeatureFolders(rootA).main, path.join(rootA, 'runtime/crops'));
      failed.watchers.at(-1).change({ fsPath: path.join(rootA, 'config.py') });
      const pending = failed.featurePaths.refreshCocoFeaturePath(rootA);
      assert.strictEqual(failed.featurePaths.splitFeatureFolders(rootA).main, path.join(rootA, 'runtime/crops'),
        'a pending refresh does not replace the last completed configuration');
      if (failure === 'empty-result') failed.requests[1].resolve(undefined);
      else failed.requests[1].reject(new Error('probe process failed'));
      await pending;
      failed.runImmediateTimers();
      const folders = failed.featurePaths.splitFeatureFolders(rootA);
      assert.strictEqual(folders.main, undefined, `${failure}: a failed probe must not load the default main Split directory`);
      assert.strictEqual(folders.mainResolved, false, `${failure}: the runtime consumer receives an explicit diagnostic state`);
      assert.strictEqual(folders.custom, path.join(rootA, 'ok_tasks/assets/templates'));
      assert.deepStrictEqual(Array.from(failed.featurePaths.cocoFeatureRelPaths(rootA)),
        ['assets/coco_annotations.json', 'ok_tasks/assets/coco_annotations.json'], 'COCO fallback candidates remain available');
      assert.deepStrictEqual(Array.from(failed.featurePaths.splitFeatureRelPaths(rootA)), ['ok_tasks/assets/templates']);
      assert(!failed.watchers.at(-1).pattern.pattern.includes('runtime/crops/*'), 'a failed refresh removes the obsolete main Split watcher');

      const recovery = failed.featurePaths.refreshCocoFeaturePath(rootA);
      failed.requests[2].resolve({});
      await recovery;
      const recovered = failed.featurePaths.splitFeatureFolders(rootA);
      assert.strictEqual(recovered.main, path.join(rootA, 'assets/templates'), 'successful omission restores the framework default');
      assert.strictEqual(recovered.mainResolved, true, 'a successful legacy response may omit the resolved field');
    } finally { failed.dispose(); }
  }

  const scoped = harness();
  try {
    scoped.changeDirectory('draft-a');
    scoped.changeDirectory('draft-a');
    scoped.changeDirectory('draft-b');
    assert.deepStrictEqual(scoped.assetRoots, [[rootA, 'draft-a'], [rootA, 'draft-b']]);
    assert(scoped.watchers.at(-1).pattern.pattern.includes('draft-b/*.png'));
    const { workspace, window } = scoped.vscode;
    const uri = { scheme: 'file', toString: () => 'file:///task.py' };
    workspace.textDocuments = [{ uri, getText: () => 'pass\nfL.claim' }];
    workspace.fs = { readFile: () => { throw new Error('use unsaved document'); } };
    workspace.asRelativePath = () => 'task.py';
    workspace.findFiles = async pattern => {
      assert.strictEqual(pattern.base, rootA);
      return [uri];
    };
    let opened = 0;
    window.showTextDocument = async (file, options) => {
      assert.strictEqual(file, uri);
      assert.strictEqual(options.selection.line, 1);
      opened++;
    };
    window.showQuickPick = async rows => rows[0];
    const find = scoped.commands.get('okScriptToolkit.findTemplateReferences');
    await find('claim');
    window.showQuickPick = async rows => { scoped.switchTo(rootB); return rows[0]; };
    await find('claim');
    assert.strictEqual(opened, 1, 'a stale reference pick cannot navigate after switching projects');
  } finally { scoped.dispose(); }

  const current = harness();
  try {
    const pendingA = current.featurePaths.refreshCocoFeaturePath(rootA);
    assert.strictEqual(pendingA, current.featurePaths.refreshCocoFeaturePath(rootA));
    assert.strictEqual(current.requests.length, 1, 'activation and another request for A share one probe');
    current.switchTo(rootB);
    assert.strictEqual(current.requests.length, 2, 'B gets its own probe while A is still pending');
    assert.strictEqual(current.requests[1].root, rootB);
    assert.strictEqual(current.requests[1].python, `${rootB}/python`);
    const pendingB = current.featurePaths.refreshCocoFeaturePath(rootB);
    current.requests[1].resolve({ configSourcePaths: [path.join(rootB, 'app', 'settings.py'), path.join(rootA, 'other.py')],
      cocoFeatureJson: 'data/b.json', templateFolder: 'runtime/crops', templateFolderDeclared: true });
    await pendingB;
    await settle();
    const watcherB = current.watchers.at(-1);
    assert.strictEqual(watcherB.pattern.base, rootB);
    assert(watcherB.pattern.pattern.includes('app/settings.py') && !watcherB.pattern.pattern.includes('other.py'));
    assert(watcherB.pattern.pattern.includes('runtime/crops/*'), 'the project-switch callback rebuilds the watcher from B\'s declared Split folder');
    assert(watcherB.pattern.pattern.includes('data/b.json'), 'B\'s COCO declaration also enters the watcher');
    assert(current.watchers.slice(0, -1).every(watcher => watcher.disposed));
    const count = current.watchers.length;
    current.requests[0].resolve({ cocoFeatureJson: 'data/a.json', templateFolder: 'a/crops', templateFolderDeclared: true });
    await pendingA;
    await settle();
    assert.strictEqual(current.featurePaths.probedCocoFeatureJson(rootB), 'data/b.json', 'late A cannot overwrite B\'s cache');
    assert.strictEqual(current.featurePaths.splitFeatureFolders(rootB).main, path.join(rootB, 'runtime/crops'));
    assert.strictEqual(current.watchers.length, count, 'late activation work cannot rebuild the current project watcher');

    watcherB.change({ fsPath: path.join(rootB, 'app/settings.py') });
    const editedB = current.featurePaths.refreshCocoFeaturePath(rootB);
    current.requests[2].resolve({ templateFolder: 'runtime/edited', templateFolderDeclared: true });
    await editedB;
    current.runImmediateTimers();
    assert(current.watchers.at(-1).pattern.pattern.includes('runtime/edited/*'), 'config edits also refresh the declared watcher path');
  } finally {
    current.dispose();
  }

  const returned = harness();
  try {
    const pendingA = returned.featurePaths.refreshCocoFeaturePath(rootA);
    returned.switchTo(rootB);
    const pendingB = returned.featurePaths.refreshCocoFeaturePath(rootB);
    returned.switchTo(rootA);
    assert.strictEqual(returned.requests.length, 2, 'switching back queues a fresh A probe after its pending read');
    returned.requests[0].resolve({ templateFolder: 'stale/crops', templateFolderDeclared: true });
    await settle();
    assert.strictEqual(returned.requests.length, 3, 'returning to A must re-read changes made while B owned the watcher');
    assert.strictEqual(returned.requests[2].root, rootA);
    returned.requests[2].resolve({ templateFolder: 'returned/crops', templateFolderDeclared: true });
    await pendingA;
    await settle();
    const count = returned.watchers.length;
    returned.requests[1].reject(new Error('stale project probe failed'));
    await pendingB;
    await settle();
    assert.strictEqual(returned.featurePaths.splitFeatureFolders(rootA).main, path.join(rootA, 'returned/crops'), 'late failure for B cannot clear A\'s result');
    assert.strictEqual(returned.watchers.length, count, 'a superseded project callback cannot rebuild the watcher');
    assert.strictEqual(returned.watchers.at(-1).pattern.base, rootA);
    assert(returned.watchers.at(-1).pattern.pattern.includes('returned/crops/*'));
  } finally {
    returned.dispose();
  }
  const edited = harness();
  try {
    const initial = edited.featurePaths.refreshCocoFeaturePath(rootA);
    edited.requests[0].resolve({ templateFolder: 'src', templateFolderDeclared: true });
    await initial;
    await settle();
    const watcher = edited.watchers.at(-1);
    assert(watcher.pattern.pattern.includes('src/*'));
    const beforeEffects = edited.refreshes.effects;
    watcher.change({ fsPath: path.join(rootA, 'src/data/effects.py') });
    edited.runImmediateTimers(true);
    assert.strictEqual(edited.refreshes.effects, beforeEffects + 1, 'an enclosing Split folder must not consume Effect changes');
    const beforeFeatures = edited.refreshes.features;
    watcher.change({ fsPath: path.join(rootA, 'src/button_100x100_0_0.png') });
    edited.runImmediateTimers(true);
    assert.strictEqual(edited.refreshes.features, beforeFeatures + 1, 'ordinary Split changes still refresh features');
    assert.strictEqual(edited.refreshes.effects, beforeEffects + 1);
    watcher.change({ fsPath: path.join(rootA, 'src/config.py') });
    assert.strictEqual(edited.requests.length, 2, 'config.py wins over a containing Split directory');
    const refresh = edited.featurePaths.refreshCocoFeaturePath(rootA);
    // Both saves happen after the in-flight probe read its old configuration.
    watcher.change({ fsPath: path.join(rootA, 'src/config.py') });
    watcher.change({ fsPath: path.join(rootA, 'src/config.py') });
    assert.strictEqual(edited.requests.length, 2, 'forced saves coalesce while a probe is running');
    let completed = false;
    refresh.then(() => { completed = true; });
    edited.requests[1].resolve({ templateFolder: 'stale/crops', templateFolderDeclared: true });
    await settle();
    assert.strictEqual(edited.requests.length, 3, 'a save during probing queues one fresh probe');
    assert.strictEqual(completed, false, 'callers wait until the queued refresh completes');
    assert.notStrictEqual(edited.featurePaths.splitFeatureFolders(rootA).main, path.join(rootA, 'stale/crops'));
    edited.requests[2].resolve({ templateFolder: 'fresh/crops', templateFolderDeclared: true });
    await refresh;
    edited.runImmediateTimers();
    assert.strictEqual(edited.featurePaths.splitFeatureFolders(rootA).main, path.join(rootA, 'fresh/crops'));
    assert(edited.watchers.at(-1).pattern.pattern.includes('fresh/crops/*'));
    assert.strictEqual(edited.requests.length, 3, 'no extra probe runs without another forced request');
  } finally {
    edited.dispose();
  }
  const deleted = harness();
  try {
    const initial = deleted.featurePaths.refreshCocoFeaturePath(rootA);
    deleted.requests[0].resolve({ templateFolder: 'ok_templates/runtime', templateFolderDeclared: true });
    await initial;
    await settle();
    deleted.runImmediateTimers(true);
    const imagePath = path.join(rootA, 'ok_templates/runtime/button_100x100_0_0.png');
    deleted.deleteOnRefresh(imagePath);
    const beforeGalleries = deleted.refreshes.galleries;
    const beforeFeatures = deleted.refreshes.features;
    deleted.watchers.at(-1).delete({ fsPath: imagePath });
    deleted.runImmediateTimers(true);
    assert.strictEqual(deleted.refreshes.features, beforeFeatures + 1, 'deleting a nested Split image rebuilds the index');
    assert.strictEqual(deleted.refreshes.galleries, beforeGalleries + 1, 'a removed entry must repaint even though the rebuilt index has no matching image');
    assert.deepStrictEqual(deleted.clearedImages, [imagePath], 'deleted image caches are still invalidated');
    assert.strictEqual(deleted.removedThumbs.length, 0, 'the deleted record is absent from the rebuilt index');
  } finally {
    deleted.dispose();
  }
  const rootSource = harness();
  try {
    const initial = rootSource.featurePaths.refreshCocoFeaturePath(rootA);
    rootSource.requests[0].resolve({ templateFolder: '.', templateFolderDeclared: true });
    await initial;
    await settle();
    rootSource.runImmediateTimers(true);
    assert(Array.from(rootSource.featurePaths.splitFeatureRelPaths(rootA)).includes('.'),
      'a configured project-root Split source keeps an explicit relative identity');
    const watcher = rootSource.watchers.at(-1);
    assert(watcher.pattern.pattern.startsWith('{*.[pP][nN][gG],**/'),
      'the root PNG glob is outside the recursive pattern');
    assert(!watcher.pattern.pattern.includes('**/{'), 'VS Code receives a flat brace group, not nested unions');
    const imagePath = path.join(rootA, 'button_100x100_0_0.png');
    rootSource.deleteOnRefresh(imagePath);
    const beforeFeatures = rootSource.refreshes.features;
    const beforeGalleries = rootSource.refreshes.galleries;
    watcher.delete({ fsPath: imagePath });
    rootSource.runImmediateTimers(true);
    assert.strictEqual(rootSource.refreshes.features, beforeFeatures + 1);
    assert.strictEqual(rootSource.refreshes.galleries, beforeGalleries + 1,
      'removing a root-level PNG repaints the gallery after the entry disappears');
    const afterRoot = rootSource.refreshes.features;
    for (const relative of ['nested/button_100x100_0_0.png', 'notes.txt', '../outside/button_100x100_0_0.png']) {
      watcher.change({ fsPath: path.join(rootA, relative) });
      rootSource.runImmediateTimers(true);
    }
    assert.strictEqual(rootSource.refreshes.features, afterRoot,
      'the root Split source includes only direct PNG children and never external paths');
    const next = rootSource.featurePaths.refreshCocoFeaturePath(rootA);
    rootSource.requests[1].resolve({ templateFolder: path.join(rootA, '../outside'), templateFolderDeclared: true });
    await next;
    assert.deepStrictEqual(Array.from(rootSource.featurePaths.splitFeatureRelPaths(rootA)), ['ok_tasks/assets/templates'],
      'declaring an external Split folder does not create a project-relative watcher');
  } finally {
    rootSource.dispose();
  }
  console.log('COCO/Split probes: root-specific requests, stale-result protection, and project/config watcher refresh passed');
})();
let completionTimer;
const deadline = new Promise((_, reject) => {
  completionTimer = setTimeout(() => reject(new Error('COCO/Split refresh test did not finish; a probe may be unexpectedly pending')), 10000);
});
Promise.race([run, deadline]).catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => clearTimeout(completionTimer));
