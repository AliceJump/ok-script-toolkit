const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const position = require('../out/positionResourcePure');
const publishStore = require('../out/positionPublishStore');

const images = [{ file: 'screen.png', width: 1920, height: 1080 }];
const published = position.publishPositions([
  {
    path: 'screen.main_viewport',
    image: 'screen.png',
    kind: 'rect',
    rect: { x: 192, y: 108, w: 1536, h: 864 },
  },
  {
    path: 'panels.esc.mail',
    image: 'screen.png',
    kind: 'point',
    point: { x: 1672, y: 943 },
  },
], images);

assert.deepStrictEqual(published.errors, []);
assert.deepStrictEqual(published.file.positions, [
  { path: 'panels.esc.mail', coordinates: [0.870833, 0.873148] },
  { path: 'screen.main_viewport', coordinates: [0.1, 0.1, 0.9, 0.9] },
]);

const json = position.serializePositionJson(published.file);
assert(json.includes('"version": 2'));
assert(json.includes('"panels.esc.mail"'));

const map = position.serializePositionMapPython(published.file);
assert(map.includes('class ScreenPosition:'));
assert(map.includes('main_viewport = ScreenRatio(0.1, 0.1, 0.9, 0.9)'));
assert(map.includes('class Position_6_panels__3_esc:'));
assert(map.includes('mail = ScreenRatio(0.870833, 0.873148)'));
assert(map.includes('self.panels = Position_6_panels(parent)'));

const ratio = position.serializeScreenRatioPython();
assert(ratio.includes('if len(coordinates) not in (2, 4):'));
assert(ratio.includes('Only a rect ScreenRatio can be converted to a Box'));

assert.strictEqual(position.positionPathError('screen.main_viewport'), undefined);
assert.strictEqual(position.positionPathError('screen'), 'shallow');
assert.strictEqual(position.positionPathError('screen.bad-name'), 'segment');
assert.strictEqual(position.positionPathError('screen.class'), 'segment');
assert.strictEqual(position.positionPathError('screen._parent'), 'segment');
assert.strictEqual(position.positionPathError('screen.__class__'), 'segment');
assert.strictEqual(position.positionPathError('screen.__slots__'), 'segment');

const collision = position.publishPositions([
  { path: 'screen.same', image: 'screen.png', kind: 'rect', rect: { x: 1, y: 2, w: 3, h: 4 } },
  { path: 'screen.same', image: 'screen.png', kind: 'point', point: { x: 10, y: 20 } },
], images);
assert(collision.errors.includes('duplicate:screen.same'));
assert.strictEqual(collision.file.positions.length, 1);

const collisionSafe = position.publishPositions([
  { path: 'a_b.c.first', image: 'screen.png', kind: 'point', point: { x: 100, y: 100 } },
  { path: 'a.b_c.second', image: 'screen.png', kind: 'point', point: { x: 200, y: 200 } },
  { path: 'foo.child.lower', image: 'screen.png', kind: 'point', point: { x: 300, y: 300 } },
  { path: 'Foo.child.upper', image: 'screen.png', kind: 'point', point: { x: 400, y: 400 } },
], images);
assert.deepStrictEqual(collisionSafe.errors, []);
const collisionSafeMap = position.serializePositionMapPython(collisionSafe.file);
assert(collisionSafeMap.includes('class Position_3_a_b:'));
assert(collisionSafeMap.includes('class Position_1_a:'));
assert(collisionSafeMap.includes('class Position_3_foo:'));
assert(collisionSafeMap.includes('class Position_3_Foo:'));
assert(!collisionSafeMap.includes('class ABCPosition:'));

