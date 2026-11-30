'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { CocoAnnotationData } = require('../out/cocoAnnotationData');

const root = path.resolve(__dirname, '..');
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-swap-undo-'));
const folder = path.join(project, 'ok_templates');
fs.mkdirSync(folder);
const source = path.join(folder, 'source.png');
const target = path.join(folder, 'target.png');
function image(file, width, height) {
  const header = Buffer.alloc(32);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(header);
  header.write('IHDR', 12);
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  fs.writeFileSync(file, header);
}
const warnings = [];
let beforeUndo = () => {};
const vscode = { window: {
  showWarningMessage: async (message, options, action) => {
    warnings.push(message);
    return options?.modal ? action : undefined;
  },
  showInformationMessage: async (_message, action) => {
    if (action === 'Undo') { beforeUndo(); return action; }
    return undefined;
  },
  showErrorMessage: message => { throw new Error(message); },
} };
const exported = {};
vm.runInNewContext(fs.readFileSync(path.join(root, 'out/templateAssetPanel.js'), 'utf8')
  + '\nexports.Controller = AssetGalleryController;', {
  exports: exported, process, Buffer,
  require: name => {
    if (name === 'vscode') return vscode;
    if (name === './localization') return { tr: (key, args = {}) => key.replace(/\{(\w+)\}/g, (_, k) => args[k] ?? `{${k}}`) };
    if (name === './annotationPanel') return { AnnotationPanel: {} };
    if (name === './annotationSwapPure') return require('../out/annotationSwapPure');
    if (name.startsWith('.')) return {};
    return require(name);
  },
});
const plain = value => JSON.parse(JSON.stringify(value));
async function run(mutate, shouldRestore) {
  image(source, 100, 80);
  image(target, 200, 160);
  const initial = {
    images: [{ id: 1, file_name: 'source.png', width: 100, height: 80 }, { id: 2, file_name: 'target.png', width: 200, height: 160 }],
    categories: [{ id: 1, name: 'first', supercategory: '' }, { id: 2, name: 'second', supercategory: '' }],
    annotations: [
      { id: 1, image_id: 1, category_id: 1, bbox: [5, 10, 20, 30], area: 600, iscrowd: 0 },
      { id: 2, image_id: 2, category_id: 2, bbox: [40, 20, 60, 40], area: 2400, iscrowd: 0 },
    ],
  };
  fs.writeFileSync(path.join(folder, 'coco_annotations.json'), JSON.stringify(initial));
  const data = new CocoAnnotationData(project, 'ok_templates');
  data.load();
  const host = Object.assign(Object.create(exported.Controller.prototype), { data, update: async () => {} });
  const original = plain([host.boxesOf(source), host.boxesOf(target)]);
  let afterSwap;
  beforeUndo = () => { afterSwap = plain([host.boxesOf(source), host.boxesOf(target)]); mutate?.(data); };
  warnings.length = 0;
  await host.handleSwapAnnotations(source, target);
  data.load();
  const final = plain([host.boxesOf(source), host.boxesOf(target)]);
  assert.deepStrictEqual(final, shouldRestore ? original : afterSwap);
  assert.strictEqual(warnings.some(text => text.includes('cannot be undone automatically')), !shouldRestore);
}
(async () => {
  try {
    await run(undefined, true);
    await run(() => image(source, 50, 40), false);
    await run(data => {
      const file = path.join(folder, 'coco_annotations.json');
      const document = JSON.parse(fs.readFileSync(file, 'utf8'));
      document.images[0].id = 9;
      for (const annotation of document.annotations) if (annotation.image_id === 1) annotation.image_id = 9;
      fs.writeFileSync(file, JSON.stringify(document));
    }, false);
    console.log('annotation swap undo: restores canonical boxes and rejects changed image size or identity');
  } finally { fs.rmSync(project, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
