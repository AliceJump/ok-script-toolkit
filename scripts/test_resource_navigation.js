const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const root = path.resolve(__dirname, '..');
function load(name, dependencies, extra = '', isolated = false) {
  const exports = {};
  vm.runInNewContext(fs.readFileSync(path.join(root, 'out', name + '.js'), 'utf8') + extra, {
    exports, Buffer, process, setImmediate, setTimeout, clearTimeout, performance, require: key => {
      if (Object.hasOwn(dependencies, key)) return dependencies[key];
      if (isolated && key.startsWith('.')) throw new Error('Missing editor dependency mock: ' + key);
      return require(key.startsWith('.') ? path.join(root, 'out', key) : key);
    },
  });
  return exports;
}
class CompletionItem { constructor(label, kind) { this.label = label; this.kind = kind; } }
class MarkdownString {
  constructor() { this.value = ''; }
  appendCodeblock(value) { this.value += value + '\n'; }
  appendMarkdown(value) { this.value += value; }
}
const notices = [];
const viewed = [];
const vscode = { CompletionItem, MarkdownString, CompletionItemKind: { Field: 1, Value: 2 },
  Hover: class { constructor(contents) { this.contents = contents; } },
  window: { showWarningMessage: message => notices.push(message) },
  Uri: { file: fsPath => ({ fsPath }) },
  commands: { executeCommand: async (...args) => viewed.push(args) },
};
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-resource-navigation-'));
const folder = path.join(project, 'ok_templates');
fs.mkdirSync(folder);
const image = path.join(folder, 'source.png');
const nextImage = path.join(folder, 'next.png');
const customFolder = path.join(project, 'ok_tasks', 'ok_templates');
const customImage = path.join(customFolder, 'custom.png');
fs.writeFileSync(image, 'image'); fs.writeFileSync(nextImage, 'image');
const config = { templatesDirectory: () => 'ok_templates', labelEnumAliases: () => ['Features'],
  loadProjectConfig: () => ({}), ideSetting: () => undefined };
