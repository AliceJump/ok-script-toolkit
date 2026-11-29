'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const root = path.resolve(__dirname, '..');
const project = path.join(root, 'test-project');
let format = 'split';
let cancelFormat = false;
let picks = 0;
const writes = [];
const notices = [];
const folderUri = { fsPath: project };
const vscode = {
  workspace: { workspaceFolders: [{ uri: folderUri }] },
  QuickPickItemKind: { Separator: -1 }, ProgressLocation: { Notification: 15 },
  CancellationError: class extends Error {},
  window: {
    showQuickPick: async items => {
      picks++;
      if (items.some(item => item.format)) {
        assert.deepStrictEqual(Array.from(items, item => item.format), ['split', 'packed']);
        return cancelFormat ? undefined : items.find(item => item.format === format);
      }
      return items.find(item => item.target === path.join(project, 'assets'));
    },
    withProgress: async (_, run) => run({ report() {} }, { isCancellationRequested: false }),
    showInformationMessage: message => notices.push(message),
    showErrorMessage: message => { throw new Error(message); },
  },
};
const dependencies = {
  vscode,
  './localization': { tr: (key, values) => key.replace(/\{(\w+)\}/g, (_, name) => String(values?.[name])) },
  './saveToAssetsPure': require('../out/saveToAssetsPure'),
  './projectConfig': {
    labelEnumPathSetting: () => 'assets/Labels.py', ideSetting: () => '',
    labelEnumPathInputError: () => undefined,
  },
};
const exportsObject = {};
vm.runInNewContext(fs.readFileSync(path.join(root, 'out/templateAssetPanel.js'), 'utf8') +
  '\nexports.Controller = AssetGalleryController;', {
  exports: exportsObject,
  require: key => dependencies[key] ?? (key.startsWith('.') ? {} : require(key)),
});
const methods = exportsObject.Controller.prototype;
const host = {
  data: {
    root: project, readErrors: [], load() {}, listImages: () => ['source.png'],
    getAnnotationsForImage: () => [{}], ensureTemplateFolder() {},
    saveToAssets: async (...args) => writes.push(args),
  },
  confirmLabelEnumRename: async () => true,
};
(async () => {
  for (format of ['split', 'packed']) {
    picks = 0;
    const before = writes.length;
    const plan = await methods.prepareTemplatePublish.call(host);
    assert.strictEqual(picks, 2);
    assert.strictEqual(plan.format, format);
    assert.strictEqual(plan.targetFolder, path.join(project, 'assets'));
    assert.strictEqual(writes.length, before, 'choosing a format and destination only prepares the export');
    assert.strictEqual(await methods.executeTemplatePublish.call(host, plan), true);
    const args = writes[writes.length - 1];
    assert.strictEqual(args[0], plan.targetFolder);
    assert.strictEqual(args[2], path.join(project, 'assets/Labels.py'));
    assert.strictEqual(args[6], format, 'the chosen format reaches the actual exporter');
    assert.strictEqual(notices[notices.length - 1], format === 'split' ? 'Saved to: assets/templates' : 'Saved to: assets');
  }
  cancelFormat = true;
  picks = 0;
  assert.strictEqual(await methods.prepareTemplatePublish.call(host), undefined);
  assert.strictEqual(picks, 1);
  assert.strictEqual(writes.length, 2, 'cancelling format selection writes no output');
  console.log('Split publishing flow: both formats reach the exporter; cancellation preserves outputs');
})().catch(error => { console.error(error); process.exitCode = 1; });
