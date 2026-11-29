'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const root = path.resolve(__dirname, '..');
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'split-publishing-'));
const folderUri = { fsPath: project };
const png = fs.readFileSync(path.join(root, 'icon.png'));
const cropName = `button_${png.readUInt32BE(16)}x${png.readUInt32BE(20)}_0_0.png`;
const state = {};
function reset(overrides = {}) {
  Object.assign(state, {
    format: 'split', cancelFormat: false, targets: ['assets'], picks: 0,
    enumPath: 'assets/Labels.py', windowConfig: {}, continuePacked: false,
    probes: [], writes: [], warnings: [], notices: [], errors: [], settings: [], inputs: 0,
    save: undefined,
  }, overrides);
}
reset();
const vscode = {
  workspace: { workspaceFolders: [{ uri: folderUri }] },
  QuickPickItemKind: { Separator: -1 }, ProgressLocation: { Notification: 15 },
  CancellationError: class extends Error {},
  window: {
    showQuickPick: async items => {
      state.picks++;
      if (items.some(item => item.format)) {
        assert.deepStrictEqual(Array.from(items, item => item.format), ['split', 'packed']);
        return state.cancelFormat ? undefined : items.find(item => item.format === state.format);
      }
      const target = state.targets.shift();
      return items.find(item => item.target && item.label === target);
    },
    showInputBox: async () => { state.inputs++; return ''; },
    withProgress: async (_, run) => run({ report() {} }, { isCancellationRequested: false }),
    showInformationMessage: message => state.notices.push(message),
    showWarningMessage: async (message, options, action) => {
      state.warnings.push({ message, modal: options?.modal === true, action });
      return options?.modal && state.continuePacked ? action : undefined;
    },
    showErrorMessage: message => state.errors.push(message),
  },
};
const dependencies = {
  vscode,
  './localization': { tr: (key, values) => key.replace(/\{(\w+)\}/g, (_, name) => String(values?.[name])) },
  './saveToAssetsPure': require('../out/saveToAssetsPure'),
  './splitFeaturePathPure': require('../out/splitFeaturePathPure'),
  './splitTemplateFormat': require('../out/splitTemplateFormat'),
  './cocoAnnotationData': require('../out/cocoAnnotationData'),
  './screenshotCapture': {
    getProjectConfig: () => ({ root: project, pythonPath: 'project-python' }),
    probeWindowConfig: async (...args) => { state.probes.push(args); return state.windowConfig; },
  },
  './projectConfig': {
    labelEnumPathSetting: () => state.enumPath, ideSetting: () => '',
    labelEnumPathInputError: () => undefined, normalizeLabelEnumPathInput: value => value,
    setIdeSetting: async (...args) => state.settings.push(args),
  },
};
const exportsObject = {};
vm.runInNewContext(fs.readFileSync(path.join(root, 'out/templateAssetPanel.js'), 'utf8') +
  '\nexports.Controller = AssetGalleryController;', {
  exports: exportsObject, Buffer, process,
  require: key => dependencies[key] ?? (key.startsWith('.') ? {} : require(key)),
});
const methods = exportsObject.Controller.prototype;
function controller() {
  return {
    data: {
      root: project, readErrors: [], load() {}, listImages: () => ['source.png'],
      getAnnotationsForImage: () => [{}], ensureTemplateFolder() {},
      saveToAssets: async (...args) => { state.writes.push(args); if (state.save) await state.save(...args); },
    },
    confirmLabelEnumRename: async () => true,
  };
}
const host = controller();
const prepare = () => methods.prepareTemplatePublish.call(host);
const execute = plan => methods.executeTemplatePublish.call(host, plan);
function crop(directory, name = cropName, bytes = png) {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, name);
  fs.writeFileSync(file, bytes);
  return file;
}
function clearDirectory(directory) { fs.rmSync(directory, { recursive: true, force: true }); }
function assertOneProbe() { assert.deepStrictEqual(state.probes, [[project, 'project-python']]); }
(async () => {
  for (const format of ['split', 'packed']) {
    reset({ format });
    const plan = await prepare();
    assert.strictEqual(state.picks, 2);
    assertOneProbe();
    assert.strictEqual(plan.format, format);
    assert.strictEqual(plan.targetFolder, path.join(project, 'assets'));
    assert.strictEqual(state.writes.length, 0, 'choosing a format and destination only prepares the export');
    assert.strictEqual(await execute(plan), true);
    const args = state.writes[0];
    assert.strictEqual(args[0], plan.targetFolder);
    assert.strictEqual(args[2], path.join(project, 'assets/Labels.py'));
    assert.strictEqual(args[6], format, 'the chosen format reaches the actual exporter');
    assert.strictEqual(state.notices[0], format === 'split' ? 'Saved to: assets/templates' : 'Saved to: assets');
  }
  reset({ enumPath: '', windowConfig: { labelEnumRelativePath: 'src/Features.py' } });
  assert.strictEqual((await prepare()).absEnumPath, path.join(project, 'src/Features.py'));
  assertOneProbe();
  assert.strictEqual(state.inputs, 0, 'enum fallback reuses the config probe');

  for (const templateFolder of ['runtime/crops', null, path.join(project, '..', 'external-templates')]) {
    reset({ windowConfig: { templateFolder, templateFolderDeclared: true }, targets: ['assets', 'ok_tasks/assets'] });
    const plan = await prepare();
    assertOneProbe();
    assert.strictEqual(plan.targetFolder, path.join(project, 'ok_tasks/assets'));
    assert.strictEqual(state.picks, 3, 'an inactive main target returns to the target picker');
    assert.strictEqual(state.warnings.length, 1);
    assert.strictEqual(state.warnings[0].modal, false);
    assert(state.warnings[0].message.includes(templateFolder === null ? 'disabled' : path.resolve(project, templateFolder)));
    assert.strictEqual(state.writes.length, 0);
    assert.strictEqual(state.settings.length, 0, 'rejecting the main target does not rewrite project settings');
  }
  reset({ windowConfig: { templateFolder: './assets/templates/', templateFolderDeclared: true } });
  assert.strictEqual((await prepare()).targetLabel, 'assets');
  assert.strictEqual(state.warnings.length, 0);

  const configured = path.join(project, 'runtime/crops');
  const configuredCrop = crop(configured);
  const config = { templateFolder: 'runtime/crops', templateFolderDeclared: true };
  reset({ format: 'packed', windowConfig: config });
  assert.strictEqual(await prepare(), undefined, 'cancelling the precedence dialog cancels publication');
  assert.strictEqual(state.writes.length, 0);
  assert.strictEqual(state.warnings.length, 1);
  assert.strictEqual(state.warnings[0].modal, true);
  assert.strictEqual(state.warnings[0].action, 'Continue publishing');
  assert(state.warnings[0].message.includes(configured));
  assert(fs.readFileSync(configuredCrop).equals(png));
  reset({ format: 'packed', windowConfig: config, continuePacked: true });
  const packedPlan = await prepare();
  assert.strictEqual(await execute(packedPlan), true);
  assert.strictEqual(state.writes.length, 1);
  assert(fs.readFileSync(configuredCrop).equals(png), 'continuing Packed publication preserves Split crops');

  const defaultSplit = path.join(project, 'assets/templates');
  crop(defaultSplit);
  for (const templateFolder of ['runtime/empty', null]) {
    reset({ format: 'packed', windowConfig: { templateFolder, templateFolderDeclared: true } });
    assert(await prepare());
    assert.strictEqual(state.warnings.length, 0, 'an inactive default Split folder does not shadow Packed');
  }
  reset({ format: 'packed', targets: ['ok_tasks/assets'], windowConfig: config });
  assert(await prepare());
  assert.strictEqual(state.warnings.length, 0, 'custom publication does not inspect the main Split source');
  const customSplit = path.join(project, 'ok_tasks/assets/templates');
  const customCrop = crop(customSplit);
  reset({ format: 'packed', targets: ['ok_tasks/assets'], windowConfig: { templateFolder: null, templateFolderDeclared: true } });
  assert.strictEqual(await prepare(), undefined);
  assert.strictEqual(state.warnings.length, 1);
  assert(state.warnings[0].message.includes(customSplit), 'custom Split remains active when main is disabled');
  assert(fs.readFileSync(customCrop).equals(png));

  clearDirectory(configured);
  crop(configured, 'unknown.png');
  crop(configured, `bad_${png.readUInt32BE(16)}x${png.readUInt32BE(20)}_0_0.png`, Buffer.from('broken PNG'));
  crop(configured, 'outside_1x1_0_0.png');
  fs.mkdirSync(path.join(configured, cropName));
  const bmp = Buffer.alloc(54); bmp.write('BM'); bmp.writeInt32LE(1, 18); bmp.writeInt32LE(1, 22);
  crop(configured, 'renamed-bmp_1x1_0_0.png', bmp);
  reset({ format: 'packed', windowConfig: config });
  assert(await prepare());
  assert.strictEqual(state.warnings.length, 0, 'unknown names, directories, malformed headers, non-PNG files and out-of-bounds crops do not warn');

  reset();
  const plan = await prepare();
  let finishSave;
  state.save = target => target === plan.targetFolder ? new Promise(resolve => { finishSave = resolve; }) : Promise.resolve();
  const first = execute(plan);
  assert.strictEqual(typeof finishSave, 'function');
  try {
    const duplicatePlan = { ...plan, targetFolder: plan.targetFolder + path.sep + '.' };
    assert.strictEqual(await methods.executeTemplatePublish.call(controller(), duplicatePlan), false);
    assert.strictEqual(state.writes.length, 1, 'the normalized target lock is shared by controllers');
    assert(state.warnings[0].message.includes('already being published'));
    const otherPlan = { ...plan, targetFolder: path.join(project, 'ok_tasks/assets'), targetLabel: 'ok_tasks/assets' };
    assert.strictEqual(await methods.executeTemplatePublish.call(controller(), otherPlan), true, 'a different output directory can publish concurrently');
    assert.strictEqual(state.writes.length, 2);
  } finally { finishSave(); await first; }
  state.save = undefined;
  assert.strictEqual(await execute(plan), true, 'success releases the lock');
  state.save = async () => { throw new Error('injected failure'); };
  assert.strictEqual(await execute(plan), false);
  assert(state.errors[0].includes('injected failure'));
  state.save = undefined;
  assert.strictEqual(await execute(plan), true, 'failure releases the lock');
  state.save = async () => { throw new vscode.CancellationError(); };
  assert.strictEqual(await execute(plan), false);
  assert.strictEqual(state.notices.at(-1), 'Save to assets cancelled.');
  state.save = undefined;
  assert.strictEqual(await execute(plan), true, 'cancellation releases the lock');

  reset({ cancelFormat: true });
  assert.strictEqual(await prepare(), undefined);
  assert.strictEqual(state.picks, 1);
  assert.strictEqual(state.probes.length, 0);
  assert.strictEqual(state.writes.length, 0, 'cancelling format selection writes no output');
  console.log('Split publishing flow passed: configured destinations, Packed precedence confirmation, shared export lock, cancellation and enum fallback');
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => clearDirectory(project));
