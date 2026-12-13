'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-host-'));
const repo = path.resolve(__dirname, '..');
let decisions = [];
const shown = [];
const errors = [];
const writes = [];
const vscode = {
  workspace: { workspaceFolders: [{ uri: { fsPath: project } }] },
  QuickPickItemKind: { Separator: -1 }, ProgressLocation: { Notification: 1 },
  CancellationError: class extends Error {},
  window: {
    createQuickPick() {
      let accept, hide;
      const picker = {
        onDidAccept(callback) { accept = callback; }, onDidHide(callback) { hide = callback; },
        show() {
          shown.push(this.items);
          queueMicrotask(() => {
            try {
              const decision = decisions.shift();
              assert.ok(decision, 'Unexpected preview: every modal requires an explicit test decision');
              decision(this, () => accept());
            } catch (error) { errors.push(error); this.hide(); }
          });
        },
        hide() { hide(); }, dispose() { this.disposed = true; },
      };
      return picker;
    },
    showWarningMessage: message => errors.push(message),
    showErrorMessage: message => errors.push(message),
    showInformationMessage() {},
    withProgress: async (_options, run) => run({ report() {} }, { isCancellationRequested: false }),
  },
};
const dependencies = {
  vscode,
  './localization': { tr: (key, args = {}) => key.replace(/\{(\w+)\}/g, (_, name) => String(args[name])) },
  './publishPreview': require('../out/publishPreview'),
  './positionPublishStore': require('../out/positionPublishStore'),
  './cocoAnnotationData': { sameAnnotationFile: (a, b) => path.resolve(a) === path.resolve(b) },
  './templateFileTransaction': {
    resolveTemplatePhysicalPath: file => path.resolve(file),
    PublishedTemplateBackupsChangedError: class extends Error {}, TemplateExportRolledBackError: class extends Error {},
  },
  './templateFileRevision': { EnumRevisionChangedError: class extends Error {} },
};
const exported = {};
const filename = path.join(repo, 'out/templateAssetPanel.js');
vm.runInNewContext(fs.readFileSync(filename, 'utf8') + '\nexports.Controller = AssetGalleryController;', {
  exports: exported, process,
  require: name => dependencies[name] ?? (name.startsWith('.') ? {} : require(name)),
}, { filename });
const methods = exported.Controller.prototype;
const host = Object.assign(Object.create(methods), {
  data: {
    root: project, readErrors: [], load() {}, ensureTemplateFolder() {},
    data: { annotations: [{ category_id: 1 }], categories: [{ id: 1, name: 'button' }] },
    async saveToAssets(...args) { writes.push(args[0]); await args[9]?.(); },
  },
  validateTemplatePublishPlan: async () => 'ready',
});
const plan = target => ({ projectRoot: project, targetFolder: path.join(project, target),
  targetLabel: target, format: 'split', generateEnum: false, folderUri: { fsPath: project } });
const accept = (picker, trigger) => { picker.selectedItems = [picker.items[0]]; trigger(); };
const cancel = picker => picker.hide();
const confirm = (template, position, approval) => methods.confirmPublishPreview.call(host, template, position, approval);

(async () => {
  const originalFiles = fs.readdirSync(project);
  decisions = [cancel];
  assert.strictEqual(await confirm(plan('assets')), false);
  assert.deepStrictEqual(fs.readdirSync(project), originalFiles, 'Esc must not create output or staging directories');
  assert.deepStrictEqual(writes, []);

  decisions = [(picker, trigger) => {
    picker.selectedItems = [picker.items.find(item => item.label.includes('assets/templates/'))];
    trigger();
    assert.strictEqual(picker.disposed, undefined, 'read-only output rows cannot authorize publication');
    accept(picker, trigger);
  }];
  assert.strictEqual(await confirm(plan('assets')), true);
  assert(shown.at(-1).some(item => item.label.includes('assets/templates/')));
  assert(!shown.at(-1).some(item => item.label.includes('coco_annotations.json')));

  // An open picker is an asynchronous boundary: switching project cancels the old plan.
  decisions = [(picker, trigger) => { host.data.root = path.join(project, 'other'); accept(picker, trigger); }];
  assert.strictEqual(await confirm(plan('assets')), false);
  assert(errors.some(error => String(error).includes('project changed')));
  assert.deepStrictEqual(writes, []);
  host.data.root = project;
  errors.length = 0;

  const beforeRename = shown.length;
  decisions = [(picker, trigger) => { host.data.data.categories[0].name = 'renamed'; accept(picker, trigger); }, accept];
  assert.strictEqual(await confirm(plan('assets')), true);
  assert.strictEqual(shown.length, beforeRename + 2, 'changed template names require a new review');
  assert(shown.at(-1).some(item => item.label.includes('renamed')));

  const beforeTargetChange = shown.length;
  const mutablePlan = plan('assets');
  decisions = [(picker, trigger) => { mutablePlan.targetFolder = path.join(project, 'custom/assets'); accept(picker, trigger); }, accept];
  assert.strictEqual(await confirm(mutablePlan), true);
  assert.strictEqual(shown.length, beforeTargetChange + 2);
  assert(shown.at(-1).some(item => item.label.includes('custom/assets/templates/')));

  const position = { root: project, format: 'python', options: {
    rect: true, point: false, pythonTargetDir: 'src/positions', jsonTarget: 'unused.json',
  } };
  decisions = [accept];
  assert.strictEqual(await confirm(undefined, position), true);
  assert(shown.at(-1).some(item => item.label.includes('src/positions/ScreenRatio.py')));
  assert(shown.at(-1).some(item => item.label.includes('src/positions/PositionMap.py')));
  assert.strictEqual(methods.validatePositionPreviewOutputs.call(host, position,
    [path.join(project, 'different/ScreenRatio.py'), path.join(project, 'different/PositionMap.py')]), false);
  errors.length = 0;

  // Reconfiguration in the existing template flow cannot inherit approval for the old target.
  const approval = {};
  const first = plan('first/assets');
  const second = plan('second/assets');
  decisions = [accept];
  assert.strictEqual(await confirm(first, undefined, approval), true);
  let retried = false;
  host.validateTemplatePublishPlan = async current => {
    if (current === first && !retried) { retried = true; return 'retry'; }
    return 'ready';
  };
  host.prepareTemplatePublish = async () => second;
  decisions = [accept];
  assert.strictEqual(await methods.executeTemplatePublish.call(host, first, true, undefined, approval), true);
  assert(shown.at(-1).some(item => item.label.includes('second/assets/templates/')));
  assert.deepStrictEqual(writes, [second.targetFolder]);
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(decisions, []);
  console.log('ok  publish preview host: Esc, read-only rows, project/target/name changes, selected output and reconfiguration');
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => fs.rmSync(project, { recursive: true, force: true }));
