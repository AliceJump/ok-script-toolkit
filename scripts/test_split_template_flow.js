'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');
const root = path.resolve(__dirname, '..');
let project;
const folderUri = { fsPath: '' };
const png = fs.readFileSync(path.join(root, 'icon.png'));
const cropName = `button_${png.readUInt32BE(16)}x${png.readUInt32BE(20)}_0_0.png`;
const state = {};
function reset(overrides = {}) {
  Object.assign(state, {
    format: 'split', formatQueue: [], cancelFormat: false, targets: ['assets'], picks: 0, formatChoices: [], inputValues: [],
    enumPath: 'assets/Labels.py', windowConfig: {}, continuePacked: false,
    probes: [], writes: [], commits: [], warnings: [], notices: [], errors: [], settings: [], inputs: 0,
    save: undefined, probeHook: undefined, beforeProgress: undefined, warningHook: undefined,
    enumName: 'Labels',
    resources: ['template', 'point'], positionPublish: undefined, positionCollect: undefined, positionPoint: { x: 20, y: 30 },
  }, overrides);
}
reset();
const vscode = {
  workspace: { workspaceFolders: [{ uri: folderUri }], findFiles: async () => [] },
  RelativePattern: class {},
  QuickPickItemKind: { Separator: -1 }, ProgressLocation: { Notification: 15 },
  CancellationError: class extends Error {},
  window: {
    showQuickPick: async items => {
      state.picks++;
      if (items.some(item => item.resource)) return items.filter(item => state.resources.includes(item.resource));
      if (items.some(item => item.format)) {
        assert.deepStrictEqual(Array.from(items, item => item.format).sort(), ['packed', 'split']);
        state.formatChoices.push(Array.from(items, item => item.format));
        const selected = state.formatQueue.shift() ?? state.format;
        return state.cancelFormat ? undefined : items.find(item => item.format === selected);
      }
      const target = state.targets.shift();
      if (target === 'change-format') return items.find(item => item.changeFormat);
      if (target?.startsWith('edit-')) return items.find(item => item.edit === target.slice(5));
      return items.find(item => item.target && item.label === target);
    },
    showInputBox: async () => { state.inputs++; return state.inputValues.shift() ?? ''; },
    withProgress: async (_, run) => { state.beforeProgress?.(); return run({ report() {} }, { isCancellationRequested: false }); },
    showInformationMessage: message => state.notices.push(message),
    showWarningMessage: async (message, options, action) => {
      state.warnings.push({ message, modal: options?.modal === true, action });
      if (state.warningHook) return state.warningHook(message, options, action);
      return options?.modal && state.continuePacked ? action : undefined;
    },
    showErrorMessage: message => state.errors.push(message),
  },
};
const localization = { tr: (key, values) => key.replace(/\{(\w+)\}/g, (_, name) => String(values?.[name])) };
const revisionExports = {};
vm.runInNewContext(fs.readFileSync(path.join(root, 'out/templateFileRevision.js'), 'utf8'), {
  exports: revisionExports, Buffer,
  require: key => key === './localization' ? localization : require(key),
});
const transactionExports = {};
vm.runInNewContext(fs.readFileSync(path.join(root, 'out/templateFileTransaction.js'), 'utf8'), {
  exports: transactionExports, Buffer,
  require: key => key === './localization' ? localization : key === './templateFileRevision' ? revisionExports : require(key),
});
const featureExports = {};
const featureFilename = path.join(root, 'out/featureData.js');
const featureRequire = createRequire(featureFilename);
const featureDependencies = { vscode, './localization': localization, './cocoFeaturePath': {}, './projectConfig': {} };
vm.runInNewContext(fs.readFileSync(featureFilename, 'utf8'), {
  exports: featureExports, Buffer, process,
  require: key => Object.hasOwn(featureDependencies, key) ? featureDependencies[key] : featureRequire(key),
});
const realPositionStore = {};
const positionFilename = path.join(root, 'out/positionPublishStore.js');
const positionRequire = createRequire(positionFilename);
const positionDependencies = {
  './pointResourceStore': { pointAuthoringPositions: () => {
    state.positionCollect?.();
    return { errors: [], images: [{ file: 'source.png', width: 100, height: 100 }],
      items: [{ path: 'screen.button', image: 'source.png', kind: 'point', point: state.positionPoint }] };
  } },
  './boxResourceStore': { authoringReadErrors: () => [], readAuthoringFile: () => ({ boxes: [], images: [] }) },
};
vm.runInNewContext(fs.readFileSync(positionFilename, 'utf8'), {
  exports: realPositionStore, Buffer, process,
  require: key => positionDependencies[key] ?? positionRequire(key),
});
const dependencies = {
  vscode,
  './localization': localization,
  './featureData': featureExports,
  './saveToAssetsPure': require('../out/saveToAssetsPure'),
  './splitFeaturePathPure': require('../out/splitFeaturePathPure'),
  './splitTemplateFormat': require('../out/splitTemplateFormat'),
  './publishPreview': require('../out/publishPreview'),
  './templateFileRevision': revisionExports,
  './templateFileTransaction': transactionExports,
  './labelEnumGuard': require('../out/labelEnumGuard'),
  './cocoAnnotationData': require('../out/cocoAnnotationData'),
  './screenshotCapture': {
    getProjectConfig: () => ({ root: project, pythonPath: 'project-python' }),
    probeWindowConfig: async (...args) => { state.probes.push(args); state.probeHook?.(...args); return state.windowConfig; },
  },
  './projectConfig': {
    labelEnumPathSetting: () => state.enumPath, ideSetting: () => '',
    labelEnumClassName: () => state.enumName,
    templatesDirectory: () => 'ok_templates',
    labelEnumPathInputError: () => undefined, normalizeLabelEnumPathInput: value => value,
    setIdeSetting: async (...args) => state.settings.push(args),
  },
  './boxResourceStore': { boxAnnotationData: () => ({ readErrors: [], data: { annotations: [] } }) },
  './pointResourceStore': { readPoints: () => ({ errors: [], file: { points: [{}] } }) },
  './positionPublishStore': {
    collectPositionRuntime: (...args) => realPositionStore.collectPositionRuntime(...args),
    publishPositionsByFormat: (...args) => state.positionPublish(...args),
    positionPublishOutputFiles: require('../out/positionPublishStore').positionPublishOutputFiles,
  },
};
const exportsObject = {};
vm.runInNewContext(fs.readFileSync(path.join(root, 'out/templateAssetPanel.js'), 'utf8') +
  '\nexports.Controller = AssetGalleryController;', {
  exports: exportsObject, Buffer, process,
  require: key => dependencies[key] ?? (key.startsWith('.') ? {} : require(key)),
});
const methods = exportsObject.Controller.prototype;
project = fs.mkdtempSync(path.join(os.tmpdir(), 'split-publishing-'));
folderUri.fsPath = project;
function controller() {
  return Object.assign(Object.create(methods), {
    data: {
      root: project, readErrors: [], load() {}, listImages: () => ['source.png'],
      data: { annotations: [{}] },
      getAnnotationsForImage: () => [{}], ensureTemplateFolder() {},
      saveToAssets: async (...args) => {
        state.writes.push(args);
        if (state.save) await state.save(...args);
        await args[9]?.();
        state.commits.push(args);
      },
    },
    confirmLabelEnumRename: async file => ({ revision: revisionExports.readTemplateFileRevision(file),
      physicalPath: transactionExports.resolveTemplatePhysicalPath(file) }),
    // This suite exercises the transaction guards after an accepted preview.
    // Modal cancellation/revalidation is covered by test_publish_preview_host.js.
    confirmPublishPreview: async () => true,
  });
}
const host = controller();
const prepare = () => methods.prepareTemplatePublish.call(host);
const execute = plan => methods.executeTemplatePublish.call(host, plan);
function withEnum(plan, file) {
  return { ...plan, absEnumPath: file, expectedEnumRevision: revisionExports.readTemplateFileRevision(file),
    enumPhysicalPath: transactionExports.resolveTemplatePhysicalPath(file) };
}
function crop(directory, name = cropName, bytes = png) {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, name);
  fs.writeFileSync(file, bytes);
  return file;
}
function clearDirectory(directory) { fs.rmSync(directory, { recursive: true, force: true }); }
function unlinkIfPresent(file) {
  try { fs.unlinkSync(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
async function withFixtureCleanup(run, ...cleanups) {
  const errors = [];
  try { await run(); } catch (error) { errors.push(error); }
  for (const cleanup of cleanups) {
    try { cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'Fixture and cleanup failed', { cause: errors[0] });
}
function assertProbes(count = 3) { assert.deepStrictEqual(state.probes, Array.from({ length: count }, () => [project, 'project-python', 'templates'])); }
(async () => {
  for (const failureProbe of [1, 2, 3]) {
    reset({ probeHook: () => {
      if (state.probes.length === failureProbe) throw Object.assign(new Error('Declared app.config is missing'), {
        code: 'CONFIG_RESOLUTION_FAILED',
      });
    } });
    assert.strictEqual(await prepare(), undefined, 'configuration resolution failure cancels preparation at every probe boundary');
    assert(state.errors.some(message => message.includes('Declared app.config is missing')));
    assert.strictEqual(state.writes.length, 0);
    assert.strictEqual(state.commits.length, 0);
  }
  for (const format of ['split', 'packed']) {
    reset({ format });
    const plan = await prepare();
    assert.strictEqual(state.picks, 2);
    assertProbes();
    assert.strictEqual(plan.format, format);
    assert.strictEqual(plan.targetFolder, path.join(project, 'assets'));
    assert.strictEqual(state.writes.length, 0, 'choosing a format and destination only prepares the export');
    assert.strictEqual(await execute(plan), true);
    const args = state.writes[0];
    assert.strictEqual(args[0], plan.targetFolder);
    assert.strictEqual(args[2], path.join(project, 'assets/Labels.py'));
    assert.strictEqual(args[6], format, 'the chosen format reaches the actual exporter');
    assert.strictEqual(args[7].exists, false, 'the reviewed absence of an enum reaches the actual exporter');
    assert.strictEqual(args[8], 'Labels', 'the reviewed enum class name reaches the actual exporter');
    assert.strictEqual(state.notices[0], format === 'split' ? 'Saved to: assets/templates' : 'Saved to: assets');
  }
  reset({ enumPath: '', windowConfig: { labelEnumRelativePath: 'src/Features.py' } });
  assert.strictEqual((await prepare()).absEnumPath, path.join(project, 'src/Features.py'));
  assertProbes();
  assert.strictEqual(state.inputs, 0, 'enum fallback reuses the config probe');

  reset({ enumPath: '', windowConfig: undefined, targets: ['assets', 'ok_tasks/assets'] });
  assert.strictEqual((await prepare()).targetLabel, 'ok_tasks/assets');
  assertProbes(4);
  assert.strictEqual(state.picks, 3);
  assert(state.warnings[0].message.startsWith('Could not read the project template configuration.'));
  assert.strictEqual(state.warnings[0].modal, false);
  assert.strictEqual(state.writes.length, 0, 'an unknown main Split source must not silently use its default');
  reset({ windowConfig: undefined, targets: ['ok_tasks/assets'], enumPath: 'generated/Labels.py' });
  assert.strictEqual(await prepare(), undefined, 'custom Split with an enum still requires the main active source configuration');
  assert(state.warnings.some(warning => warning.message.includes('or publish Split without an enum file')));
  assert.strictEqual(state.writes.length, 0);
  reset({ windowConfig: { templateFolder: null, templateFolderDeclared: true },
    formatQueue: ['split', 'packed'], targets: ['edit-enumPath', 'edit-enumName', 'assets', 'change-format', 'assets'],
    inputValues: ['reviewed-choice/Labels.py', 'ChosenLabels'] });
  const changedInitialFormat = await prepare();
  assert.strictEqual(changedInitialFormat.format, 'packed', 'an initially unsupported Split target can return to the format picker');
  assert.strictEqual(changedInitialFormat.absEnumPath, path.join(project, 'reviewed-choice/Labels.py'));
  assert.strictEqual(state.inputs, 2, 'format changes retain the enum decisions instead of asking again');
  assert.deepStrictEqual(state.settings.map(setting => setting.slice(0, 2)), [['labelEnumPath', 'reviewed-choice/Labels.py'], ['labelEnumName', 'ChosenLabels']]);
  for (const target of ['assets', 'ok_tasks/assets']) {
    for (const continuePacked of [false, true]) {
      reset({ format: 'packed', windowConfig: undefined, continuePacked, targets: [target] });
      assert.strictEqual(await prepare(), undefined, 'unknown main Split configuration blocks every Packed target');
      assert.strictEqual(state.warnings.length, 1);
      assert.strictEqual(state.warnings[0].modal, false, 'unknown destructive overlap cannot be approved');
      assert(state.warnings[0].message.includes('Fix the interpreter or configuration before publishing Packed COCO'));
      assert.strictEqual(state.writes.length, 0);
    }
  }
  reset({ enumPath: '', windowConfig: undefined, targets: ['ok_tasks/assets'] });
  assert.strictEqual((await prepare()).targetLabel, 'ok_tasks/assets');
  assert.strictEqual(state.warnings.length, 0, 'custom Split has a fixed source even when the main probe failed');
  const unresolvedConfig = { exe: ['game.exe'], cocoFeatureJson: 'data/coco.json',
    templateFolder: null, templateFolderDeclared: true, templateFolderResolved: false };
  for (const [format, target, enumPath] of [
    ['packed', 'assets', ''], ['packed', 'ok_tasks/assets', ''],
    ['split', 'assets', ''], ['split', 'ok_tasks/assets', 'generated/Labels.py'],
  ]) {
    reset({ format, targets: [target], enumPath, windowConfig: unresolvedConfig });
    assert.strictEqual(await prepare(), undefined, 'a statically unknown main source cannot be approved for a source-dependent export');
    assert(state.warnings.some(warning => warning.message.includes('could not be determined statically')));
    assert.strictEqual(state.writes.length, 0);
  }
  reset({ targets: ['ok_tasks/assets'], enumPath: '', windowConfig: unresolvedConfig });
  assert.strictEqual(await execute(await prepare()), true, 'standalone custom Split without an enum retains its fixed-source exception');
  assert.strictEqual(state.commits.length, 1);
  reset({ targets: ['ok_tasks/assets'], enumPath: '', windowConfig: unresolvedConfig });
  const unresolvedJoint = controller();
  unresolvedJoint.preparePositionPublish = async () => ({ root: project, format: 'json',
    options: { rect: false, point: true, jsonTarget: 'unresolved-positions/positions.json', pythonTargetDir: 'unused' } });
  let unresolvedPositionWrites = 0;
  state.positionPublish = () => { unresolvedPositionWrites++; throw new Error('unknown source cannot reach the Position writer'); };
  await methods.handlePublish.call(unresolvedJoint);
  assert.strictEqual(unresolvedPositionWrites, 0);
  assert.strictEqual(state.writes.length, 0);
  assert(state.warnings.some(warning => warning.message.includes('could not be determined statically')));
  for (const format of ['split', 'packed']) {
    reset({ format, enumPath: '' });
    const plan = await prepare();
    state.save = async () => { state.windowConfig = unresolvedConfig; };
    assert.strictEqual(await execute(plan), false, 'becoming statically unknown during rendering stops the final commit');
    assert.strictEqual(state.commits.length, 0);
    assert(state.warnings.some(warning => warning.message.includes('could not be determined statically')));
  }
  reset({ format: 'packed', windowConfig: undefined, targets: ['ok_tasks/assets', 'ok_tasks/assets'] });
  state.probeHook = () => { if (state.probes.length === 3) state.windowConfig = {}; };
  assert.strictEqual((await prepare()).targetLabel, 'ok_tasks/assets', 'Packed can resume when a fresh probe establishes non-overlapping sources');

  for (const templateFolder of ['runtime/crops', null, path.join(project, '..', 'external-templates')]) {
    reset({ windowConfig: { templateFolder, templateFolderDeclared: true }, targets: ['assets', 'ok_tasks/assets'] });
    const plan = await prepare();
    assertProbes(4);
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

  for (const fault of ['.DS_Store', 'unknown.png', 'bad-header', 'outside', 'duplicate']) {
    clearDirectory(configured);
    const original = crop(configured);
    if (fault === 'bad-header') crop(configured, 'bad_100x100_0_0.png', Buffer.from('broken PNG'));
    else if (fault === 'outside') crop(configured, 'outside_1x1_0_0.png');
    else if (fault === 'duplicate') crop(configured, `button_${png.readUInt32BE(16) + 1}x${png.readUInt32BE(20)}_0_0.png`);
    else crop(configured, fault);
    reset({ format: 'packed', windowConfig: config, continuePacked: true });
    assert.strictEqual(await prepare(), undefined, `${fault} makes the whole Split source invalid`);
    assert.strictEqual(state.errors.length, 1);
    assert(state.errors[0].includes(`Could not load Split templates from ${configured}:`));
    assert.strictEqual(state.warnings.length, 0, 'an invalid source cannot be approved through the precedence dialog');
    assert.strictEqual(state.writes.length, 0);
    assert(fs.readFileSync(original).equals(png));
  }
  reset({ format: 'packed', windowConfig: config, continuePacked: true, targets: ['assets', 'ok_tasks/assets'] });
  assert.strictEqual((await prepare()).targetLabel, 'ok_tasks/assets', 'an invalid main source can return to target selection');
  assert.strictEqual(state.errors.length, 1);
  assert.strictEqual(state.warnings.length, 1);
  clearDirectory(configured);
  fs.mkdirSync(path.join(configured, cropName), { recursive: true });
  reset({ format: 'packed', windowConfig: config });
  assert(await prepare());
  assert.strictEqual(state.warnings.length, 0, 'subdirectories are not source files');
  assert.strictEqual(state.errors.length, 0);
  reset({ format: 'packed', windowConfig: undefined, targets: ['ok_tasks/assets'] });
  assert.strictEqual(await prepare(), undefined);
  assert(state.warnings[0].message.includes('Fix the interpreter or configuration'), 'failed main probing blocks Packed before accepting a fixed custom source');

  clearDirectory(defaultSplit);
  clearDirectory(customSplit);
  clearDirectory(configured);
  for (const format of ['split', 'packed']) {
    for (const active of ['assets/templates', 'ok_tasks/assets/templates', 'runtime/crops']) {
      reset({ format, enumPath: `${active}/Labels.py`,
        windowConfig: active === 'runtime/crops' ? config : {},
        targets: [format === 'split' && active === 'runtime/crops' ? 'ok_tasks/assets' : 'assets'] });
      assert.strictEqual(await prepare(), undefined, `${format} must not put an enum into ${active}`);
      assert(state.errors.some(error => error.includes('conflicts with an active Split template folder')));
      assert.strictEqual(state.writes.length, 0);
    }
  }
  reset({ format: 'packed', enumPath: 'assets/templates/Labels.py', windowConfig: { templateFolder: null, templateFolderDeclared: true } });
  assert(await prepare(), 'a disabled main directory is not treated as an active Split source');
  reset({ format: 'packed', enumPath: 'assets/templates/Labels.py', windowConfig: undefined, continuePacked: true });
  assert.strictEqual(await prepare(), undefined, 'an unknown main configuration does not allow Packed or enum output');
  assert(state.warnings.some(warning => warning.message.includes('Fix the interpreter or configuration')));
  fs.mkdirSync(defaultSplit, { recursive: true });
  const enumAlias = path.join(project, 'split-enum-alias');
  let enumAliasCreated = false;
  try { fs.symlinkSync(defaultSplit, enumAlias, 'junction'); enumAliasCreated = true; }
  catch (error) { if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error; }
  if (enumAliasCreated) {
    reset({ format: 'packed', enumPath: 'split-enum-alias/Labels.py' });
    assert.strictEqual(await prepare(), undefined, 'an alias of the active Split source cannot hide an enum conflict');
    assert(state.errors.some(error => error.includes(defaultSplit)));
    fs.unlinkSync(enumAlias);
  }
  clearDirectory(defaultSplit);

  reset({ format: 'packed', enumPath: 'runtime/new-source/Labels.py' });
  const enumConflictPlan = await prepare();
  state.windowConfig = { templateFolder: 'runtime/new-source', templateFolderDeclared: true };
  state.enumPath = 'assets/Labels.py';
  state.targets = ['assets'];
  assert.strictEqual(await execute(enumConflictPlan), true);
  assert.strictEqual(state.writes.length, 1);
  assert.strictEqual(state.writes[0][2], path.join(project, 'assets/Labels.py'),
    'a newly active source reopens configuration before writing its old enum destination');

  const reviewedEnum = path.join(project, 'reviewed/Labels.py');
  fs.mkdirSync(path.dirname(reviewedEnum), { recursive: true });
  const stubConfirmation = host.confirmLabelEnumRename;
  host.confirmLabelEnumRename = methods.confirmLabelEnumRename;
  try {
    reset({ enumPath: 'reviewed/Labels.py' });
    fs.writeFileSync(reviewedEnum, 'class OldLabels(str, Enum):\n    old = "old"\n');
    const originalRead = fs.readFileSync;
    // Model A -> B -> A between separate path reads: only a separately read
    // review string would observe B. The descriptor-backed snapshot contains A.
    fs.readFileSync = function(file, encoding, ...args) {
      if (file === reviewedEnum && (encoding === 'utf-8' || encoding === 'utf8')) return 'class Labels(str, Enum):\n    other = "other"\n';
      return originalRead.call(this, file, encoding, ...args);
    };
    try {
      assert.strictEqual(await prepare(), undefined, 'an unapproved OldLabels rename cannot be bypassed by an ABA text read');
      assert(state.warnings.some(warning => warning.modal && warning.message.includes('OldLabels')));
      assert.strictEqual(state.writes.length, 0);
    } finally { fs.readFileSync = originalRead; }
    for (const format of ['split', 'packed']) {
      reset({ format, enumPath: 'reviewed/Labels.py' });
      fs.writeFileSync(reviewedEnum, 'class Labels(str, Enum):\n    old = "old"\n');
      const reviewed = await prepare();
      fs.writeFileSync(reviewedEnum, 'class OtherLabels(str, Enum):\n    external = "external"\n');
      state.targets = ['assets'];
      assert.strictEqual(await execute(reviewed), false, 'changing the approved enum returns to confirmation');
      assert.strictEqual(state.writes.length, 0);
      assert(state.warnings.some(warning => warning.message.includes('The enum file changed before publishing')));
      assert(state.warnings.some(warning => warning.modal && warning.message.includes('OtherLabels')));

      reset({ format, enumPath: 'reviewed/Labels.py' });
      fs.writeFileSync(reviewedEnum, 'class OldLabels(str, Enum):\n    old = "old"\n');
      let renamePrompts = 0;
      state.warningHook = (message, options, action) => {
        if (!options?.modal) return undefined;
        renamePrompts++;
        if (renamePrompts === 1) {
          fs.writeFileSync(reviewedEnum, 'class ConcurrentLabels(str, Enum):\n    external = "external"\n');
          return action;
        }
        assert(message.includes('ConcurrentLabels'), 'a change during confirmation must be reviewed using the new class');
        return undefined;
      };
      assert.strictEqual(await prepare(), undefined);
      assert.strictEqual(renamePrompts, 2);
      assert.strictEqual(state.writes.length, 0);

      reset({ format, enumPath: 'reviewed/Labels.py' });
      fs.writeFileSync(reviewedEnum, 'class Labels(str, Enum):\n    old = "old"\n');
      const frozenClass = await prepare();
      state.enumName = 'UnreviewedSettingsName';
      assert.strictEqual(await execute(frozenClass), true);
      assert.strictEqual(state.writes[0][8], 'Labels', 'later personal settings do not change the approved output class');

      reset({ format, enumPath: 'reviewed/Labels.py' });
      const lateChangePlan = await prepare();
      state.targets = ['assets'];
      state.save = async () => {
        if (state.writes.length !== 1) return;
        fs.writeFileSync(reviewedEnum, 'class LateLabels(str, Enum):\n    external = "external"\n');
        throw new revisionExports.EnumRevisionChangedError(reviewedEnum);
      };
      state.warningHook = (_message, options, action) => options?.modal ? action : undefined;
      assert.strictEqual(await execute(lateChangePlan), true, 'a commit-time revision conflict releases locks and reopens configuration');
      assert.strictEqual(state.writes.length, 2);
      assert.strictEqual(state.writes[1][7].sha256, revisionExports.readTemplateFileRevision(reviewedEnum).sha256);
      assert.strictEqual(state.warnings.filter(warning => warning.modal).length, 1);

      reset({ format, enumPath: 'reviewed/Labels.py' });
      fs.writeFileSync(reviewedEnum, 'class Labels(str, Enum):\n    old = "old"\n');
      const wrappedPlan = await prepare();
      state.targets = ['assets'];
      state.save = async () => {
        if (state.writes.length !== 1) return;
        fs.writeFileSync(reviewedEnum, 'class WrappedLabels(str, Enum):\n    external = "external"\n');
        throw new transactionExports.TemplateExportRolledBackError([{ file: 'installed.png', captured: 'retained-capture/installed.png' }],
          new revisionExports.EnumRevisionChangedError(reviewedEnum));
      };
      state.warningHook = (_message, options, action) => options?.modal ? action : undefined;
      assert.strictEqual(await execute(wrappedPlan), true, 'a complete rollback wrapping an enum conflict allows a fresh independent review');
      assert.strictEqual(state.writes.length, 2);
      assert(state.warnings.some(warning => warning.message.includes('retained-capture/installed.png')));
    }
  } finally { host.confirmLabelEnumRename = stubConfirmation; }

  const enumA = path.join(project, 'missing-enum-a'), enumB = path.join(project, 'missing-enum-b');
  const enumLink = path.join(project, 'missing-enum-alias');
  fs.mkdirSync(enumA); fs.mkdirSync(enumB);
  let enumLinked = false;
  try { fs.symlinkSync(enumA, enumLink, 'junction'); enumLinked = true; }
  catch (error) { if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error; }
  if (enumLinked) {
    reset({ enumPath: 'missing-enum-alias/Labels.py' });
    const reviewedMissing = await prepare();
    assert.strictEqual(reviewedMissing.enumPhysicalPath, path.join(fs.realpathSync(enumA), 'Labels.py'));
    fs.unlinkSync(enumLink); fs.symlinkSync(enumB, enumLink, 'junction');
    state.targets = ['assets'];
    assert.strictEqual(await execute(reviewedMissing), true);
    assert.strictEqual(state.formatChoices.length, 2, 'Missing-to-Missing retargeting still requires a new plan');
    assert.strictEqual(state.writes.length, 1, 'the original physical destination is never staged');
    assert(state.warnings.some(warning => warning.message.includes('The enum file changed before publishing')));
    fs.unlinkSync(enumLink);
    fs.symlinkSync(enumA, enumLink, 'junction');
    reset({ enumPath: 'missing-enum-alias/Labels.py' });
    const replacedPhysical = await prepare();
    fs.renameSync(enumA, enumA + '-old');
    fs.symlinkSync(enumB, enumA, 'junction');
    state.targets = ['assets'];
    assert.strictEqual(await execute(replacedPhysical), true);
    assert.strictEqual(state.formatChoices.length, 2, 'replacing the frozen physical ancestor with a link cannot redefine the reviewed destination');
    assert.strictEqual(state.writes.length, 1);
    fs.unlinkSync(enumLink); fs.unlinkSync(enumA);
    fs.renameSync(enumA + '-old', enumA);
  }

  for (const target of ['assets', 'ok_tasks/assets']) {
    for (const nested of ['images', 'images/runtime', 'coco_annotations.json', 'coco_annotations.json/runtime']) {
      const source = `${target}/${nested}`;
      const existing = crop(path.join(project, source));
      reset({ format: 'packed', enumPath: '', targets: [target], continuePacked: true,
        windowConfig: { templateFolder: source, templateFolderDeclared: true } });
      assert.strictEqual(await prepare(), undefined, `Packed must not replace the active source ${source}`);
      assert(state.warnings.some(warning => warning.message.includes('Packed export would replace an active Split template folder')));
      assert.strictEqual(state.warnings.filter(warning => warning.modal).length, 0, 'a destructive overlap cannot be approved through the priority dialog');
      assert(fs.readFileSync(existing).equals(png));
      clearDirectory(path.join(project, target, nested.split('/')[0]));
    }
  }
  crop(customSplit);
  const packedImages = path.join(project, 'assets/images');
  let packedAliasCreated = false;
  try { fs.symlinkSync(customSplit, packedImages, 'junction'); packedAliasCreated = true; }
  catch (error) { if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error; }
  if (packedAliasCreated) {
    reset({ format: 'packed', enumPath: '', continuePacked: true });
    assert.strictEqual(await prepare(), undefined, 'Packed protects another source reached through its images directory alias');
    assert(state.warnings.some(warning => warning.message.includes(customSplit)));
    fs.unlinkSync(packedImages);
  }
  clearDirectory(customSplit);
  const preservedSplit = path.join(project, 'preserved-split');
  const preservedCrop = crop(preservedSplit);
  fs.mkdirSync(packedImages, { recursive: true });
  const nestedSourceAlias = path.join(packedImages, 'runtime');
  const outsideSourceAlias = path.join(project, 'outside-source-alias');
  let nestedSourceLinked = false;
  try { fs.symlinkSync(preservedSplit, nestedSourceAlias, 'junction'); nestedSourceLinked = true; }
  catch (error) { if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error; }
  if (nestedSourceLinked) {
    try {
      fs.symlinkSync(nestedSourceAlias, outsideSourceAlias, 'junction');
      for (const templateFolder of ['assets/images/runtime', 'outside-source-alias']) {
        reset({ format: 'packed', enumPath: '', continuePacked: true,
          windowConfig: { templateFolder, templateFolderDeclared: true } });
        assert.strictEqual(await prepare(), undefined, 'Packed must preserve links used by the configured source, even when their final target is outside images');
        assert(state.warnings.some(warning => warning.message.includes('Packed export would replace an active Split template folder')));
        assert(fs.readFileSync(preservedCrop).equals(png));
      }
    } finally { fs.rmSync(outsideSourceAlias, { force: true }); fs.unlinkSync(nestedSourceAlias); }
  }
  clearDirectory(packedImages);
  clearDirectory(preservedSplit);
  const packedStore = path.join(project, 'packed-link-store');
  const packedPages = path.join(packedStore, 'pages');
  const siblingTemplates = path.join(packedStore, 'templates');
  const siblingCrop = crop(siblingTemplates);
  const sourceHop = path.join(project, 'packed-source-hop');
  const sourceViaReplacedEntry = path.join(project, 'packed-source-via-entry');
  fs.mkdirSync(packedPages, { recursive: true });
  fs.mkdirSync(defaultSplit, { recursive: true });
  await withFixtureCleanup(async () => {
    // POSIX VFS traverses intermediate symlinks before '..'; Win32 collapses '..' lexically before reparse evaluation.
    if (process.platform === 'win32') return;
    try {
      fs.symlinkSync(packedPages, packedImages, 'dir');
      // Keep .. in the link contents: path.join would erase the dependency before the OS follows it.
      fs.symlinkSync(`assets${path.sep}images${path.sep}..${path.sep}templates`, sourceHop, 'dir');
      fs.symlinkSync(sourceHop, sourceViaReplacedEntry, 'dir');
    } catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return; throw error; }
    assert.strictEqual(fs.realpathSync.native(sourceViaReplacedEntry), fs.realpathSync.native(siblingTemplates),
      'the active source resolves outside the physical images target through the replaced images entry');
    assert.strictEqual(transactionExports.resolveTemplatePhysicalPath(sourceViaReplacedEntry), fs.realpathSync.native(siblingTemplates),
      'publication identity follows the actual intermediate link before applying ..');
    assert.strictEqual(transactionExports.resolveTemplatePhysicalPath(path.join(sourceViaReplacedEntry, 'not-yet-created')),
      path.join(fs.realpathSync.native(siblingTemplates), 'not-yet-created'), 'a missing output suffix keeps the same native ancestor identity');
    assert(fs.readFileSync(path.join(sourceViaReplacedEntry, cropName)).equals(png));
    reset({ format: 'packed', enumPath: '', continuePacked: true, windowConfig: {
      templateFolder: 'packed-source-via-entry', templateFolderDeclared: true } });
    assert.strictEqual(await prepare(), undefined, 'Packed cannot remove a link entry traversed by the active source');
    assert.strictEqual(state.writes.length, 0);
    assert.strictEqual(state.warnings.filter(warning => warning.modal).length, 0, 'a replaced source link cannot be approved as ordinary Packed precedence');
    assert(state.warnings.some(warning => warning.message.includes('Packed export would replace an active Split template folder')));
    assert(fs.readFileSync(siblingCrop).equals(png));
    reset({ format: 'packed', enumPath: '', continuePacked: true, windowConfig: {
      templateFolder: siblingTemplates, templateFolderDeclared: true } });
    assert.strictEqual(await execute(await prepare()), true, 'the same source reached directly does not depend on the replaced link entry');
    assert.strictEqual(state.commits.length, 1);
    assert(fs.readFileSync(siblingCrop).equals(png));
  }, () => unlinkIfPresent(sourceViaReplacedEntry), () => unlinkIfPresent(sourceHop),
  () => unlinkIfPresent(packedImages), () => clearDirectory(packedStore));
  crop(defaultSplit);
  reset({ format: 'packed', continuePacked: true });
  assert.strictEqual(await execute(await prepare()), true, 'the normal assets/templates and assets/images layout remains publishable');
  assert.strictEqual(state.warnings.filter(warning => warning.modal).length, 1, 'the unchanged source is confirmed only once, including the commit-time probe');
  clearDirectory(defaultSplit);

  for (const [format, templateFolder] of [['split', 'runtime/crops'], ['split', null], ['packed', 'assets/images/runtime']]) {
    reset({ format });
    const plan = await prepare();
    state.targets = ['ok_tasks/assets'];
    state.save = async () => {
      if (state.writes.length === 1) state.windowConfig = { templateFolder, templateFolderDeclared: true };
    };
    assert.strictEqual(await execute(plan), true);
    assert.strictEqual(state.writes.length, 2, 'a changed source aborts staging and configures a new destination');
    assert.strictEqual(state.commits.length, 1, 'the obsolete staged destination never reaches its commit');
    assert.strictEqual(state.commits[0][0], path.join(project, 'ok_tasks/assets'));
  }

  reset();
  const publishedBackupPlan = await prepare();
  state.save = async () => { throw new transactionExports.PublishedTemplateBackupsChangedError(['retained-backups'], ['changed.png']); };
  assert.strictEqual(await execute(publishedBackupPlan), true, 'a completed publication with retained backups is not retried');
  assert.strictEqual(state.writes.length, 1);
  assert.strictEqual(state.errors.length, 0);
  assert(state.warnings.some(warning => warning.message.includes('Templates were published') && warning.message.includes('retained-backups')));

  const combinedOther = path.join(project, 'combined-other');
  fs.mkdirSync(combinedOther, { recursive: true });
  const jointEnum = path.join(project, 'joint/Labels.py');
  fs.mkdirSync(path.dirname(jointEnum), { recursive: true });
  for (const phase of ['position-picker', 'probe-root', 'manual-root', 'manual-enum', 'manual-config',
    'after-position-root', 'after-position-config', 'after-position-packed']) {
    reset({ format: phase === 'after-position-packed' ? 'packed' : 'split', enumPath: 'joint/Labels.py', continuePacked: true });
    fs.writeFileSync(jointEnum, 'class Labels(str, Enum):\n    old = "old"\n');
    const joint = controller();
    const attempts = [], positionWrites = [];
    joint.preparePositionPublish = async () => {
      if (phase === 'position-picker') joint.data.root = combinedOther;
      if (phase === 'probe-root') state.probeHook = () => { joint.data.root = combinedOther; };
      return { root: project, format: 'json', options: { rect: false, point: true, jsonTarget: 'positions.json', pythonTargetDir: 'src/scene' } };
    };
    state.positionPublish = (root, _directory, _format, options) => {
      attempts.push(options);
      if (phase.startsWith('manual-') && !options.overwriteManual && !options.confirmedManualFiles?.includes(path.join(project, 'positions.json')))
        return { ok: false, errors: ['manual'], files: [], protectedFiles: [path.join(project, 'positions.json')] };
      positionWrites.push(root);
      if (phase === 'after-position-root') joint.data.root = combinedOther;
      if (phase === 'after-position-config') state.windowConfig = { templateFolder: 'runtime/crops', templateFolderDeclared: true };
      if (phase === 'after-position-packed') {
        crop(configured);
        state.windowConfig = config;
      }
      return { ok: true, errors: [], files: [path.join(root, 'positions.json')] };
    };
    state.warningHook = (_message, options, action) => {
      if (!options?.modal) return undefined;
      assert.strictEqual(action, 'Overwrite', 'after Position has published, no new Template confirmation is allowed');
      if (phase === 'manual-root') joint.data.root = combinedOther;
      if (phase === 'manual-enum') fs.writeFileSync(jointEnum, 'class ChangedLabels(str, Enum):\n    external = "external"\n');
      if (phase === 'manual-config') state.windowConfig = { templateFolder: 'runtime/crops', templateFolderDeclared: true };
      return action;
    };
    await methods.handlePublish.call(joint);
    assert.strictEqual(state.writes.length, 0, `${phase}: Template must stop before staging`);
    assert.strictEqual(state.picks, 3, `${phase}: the combined flow cannot reopen Template selection for another project`);
    if (phase.startsWith('after-position-')) {
      assert.deepStrictEqual(positionWrites, [project]);
      assert(state.warnings.some(warning => warning.message.includes('Positions were published, but template publishing did not complete')));
    } else {
      assert.strictEqual(positionWrites.length, 0, `${phase}: a stale group must not publish positions`);
      assert.strictEqual(attempts.length, phase.startsWith('manual-') ? 1 : 0, 'manual detection is read-only and no overwrite retry occurs');
      assert(!state.warnings.some(warning => warning.message.includes('Positions were published')));
    }
    clearDirectory(configured);
  }

  const sharedFolder = path.join(project, 'shared');

  for (const [format, jsonTarget, pythonTargetDir] of [
    ['json', 'assets/templates/positions.json', 'src/scene'],
    ['python', 'positions.json', 'ok_tasks/assets/templates'],
    ['json', 'runtime-active/positions.json', 'src/scene'],
  ]) {
    reset({ windowConfig: { templateFolder: 'runtime-active', templateFolderDeclared: true }, targets: ['ok_tasks/assets'] });
    const joint = controller();
    joint.preparePositionPublish = async () => ({ root: project, format,
      options: { rect: false, point: true, jsonTarget, pythonTargetDir } });
    // The first case targets the planned Split output; the others target an active source.
    if (jsonTarget.startsWith('assets/templates')) state.windowConfig = {};
    if (jsonTarget.startsWith('assets/templates')) state.targets = ['assets'];
    let positionWriterCalls = 0;
    state.positionPublish = () => { positionWriterCalls++; throw new Error('conflicting positions must not reach the writer'); };
    await methods.handlePublish.call(joint);
    assert.strictEqual(positionWriterCalls, 0, 'conflicting positions must not reach the writer');
    assert.strictEqual(state.writes.length, 0);
    assert(state.warnings.some(warning => warning.message.includes('The position output conflicts with an active Split template folder')));
  }

  for (const [templateFormat, format, jsonTarget, pythonTargetDir, enumPath] of [
    ['packed', 'json', 'assets/coco_annotations.json', 'position-output', 'assets/Labels.py'],
    ['packed', 'json', 'assets/images/positions.json', 'position-output', 'assets/Labels.py'],
    ['packed', 'python', 'positions.json', 'assets/images', 'assets/Labels.py'],
    ['split', 'json', 'combined/Labels.py', 'position-output', 'combined/Labels.py'],
    ['split', 'python', 'positions.json', 'combined', 'combined/ScreenRatio.py'],
    ['packed', 'python', 'positions.json', 'combined', 'combined/PositionMap.py'],
  ]) {
    reset({ format: templateFormat, enumPath });
    const joint = controller();
    joint.preparePositionPublish = async () => ({ root: project, format,
      options: { rect: false, point: true, jsonTarget, pythonTargetDir } });
    let positionWriterCalls = 0;
    state.positionPublish = () => { positionWriterCalls++; throw new Error('overlapping template and position output must fail before any write'); };
    await methods.handlePublish.call(joint);
    assert.strictEqual(positionWriterCalls, 0, 'overlapping template and position output must fail before any write');
    assert.strictEqual(state.writes.length, 0);
    assert(state.warnings.some(warning => warning.message.includes('conflicts with the template output')));
  }

  for (const templateFormat of ['split', 'packed']) {
    for (const format of ['json', 'python']) {
      reset({ format: templateFormat, enumPath: 'combined-safe/Labels.py' });
      const joint = controller();
      const jsonTarget = 'combined-safe/positions.json', pythonTargetDir = 'combined-safe';
      joint.preparePositionPublish = async () => ({ root: project, format,
        options: { rect: false, point: true, jsonTarget, pythonTargetDir } });
      state.positionPublish = (...args) => realPositionStore.publishPositionsByFormat(...args);
      await methods.handlePublish.call(joint);
      assert.strictEqual(state.errors.length, 0);
      assert.strictEqual(state.writes.length, 1, 'different files in the same output directory remain supported');
      assert.strictEqual(state.commits.length, 1, 'the Template export completes its final validation and commits');
      assert(fs.readFileSync(path.join(project, format === 'json' ? jsonTarget : `${pythonTargetDir}/PositionMap.py`), 'utf8').includes('button'));
      clearDirectory(path.join(project, 'combined-safe'));
    }
  }

  for (const format of ['json', 'python']) {
    for (const phase of ['collect', 'overwrite']) for (const change of ['conflict', 'safe', 'disabled', 'unknown', 'unresolved']) {
      reset({ targets: ['ok_tasks/assets'], enumPath: '',
        windowConfig: { templateFolder: 'approved-position-source', templateFolderDeclared: true } });
      const joint = controller();
      const relative = `fresh-position-${format}-${phase}-${change}`;
      const directory = path.join(project, relative);
      const names = format === 'json' ? ['positions.json'] : ['ScreenRatio.py', 'PositionMap.py'];
      fs.mkdirSync(directory);
      if (phase === 'overwrite') for (const name of names) fs.writeFileSync(path.join(directory, name), `manual ${name}`);
      joint.preparePositionPublish = async () => ({ root: project, format,
        options: { rect: false, point: true, jsonTarget: `${relative}/positions.json`, pythonTargetDir: relative } });
      const changeConfig = () => {
        state.windowConfig = change === 'unknown' ? undefined : change === 'unresolved' ? unresolvedConfig : {
          templateFolder: change === 'conflict' ? relative : change === 'disabled' ? null : 'another-safe-position-source',
          templateFolderDeclared: true,
        };
      };
      let collected = 0, writerCalls = 0;
      const snapshotEvents = [];
      state.positionCollect = () => {
        collected++;
        snapshotEvents.push(`collect:${collected}`);
        if (phase === 'collect') changeConfig();
      };
      state.probeHook = () => { if (collected) snapshotEvents.push(`probe:${collected}`); };
      state.warningHook = (_message, options, action) => {
        if (!options?.modal) return undefined;
        assert.strictEqual(action, 'Overwrite');
        assert.strictEqual(phase, 'overwrite');
        changeConfig();
        return action;
      };
      state.positionPublish = (...args) => {
        writerCalls++;
        snapshotEvents.push(`write:${collected}`);
        return realPositionStore.publishPositionsByFormat(...args);
      };
      try {
        await methods.handlePublish.call(joint);
        assert.strictEqual(collected, phase === 'collect' ? 1 : 2, `${format}/${phase}/${change}: each attempt collects only once`);
        assert.deepStrictEqual(snapshotEvents, phase === 'collect'
          ? ['collect:1', 'probe:1']
          : ['collect:1', 'probe:1', 'write:1', 'collect:2', 'probe:2'],
        'each snapshot must be probed before its writer attempt or the next collection');
        assert.strictEqual(writerCalls, phase === 'collect' ? 0 : 1, 'changed or unknown sources stop before any actual write');
        assert.strictEqual(state.writes.length, 0);
        if (phase === 'overwrite') for (const name of names) assert.strictEqual(fs.readFileSync(path.join(directory, name), 'utf8'), `manual ${name}`);
        else assert.deepStrictEqual(fs.readdirSync(directory), []);
        assert(state.warnings.some(warning => /publishing options changed|configuration could not be read|could not be determined statically/.test(warning.message)));
      } finally { clearDirectory(directory); }
    }

    reset();
    const joint = controller();
    const relative = `prepared-position-${format}`;
    joint.preparePositionPublish = async () => ({ root: project, format,
      options: { rect: false, point: true, jsonTarget: `${relative}/positions.json`, pythonTargetDir: relative } });
    let collected = 0;
    const events = [];
    state.positionCollect = () => { collected++; events.push('collect'); };
    state.probeHook = () => {
      if (collected) { events.push('probe'); state.positionPoint = { x: 90, y: 80 }; }
    };
    state.positionPublish = (...args) => { events.push('write'); return realPositionStore.publishPositionsByFormat(...args); };
    await methods.handlePublish.call(joint);
    assert.strictEqual(collected, 1, 'writing the prepared projection cannot collect again after the last probe');
    assert.deepStrictEqual(events.slice(0, 3), ['collect', 'probe', 'write']);
    const output = path.join(project, relative, format === 'json' ? 'positions.json' : 'PositionMap.py');
    if (format === 'json') assert.deepStrictEqual(JSON.parse(fs.readFileSync(output, 'utf8')).positions[0].coordinates, [0.2, 0.3]);
    else assert(fs.readFileSync(output, 'utf8').includes('button = ScreenRatio(0.2, 0.3)'));
    assert.strictEqual(state.writes.length, 1);
    assert.strictEqual(state.commits.length, 1, 'the prepared Position snapshot is followed by a completed Template commit');
    clearDirectory(path.join(project, relative));

    reset({ windowConfig: undefined });
    const standalone = controller();
    let standaloneCollects = 0;
    state.positionCollect = () => { standaloneCollects++; };
    state.positionPublish = (...args) => realPositionStore.publishPositionsByFormat(...args);
    assert.strictEqual(await methods.executePositionPublish.call(standalone, { root: project, format,
      options: { rect: false, point: true, jsonTarget: `${relative}/positions.json`, pythonTargetDir: relative } }), true);
    assert.strictEqual(standaloneCollects, 1);
    assert.strictEqual(state.probes.length, 0, 'standalone Position publishing retains its synchronous writer and does not need template configuration');
    clearDirectory(path.join(project, relative));
  }

  const confirmationScenarios = ['collect', 'probe', 'before-write'].map(phase => ({ phase, combined: true }));
  confirmationScenarios.push({ phase: 'collect', combined: false });
  for (const { phase, combined } of confirmationScenarios) for (const confirmSibling of [false, true]) {
    reset();
    const joint = controller();
    const relative = `position-confirmation-${phase}-${combined}-${confirmSibling}`;
    const directory = path.join(project, relative);
    const ratioFile = path.join(directory, 'ScreenRatio.py');
    const mapFile = path.join(directory, 'PositionMap.py');
    const ratioText = '# handwritten ratio\n', mapText = '# newly handwritten map\n';
    fs.mkdirSync(directory);
    fs.writeFileSync(ratioFile, ratioText);
    try {
      const positionPlan = { root: project, format: 'python',
        options: { rect: false, point: true, jsonTarget: 'unused.json', pythonTargetDir: relative } };
      if (combined) {
        const template = await prepare();
        joint.prepareTemplatePublish = async () => template;
        joint.preparePositionPublish = async () => positionPlan;
      }
      let collects = 0, attempts = 0, confirmations = 0;
      state.positionCollect = () => {
        collects++;
        if (phase === 'collect' && collects === 2) fs.writeFileSync(mapFile, mapText);
      };
      state.probeHook = () => {
        if (phase === 'probe' && collects === 2) fs.writeFileSync(mapFile, mapText);
      };
      state.positionPublish = (...args) => {
        attempts++;
        if (phase === 'before-write' && attempts === 2) {
          const guard = args[4];
          args[4] = files => { fs.writeFileSync(mapFile, mapText); return guard(files); };
        }
        return realPositionStore.publishPositionsByFormat(...args);
      };
      state.warningHook = (message, options, action) => {
        if (!options?.modal) return undefined;
        confirmations++;
        assert.strictEqual(action, 'Overwrite');
        assert.strictEqual(fs.readFileSync(ratioFile, 'utf8'), ratioText, 'no output is written before all conflicts are approved');
        if (confirmations === 1) {
          assert(message.includes('ScreenRatio.py'));
          assert(!message.includes('PositionMap.py'), 'the first confirmation authorizes only the conflict actually shown');
          assert.strictEqual(fs.existsSync(mapFile), false);
          return action;
        }
        assert.strictEqual(confirmations, 2);
        assert(message.includes('PositionMap.py'));
        assert(!message.includes('ScreenRatio.py'), 'a prior confirmation is retained without asking again');
        assert.strictEqual(fs.readFileSync(mapFile, 'utf8'), mapText);
        return confirmSibling ? action : undefined;
      };
      if (combined) await methods.handlePublish.call(joint);
      else assert.strictEqual(await methods.executePositionPublish.call(joint, positionPlan), confirmSibling);
      assert.strictEqual(confirmations, 2, `${phase}: a new sibling conflict requires its own confirmation`);
      assert.strictEqual(attempts, confirmSibling ? 3 : 2);
      assert.strictEqual(collects, attempts, 'each attempt uses one fresh collection');
      assert.strictEqual(state.writes.length, confirmSibling && combined ? 1 : 0);
      assert.strictEqual(state.commits.length, confirmSibling && combined ? 1 : 0);
      if (confirmSibling) {
        assert(fs.readFileSync(ratioFile, 'utf8').startsWith(realPositionStore.GENERATED_MARKER));
        assert(fs.readFileSync(mapFile, 'utf8').startsWith(realPositionStore.GENERATED_MARKER));
      } else {
        assert.strictEqual(fs.readFileSync(ratioFile, 'utf8'), ratioText);
        assert.strictEqual(fs.readFileSync(mapFile, 'utf8'), mapText);
        assert(!state.notices.some(message => message.startsWith('Published positions:')));
      }
    } finally { clearDirectory(directory); }
  }

  {
    reset();
    const joint = controller();
    const template = await prepare();
    joint.prepareTemplatePublish = async () => template;
    joint.preparePositionPublish = async () => ({ root: project, format: 'python',
      options: { rect: false, point: true, jsonTarget: 'unused.json', pythonTargetDir: 'unchanged-conflict' } });
    let attempts = 0, confirmations = 0;
    state.positionPublish = () => {
      attempts++;
      return { ok: false, errors: ['manual'], files: [], protectedFiles: [path.join(project, 'unchanged-conflict/ScreenRatio.py')] };
    };
    state.warningHook = (_message, options, action) => {
      if (!options?.modal) return undefined;
      confirmations++;
      assert.strictEqual(confirmations, 1, 'an unchanged conflict must not reopen an empty approval loop');
      return action;
    };
    await methods.handlePublish.call(joint);
    assert.strictEqual(attempts, 2);
    assert.strictEqual(confirmations, 1);
    assert.strictEqual(state.writes.length, 0);
    assert.strictEqual(state.commits.length, 0);
    assert(state.errors.some(message => message === 'Could not publish positions: manual'));
    assert(!state.notices.some(message => message.startsWith('Published positions:')));
  }

  const retargetScenarios = ['probe', 'collect', 'post-collect-probe', 'physical-ancestor']
    .flatMap(phase => [{ phase, failRetarget: false }, { phase, failRetarget: true }]);
  for (const format of ['json', 'python']) {
    for (const { phase, failRetarget } of retargetScenarios) {
      reset();
      const joint = controller();
      const initialOutput = path.join(project, 'position-reviewed');
      const outputAlias = path.join(project, 'position-output-alias');
      fs.mkdirSync(initialOutput, { recursive: true });
      fs.mkdirSync(defaultSplit, { recursive: true });
      let linked = false;
      try { fs.symlinkSync(initialOutput, outputAlias, 'junction'); linked = true; }
      catch (error) { if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error; }
      if (linked) {
        const template = await prepare();
        joint.prepareTemplatePublish = async () => template;
        joint.preparePositionPublish = async () => ({ root: project, format,
          options: { rect: false, point: true, jsonTarget: 'position-output-alias/positions.json', pythonTargetDir: 'position-output-alias' } });
        let changed = false, ancestorRenamed = false, retargetError;
        const retarget = () => {
          if (changed) return;
          changed = true;
          try {
            if (phase === 'physical-ancestor') {
              fs.renameSync(initialOutput, initialOutput + '-old');
              ancestorRenamed = true;
              if (failRetarget) fs.writeFileSync(initialOutput, 'occupy the replacement entry');
              fs.symlinkSync(defaultSplit, initialOutput, 'junction');
            } else {
              fs.unlinkSync(outputAlias);
              if (failRetarget) fs.writeFileSync(outputAlias, 'occupy the replacement entry');
              fs.symlinkSync(defaultSplit, outputAlias, 'junction');
            }
          } catch (error) {
            retargetError = error;
            throw error;
          }
        };
        if (phase === 'probe') state.probeHook = retarget;
        else if (phase === 'post-collect-probe') {
          let collected = false;
          state.positionCollect = () => { collected = true; };
          state.probeHook = () => { if (collected) retarget(); };
        }
        else state.positionCollect = retarget;
        state.positionPublish = (...args) => realPositionStore.publishPositionsByFormat(...args);
        const attempt = withFixtureCleanup(async () => {
          await methods.handlePublish.call(joint);
          // The controller reports probe failures through its UI; retain the fixture's original error.
          if (retargetError !== undefined) throw retargetError;
          assert(changed);
          assert.strictEqual(state.writes.length, 0, `${format}/${phase}: templates stop after an output is retargeted`);
          assert.deepStrictEqual(fs.readdirSync(defaultSplit), [], `${format}/${phase}: no Position file enters the Split source`);
          assert(state.warnings.some(warning => /Split template folder|publishing options changed/.test(warning.message)));
        }, () => unlinkIfPresent(outputAlias), () => {
          if (ancestorRenamed) {
            unlinkIfPresent(initialOutput);
            fs.renameSync(initialOutput + '-old', initialOutput);
          }
        });
        if (failRetarget) {
          await assert.rejects(attempt, error => {
            assert.strictEqual(error, retargetError, `${format}/${phase}: preserve the exact junction creation error`);
            assert.strictEqual(error.code, 'EEXIST');
            return true;
          });
          if (phase === 'probe' || phase === 'post-collect-probe') {
            assert(state.errors.some(message => message.includes(retargetError.message)), 'the controller reports the probe error before the fixture rethrows it');
          }
          assert.strictEqual(fs.existsSync(outputAlias), false, 'failed retargeting still removes its replacement entry');
          assert(fs.statSync(initialOutput).isDirectory(), 'cleanup restores the original directory after a successful rename');
          assert.strictEqual(fs.existsSync(initialOutput + '-old'), false);
          assert.strictEqual(state.writes.length, 0);
          assert.deepStrictEqual(fs.readdirSync(defaultSplit), []);
        } else await attempt;
      }
      clearDirectory(initialOutput);
      clearDirectory(defaultSplit);
    }
  }

  for (const format of ['json', 'python']) {
    reset();
    const joint = controller();
    const first = path.join(project, 'position-confirm-first'), second = path.join(project, 'position-confirm-second');
    const alias = path.join(project, 'position-confirm-alias');
    const names = format === 'json' ? ['positions.json'] : ['ScreenRatio.py', 'PositionMap.py'];
    for (const directory of [first, second]) {
      fs.mkdirSync(directory);
      for (const name of names) fs.writeFileSync(path.join(directory, name), `manual ${directory}/${name}`);
    }
    let linked = false;
    try { fs.symlinkSync(first, alias, 'junction'); linked = true; }
    catch (error) { if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error; }
    if (linked) {
      joint.preparePositionPublish = async () => ({ root: project, format,
        options: { rect: false, point: true, jsonTarget: 'position-confirm-alias/positions.json', pythonTargetDir: 'position-confirm-alias' } });
      state.positionPublish = (...args) => realPositionStore.publishPositionsByFormat(...args);
      let confirmed = false;
      state.warningHook = (_message, options, action) => {
        if (!options?.modal) return undefined;
        assert.strictEqual(action, 'Overwrite');
        confirmed = true;
        fs.unlinkSync(alias); fs.symlinkSync(second, alias, 'junction');
        return action;
      };
      await withFixtureCleanup(async () => {
        await methods.handlePublish.call(joint);
        assert(confirmed);
        assert.strictEqual(state.writes.length, 0, 'an overwrite confirmation cannot approve another physical Position destination');
        for (const directory of [first, second]) for (const name of names) {
          assert.strictEqual(fs.readFileSync(path.join(directory, name), 'utf8'), `manual ${directory}/${name}`);
        }
        assert(state.warnings.some(warning => /publishing options changed|active Split template folder/.test(warning.message)));
      }, () => unlinkIfPresent(alias));
    }
    clearDirectory(first); clearDirectory(second);
  }

  for (const source of ['main', 'custom']) {
    reset({ targets: ['ok_tasks/assets'], enumPath: 'combined-guard/Labels.py',
      windowConfig: { templateFolder: 'main-source-link', templateFolderDeclared: true } });
    const joint = controller();
    const originalSource = path.join(project, `source-before-${source}`);
    const sourceAlias = source === 'main' ? path.join(project, 'main-source-link') : customSplit;
    const positionDirectory = path.join(project, `source-position-${source}`);
    fs.mkdirSync(originalSource);
    fs.mkdirSync(positionDirectory);
    fs.mkdirSync(path.dirname(sourceAlias), { recursive: true });
    let linked = false;
    try { fs.symlinkSync(originalSource, sourceAlias, 'junction'); linked = true; }
    catch (error) { if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error; }
    if (linked) {
      joint.preparePositionPublish = async () => ({ root: project, format: 'json',
        options: { rect: false, point: true, jsonTarget: `${path.basename(positionDirectory)}/positions.json`, pythonTargetDir: 'unused' } });
      state.positionPublish = (...args) => realPositionStore.publishPositionsByFormat(...args);
      let collected = false;
      state.positionCollect = () => {
        collected = true;
        fs.unlinkSync(sourceAlias); fs.symlinkSync(positionDirectory, sourceAlias, 'junction');
      };
      await withFixtureCleanup(async () => {
        await methods.handlePublish.call(joint);
        assert(collected);
        assert.strictEqual(state.writes.length, 0);
        assert.deepStrictEqual(fs.readdirSync(positionDirectory), [], `${source}: a newly redirected active source cannot receive Position files`);
        assert(state.warnings.some(warning => warning.message.includes('publishing options changed')));
      }, () => unlinkIfPresent(sourceAlias));
    }
    clearDirectory(originalSource); clearDirectory(positionDirectory);
  }

  for (const phase of ['after-position', 'before-template-commit']) {
    reset({ format: 'packed' });
    const joint = controller();
    const positionDirectory = path.join(project, 'position-kept');
    fs.mkdirSync(positionDirectory);
    let probeLink = false;
    const probe = path.join(project, 'position-link-probe');
    try { fs.symlinkSync(positionDirectory, probe, 'junction'); fs.unlinkSync(probe); probeLink = true; }
    catch (error) { if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error; }
    if (probeLink) {
      let linked = false;
      const retarget = () => { fs.symlinkSync(positionDirectory, packedImages, 'junction'); linked = true; };
      joint.preparePositionPublish = async () => ({ root: project, format: 'json',
        options: { rect: false, point: true, jsonTarget: 'position-kept/positions.json', pythonTargetDir: 'position-kept' } });
      state.positionPublish = (...args) => {
        const result = realPositionStore.publishPositionsByFormat(...args);
        assert.strictEqual(result.ok, true);
        if (phase === 'after-position') retarget();
        return result;
      };
      if (phase === 'before-template-commit') state.save = retarget;
      try {
        await methods.handlePublish.call(joint);
        assert(linked);
        assert.strictEqual(state.commits.length, 0, 'the final Template step must preserve the Position files already written by this group');
        assert(fs.readFileSync(path.join(positionDirectory, 'positions.json'), 'utf8').includes('screen.button'));
        assert(state.warnings.some(warning => warning.message.includes('conflicts with the template output')));
        assert(state.warnings.some(warning => warning.message.includes('Positions were published, but template publishing did not complete')));
      } finally { if (linked) fs.unlinkSync(packedImages); }
    }
    clearDirectory(positionDirectory);
  }

  reset();
  const heldPlan = await prepare();
  const invalidPositionAlias = path.join(project, 'invalid-position-alias');
  const outsidePositions = fs.mkdtempSync(path.join(os.tmpdir(), 'split-position-outside-'));
  let invalidPositionLinked = false;
  try {
    try { fs.symlinkSync(outsidePositions, invalidPositionAlias, 'junction'); invalidPositionLinked = true; }
    catch (error) { if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error; }
    if (invalidPositionLinked) {
      const joint = controller();
      joint.prepareTemplatePublish = async () => heldPlan;
      joint.preparePositionPublish = async () => ({ root: project, format: 'json', options: { rect: false, point: true, jsonTarget: 'invalid-position-alias/positions.json', pythonTargetDir: 'src/scene' } });
      const probesBeforeInvalid = state.probes.length;
      state.probeHook = () => {
        fs.unlinkSync(invalidPositionAlias);
        fs.mkdirSync(defaultSplit, { recursive: true });
        fs.symlinkSync(defaultSplit, invalidPositionAlias, 'junction');
      };
      state.positionPublish = () => { throw new Error('invalid concrete output must stop before its alias can be retargeted during a probe'); };
      await methods.handlePublish.call(joint);
      assert.strictEqual(state.probes.length, probesBeforeInvalid, 'an invalid destination is rejected before any asynchronous configuration check');
      assert.strictEqual(state.writes.length, 0);
      assert(state.errors.some(message => message.includes('Could not publish positions: target')));
      state.probeHook = undefined;
    }
  } finally {
    if (invalidPositionLinked) fs.unlinkSync(invalidPositionAlias);
    clearDirectory(outsidePositions);
  }
  let releaseHeld;
  state.save = () => new Promise(resolve => { releaseHeld = resolve; });
  const heldExport = execute(heldPlan);
  await new Promise(resolve => setImmediate(resolve));
  try {
    const joint = controller();
    joint.prepareTemplatePublish = async () => heldPlan;
    joint.preparePositionPublish = async () => ({ root: project, format: 'json', options: { rect: false, point: true, jsonTarget: 'src/scene/positions.json', pythonTargetDir: 'src/scene' } });
    state.positionPublish = () => { throw new Error('busy Template must stop before the first Position write'); };
    await methods.handlePublish.call(joint);
    assert.strictEqual(state.writes.length, 1);
    assert(state.warnings.some(warning => warning.message.includes('already being published')));
  } finally { releaseHeld(); await heldExport; }

  reset();
  const reservedPlan = await prepare();
  const jointReserved = controller();
  jointReserved.prepareTemplatePublish = async () => reservedPlan;
  jointReserved.preparePositionPublish = async () => ({ root: project, format: 'json', options: { rect: false, point: true, jsonTarget: 'src/scene/positions.json', pythonTargetDir: 'src/scene' } });
  let confirmPositions, positionWritten = 0;
  state.positionPublish = (_root, _directory, _format, options) => {
    if (!options.overwriteManual && !options.confirmedManualFiles?.includes(path.join(project, 'src/scene/positions.json')))
      return { ok: false, errors: ['manual'], files: [], protectedFiles: [path.join(project, 'src/scene/positions.json')] };
    positionWritten++;
    return { ok: true, errors: [], files: [path.join(project, 'src/scene/positions.json')] };
  };
  state.warningHook = (_message, options, action) => options?.modal
    ? new Promise(resolve => { confirmPositions = () => resolve(action); }) : undefined;
  const jointInProgress = methods.handlePublish.call(jointReserved);
  await new Promise(resolve => setImmediate(resolve));
  assert.strictEqual(typeof confirmPositions, 'function');
  assert.strictEqual(await execute(reservedPlan), false, 'the combined reservation remains held during Position confirmation');
  assert.strictEqual(positionWritten, 0);
  confirmPositions();
  await jointInProgress;
  assert.strictEqual(positionWritten, 1);
  assert.strictEqual(state.writes.length, 1, 'the reserved Template step can use its own group and finish');
  assert.strictEqual(await execute(reservedPlan), true, 'finishing the combined group releases its reservation');

  fs.mkdirSync(sharedFolder);
  const sharedEnum = path.join(sharedFolder, 'Labels.py');
  fs.writeFileSync(sharedEnum, 'old enum');
  const aliasFolder = path.join(project, 'enum-alias');
  let aliasedEnum;
  try { fs.symlinkSync(sharedFolder, aliasFolder, 'junction'); aliasedEnum = path.join(aliasFolder, 'Labels.py'); }
  catch { aliasedEnum = path.join(sharedFolder, '..', 'shared', 'Labels.py'); }
  for (const format of ['split', 'packed']) {
    reset();
    const plan = withEnum({ ...await prepare(), format }, sharedEnum);
    let finishSave;
    state.save = target => target === plan.targetFolder ? new Promise(resolve => { finishSave = resolve; }) : Promise.resolve();
    const first = execute(plan);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(typeof finishSave, 'function');
    try {
      const duplicatePlan = { ...plan, targetFolder: plan.targetFolder + path.sep + '.' };
      assert.strictEqual(await methods.executeTemplatePublish.call(controller(), duplicatePlan), false);
      assert.strictEqual(state.writes.length, 1, 'the normalized target lock is shared by controllers');
      assert(state.warnings[0].message.includes('already being published'));
      const otherPlan = withEnum({ ...plan, targetFolder: path.join(project, 'ok_tasks/assets'), targetLabel: 'ok_tasks/assets',
        format: format === 'split' ? 'packed' : 'split' }, aliasedEnum);
      assert.strictEqual(await methods.executeTemplatePublish.call(controller(), otherPlan), false, 'different destinations and formats still conflict on the physical enum path');
      assert.strictEqual(state.writes.length, 1);
      assert(state.warnings.at(-1).message.toLowerCase().includes(fs.realpathSync(sharedEnum).toLowerCase()));
      assert.strictEqual(await methods.executeTemplatePublish.call(controller(), withEnum(otherPlan,
        path.join(project, 'separate/Labels.py'))), true,
        'a rejected group keeps no partial locks; a different target and enum can publish concurrently');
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
  }

  for (const parentFirst of [true, false]) {
    reset();
    const base = await prepare();
    const packed = withEnum({ ...base, format: 'packed' }, path.join(project, 'packed/Labels.py'));
    const split = withEnum({ ...base, format: 'split', targetFolder: path.join(project, 'ok_tasks/assets'), targetLabel: 'ok_tasks/assets' },
      path.join(project, 'assets/images/NestedLabels.py'));
    const owner = parentFirst ? packed : split;
    const contender = parentFirst ? split : packed;
    let failSave;
    state.save = target => target === owner.targetFolder ? new Promise((_, reject) => { failSave = reject; }) : Promise.resolve();
    const first = execute(owner);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(typeof failSave, 'function');
    try {
      assert.strictEqual(await methods.executeTemplatePublish.call(controller(), contender), false,
        'an output directory and another export\'s nested enum conflict in either acquisition order');
      assert.strictEqual(state.writes.length, 1, 'the overlapping publication must fail before saving');
      const independent = parentFirst
        ? withEnum(split, path.join(project, 'independent/Labels.py'))
        : { ...packed, targetFolder: path.join(project, 'assets2'), targetLabel: 'assets2' };
      assert.strictEqual(await methods.executeTemplatePublish.call(controller(), independent), true,
        'a rejected resource group leaves no partial target or enum lock');
      assert.strictEqual(await methods.executeTemplatePublish.call(controller(), withEnum({
        ...split, format: 'packed', targetFolder: path.join(project, 'assets2'), targetLabel: 'assets2',
      }, path.join(project, 'assets2/Labels.py'))), true, 'similar path prefixes are not ancestors and remain independent');
    } finally {
      failSave(new Error('injected ancestor export failure'));
      assert.strictEqual(await first, false);
    }
    state.save = undefined;
    assert.strictEqual(await execute(contender), true, 'owner failure releases overlapping target and enum resources');
    assert.strictEqual(await execute(owner), true, 'the failed owner can publish again');
  }

  // A configuration changed while an earlier picker/enum dialog was open must
  // be checked again immediately before publication, including Packed warnings.
  reset();
  const disabledSplit = await prepare();
  state.windowConfig = { templateFolder: null, templateFolderDeclared: true };
  state.format = 'packed';
  state.targets = ['assets'];
  assert.strictEqual(await execute(disabledSplit), true);
  assert.strictEqual(state.formatChoices.length, 2, 'a resumed plan offers a format choice again');
  assert.strictEqual(state.writes.length, 1);
  assert.strictEqual(state.writes[0][6], 'packed', 'a disabled Split source can be replaced by a newly selected Packed plan');
  assert.strictEqual(state.writes[0][0], path.join(project, 'assets'));
  reset();
  const staleMain = await prepare();
  state.windowConfig = { templateFolder: 'runtime/changed', templateFolderDeclared: true };
  state.targets = ['ok_tasks/assets'];
  assert.strictEqual(await execute(staleMain), true);
  assert.strictEqual(state.writes.length, 1);
  assert.strictEqual(state.writes[0][0], path.join(project, 'ok_tasks/assets'), 'reselection never writes the stale main target');
  assert(state.warnings.some(warning => warning.message.includes(path.join(project, 'runtime', 'changed'))));

  reset({ format: 'packed' });
  const stalePacked = await prepare();
  crop(configured);
  state.windowConfig = config;
  assert.strictEqual(await execute(stalePacked), false, 'a newly active Split source requires current Packed confirmation');
  assert.strictEqual(state.writes.length, 0);
  assert(state.warnings.at(-1).message.includes(configured));
  state.continuePacked = true;
  assert.strictEqual(await execute(stalePacked), true);
  assert.strictEqual(state.writes.length, 1);
  clearDirectory(configured);

  const otherProject = path.join(project, 'other-project');
  fs.mkdirSync(otherProject, { recursive: true });
  for (const phase of ['before-probe', 'during-probe', 'before-save', 'during-save']) {
    reset();
    host.data.root = project;
    const oldPlan = await prepare();
    state.targets = ['assets'];
    if (phase === 'before-probe') host.data.root = otherProject;
    if (phase === 'during-probe') state.probeHook = current => {
      if (current === project) host.data.root = otherProject;
    };
    if (phase === 'before-save') state.beforeProgress = () => { host.data.root = otherProject; };
    if (phase === 'during-save') state.save = async (...args) => {
      const cancellation = args[4];
      assert.strictEqual(cancellation.isCancellationRequested, false);
      host.data.root = otherProject;
      assert.strictEqual(cancellation.isCancellationRequested, true, 'a switched project cancels a staged publication before its commit');
      throw new vscode.CancellationError();
    };
    try {
      const saved = await execute(oldPlan);
      if (phase === 'before-probe' || phase === 'during-probe') {
        assert.strictEqual(saved, true);
        assert.strictEqual(state.writes.length, 1);
        assert.strictEqual(state.writes[0][0], path.join(otherProject, 'assets'), 'a different project needs a newly configured target');
      } else {
        assert.strictEqual(saved, false);
        assert.strictEqual(state.writes.length, phase === 'before-save' ? 0 : 1);
        assert.strictEqual(state.notices.at(-1), 'Save to assets cancelled.');
      }
    } finally { host.data.root = project; }
  }

  // Parent directories can differ while their Split subdirectories alias one another.
  fs.mkdirSync(customSplit, { recursive: true });
  let linked = false;
  try { fs.symlinkSync(customSplit, defaultSplit, 'junction'); linked = true; }
  catch (error) { if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error; }
  if (linked) {
    reset({ windowConfig: { templateFolder: path.relative(project, customSplit), templateFolderDeclared: true } });
    const physicalMain = await prepare();
    assert.strictEqual(physicalMain.targetLabel, 'assets', 'the configured source may be the physical target of assets/templates');
    assert.strictEqual(await execute(physicalMain), true, 'the final check also accepts the same physical Split directory');
    assert.strictEqual(state.warnings.length, 0);
    reset();
    const aliasedMain = { ...await prepare(), generateEnum: false, absEnumPath: undefined };
    let finish;
    state.save = () => new Promise(resolve => { finish = resolve; });
    const first = execute(aliasedMain);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(typeof finish, 'function');
    try {
      assert.strictEqual(await execute({ ...aliasedMain, targetFolder: path.join(project, 'ok_tasks/assets'), targetLabel: 'ok_tasks/assets' }), false);
      assert.strictEqual(state.writes.length, 1, 'physical Split directory aliases conflict even without an enum');
    } finally { finish(); await first; }
    state.save = undefined;
    crop(customSplit);
    reset({ format: 'packed', continuePacked: true });
    const confirmedAlias = await prepare();
    const replacementSource = path.join(project, 'replacement-split');
    crop(replacementSource);
    fs.unlinkSync(defaultSplit);
    fs.symlinkSync(replacementSource, defaultSplit, 'junction');
    state.continuePacked = false;
    assert.strictEqual(await execute(confirmedAlias), false, 'redirecting an accepted logical folder requires confirmation for the new physical source');
    assert.strictEqual(state.writes.length, 0);
    assert.strictEqual(state.warnings.length, 2);
    fs.unlinkSync(defaultSplit);
  }

  // A fresh preview after Position collection adds another interactive boundary.
  // Its approval must not reuse protected runtime folders probed before that modal.
  for (const restoreInitialName of [false, true]) {
    reset({ enumPath: '', resources: ['template', 'point'] });
    const joint = controller();
    joint.data.data = { annotations: [{ category_id: 1 }], categories: [{ id: 1, name: 'button' }] };
    joint.confirmPublishPreview = methods.confirmPublishPreview;
    joint.prepareTemplatePublish = async () => ({ projectRoot: project, folderUri,
      targetFolder: path.join(project, 'ok_tasks/assets'), targetLabel: 'ok_tasks/assets',
      format: 'split', generateEnum: false });
    const source = `preview-position-source-${restoreInitialName}`;
    const output = path.join(project, source, 'positions.json');
    joint.preparePositionPublish = async () => ({ root: project, format: 'json',
      options: { rect: false, point: true, jsonTarget: `${source}/positions.json`, pythonTargetDir: 'unused' } });
    let previews = 0;
    vscode.window.createQuickPick = () => {
      let accept, hide;
      return {
        onDidAccept(callback) { accept = callback; }, onDidHide(callback) { hide = callback; },
        show() {
          previews++;
          if (previews === 2) {
            state.windowConfig = { templateFolder: source, templateFolderDeclared: true, templateFolderResolved: true };
            if (restoreInitialName) joint.data.data.categories[0].name = 'button';
          }
          queueMicrotask(() => { this.selectedItems = [this.items[0]]; accept(); });
        },
        hide() { hide(); }, dispose() {},
      };
    };
    state.probeHook = () => {
      if (state.probes.length === 2) joint.data.data.categories[0].name = 'renamed_button';
    };
    state.positionPublish = (...args) => realPositionStore.publishPositionsByFormat(...args);
    await methods.handlePublish.call(joint);
    assert.strictEqual(previews, restoreInitialName ? 3 : 2);
    assert(state.probes.length >= 3, 'an accepted modal requires fresh runtime-source validation');
    assert(state.warnings.some(warning => warning.message.includes('publishing options changed')),
      'the newly configured runtime source must reject the previously approved combined plan');
    assert.strictEqual(state.errors.length, 0, 'this is a rejected plan, not an incidental test dependency failure');
    assert.strictEqual(fs.existsSync(output), false, 'Position must not write into the Split source enabled during preview');
    assert.strictEqual(state.commits.length, 0, 'a rejected combined plan does not publish templates either');
  }

  reset({ cancelFormat: true });
  assert.strictEqual(await prepare(), undefined);
  assert.strictEqual(state.picks, 1);
  assert.strictEqual(state.probes.length, 0);
  assert.strictEqual(state.writes.length, 0, 'cancelling format selection writes no output');
  console.log('Split publishing flow passed: configuration diagnostics, strict source validation, Packed precedence, shared target and enum locks, cancellation and enum fallback');
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => clearDirectory(project));