assert.deepStrictEqual(
  publishStore.positionNamespaceConflicts(['screen.same'], ['screen.same']),
  ['duplicate:screen.same'],
);
assert.deepStrictEqual(
  publishStore.positionNamespaceConflicts(['screen.group'], ['screen.group.child']),
  ['prefix:screen.group'],
);
assert.strictEqual(
  publishStore.positionJsonRequiresOverwriteConfirmation(publishStore.DEFAULT_POSITION_JSON, true),
  false,
);
assert.strictEqual(
  publishStore.positionJsonRequiresOverwriteConfirmation('./src\\scene/positions.json', true),
  false,
);
assert.strictEqual(
  publishStore.positionJsonRequiresOverwriteConfirmation('generated/positions.json', false),
  false,
);
assert.strictEqual(
  publishStore.positionJsonRequiresOverwriteConfirmation('generated/positions.json', true),
  true,
);

function pointCoco() {
  return {
    images: [{ id: 1, file_name: 'screen.png', width: 100, height: 100 }],
    categories: [{ id: 1, name: 'screen.anchor', supercategory: 'screen' }],
    annotations: [{
      id: 1,
      image_id: 1,
      category_id: 1,
      bbox: [50, 50, 0, 0],
      area: 0,
      iscrowd: 0,
    }],
  };
}

function rectCoco() {
  return {
    images: [{ id: 1, file_name: 'screen.png', width: 100, height: 100 }],
    categories: [{ id: 1, name: 'screen.box', supercategory: 'screen' }],
    annotations: [{
      id: 1,
      image_id: 1,
      category_id: 1,
      bbox: [10, 20, 30, 40],
      area: 1200,
      iscrowd: 0,
    }],
  };
}

function makePublishFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-position-publish-'));
  const directory = 'templates';
  const templates = path.join(root, directory);
  fs.mkdirSync(templates, { recursive: true });
  fs.writeFileSync(path.join(templates, 'points.json'), JSON.stringify(pointCoco(), null, 2));
  fs.writeFileSync(path.join(templates, 'boxes.json'), JSON.stringify(rectCoco(), null, 2));
  return { root, directory };
}