const resources = load('resourceAuthoring', { './projectConfig': config });
const templateSources = load('featureData', {
  vscode, './localization': { tr: key => key },
  './projectConfig': config,
  './cocoFeaturePath': { cocoFeatureFiles: () => [], cocoFeaturePlan: () => ({}), splitFeatureFolders: () => ({}) },
});
const runtimePng = load('pngCrop', { './featureData': templateSources });
function writeImage(file, width, height) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, runtimePng.encodePngRgb(width, height, Buffer.alloc(width * height * 4, 80)));
}
function write(kind, name, bbox, file = 'source.png') {
  fs.writeFileSync(path.join(folder, kind + '.json'), JSON.stringify({
    images: [{ id: 1, file_name: file, width: 1000, height: 800 }],
    categories: [{ id: 1, name, supercategory: '' }],
    annotations: [{ id: 1, image_id: 1, category_id: 1, bbox, area: bbox[2] * bbox[3], iscrowd: 0 }],
  }));
}
(async () => {
  try {
    write('boxes', 'screen.panel', [10, 20, 30, 40]);
    write('points', 'screen.click', [90, 80, 0, 0]);
    write('coco_annotations', 'button', [1, 2, 3, 4]);
    const before = ['boxes', 'points', 'coco_annotations'].map(name => fs.readFileSync(path.join(folder, name + '.json'), 'utf8'));
    assert.strictEqual(resources.findAuthoringResource(project, 'point', 'screen.click').imagePath, image);
    assert.strictEqual(resources.findAuthoringResource(project, 'template', 'button').imagePath, image);
    assert.strictEqual(resources.findAuthoringResource(project, 'rect', 'missing'), undefined);
    let renders = 0;
    const providers = load('providers', {
      vscode, './projectConfig': config, './resourceAuthoring': resources,
      './langData': {},
      './hoverLinks': require('../out/hoverLinks'),
      './localization': { tr: key => key },
      './pngCrop': { annotatedImageToDataUrlCached: () => { renders++; return 'data:image/png;base64,preview'; } },
    }, '', true);
    const runtimeFeatures = new Map();
    const features = { root: project, refresh() {}, all: () => [...runtimeFeatures.values()],
      entry: name => name === 'screen' ? { name } : runtimeFeatures.get(name) };
    const provider = new providers.LangCompletionProvider({}, features);
    const items = text => provider.provideCompletionItems({ lineAt: () => ({ text }) }, { line: 0, character: text.length });
    const namespace = items('self.pos.')[0];
    assert.strictEqual(namespace.label, 'screen');
    assert.strictEqual(namespace.detail, undefined);
    provider.resolveCompletionItem(namespace);
    assert.strictEqual(namespace.documentation, undefined, 'namespace must not resolve a same-name Template');
    const leaves = items('self.pos.screen.');
    assert.strictEqual(renders, 0, 'listing completion items does not decode any images');
    const box = leaves.find(item => item.label === 'panel');
    const point = leaves.find(item => item.label === 'click');
    assert.strictEqual(box.detail, 'Box · 30×40');
    assert.strictEqual(point.detail, 'Point · (90, 80)');
    provider.resolveCompletionItem(point);
    assert(point.documentation.value.includes('self.pos.screen.click'));
    assert(!point.documentation.value.includes('.to_box()'));
    assert(point.documentation.value.includes('Point · (90, 80)'));
    assert(point.documentation.value.includes('data:image/png'));
    provider.resolveCompletionItem(box);
    assert(box.documentation.value.includes('self.pos.screen.panel.to_box()'));
    const hover = new providers.LangHoverProvider({}, features);
    const doc = { lineAt: () => ({ text: 'self.pos.screen.click' }) };
    assert.strictEqual(hover.provideHover(doc, { line: 0, character: 18 }).contents.value, point.documentation.value,
      'completion and hover use the same resource details');
    assert.deepStrictEqual(['boxes', 'points', 'coco_annotations'].map(name => fs.readFileSync(path.join(folder, name + '.json'), 'utf8')), before,
      'lookup and documentation do not rewrite authoring data');

    // Runtime atlas geometry and a stale card must never decide which image gets edited.
    write('coco_annotations', 'button', [20, 30, 40, 50], 'next.png');
    runtimeFeatures.set('button', { name: 'button', imagePath: path.join(project, 'assets/images/1.png'),
      bbox: [0, 0, 1, 1], width: 1, height: 1 });
    const opened = [];
    const gallery = load('templatePanel', {
      vscode, './providers': { featureAliases: () => ['Features'] }, './resourceAuthoring': resources,
      './featureData': templateSources,
      './cocoFeaturePath': { cocoFeatureRelPaths: () => [], splitFeatureRelPaths: () => [] },
      './splitTemplateFormat': require('../out/splitTemplateFormat'),
      './pythonEditor': {}, './pngCrop': {}, './projectConfig': config, './webviewHtml': {},
      './boxResourceStore': {}, './pointResourceStore': {},
      './localization': { tr: (key, args = {}) => key.replace(/\{(\w+)\}/g, (_, name) => args[name] ?? `{${name}}`) },
      './annotationPanel': { AnnotationPanel: { show: (...args) => opened.push(args) } },
      './templateAssetData': { TemplateAssetData: class extends require('../out/cocoAnnotationData').CocoAnnotationData {
        constructor(root) { super(root, 'ok_templates'); }
      } },
      './cocoAnnotationData': require('../out/cocoAnnotationData'),
    }, '\nexports.Controller = GalleryController;', true).Controller.prototype;
    const host = { features, mode: 'template', thumbDir: folder, extensionUri: {}, openOriginal: gallery.openOriginal };
    const renderedTemplate = () => gallery.templateMetas.call(host).find(item => item.name === 'button');
    const openRenderedTemplate = meta => gallery.onMessage.call(host, { type: 'open', mode: meta.kind,
      name: meta.name, imagePath: meta.imagePath, sourceIdentity: meta.sourceIdentity });
    const openCurrentTemplate = () => openRenderedTemplate(renderedTemplate());
    await openRenderedTemplate({ ...renderedTemplate(), imagePath: 'forged.png' });
    assert.strictEqual(opened.length, 0, 'a mismatched card image is rejected before resolving another source');
    await openCurrentTemplate();
    assert.strictEqual(opened[0][3], nextImage);
    assert.strictEqual(opened[0][6], 'template'); assert.strictEqual(opened[0][7], 'button');
    write('coco_annotations', 'renamed', [20, 30, 40, 50], 'next.png');
    await openCurrentTemplate();
    assert.strictEqual(opened.length, 1, 'removed resource does not open stale atlas coordinates');
    assert.strictEqual(notices.length, 2);

    write('coco_annotations', 'button', [20, 30, 40, 50], 'next.png');
    runtimeFeatures.set('button', { name: 'button', sourceRoot: path.join(project, 'ok_tasks'),
      imagePath: path.join(project, 'ok_tasks/assets/templates/button_1000x800_20_30.png'), bbox: [0, 0, 40, 50],
      width: 40, height: 50,
      referenceGeometry: { name: 'button', referenceWidth: 1000, referenceHeight: 800, x: 20, y: 30 } });
    writeImage(nextImage, 1000, 800);
    writeImage(runtimeFeatures.get('button').imagePath, 40, 50);
    await openCurrentTemplate();
    assert.strictEqual(opened.length, 2);
    assert.strictEqual(opened[1][3], nextImage,
      'Split published to custom assets still edits the unique main-project authoring source');
    assert.strictEqual(opened[1][8], 1, 'Split navigation forwards the selected source annotation ID');

    const splitEntry = runtimeFeatures.get('button');
    const oldSplitCard = renderedTemplate();
    runtimeFeatures.set('button', { ...splitEntry, referenceGeometry: undefined });
    await openRenderedTemplate(oldSplitCard);
    assert.strictEqual(opened.length, 2,
      'a stale Split card cannot become Packed navigation even with the same image path and crop geometry');
    assert(notices.at(-1).includes('Refresh the gallery'), 'a stale source gives an explicit refresh instruction');
    runtimeFeatures.set('button', { ...splitEntry, referenceGeometry: undefined,
      imagePath: path.join(project, 'ok_tasks/assets/images/1.png'), bbox: [20, 30, 40, 50] });
    await openRenderedTemplate(oldSplitCard);
    assert.strictEqual(opened.length, 2, 'a same-name Packed fallback at another path cannot hijack the old Split card');
    runtimeFeatures.set('button', splitEntry);

    const authoringPath = path.join(folder, 'coco_annotations.json');
    const duplicated = JSON.parse(fs.readFileSync(authoringPath, 'utf8'));
    duplicated.annotations.push({ ...duplicated.annotations[0], id: 2 });
    fs.writeFileSync(authoringPath, JSON.stringify(duplicated));
    await openCurrentTemplate();
    assert.strictEqual(opened.length, 2, 'different annotation rows remain ambiguous even when their rounded crops are identical');
    duplicated.annotations.pop();
    fs.writeFileSync(authoringPath, JSON.stringify(duplicated));
    await openCurrentTemplate();
    assert.strictEqual(opened.length, 3);
    assert.strictEqual(opened[2][3], nextImage, 'removing the duplicate restores an exact editable annotation identity');

    duplicated.images.push({ id: 2, file_name: 'source.png', width: 1000, height: 800 });
    duplicated.annotations.push({ ...duplicated.annotations[0], id: 3, image_id: 2, bbox: [60, 70, 40, 50] });
    fs.writeFileSync(authoringPath, JSON.stringify(duplicated));
    writeImage(image, 1000, 800);
    writeImage(nextImage, 1000, 800);
    writeImage(runtimeFeatures.get('button').imagePath, 40, 50);
    assert.strictEqual(resources.findAuthoringResource(project, 'template', 'button'), undefined,
      'the ordinary name-only editor lookup still rejects multiple distinct source annotations');
    await openCurrentTemplate();
    assert.strictEqual(opened.length, 4);
    assert.strictEqual(opened[3][3], nextImage,
      'Split geometry selects the right screenshot among same-name images in one authoring root');

    duplicated.annotations.find(annotation => annotation.id === 3).bbox = [20, 30, 40, 50];
    const ambiguousSource = JSON.stringify(duplicated);
    fs.writeFileSync(authoringPath, ambiguousSource);
    await openCurrentTemplate();
    assert.strictEqual(opened.length, 4, 'two different originals with identical geometry do not open a guessed image');
    assert.strictEqual(fs.readFileSync(authoringPath, 'utf8'), ambiguousSource, 'source navigation never changes duplicate rows');

    const exactSource = {
      images: [{ id: 1, file_name: 'next.png', width: 1000, height: 800 }],
      categories: [{ id: 1, name: 'button', supercategory: '' }],
      annotations: [
        { id: 11, image_id: 1, category_id: 1, bbox: [1, 2, 3, 4], area: 12, iscrowd: 0 },
        { id: 73, image_id: 1, category_id: 1, bbox: [20.5, 30.5, 39.5, 49.5], area: 1955.25, iscrowd: 0 },
      ],
    };
    fs.writeFileSync(authoringPath, JSON.stringify(exactSource));
    await openCurrentTemplate();
    const exactJump = opened.at(-1);
    assert.strictEqual(opened.length, 5);
    assert.strictEqual(exactJump[3], nextImage);
    assert.strictEqual(exactJump[8], 73, 'same-image same-name fractional boxes retain the exact matching annotation ID');

    // Exercise the real host show/open/load chain and its unrounded authoring snapshot.
    const coco = require('../out/cocoAnnotationData');
    let delayImageRead = false;
    let releaseImageRead;
    const editorFs = { ...fs, promises: { ...fs.promises, readFile: (...args) => {
      if (!delayImageRead) return fs.promises.readFile(...args);
      return new Promise((resolve, reject) => {
        releaseImageRead = () => fs.promises.readFile(...args).then(resolve, reject);
      });
    } } };
    const annotationModule = load('annotationPanel', {
      vscode, fs: editorFs, './templateAssetData': {}, './boxResourceStore': {}, './boxResourcePure': {},
      './cocoAnnotationData': coco, './localization': { tr: key => key },
      './annotationLocalization': {}, './webviewHtml': {}, './pointResourceStore': {}, './annotationMergePure': {},
    }, '\nexports.Controller = AnnotationController;', true);
    const annotationMethods = annotationModule.Controller.prototype;
    const authoringData = new coco.CocoAnnotationData(project, 'ok_templates');
    const loads = [];
    let pendingLoad;
    const editor = {
      root: project, generation: 0, disposed: false, loadRequestSequence: 0,
      editorVersions: new Map(), pendingLoadRequests: new Map(),
      sourceRevisions: {}, baseSnapshots: {}, localSnapshots: {}, pendingExternal: new Set(),
      commitAcceptedLoad: annotationMethods.commitAcceptedLoad, noteEditorVersion: annotationMethods.noteEditorVersion,
      readSourceRevision: () => fs.readFileSync(authoringPath, 'utf8'),
      dataForMode: () => authoringData, snapshotForMode: annotationMethods.snapshotForMode,
      positionOccupancy: () => ({}), editorStateKey: () => nextImage, sendConfig() {},
      webview: { postMessage: async message => loads.push(message) },
      loadImage(file) { pendingLoad = annotationMethods.loadImage.call(this, file); return pendingLoad; },
      open(...args) { annotationMethods.open.apply(this, args); },
    };
    annotationModule.AnnotationPanel.current = { controller: editor, panel: { reveal() {} } };
    annotationModule.AnnotationPanel.show(...exactJump);
    await pendingLoad;
    const focusedLoad = loads.find(message => message.type === 'load');
    assert.strictEqual(focusedLoad.focusAnnotationId, 73, 'show/open/load forwards the exact source ID to the webview');
    assert.deepStrictEqual(Array.from(focusedLoad.annotations, annotation => annotation.id), [11, 73]);
    assert.strictEqual(focusedLoad.annotations[1].x, 20.5, 'authoring snapshots preserve fractional source geometry');
    assert.strictEqual(focusedLoad.annotations[1].w, 39.5);

    // A's load is already posted. B starts another exact jump on the same image,
    // but its image read is still pending when A's delayed acknowledgement arrives.
    delayImageRead = true;
    editor.open(nextImage, [nextImage], 'template', 'button', 11);
    assert.strictEqual(editor.pendingLoadRequests.has(focusedLoad.loadRequestId), true);
    await annotationMethods.onMessage.call(editor, { type: 'loadAccepted', loadRequestId: focusedLoad.loadRequestId,
      imagePath: nextImage, mode: 'template', editorVersion: 0 });
    assert.strictEqual(editor.focusName, 'button', 'A cannot consume the focus for the newer pending B jump');
    assert.strictEqual(editor.focusAnnotationId, 11, 'A cannot clear B\'s exact annotation ID before its load is posted');
    assert.strictEqual(editor.sourceRevisions.template, undefined, 'A\'s stale acknowledgement cannot commit its snapshot');
    releaseImageRead();
    await pendingLoad;
    delayImageRead = false;
    const secondFocusedLoad = loads.at(-1);
    assert.strictEqual(secondFocusedLoad.focusName, 'button');
    assert.strictEqual(secondFocusedLoad.focusAnnotationId, 11, 'B carries its own focus after the delayed image read');
    const pendingFocus = editor.pendingLoadRequests.get(secondFocusedLoad.loadRequestId);
    assert.strictEqual(pendingFocus.focusAnnotationId, 11, 'the pending request records exactly the focus it delivered');
    await annotationMethods.onMessage.call(editor, { type: 'loadAccepted', loadRequestId: secondFocusedLoad.loadRequestId,
      imagePath: nextImage, mode: 'template', editorVersion: 0 });
    assert.strictEqual(editor.focusName, undefined);
    assert.strictEqual(editor.focusAnnotationId, undefined, 'only B\'s current acknowledgement consumes B\'s focus');
    assert.strictEqual(editor.baseSnapshots.template[1].id, 73, 'the current accepted load still commits its canonical snapshot');

    write('coco_annotations', 'button', [20, 30, 40, 50], 'next.png');
    runtimeFeatures.set('button', { name: 'button', imagePath: path.join(project, 'assets/images/button_1000x800_20_30.png'),
      bbox: [20, 30, 40, 50], width: 40, height: 50 });
    writeImage(runtimeFeatures.get('button').imagePath, 1000, 800);
    await openCurrentTemplate();
    assert.strictEqual(opened.length, 6, 'a Packed page with a Split-shaped filename retains ordinary source navigation');
    assert.strictEqual(opened.at(-1)[3], nextImage);
    assert.strictEqual(opened.at(-1)[8], undefined, 'legacy Packed focus remains name-only');
    writeImage(customImage, 1000, 800);
    const customSource = JSON.parse(fs.readFileSync(authoringPath, 'utf8'));
    customSource.images[0].file_name = 'custom.png';
    fs.writeFileSync(path.join(customFolder, 'coco_annotations.json'), JSON.stringify(customSource));
    write('coco_annotations', 'renamed', [20, 30, 40, 50], 'next.png');
    await openCurrentTemplate();
    assert.strictEqual(opened.length, 6, 'Packed gallery lookup retains its main-authoring scope instead of jumping to custom');

    // A custom COCO may reference the main screenshot by relative path. The editor
    // uses basename entries, so removing its image-list check would target another row.
    runtimeFeatures.set('button', splitEntry);
    const customCocoPath = path.join(customFolder, 'coco_annotations.json');
    const outsideSource = JSON.parse(JSON.stringify(customSource));
    outsideSource.images[0].file_name = '../../ok_templates/next.png';
    outsideSource.images.push({ id: 2, file_name: 'next.png', width: 1000, height: 800 });
    outsideSource.categories.push({ id: 2, name: 'local_only', supercategory: '' });
    outsideSource.annotations.push({ id: 2, image_id: 2, category_id: 2,
      bbox: [60, 70, 40, 50], area: 2000, iscrowd: 0 });
    writeImage(path.join(customFolder, 'next.png'), 1000, 800);
    fs.writeFileSync(customCocoPath, JSON.stringify(outsideSource));
    const sourceBytes = [authoringPath, customCocoPath].map(file => fs.readFileSync(file, 'utf8'));
    const externalData = new coco.CocoAnnotationData(path.join(project, 'ok_tasks'), 'ok_templates');
    externalData.load();
    assert.strictEqual(externalData.getAnnotationsForImage(nextImage, true)[0].categoryName, 'local_only',
      'the real basename reader demonstrates why passing the external path to the editor is unsafe');
    await openCurrentTemplate();
    assert.strictEqual(opened.length, 6, 'external references never enter a basename-based editing session');
    assert.strictEqual(viewed.length, 1);
    assert.strictEqual(viewed[0][0], 'vscode.open');
    assert.strictEqual(viewed[0][1].fsPath, nextImage, 'the viewer opens the actual relative-path original');
    assert(notices.at(-1).includes(customCocoPath), 'the fallback identifies the owning COCO source');
    assert.deepStrictEqual([authoringPath, customCocoPath].map(file => fs.readFileSync(file, 'utf8')), sourceBytes,
      'viewer fallback leaves both authoring sources unchanged');

    // Even a reference resolving inside the image list can be unsupported by the
    // basename reader. Do not substitute a different same-name image record.
    outsideSource.images[0].file_name = './next.png';
    fs.writeFileSync(customCocoPath, JSON.stringify(outsideSource));
    await openCurrentTemplate();
    assert.strictEqual(opened.length, 6);
    assert.strictEqual(viewed.at(-1)[1].fsPath, path.join(customFolder, 'next.png'));
    assert.strictEqual(viewed.length, 2, 'membership alone cannot authorize a different COCO image row');

    // Hard-linked authoring roots are aliases of one physical annotation row.
    // A byte-for-byte copy remains a distinct source and must not pick an editor.
    write('coco_annotations', 'button', [20, 30, 40, 50], 'next.png');
    fs.unlinkSync(customCocoPath);
    fs.linkSync(authoringPath, customCocoPath);
    const linkedImage = path.join(customFolder, 'next.png');
    fs.unlinkSync(linkedImage);
    fs.linkSync(nextImage, linkedImage);
    const beforeLinkedOpen = opened.length;
    await openCurrentTemplate();
    assert.strictEqual(opened.length, beforeLinkedOpen + 1, 'hard-linked COCO and image aliases allow exact Split source editing');
    assert.strictEqual(opened.at(-1)[3], nextImage);
    assert.strictEqual(opened.at(-1)[8], 1, 'the selected physical row keeps its exact annotation ID');
    fs.unlinkSync(customCocoPath);
    fs.copyFileSync(authoringPath, customCocoPath);
    await openCurrentTemplate();
    assert.strictEqual(opened.length, beforeLinkedOpen + 1, 'independent identical COCO copies do not open an arbitrary editor');

    write('points', 'screen.panel', [90, 80, 0, 0]);
    const ambiguous = items('self.pos.screen.').find(item => item.label === 'panel');
    assert.strictEqual(ambiguous.detail, 'Box · 30×40 / Point · (90, 80)', 'same-name leaf keeps both resource types in one namespace');
    provider.resolveCompletionItem(ambiguous);
    assert(ambiguous.documentation.value.includes('self.pos.screen.panel.to_box()'));
    assert(ambiguous.documentation.value.includes('Point · (90, 80)'));
    const typedHover = text => hover.provideHover({ lineAt: () => ({ text }) }, { line: 0, character: 18 }).contents.value;
    assert(typedHover('self.pos.screen.panel.to_box()').includes('Box · 30×40'));
    assert(!typedHover('self.pos.screen.panel.to_box()').includes('Point ·'));
    assert(typedHover('self.pos.screen.panel').includes('Point · (90, 80)'));
    assert(!typedHover('self.pos.screen.panel').includes('.to_box()'));
    assert.strictEqual(resources.findAuthoringResource(project, 'point', 'screen.panel').kind, 'point',
      'mode-specific original editing can still resolve a same-name point');

    const { renderAnnotatedPixels } = require('../out/annotatedImage');
    const original = { width: 800, height: 800, rgba: Buffer.alloc(800 * 800 * 4, 80) };
    for (const bbox of [[400, 400, 0, 0], [0, 0, 0, 0], [800, 800, 0, 0]]) {
      const pixels = renderAnnotatedPixels(original, bbox);
      assert(pixels && pixels.width <= 400 && pixels.height <= 400, 'points at every image boundary have a visible preview');
      assert(pixels.rgba.some((value, index) => index % 4 === 0 && value === 255), 'point marker is rendered');
    }
    assert.strictEqual(renderAnnotatedPixels(original, [800, 0, 2, 2]), undefined);
    console.log('resource navigation: current authoring lookup, lazy leaf details, source editing and point previews passed');
  } finally { fs.rmSync(project, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