{
  const { root, directory } = makePublishFixture();
  try {
    const rectOnly = publishStore.collectPositionRuntime(root, directory, { rect: true, point: false });
    assert.deepStrictEqual(rectOnly.errors, []);
    assert.deepStrictEqual(rectOnly.file.positions.map(item => item.path), ['screen.box']);

    const pointOnly = publishStore.collectPositionRuntime(root, directory, { rect: false, point: true });
    assert.deepStrictEqual(pointOnly.errors, []);
    assert.deepStrictEqual(pointOnly.file.positions.map(item => item.path), ['screen.anchor']);

    const both = publishStore.collectPositionRuntime(root, directory, { rect: true, point: true });
    assert.deepStrictEqual(both.errors, []);
    assert.deepStrictEqual(both.file.positions.map(item => item.path), ['screen.anchor', 'screen.box']);

    const none = publishStore.collectPositionRuntime(root, directory, { rect: false, point: false });
    assert.deepStrictEqual(none.errors, ['selection']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

{
  const { root, directory } = makePublishFixture();
  try {
    const points = pointCoco();
    points.categories[0].name = 'screen.box';
    fs.writeFileSync(path.join(root, directory, 'points.json'), JSON.stringify(points, null, 2));
    const rectOnly = publishStore.collectPositionRuntime(root, directory, { rect: true, point: false });
    assert(rectOnly.errors.includes('duplicate:screen.box'), 'partial publish still checks a readable unselected namespace');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

{
  const { root, directory } = makePublishFixture();
  try {
    const relativeTarget = 'generated/existing.json';
    const target = path.join(root, relativeTarget);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '{"important":true}\n');

    const blocked = publishStore.publishPositionJson(
      root,
      directory,
      { rect: true, point: true },
      relativeTarget,
    );
    assert.strictEqual(blocked.ok, false);
    assert.deepStrictEqual(blocked.errors, ['manual']);
    assert.deepStrictEqual(blocked.protectedFiles, [target]);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), '{"important":true}\n');

    const overwritten = publishStore.publishPositionJson(
      root,
      directory,
      { rect: true, point: true },
      relativeTarget,
      true,
    );
    assert.strictEqual(overwritten.ok, true);
    assert(fs.readFileSync(target, 'utf8').includes('"positions"'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

{
  const { root, directory } = makePublishFixture();
  try {
    fs.writeFileSync(path.join(root, directory, 'boxes.json'), '{ invalid json');
    const collected = publishStore.collectPositionRuntime(root, directory, { rect: true, point: true });
    assert.strictEqual(collected.file.positions.length, 0);
    assert(collected.errors.some(error => error.startsWith('boxes:')));

    const pointOnly = publishStore.publishPositionJson(
      root,
      directory,
      { rect: false, point: true },
      publishStore.DEFAULT_POSITION_JSON,
    );
    assert.strictEqual(pointOnly.ok, true);

    fs.rmSync(path.join(root, 'src'), { recursive: true, force: true });
    const result = publishStore.publishPositionJson(
      root,
      directory,
      { rect: true, point: true },
      publishStore.DEFAULT_POSITION_JSON,
    );
    assert.strictEqual(result.ok, false);
    assert(result.errors.some(error => error.startsWith('boxes:')));
    assert.strictEqual(fs.existsSync(path.join(root, 'src', 'scene', 'positions.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

{
  const { root, directory } = makePublishFixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-position-outside-'));
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.symlinkSync(outside, path.join(root, 'src', 'scene'), process.platform === 'win32' ? 'junction' : 'dir');
    const result = publishStore.publishPositionJson(
      root,
      directory,
      { rect: true, point: true },
      publishStore.DEFAULT_POSITION_JSON,
    );
    assert.strictEqual(result.ok, false);
    assert.deepStrictEqual(result.errors, ['target']);
    assert.strictEqual(fs.existsSync(path.join(outside, 'positions.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

{
  const { root, directory } = makePublishFixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-position-leaf-outside-'));
  const scene = path.join(root, publishStore.DEFAULT_POSITION_PY_DIR);
  const ratioFile = path.join(scene, 'ScreenRatio.py');
  const outsideFile = path.join(outside, 'outside.py');
  try {
    fs.mkdirSync(scene, { recursive: true });
    const outsideText = `${publishStore.GENERATED_MARKER}\n# outside\n`;
    fs.writeFileSync(outsideFile, outsideText);
    let linked = true;
    try {
      fs.symlinkSync(outsideFile, ratioFile, 'file');
    } catch {
      linked = false;
    }
    if (linked) {
      const result = publishStore.publishPositionPython(
        root,
        directory,
        { rect: true, point: true },
        publishStore.DEFAULT_POSITION_PY_DIR,
        true,
      );
      assert.strictEqual(result.ok, false);
      assert.deepStrictEqual(result.errors, ['target']);
      assert.strictEqual(fs.readFileSync(outsideFile, 'utf8'), outsideText);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

{
  const { root, directory } = makePublishFixture();
  const scene = path.join(root, 'src', 'scene');
  const ratioFile = path.join(scene, 'ScreenRatio.py');
  const mapFile = path.join(scene, 'PositionMap.py');
  fs.mkdirSync(scene, { recursive: true });
  const oldRatio = `${publishStore.GENERATED_MARKER}\n# old ratio\n`;
  const oldMap = `${publishStore.GENERATED_MARKER}\n# old map\n`;
  fs.writeFileSync(ratioFile, oldRatio);
  fs.writeFileSync(mapFile, oldMap);

  const originalRename = fs.renameSync;
  let failedMapRename = false;
  fs.renameSync = function patchedRename(from, to) {
    if (!failedMapRename && path.basename(String(to)) === 'PositionMap.py') {
      failedMapRename = true;
      const error = new Error('forced PositionMap write failure');
      error.code = 'EIO';
      throw error;
    }
    return originalRename.apply(this, arguments);
  };
  try {
    const result = publishStore.publishPositionPython(
      root,
      directory,
      { rect: true, point: true },
      publishStore.DEFAULT_POSITION_PY_DIR,
    );
    assert.strictEqual(result.ok, false);
    assert.deepStrictEqual(result.errors, ['write']);
    assert.strictEqual(fs.readFileSync(ratioFile, 'utf8'), oldRatio);
    assert.strictEqual(fs.readFileSync(mapFile, 'utf8'), oldMap);
  } finally {
    fs.renameSync = originalRename;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// A final gate may create a file after the initial overwrite check.
for (const [relativeTarget, overwrite, expected] of [
  ['generated/late.json', false, false],
  ['generated/late.json', true, true],
  [publishStore.DEFAULT_POSITION_JSON, false, true],
]) {
  const { root, directory } = makePublishFixture();
  const target = path.join(root, relativeTarget);
  const manual = '{"external":true}\n';
  let gates = 0;
  try {
    const result = publishStore.publishPositionJson(root, directory, { rect: true, point: true }, relativeTarget, overwrite, files => {
      gates++;
      assert.deepStrictEqual(files, [target]);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, manual);
      return true;
    });
    assert.strictEqual(gates, 1);
    assert.strictEqual(result.ok, expected);
    if (expected) {
      assert.deepStrictEqual(result.errors, []);
      assert.strictEqual(JSON.parse(fs.readFileSync(target, 'utf8')).positions.length, 2);
    } else {
      assert.deepStrictEqual(result.errors, ['manual']);
      assert.deepStrictEqual(result.files, []);
      assert.deepStrictEqual(result.protectedFiles, [target]);
      assert.strictEqual(fs.readFileSync(target, 'utf8'), manual);
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

for (const changedName of ['ScreenRatio.py', 'PositionMap.py']) for (const initiallyGenerated of [false, true]) {
  const { root, directory } = makePublishFixture();
  const outputDir = path.join(root, 'generated');
  const changed = path.join(outputDir, changedName);
  const sibling = path.join(outputDir, changedName === 'ScreenRatio.py' ? 'PositionMap.py' : 'ScreenRatio.py');
  const oldGenerated = `${publishStore.GENERATED_MARKER}\n# existing generated content\n`;
  const manual = '# external handwritten content\n';
  let gates = 0;
  try {
    fs.mkdirSync(outputDir);
    fs.writeFileSync(sibling, oldGenerated);
    if (initiallyGenerated) fs.writeFileSync(changed, oldGenerated);
    const result = publishStore.publishPositionPython(root, directory, { rect: true, point: true }, 'generated', false, () => {
      gates++;
      fs.writeFileSync(changed, manual);
      return true;
    });
    assert.strictEqual(gates, 1);
    assert.strictEqual(result.ok, false);
    assert.deepStrictEqual(result.errors, ['manual']);
    assert.deepStrictEqual(result.files, []);
    assert.deepStrictEqual(result.protectedFiles, [changed]);
    assert.strictEqual(fs.readFileSync(changed, 'utf8'), manual);
    assert.strictEqual(fs.readFileSync(sibling, 'utf8'), oldGenerated, 'neither Python output is written before confirmation');
    const confirmed = publishStore.publishPositionPython(root, directory, { rect: true, point: true }, 'generated', true);
    assert.strictEqual(confirmed.ok, true);
    assert(fs.readFileSync(changed, 'utf8').startsWith(publishStore.GENERATED_MARKER));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

for (const confirmedName of ['ScreenRatio.py', 'PositionMap.py']) {
  const { root, directory } = makePublishFixture();
  const outputDir = path.join(root, 'confirmed-python');
  const confirmedFile = path.join(outputDir, confirmedName);
  const sibling = path.join(outputDir, confirmedName === 'ScreenRatio.py' ? 'PositionMap.py' : 'ScreenRatio.py');
  const confirmedText = '# confirmed handwritten file\n', siblingText = '# new unconfirmed sibling\n';
  const options = { rect: true, point: true, jsonTarget: 'unused.json', pythonTargetDir: 'confirmed-python',
    confirmedManualFiles: [confirmedFile] };
  try {
    fs.mkdirSync(outputDir);
    fs.writeFileSync(confirmedFile, confirmedText);
    let gates = 0;
    const blocked = publishStore.publishPositionsByFormat(root, directory, 'python', options, () => {
      gates++;
      fs.writeFileSync(sibling, siblingText);
      return true;
    });
    assert.strictEqual(gates, 1, 'the approved file does not prevent reaching the final gate');
    assert.strictEqual(blocked.ok, false);
    assert.deepStrictEqual(blocked.errors, ['manual']);
    assert.deepStrictEqual(blocked.protectedFiles, [sibling], 'the final scan reports only unconfirmed conflicts');
    assert.strictEqual(fs.readFileSync(confirmedFile, 'utf8'), confirmedText);
    assert.strictEqual(fs.readFileSync(sibling, 'utf8'), siblingText);
    const allowed = publishStore.publishPositionsByFormat(root, directory, 'python', {
      ...options, confirmedManualFiles: [confirmedFile, sibling],
    });
    assert.strictEqual(allowed.ok, true, 'confirmations accumulate across retries');
    assert(fs.readFileSync(confirmedFile, 'utf8').startsWith(publishStore.GENERATED_MARKER));
    assert(fs.readFileSync(sibling, 'utf8').startsWith(publishStore.GENERATED_MARKER));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

{
  const { root, directory } = makePublishFixture();
  try {
    const result = publishStore.publishPositionsByFormat(root, directory, 'python', {
      rect: true, point: true, jsonTarget: 'unused.json', pythonTargetDir: 'explicit-python', overwriteManual: true,
    }, files => {
      for (const file of files) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '# handwritten file created by the final gate\n');
      }
      return true;
    });
    assert.strictEqual(result.ok, true, 'direct explicit boolean approval retains its broad overwrite contract');
    for (const file of result.files) assert(fs.readFileSync(file, 'utf8').startsWith(publishStore.GENERATED_MARKER));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

// The only user-facing Publish entry is in the original-image/annotation panel.
// It must expose all three resource types as a multi-select; Resource Preview is preview-only.
{
  const root = path.join(__dirname, '..');
  const host = fs.readFileSync(path.join(root, 'src', 'templateAssetPanel.ts'), 'utf8');
  const assetHtml = fs.readFileSync(path.join(root, 'media', 'templateAssetPanel', 'index.html'), 'utf8');
  const previewHtml = fs.readFileSync(path.join(root, 'media', 'templatePanel', 'index.html'), 'utf8');
  assert(host.includes('canPickMany: true'));
  assert(host.includes("label: tr('Template')"));
  assert(host.includes("label: tr('Box')"));
  assert(host.includes("label: tr('Point')"));
  assert(host.includes("selected.has('template')"));
  assert(host.includes("rect: selected.has('rect')"));
  assert(host.includes("point: selected.has('point')"));
  assert(host.includes("positionPublishTargetSetting('json', folderUri, root)"));
  const prepareTemplate = host.indexOf('await this.prepareTemplatePublish()');
  const preparePosition = host.indexOf('await this.preparePositionPublish(positionSelection)');
  const executePosition = host.indexOf('await this.executePositionPublish(positionPlan');
  const executeTemplate = host.indexOf('await this.executeTemplatePublish(templatePlan');
  assert(prepareTemplate >= 0 && preparePosition > prepareTemplate, 'unified publish gathers Template then Position plans before execution');
  assert(executePosition > preparePosition && executeTemplate > executePosition, 'unified publish executes only after both plans are gathered');
  assert(assetHtml.includes('id="saveBtn">Publish</button>'));
  assert(!previewHtml.includes('Publish positions'));
  assert(!previewHtml.includes('publishPositionsBtn'));
}

console.log('position resource tests passed');
