'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { renderTemplateFixture } = require('./template-export-fixture');

const originalLoad = Module._load;
class CancellationError extends Error {}
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') return {
    workspace: {
      workspaceFolders: undefined,
      getConfiguration: () => ({ get: (_key, fallback) => fallback, inspect: () => undefined }),
    },
    env: { language: 'en' },
    l10n: { t: (message, values = {}) => message.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? key)) },
    CancellationError,
  };
  return originalLoad.call(this, request, parent, isMain);
};
let TemplateAssetData, decodeRgba, encodePngRgb, format, readTemplateFileRevision, readTemplateFileSnapshot, readSplitTemplateSource, EnumRevisionChangedError, requireEnumRevision, TemplateFileChangedDuringReadError, TemplateFileNotRegularError, PublishedTemplateBackupsChangedError, TemplateExportRolledBackError, prepareTemplateFileWorkspace, commitTemplateFile, rollbackTemplateFile;
try {
  ({ TemplateAssetData } = require('../out/templateAssetData'));
  ({ decodeRgba, encodePngRgb } = require('../out/pngCrop'));
  format = require('../out/splitTemplateFormat');
  ({ readTemplateFileRevision, readTemplateFileSnapshot, EnumRevisionChangedError, requireEnumRevision, TemplateFileChangedDuringReadError, TemplateFileNotRegularError } = require('../out/templateFileRevision'));
  ({ PublishedTemplateBackupsChangedError, TemplateExportRolledBackError, prepareTemplateFileWorkspace, commitTemplateFile, rollbackTemplateFile } = require('../out/templateFileTransaction'));
  ({ readSplitTemplateSource } = require('../out/featureData'));
} finally {
  Module._load = originalLoad;
}

function pixels(width = 30, height = 20, seed = 0) {
  const rgba = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const offset = (y * width + x) * 4;
    rgba[offset] = (x * 7 + seed) % 256;
    rgba[offset + 1] = (y * 9 + seed) % 256;
    rgba[offset + 2] = (x * 5 + y * 11 + seed) % 256;
  }
  return { width, height, rgba };
}

function snapshot(directory, includeRecovery = true) {
  if (!fs.existsSync(directory)) return {};
  const entries = {};
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    if (!includeRecovery && item.isDirectory() && item.name.startsWith('.ok-toolkit-')) continue;
    entries[item.name] = item.isSymbolicLink() ? { link: fs.readlinkSync(path.join(directory, item.name)) }
      : item.isDirectory() ? snapshot(path.join(directory, item.name), includeRecovery)
      : fs.readFileSync(path.join(directory, item.name)).toString('base64');
  }
  return entries;
}

// Transaction-race tests need actual replacements now that identical crops stay
// in place. Grow every crop without changing its filename, including box_ PNGs.
function changeCropSizes(f) {
  for (const annotation of f.data.annotations) {
    annotation.bbox[2] += 2;
    annotation.area = annotation.bbox[2] * annotation.bbox[3];
  }
}

async function fixture(callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-split-export-'));
  const source = path.join(root, 'ok_templates');
  const assets = path.join(root, 'assets');
  const target = path.join(assets, 'templates');
  const sourceJson = path.join(source, 'coco_annotations.json');
  fs.mkdirSync(source);
  const image = pixels();
  fs.writeFileSync(path.join(source, 'screen.png'), encodePngRgb(image.width, image.height, image.rgba));
  const data = {
    // Deliberately stale metadata: the actual decoded dimensions must win.
    images: [{ id: 1, file_name: 'screen.png', width: 300, height: 200 }],
    categories: [{ id: 1, name: '保存 button_1920x1080_10_20', supercategory: '' },
      { id: 2, name: 'box_area', supercategory: '' }, { id: 3, name: 'unused', supercategory: '' }],
    annotations: [{ id: 1, image_id: 1, category_id: 1, bbox: [2.5, 3.5, 3, 5], area: 15, iscrowd: 0 },
      { id: 2, image_id: 1, category_id: 2, bbox: [15, 8, 4, 3], area: 12, iscrowd: 0 }],
  };
  const write = () => fs.writeFileSync(sourceJson, JSON.stringify(data, null, 2));
  const exporter = (renderer = renderTemplateFixture) => {
    write();
    const loaded = new TemplateAssetData(root, undefined, renderer);
    loaded.load();
    assert.deepEqual(loaded.readErrors, []);
    return loaded;
  };
  const publish = (extra = {}) => exporter(extra.renderer).saveToAssets(
    extra.assets || assets, !!extra.enumFile, extra.enumFile, extra.progress, extra.token, undefined,
    extra.format || 'split', extra.expectedEnumRevision, extra.enumClassName, extra.beforeCommit);
  try { await callback({ root, source, assets, target, sourceJson, image, data, write, exporter, publish }); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const tests = [];
const test = (name, run) => tests.push({ name, run });
const isPublishRename = (from, to) => [from, to].some(file => !String(file).split(path.sep).some(part => part.startsWith('.ok-toolkit-')));
const isReadFlag = flags => flags === 'r' || (typeof flags === 'number' && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0);

test('native filenames preserve labels and Python rounding; RGB crops and box_ output are exact', () => fixture(async f => {
  fs.mkdirSync(path.join(f.assets, 'images'), { recursive: true });
  fs.writeFileSync(path.join(f.assets, 'images', '1.png'), 'existing packed image');
  fs.writeFileSync(path.join(f.assets, 'coco_annotations.json'), 'existing packed COCO');
  f.write();
  const sourceBefore = snapshot(f.source);
  const enumFile = path.join(f.assets, 'Labels.py');
  fs.writeFileSync(enumFile, 'from enum import Enum\nclass Labels(str, Enum):\n    old = "old"\n');
  const progress = [];
  await f.publish({ enumFile, progress: (...value) => progress.push(value) });
  assert.deepEqual(fs.readdirSync(f.target).sort(), ['box_area_30x20_15_8.png', '保存 button_1920x1080_10_20_30x20_2_4.png']);
  const crop = decodeRgba(fs.readFileSync(path.join(f.target, '保存 button_1920x1080_10_20_30x20_2_4.png')));
  assert.equal(crop.width, 4);
  assert.equal(crop.height, 4);
  for (let y = 0; y < 4; y++) {
    const offset = ((y + 4) * f.image.width + 2) * 4;
    assert.deepEqual(crop.rgba.subarray(y * 16, y * 16 + 16), f.image.rgba.subarray(offset, offset + 16));
  }
  assert(decodeRgba(fs.readFileSync(path.join(f.target, 'box_area_30x20_15_8.png'))).rgba.every(value => value === 255));
  assert.deepEqual(snapshot(f.source), sourceBefore);
  assert.equal(fs.readFileSync(path.join(f.assets, 'coco_annotations.json'), 'utf8'), 'existing packed COCO');
  assert.equal(fs.readFileSync(path.join(f.assets, 'images', '1.png'), 'utf8'), 'existing packed image');
  const enumeration = fs.readFileSync(enumFile, 'utf8');
  assert(enumeration.includes('"保存 button_1920x1080_10_20"'));
  assert(!enumeration.includes('unused'));
  assert.deepEqual(progress, [[1, 2], [2, 2]]);
}));

test('a valid Adam7 PNG source exports its original RGB pixel and actual dimensions', () => fixture(async f => {
  // One RGB pixel (17, 53, 91), encoded with the Adam7 interlace flag and valid chunk CRCs.
  const source = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAAHncGNIAAAADElEQVR4nGMQNI0GAAD8AKKX/vJMAAAAAElFTkSuQmCC', 'base64');
  assert.equal(source[28], 1);
  fs.writeFileSync(path.join(f.source, 'screen.png'), source);
  f.data.categories[0].name = 'Adam7';
  f.data.annotations = [{ ...f.data.annotations[0], bbox: [0, 0, 1, 1], area: 1 }];
  await f.publish();
  const output = decodeRgba(fs.readFileSync(path.join(f.target, 'Adam7_1x1_0_0.png')));
  assert.equal(output.width, 1);
  assert.equal(output.height, 1);
  assert.deepEqual([...output.rgba], [17, 53, 91, 255]);
  assert.deepEqual(fs.readFileSync(path.join(f.source, 'screen.png')), source);
}));

test('Split rejects rotated EXIF JPEG sources without touching existing output and accepts orientation one or absent', () => fixture(async f => {
  const enumFile = path.join(f.assets, 'Labels.py');
  await f.publish({ enumFile });
  const oldOutput = snapshot(f.assets);
  const jpeg = require('jpeg-js').encode({ width: 3, height: 2, data: Buffer.from([
    255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255,
    255, 255, 0, 255, 0, 255, 255, 255, 255, 0, 255, 255,
  ]) }, 100).data;
  const oriented = orientation => {
    const exif = Buffer.alloc(32);
    exif.write('Exif\0\0', 'ascii'); exif.write('II', 6, 'ascii');
    exif.writeUInt16LE(42, 8); exif.writeUInt32LE(8, 10); exif.writeUInt16LE(1, 14);
    exif.writeUInt16LE(0x112, 16); exif.writeUInt16LE(3, 18); exif.writeUInt32LE(1, 20); exif.writeUInt16LE(orientation, 24);
    return Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1, 0, exif.length + 2]), exif, jpeg.subarray(2)]);
  };
  f.data.images = [{ id: 1, file_name: 'screen.jpg', width: 3, height: 2 }];
  f.data.categories = [{ id: 1, name: 'jpeg', supercategory: '' }];
  f.data.annotations = [{ id: 1, image_id: 1, category_id: 1, bbox: [0, 0, 3, 2], area: 6, iscrowd: 0 }];
  const source = path.join(f.source, 'screen.jpg');
  fs.writeFileSync(source, oriented(6));
  await assert.rejects(f.publish({ enumFile }), /JPEG EXIF orientation 6.*Rotate the image and save it as PNG/);
  assert.deepEqual(snapshot(f.assets), oldOutput, 'the rejected source must preserve both old crops and enum without staging debris');
  for (const bytes of [oriented(1), jpeg]) {
    fs.writeFileSync(source, bytes);
    await f.publish({ enumFile });
    assert.deepEqual(fs.readdirSync(f.target), ['jpeg_3x2_0_0.png']);
    const actual = decodeRgba(fs.readFileSync(path.join(f.target, 'jpeg_3x2_0_0.png')));
    const expected = decodeRgba(bytes);
    assert.deepEqual([actual.width, actual.height], [3, 2]);
    assert.deepEqual(actual.rgba, expected.rgba);
    assert(fs.readFileSync(enumFile, 'utf8').includes('jpeg'));
  }
}));

test('identical duplicate names are deduplicated while conflicting position, dimensions and RGB are rejected', () => fixture(async f => {
  f.data.annotations.push({ ...f.data.annotations[0], id: 3 });
  await f.publish();
  assert.equal(fs.readdirSync(f.target).length, 2);
  const before = snapshot(f.target);
  for (const bbox of [[3, 3.5, 3, 5], [2.5, 3.5, 5, 5]]) {
    f.data.annotations[2].bbox = bbox;
    await assert.rejects(f.publish(), /Multiple different split templates/);
    assert.deepEqual(snapshot(f.target), before);
  }
  f.data.annotations[2].bbox = [...f.data.annotations[0].bbox];
  const other = pixels(30, 20, 17);
  fs.writeFileSync(path.join(f.source, 'other.png'), encodePngRgb(other.width, other.height, other.rgba));
  f.data.images.push({ ...f.data.images[0], id: 2, file_name: 'other.png' });
  f.data.annotations[2].image_id = 2;
  await assert.rejects(f.publish(), /Multiple different split templates/);
  assert.deepEqual(snapshot(f.target), before);
}));

test('Split validation creates no temporary PNGs and duplicate comparisons ignore alpha and box source pixels', () => fixture(async f => {
  const { PNG } = require('pngjs');
  const other = pixels();
  for (let alpha = 3; alpha < other.rgba.length; alpha += 4) other.rgba[alpha] = 37;
  const otherFile = path.join(f.source, 'other.png');
  const writeOther = () => fs.writeFileSync(otherFile, PNG.sync.write({ width: other.width, height: other.height, data: other.rgba }));
  writeOther();
  f.data.images.push({ ...f.data.images[0], id: 2, file_name: 'other.png' });
  f.data.annotations.push({ ...f.data.annotations[0], id: 3, image_id: 2 });
  f.data.annotations.push({ ...f.data.annotations[1], id: 4, image_id: 2 });
  // box_ templates are white regardless of pixels in the matching source rectangle.
  other.rgba.fill(0, (8 * other.width + 15) * 4, (8 * other.width + 19) * 4);
  writeOther();
  let rendered = false;
  await f.publish({ renderer: async request => {
    const stage = path.dirname(request.outputDirectory);
    assert.deepEqual(fs.readdirSync(stage), ['new'], 'validation must not encode or write temporary crops');
    assert.deepEqual(fs.readdirSync(request.outputDirectory), [], 'only the native renderer creates output PNGs');
    rendered = true;
    await renderTemplateFixture(request);
  } });
  assert(rendered);
  assert.equal(fs.readdirSync(f.target).length, 2);
  const before = snapshot(f.target);
  other.rgba[(4 * other.width + 2) * 4] ^= 1;
  writeOther();
  await assert.rejects(f.publish(), /Multiple different split templates/);
  assert.deepEqual(snapshot(f.target), before, 'RGB conflicts still preserve the published output');
}));

test('identical exact-name native crops stay in place without preparing or installing replacements', () => fixture(async f => {
  await f.publish();
  const files = fs.readdirSync(f.target);
  const revisions = new Map(files.map(name => [name, readTemplateFileRevision(path.join(f.target, name))]));
  const sourceBefore = snapshot(f.source);
  let renders = 0;
  let callbacks = 0;
  let publicMoves = 0;
  const originalLink = fs.linkSync;
  const originalRename = fs.renameSync;
  const publicCrop = file => path.dirname(String(file)) === f.target && files.includes(path.basename(String(file)));
  fs.linkSync = function (from, to, ...rest) {
    if (publicCrop(to)) publicMoves++;
    return originalLink.call(this, from, to, ...rest);
  };
  fs.renameSync = function (from, to, ...rest) {
    if (publicCrop(from) || publicCrop(to)) publicMoves++;
    return originalRename.call(this, from, to, ...rest);
  };
  try {
    await f.publish({
      renderer: async request => { renders++; await renderTemplateFixture(request); },
      beforeCommit: async () => {
        callbacks++;
        assert(!fs.readdirSync(f.target).some(name => name.startsWith('.ok-toolkit-publish-')),
          'unchanged PNGs need no prepared install copies or restoration probes');
      },
    });
  } finally { fs.linkSync = originalLink; fs.renameSync = originalRename; }
  assert.equal(renders, 1, 'the native exporter still determines this export, including its exact bytes');
  assert.equal(callbacks, 1, 'unchanged output still passes the final caller validation');
  assert.equal(publicMoves, 0);
  for (const name of files) assert.deepEqual(readTemplateFileRevision(path.join(f.target, name)), revisions.get(name),
    'identical output retains its bytes, inode and modification time');
  assert.deepEqual(snapshot(f.source), sourceBefore);
  assert.deepEqual(fs.readdirSync(f.target).sort(), files.sort(), 'temporary native output is removed');
}));

test('mixed Split output replaces changed crops while retaining identical crops in place', () => fixture(async f => {
  await f.publish();
  const box = path.join(f.target, 'box_area_30x20_15_8.png');
  const crop = path.join(f.target, fs.readdirSync(f.target).find(name => name.startsWith('保存')));
  const boxBefore = readTemplateFileRevision(box);
  const cropBefore = readTemplateFileRevision(crop);
  const changed = pixels(30, 20, 17);
  fs.writeFileSync(path.join(f.source, 'screen.png'), encodePngRgb(changed.width, changed.height, changed.rgba));
  await f.publish();
  assert.deepEqual(readTemplateFileRevision(box), boxBefore, 'box_ native pixels remain identical');
  const cropAfter = readTemplateFileRevision(crop);
  assert.notEqual(cropAfter.sha256, cropBefore.sha256);
  assert.notEqual(cropAfter.identity, cropBefore.identity, 'changed native bytes use the original install transaction');
}));

test('unchanged crops do not suppress stale deletion or an enum-only change', async () => {
  await fixture(async f => {
    await f.publish();
    const crop = path.join(f.target, fs.readdirSync(f.target).find(name => name.startsWith('保存')));
    const before = readTemplateFileRevision(crop);
    f.data.annotations = f.data.annotations.filter(annotation => annotation.category_id !== 2);
    await f.publish();
    assert.deepEqual(fs.readdirSync(f.target), [path.basename(crop)]);
    assert.deepEqual(readTemplateFileRevision(crop), before);
  });
  await fixture(async f => {
    const enumFile = path.join(f.assets, 'Labels.py');
    await f.publish({ enumFile });
    const before = new Map(fs.readdirSync(f.target).map(name => [name, readTemplateFileRevision(path.join(f.target, name))]));
    await f.publish({ enumFile, enumClassName: 'RenamedLabels' });
    assert(fs.readFileSync(enumFile, 'utf8').includes('class RenamedLabels(str, Enum):'));
    for (const [name, revision] of before) assert.deepEqual(readTemplateFileRevision(path.join(f.target, name)), revision);
  });
});

test('unchanged candidates still reject final-callback content edits and identical-byte inode replacement', async () => {
  for (const change of ['content', 'inode']) await fixture(async f => {
    await f.publish();
    const file = path.join(f.target, 'box_area_30x20_15_8.png');
    const fixed = new Date('2025-01-01T00:00:00.000Z');
    fs.utimesSync(file, fixed, fixed);
    const before = fs.statSync(file, { bigint: true });
    const bytes = fs.readFileSync(file);
    const external = Buffer.from(bytes);
    if (change === 'content') external[external.length - 1] ^= 1;
    await assert.rejects(f.publish({ beforeCommit: async () => {
      if (change === 'inode') {
        const replacement = path.join(f.root, 'external-replacement.png');
        fs.writeFileSync(replacement, external);
        fs.renameSync(replacement, file);
      } else fs.writeFileSync(file, external);
      fs.utimesSync(file, fixed, fixed);
      const after = fs.statSync(file, { bigint: true });
      assert.equal(after.size, before.size);
      assert.equal(after.mtimeNs, before.mtimeNs, 'metadata shortcuts cannot detect this edit');
      if (change === 'inode') assert.notEqual(after.ino, before.ino);
      else assert.equal(after.ino, before.ino);
    } }), /Split output changed/);
    assert.deepEqual(fs.readFileSync(file), external, 'the external public version is never overwritten or removed');
  });
});

test('mixed publication rechecks skipped crops and rolls back its own crop or enum changes without touching external edits', async () => {
  for (const install of ['crop', 'enum']) await fixture(async f => {
    const enumFile = install === 'enum' ? path.join(f.assets, 'Labels.py') : undefined;
    await f.publish({ enumFile });
    const skipped = path.join(f.target, 'box_area_30x20_15_8.png');
    const crop = path.join(f.target, fs.readdirSync(f.target).find(name => name.startsWith('保存')));
    const installed = enumFile || crop;
    const originalInstalled = fs.readFileSync(installed);
    const external = fs.readFileSync(skipped);
    external[external.length - 1] ^= 1;
    const fixed = new Date('2025-01-01T00:00:00.000Z');
    fs.utimesSync(skipped, fixed, fixed);
    if (install === 'crop') {
      const changed = pixels(30, 20, 31);
      fs.writeFileSync(path.join(f.source, 'screen.png'), encodePngRgb(changed.width, changed.height, changed.rgba));
    }
    const originalLink = fs.linkSync;
    let edited = false;
    fs.linkSync = function (from, to, ...rest) {
      const result = originalLink.call(this, from, to, ...rest);
      if (!edited && to === installed) {
        edited = true;
        fs.writeFileSync(skipped, external);
        fs.utimesSync(skipped, fixed, fixed);
      }
      return result;
    };
    try {
      await assert.rejects(f.publish({ enumFile, enumClassName: 'RenamedLabels' }), error =>
        error instanceof TemplateExportRolledBackError && /Split output changed/.test(error.cause?.message));
    } finally { fs.linkSync = originalLink; }
    assert(edited, 'the skipped crop changes only after a real installation starts');
    assert.deepEqual(fs.readFileSync(skipped), external, 'the independently edited crop stays in its public location');
    assert.deepEqual(fs.readFileSync(installed), originalInstalled, 'our actual crop/enum install is rolled back');
  });
});

test('an all-unchanged export still verifies the actual source bytes after the final callback', () => fixture(async f => {
  await f.publish();
  const before = snapshot(f.target);
  const changed = pixels(30, 20, 45);
  const bytes = encodePngRgb(changed.width, changed.height, changed.rgba);
  await assert.rejects(f.publish({ beforeCommit: async () => {
    fs.writeFileSync(path.join(f.source, 'screen.png'), bytes);
  } }), /annotation source changed during export/);
  assert.deepEqual(snapshot(f.target), before);
  assert.deepEqual(fs.readFileSync(path.join(f.source, 'screen.png')), bytes);
}));

test('parallel Split validation waits for the active renderer to exit before cleaning up on host failure or cancellation', async () => {
  for (const reason of ['geometry', 'cancel']) await fixture(async f => {
    await f.publish();
    const before = snapshot(f.target);
    if (reason === 'geometry') f.data.annotations[0].bbox[2] = 100;
    const token = { isCancellationRequested: false };
    let release;
    const exit = new Promise(resolve => { release = resolve; });
    let context, staged, exited = false, finished = false;
    const pending = f.publish({ token, renderer: async (request, nativeContext) => {
      context = nativeContext;
      staged = request.outputDirectory;
      if (reason === 'cancel') token.isCancellationRequested = true;
      await exit;
      assert(fs.existsSync(staged), 'the renderer may still write until it exits');
      fs.writeFileSync(path.join(staged, 'last-native-write.txt'), 'private unfinished output');
      exited = true;
      throw new Error('native stopped after host abort');
    } }).then(() => { finished = true; return undefined; }, error => { finished = true; return error; });
    try {
      for (let turn = 0; turn < 100 && !context?.isCancelled(); turn++) await new Promise(resolve => setImmediate(resolve));
      assert(context?.isCancelled(), 'host failure or cancellation signals the active renderer');
      assert.equal(finished, false, 'the export cannot settle while native writes remain possible');
      assert.equal(exited, false);
      assert(fs.existsSync(staged));
      release();
      const error = await pending;
      assert(reason === 'cancel' ? error instanceof CancellationError : /Invalid split template geometry/.test(error?.message),
        'the host error takes priority over the native abort failure');
      assert(exited);
      assert(!fs.existsSync(path.dirname(staged)), 'staging is cleaned only after renderer exit');
      assert.deepEqual(snapshot(f.target), before);
    } finally { release(); await pending; }
  });
});

test('unsafe Split labels are rejected before a parallel native renderer can start', () => fixture(async f => {
  await f.publish();
  const before = snapshot(f.target);
  let renders = 0;
  for (const name of ['../../escaped', '/absolute', 'C:\\escaped', 'bad/name', 'bad\\name', 'CON.foo', 'a\nname', '\uD800']) {
    f.data.categories[0].name = name;
    await assert.rejects(f.publish({ renderer: async () => { renders++; throw new Error('unsafe native invocation'); } }), /Invalid split template filename/);
  }
  assert.equal(renders, 0, 'private staging is not a sandbox for an unvalidated label path');
  assert.deepEqual(snapshot(f.target), before);
}));

test('early native rejections are handled immediately while host validation retains error priority', async () => {
  for (const hostInvalid of [false, true]) await fixture(async f => {
    await f.publish();
    const before = snapshot(f.target);
    if (hostInvalid) f.data.annotations[0].bbox[2] = 100;
    const failure = new Error('native rejected before host geometry finished');
    const unhandled = [];
    const listener = error => unhandled.push(error);
    process.on('unhandledRejection', listener);
    try {
      for (const synchronous of [false, true]) {
        await assert.rejects(f.publish({ renderer: () => {
          if (synchronous) throw failure;
          return Promise.reject(failure);
        } }), error => hostInvalid ? /Invalid split template geometry/.test(error.message) : error === failure);
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.deepEqual(unhandled, []);
      assert.deepEqual(snapshot(f.target), before);
    } finally { process.off('unhandledRejection', listener); }
  });
});

test('completed parallel rendering adds no async gap between final backup verification and cleanup', () => fixture(async f => {
  await f.publish();
  changeCropSizes(f);
  const transactions = require('../out/templateFileTransaction');
  const verify = transactions.verifyTemplateBackups;
  const remove = fs.rmSync;
  let verified = false, microtaskRan = false, cleaned = false, yieldedBeforeCleanup = false;
  transactions.verifyTemplateBackups = (...args) => {
    const result = verify(...args);
    verified = true;
    queueMicrotask(() => { microtaskRan = true; });
    return result;
  };
  fs.rmSync = (file, ...args) => {
    if (verified && path.basename(String(file)).startsWith('.ok-toolkit-')) {
      cleaned = true;
      yieldedBeforeCleanup ||= microtaskRan;
    }
    return remove(file, ...args);
  };
  try { await f.publish(); }
  finally { transactions.verifyTemplateBackups = verify; fs.rmSync = remove; }
  assert(verified && cleaned);
  assert.equal(yieldedBeforeCleanup, false, 'a settled renderer does not add a new backup modification window');
}));

test('warm source dimensions avoid a second host read while duplicate RGB still reads pixels and final source checks remain', async () => {
  for (const duplicate of [false, true]) await fixture(async f => {
    await f.publish();
    if (duplicate) f.data.annotations.push({ ...f.data.annotations[0], id: 4, bbox: [...f.data.annotations[0].bbox] });
    const source = path.join(f.source, 'screen.png');
    let nativeFinished = false, finalCallback = false, validationReads = 0, finalReads = 0;
    const open = fs.openSync;
    fs.openSync = (file, flags, ...args) => {
      if (file === source && isReadFlag(flags)) {
        if (finalCallback) finalReads++;
        else if (nativeFinished) validationReads++;
      }
      return open(file, flags, ...args);
    };
    try {
      await f.publish({ renderer: async request => {
        await renderTemplateFixture(request);
        nativeFinished = true;
      }, beforeCommit: async () => { finalCallback = true; } });
    } finally { fs.openSync = open; }
    assert.equal(validationReads, duplicate ? 1 : 0, 'only duplicate RGB validation rereads a warm source');
    assert(finalReads > 0, 'content is still rechecked after the final async callback');
  });
});

test('source changes between hashing and parallel validation fail without publication, including hidden metadata changes', async () => {
  for (const hideMetadata of [false, true]) await fixture(async f => {
    await f.publish();
    const before = snapshot(f.target);
    const source = path.join(f.source, 'screen.png');
    const image = pixels(30, 20, hideMetadata ? 104 : 103);
    const bytes = encodePngRgb(image.width, image.height, image.rgba);
    const digest = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
    assert.equal(require('../out/templateImageValidation').cachedTemplateImageSize(digest), undefined, 'use a cold source requiring host validation');
    fs.writeFileSync(source, bytes);
    const fixed = new Date('2025-01-01T00:00:00.000Z');
    fs.utimesSync(source, fixed, fixed);
    const version = fs.lstatSync(source, { bigint: true });
    const external = Buffer.from(bytes);
    external[external.length - 1] ^= 1;
    const open = fs.openSync, lstat = fs.lstatSync, fstat = fs.fstatSync;
    const descriptors = new Set();
    let changed = false;
    fs.openSync = (file, ...args) => {
      const descriptor = open(file, ...args);
      if (file === source) descriptors.add(descriptor);
      return descriptor;
    };
    fs.lstatSync = (file, ...args) => hideMetadata && changed && file === source ? version : lstat(file, ...args);
    fs.fstatSync = (descriptor, ...args) => hideMetadata && changed && descriptors.has(descriptor) ? version : fstat(descriptor, ...args);
    try {
      await assert.rejects(f.publish({ renderer: async request => {
        assert.equal(request.sourceHashes['1'], digest);
        fs.writeFileSync(source, external);
        fs.utimesSync(source, fixed, fixed);
        changed = true;
      } }), hideMetadata ? /annotation source changed during export/ : /Could not read template source image/);
    } finally { fs.openSync = open; fs.lstatSync = lstat; fs.fstatSync = fstat; }
    assert(changed);
    assert.deepEqual(fs.readFileSync(source), external);
    assert.deepEqual(snapshot(f.target), before);
  });
});

test('Unicode filename collisions use casefold instead of lowercase', () => fixture(async f => {
  f.data.categories[0].name = 'Straße';
  f.data.categories[1].name = 'STRASSE';
  f.data.annotations[1].bbox = [...f.data.annotations[0].bbox];
  await assert.rejects(f.publish(), /filename collision/);
  assert.deepEqual(snapshot(f.target), {});
  f.data.categories[0].name = 'i';
  f.data.categories[1].name = 'ı';
  await f.publish();
  assert.equal(fs.readdirSync(f.target).length, 2);
}));

test('invalid names, bounds, missing images and decode errors preserve published crops', () => fixture(async f => {
  await f.publish();
  const before = snapshot(f.target);
  const originalName = f.data.categories[0].name;
  for (const name of ['bad/name', 'bad\\name', 'bad:name', 'CON.foo', 'a\nname']) {
    f.data.categories[0].name = name;
    await assert.rejects(f.publish(), /Invalid split template filename/);
    assert.deepEqual(snapshot(f.target), before);
  }
  f.data.categories[0].name = originalName;
  f.data.annotations[0].bbox = [29, 19, 5, 5];
  await assert.rejects(f.publish(), /Invalid split template geometry/);
  assert.deepEqual(snapshot(f.target), before);
  f.data.annotations[0].bbox = [2.5, 3.5, 3, 5];
  fs.unlinkSync(path.join(f.source, 'screen.png'));
  await assert.rejects(f.publish(), /Could not read template source image/);
  assert.deepEqual(snapshot(f.target), before);
  fs.writeFileSync(path.join(f.source, 'screen.png'), 'broken PNG');
  await assert.rejects(f.publish(), /Could not read template source image/);
  assert.deepEqual(snapshot(f.target), before);
}));

test('regeneration removes stale crops and preserves child directories', () => fixture(async f => {
  await f.publish();
  fs.mkdirSync(path.join(f.target, 'notes'));
  fs.writeFileSync(path.join(f.target, 'notes', 'keep.txt'), 'keep');
  f.data.annotations = f.data.annotations.slice(1);
  await f.publish();
  assert.deepEqual(fs.readdirSync(f.target).sort(), ['box_area_30x20_15_8.png', 'notes']);
  assert.equal(fs.readFileSync(path.join(f.target, 'notes', 'keep.txt'), 'utf8'), 'keep');
}));

test('unrelated output files and directory collisions cannot be overwritten', () => fixture(async f => {
  await f.publish();
  fs.writeFileSync(path.join(f.target, 'notes.txt'), 'user notes');
  const before = snapshot(f.target);
  await assert.rejects(f.publish(), /unsupported file: notes.txt/);
  assert.deepEqual(snapshot(f.target), before);
  fs.unlinkSync(path.join(f.target, 'notes.txt'));
  const crop = path.join(f.target, 'box_area_30x20_15_8.png');
  fs.unlinkSync(crop);
  fs.mkdirSync(crop);
  fs.writeFileSync(path.join(crop, 'keep'), 'nested content');
  const directoryBefore = snapshot(f.target);
  await assert.rejects(f.publish(), /unsupported file/);
  assert.deepEqual(snapshot(f.target), directoryBefore);
}));

test('changes during asynchronous staging preserve added files, edited crops and replacement directories', async () => {
  for (const fault of ['unknown-file', 'changed-crop', 'crop-directory', 'new-crop-directory']) {
    await fixture(async f => {
      const enumFile = path.join(f.assets, 'Labels.py');
      await f.publish({ enumFile });
      const expected = snapshot(f.assets);
      const firstCrop = '保存 button_1920x1080_10_20_30x20_2_4.png';
      if (fault === 'new-crop-directory') f.data.categories[0].name = 'new crop';
      let changed = false;
      await assert.rejects(f.publish({ enumFile, progress: done => {
        if (done !== 1) return;
        // Run after the first crop's validation, during the next annotation's event-loop yield.
        setImmediate(() => {
          if (fault === 'unknown-file') {
            fs.writeFileSync(path.join(f.target, '.DS_Store'), 'external metadata');
            expected.templates['.DS_Store'] = Buffer.from('external metadata').toString('base64');
          } else if (fault === 'changed-crop') {
            fs.appendFileSync(path.join(f.target, firstCrop), 'external edit');
            expected.templates[firstCrop] = fs.readFileSync(path.join(f.target, firstCrop)).toString('base64');
          } else {
            const filename = fault === 'crop-directory' ? firstCrop : 'new crop_30x20_2_4.png';
            const directory = path.join(f.target, filename);
            if (fault === 'crop-directory') fs.unlinkSync(directory);
            fs.mkdirSync(directory);
            fs.writeFileSync(path.join(directory, 'keep.txt'), 'user file');
            expected.templates[filename] = { 'keep.txt': Buffer.from('user file').toString('base64') };
          }
          changed = true;
        });
      } }), /unsupported file|not a regular file|Split output changed during export/);
      assert(changed, 'the external change must occur while staging yields');
      assert.deepEqual(snapshot(f.assets), expected, `${fault}: retain external changes, every prior crop and the enum`);
    });
  }
});

test('cancelled export retains the exact crops and enum', () => fixture(async f => {
  const enumFile = path.join(f.assets, 'Labels.py');
  await f.publish({ enumFile });
  const before = snapshot(f.assets);
  f.data.categories[0].name = 'changed';
  const token = { isCancellationRequested: false };
  await assert.rejects(f.publish({ enumFile, token, progress: () => { token.isCancellationRequested = true; } }), CancellationError);
  assert.deepEqual(snapshot(f.assets), before);
}));

test('staging initialization failures remove the temporary directory', () => fixture(async f => {
  await f.publish();
  const before = snapshot(f.assets);
  const mkdir = fs.mkdirSync;
  fs.mkdirSync = (directory, ...args) => {
    if (path.basename(directory) === 'new' && path.basename(path.dirname(directory)).startsWith('.ok-toolkit-split-')) {
      throw new Error('injected staging initialization failure');
    }
    return mkdir(directory, ...args);
  };
  try { await assert.rejects(f.publish(), /injected staging initialization failure/); }
  finally { fs.mkdirSync = mkdir; }
  assert.deepEqual(snapshot(f.assets), before);
}));

test('enum creation removal and edits during staging abort before any output changes', async () => {
  for (const fault of ['created', 'removed', 'edited']) await fixture(async f => {
    const enumFile = path.join(f.assets, 'Labels.py');
    await f.publish({ enumFile });
    if (fault === 'created') fs.unlinkSync(enumFile);
    const expected = snapshot(f.assets);
    const exporter = f.exporter();
    const generate = exporter.generateLabelEnum;
    exporter.generateLabelEnum = function (...args) {
      generate.apply(this, args);
      if (fault === 'removed') {
        fs.unlinkSync(enumFile);
        delete expected['Labels.py'];
      } else {
        fs.writeFileSync(enumFile, `external ${fault} enum`);
        expected['Labels.py'] = Buffer.from(`external ${fault} enum`).toString('base64');
      }
    };
    await assert.rejects(exporter.saveToAssets(f.assets, true, enumFile, undefined, undefined, undefined, 'split'),
      /enum file changed before publishing/);
    assert.deepEqual(snapshot(f.assets), expected, `${fault}: preserve the external enum and every existing crop`);
  });
});

test('new destinations created after commit checks are never replaced and previous moves roll back', async () => {
  for (const fault of ['crop', 'enum']) await fixture(async f => {
    await f.publish();
    const expected = snapshot(f.assets);
    const enumFile = path.join(f.assets, 'Labels.py');
    f.data.categories[0].name = 'replacement';
    const newCrop = 'replacement_30x20_2_4.png';
    const destination = fault === 'crop' ? path.join(f.target, newCrop) : enumFile;
    let collided = false;
    const link = fs.linkSync;
    fs.linkSync = (from, to) => {
      if (to === destination && path.basename(from).startsWith('.ok-template-')) {
        fs.writeFileSync(destination, 'external content');
        collided = true;
      }
      return link(from, to);
    };
    try { await assert.rejects(f.publish({ enumFile }), /Split output changed during export|enum file changed before publishing/); }
    finally { fs.linkSync = link; }
    assert(collided, 'create the competing entry after its final existence check');
    if (fault === 'crop') expected.templates[newCrop] = Buffer.from('external content').toString('base64');
    else expected['Labels.py'] = Buffer.from('external content').toString('base64');
    assert.deepEqual(snapshot(f.assets, false), expected, `${fault}: preserve external entry and roll back every installed crop`);
  });
});

test('rollback retains externally changed installed files and keeps recoverable original backups', async () => {
  for (const fault of ['crop', 'enum']) await fixture(async f => {
    const enumFile = path.join(f.assets, 'Labels.py');
    await f.publish({ enumFile });
    const crop = path.join(f.target, 'box_area_30x20_15_8.png');
    const destination = fault === 'crop' ? crop : enumFile;
    const original = fs.readFileSync(destination);
    changeCropSizes(f);
    const link = fs.linkSync;
    const temporaryFiles = new Set();
    fs.linkSync = (from, to) => {
      if (path.basename(from).startsWith('.ok-template-')) temporaryFiles.add(from);
      if (to === enumFile && path.basename(from).startsWith('.ok-template-')) {
        fs.writeFileSync(destination, 'external content during commit');
        throw new Error('injected final installation failure');
      }
      return link(from, to);
    };
    try { await assert.rejects(f.publish({ enumFile }), /Split export rollback failed; backups remain at/); }
    finally { fs.linkSync = link; }
    assert.equal(fs.readFileSync(destination, 'utf8'), 'external content during commit');
    const stageParent = fault === 'crop' ? f.target : f.assets;
    const stagePrefix = fault === 'crop' ? '.ok-toolkit-split-' : '.ok-toolkit-enum-';
    const stage = fs.readdirSync(stageParent).find(name => name.startsWith(stagePrefix));
    assert(stage, 'failed rollback must retain and report the recoverable original');
    assert.deepEqual(fs.readFileSync(path.join(stageParent, stage, 'old', path.basename(destination))), original);
    assert(temporaryFiles.size > 0, 'record the actual private installation paths');
    for (const temporary of temporaryFiles) assert(!fs.existsSync(temporary), `remove the actual temporary file: ${temporary}`);
  });
});

test('commit failures roll back every crop, stale deletion and enum together', () => fixture(async f => {
  const enumFile = path.join(f.assets, 'Labels.py');
  await f.publish({ enumFile });
  const before = snapshot(f.assets);
  f.data.annotations = f.data.annotations.slice(0, 1);
  f.data.categories[0].name = 'replacement';
  const link = fs.linkSync;
  fs.linkSync = (from, to) => {
    if (to === enumFile && path.basename(from).startsWith('.ok-template-')) throw new Error('injected enum installation failure');
    return link(from, to);
  };
  try { await assert.rejects(f.publish({ enumFile }), /injected enum installation failure/); }
  finally { fs.linkSync = link; }
  assert.deepEqual(snapshot(f.assets, false), before);
}));

test('a version captured by backup is rechecked and external edits are restored without replacement', async () => {
  for (const target of ['crop', 'enum', 'packed-nested-enum']) await fixture(async f => {
    const format = target === 'packed-nested-enum' ? 'packed' : 'split';
    const enumFile = path.join(f.assets, ...(target === 'packed-nested-enum' ? ['images', 'Labels.py'] : ['Labels.py']));
    await f.publish({ enumFile, format });
    const expected = snapshot(f.assets);
    if (format === 'split') changeCropSizes(f);
    const destination = target === 'crop' ? path.join(f.target, 'box_area_30x20_15_8.png') : enumFile;
    const movingPath = target === 'packed-nested-enum' ? path.join(f.assets, 'images') : destination;
    let raced = false;
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (!raced && from === movingPath && (path.basename(path.dirname(to)) === 'old' || path.basename(to) === 'old-images')) {
        fs.writeFileSync(destination, 'external update before backup');
        raced = true;
      }
      return rename(from, to);
    };
    try { await assert.rejects(f.publish({ enumFile, format }), /Split output changed during export|enum file changed before publishing/); }
    finally { fs.renameSync = rename; }
    assert(raced, 'replace the version after its pre-move check and before the actual rename');
    const value = Buffer.from('external update before backup').toString('base64');
    if (target === 'crop') expected.templates[path.basename(destination)] = value;
    else if (target === 'enum') expected['Labels.py'] = value;
    else expected.images['Labels.py'] = value;
    assert.deepEqual(snapshot(f.assets, false), expected, target);
  });
});

test('hard-link capability is checked in every destination before any old output moves', async () => {
  for (const failingTarget of ['crops', 'enum']) await fixture(async f => {
    const enumFile = path.join(f.assets, 'Labels.py');
    await f.publish({ enumFile });
    const before = snapshot(f.assets);
    changeCropSizes(f);
    const directory = failingTarget === 'crops' ? f.target : f.assets;
    let moved = false;
    const link = fs.linkSync;
    const rename = fs.renameSync;
    fs.linkSync = (from, to) => {
      if (path.basename(from) === 'link-source' && path.dirname(path.dirname(from)) === directory) {
        const error = new Error('injected unsupported hard links');
        error.code = 'ENOTSUP';
        throw error;
      }
      return link(from, to);
    };
    fs.renameSync = (...args) => { moved ||= isPublishRename(...args); return rename(...args); };
    try { await assert.rejects(f.publish({ enumFile }), /hard-link creation failed. Existing files were kept/); }
    finally { fs.linkSync = link; fs.renameSync = rename; }
    assert.equal(moved, false, 'probe all volumes before touching any prior output');
    assert.deepEqual(snapshot(f.assets), before);
  });
});

test('in-progress install files remain inside directories ignored by the strict Split loader', () => fixture(async f => {
  await f.publish();
  changeCropSizes(f);
  const link = fs.linkSync;
  let observed = 0;
  fs.linkSync = (from, to) => {
    if (path.basename(from).startsWith('.ok-template-') && path.dirname(to) === f.target) {
      assert.notEqual(path.dirname(from), f.target);
      assert(readSplitTemplateSource(f.target) instanceof Map, 'strict runtime validation accepts the source during installation');
      observed++;
    }
    return link(from, to);
  };
  try { await f.publish(); } finally { fs.linkSync = link; }
  assert.equal(observed, 2);
}));

test('rollback captures the current entry before checking it and never deletes a subsequent external entry', async () => {
  for (const race of ['before-quarantine', 'after-quarantine']) await fixture(async f => {
    const enumFile = path.join(f.assets, 'Labels.py');
    await f.publish({ enumFile });
    const crop = path.join(f.target, 'box_area_30x20_15_8.png');
    const original = fs.readFileSync(crop);
    changeCropSizes(f);
    const rename = fs.renameSync;
    const link = fs.linkSync;
    let raced = false;
    fs.linkSync = (from, to) => {
      if (to === enumFile && path.basename(from).startsWith('.ok-template-')) throw new Error('injected final failure');
      return link(from, to);
    };
    fs.renameSync = (from, to) => {
      if (!raced && from === crop && path.basename(to).startsWith('rollback-')) {
        if (race === 'before-quarantine') fs.writeFileSync(from, 'external rollback content');
        const result = rename(from, to);
        if (race === 'after-quarantine') fs.writeFileSync(from, 'external rollback content');
        raced = true;
        return result;
      }
      return rename(from, to);
    };
    try { await assert.rejects(f.publish({ enumFile }), /Split export rollback failed; backups remain at/); }
    finally { fs.renameSync = rename; fs.linkSync = link; }
    assert(raced, race);
    assert.equal(fs.readFileSync(crop, 'utf8'), 'external rollback content');
    const stage = fs.readdirSync(f.target).find(name => name.startsWith('.ok-toolkit-split-'));
    assert.deepEqual(fs.readFileSync(path.join(f.target, stage, 'old', path.basename(crop))), original);
  });
});

test('both formats honor the approved enum revision including Missing and unchanged metadata with different content', async () => {
  for (const format of ['packed', 'split']) for (const present of [false, true]) await fixture(async f => {
    const enumFile = path.join(f.assets, 'Labels.py');
    await f.publish({ format });
    if (present) {
      fs.writeFileSync(enumFile, 'old enum version\n');
      fs.utimesSync(enumFile, 1111111111, 1111111111);
    }
    const expectedEnumRevision = readTemplateFileRevision(enumFile);
    fs.writeFileSync(enumFile, 'new enum version\n');
    fs.utimesSync(enumFile, 1111111111, 1111111111);
    const before = snapshot(f.assets);
    if (present) {
      const actual = readTemplateFileRevision(enumFile);
      assert.equal(actual.identity, expectedEnumRevision.identity);
      assert.equal(actual.size, expectedEnumRevision.size);
      assert.equal(actual.modified, expectedEnumRevision.modified);
      assert.notEqual(actual.sha256, expectedEnumRevision.sha256);
    }
    await assert.rejects(f.publish({ enumFile, format, expectedEnumRevision }), EnumRevisionChangedError);
    assert.deepEqual(snapshot(f.assets), before);
  });
});

test('both formats generate the frozen approved enum class despite later project settings', async () => {
  for (const format of ['packed', 'split']) await fixture(async f => {
    const enumFile = path.join(f.assets, 'Labels.py');
    fs.writeFileSync(path.join(f.root, 'ok-script-toolkit.json'), JSON.stringify({ labelEnum: { name: 'LaterFeatures' } }));
    await f.publish({ enumFile, format, expectedEnumRevision: { exists: false }, enumClassName: 'ApprovedFeatures' });
    const content = fs.readFileSync(enumFile, 'utf8');
    assert(content.includes('class ApprovedFeatures(str, Enum):'));
    assert(!content.includes('class LaterFeatures('));
  });
});

test('Packed enum edits during staging are preserved for standalone and images-nested destinations', async () => {
  for (const nested of [false, true]) await fixture(async f => {
    const enumFile = path.join(f.assets, ...(nested ? ['images', 'Labels.py'] : ['Labels.py']));
    await f.publish({ enumFile, format: 'packed' });
    const expected = snapshot(f.assets);
    const exporter = f.exporter();
    const generate = exporter.generateLabelEnum;
    exporter.generateLabelEnum = function (...args) {
      generate.apply(this, args);
      fs.writeFileSync(enumFile, 'external enum during Packed staging');
    };
    await assert.rejects(exporter.saveToAssets(f.assets, true, enumFile), EnumRevisionChangedError);
    if (nested) expected.images['Labels.py'] = Buffer.from('external enum during Packed staging').toString('base64');
    else expected['Labels.py'] = Buffer.from('external enum during Packed staging').toString('base64');
    assert.deepEqual(snapshot(f.assets), expected);
  });
});

test('Packed rollback retains a nested enum edited after the new images directory was installed', () => fixture(async f => {
  const enumFile = path.join(f.assets, 'images', 'Labels.py');
  await f.publish({ enumFile, format: 'packed' });
  const original = fs.readFileSync(enumFile);
  const rename = fs.renameSync;
  let raced = false;
  fs.renameSync = (from, to) => {
    if (to === path.join(f.assets, 'coco_annotations.json') && path.basename(from) === 'coco_annotations.json'
      && path.basename(path.dirname(from)).startsWith('.ok-toolkit-export-')) {
      fs.writeFileSync(enumFile, 'external nested enum after installation');
      raced = true;
      throw new Error('injected Packed COCO installation failure');
    }
    return rename(from, to);
  };
  try { await assert.rejects(f.publish({ enumFile, format: 'packed' }), TemplateExportRolledBackError); }
  finally { fs.renameSync = rename; }
  assert(raced);
  const stage = fs.readdirSync(f.assets).find(name => name.startsWith('.ok-toolkit-export-'));
  assert.equal(fs.readFileSync(path.join(f.assets, stage, 'images', 'Labels.py'), 'utf8'), 'external nested enum after installation');
  assert.deepEqual(fs.readFileSync(enumFile), original, 'restore the previous public images before reporting the changed captured enum');
  assert(!fs.existsSync(path.join(f.assets, stage, 'old-images')));
}));

test('both formats keep a deep source snapshot when progress callbacks mutate and reload the shared service', async () => {
  for (const format of ['packed', 'split']) await fixture(async f => {
    const otherRoot = path.join(f.root, 'other-project');
    const otherSource = path.join(otherRoot, 'ok_templates');
    fs.mkdirSync(otherSource, { recursive: true });
    fs.writeFileSync(path.join(otherSource, 'coco_annotations.json'), JSON.stringify({
      images: [], annotations: [], categories: [{ id: 1, name: 'other-project-label', supercategory: '' }],
    }));
    fs.writeFileSync(path.join(otherRoot, 'ok-script-toolkit.json'), JSON.stringify({ labelEnum: { name: 'OtherFeatures' } }));
    const exporter = f.exporter();
    const enumFile = path.join(f.assets, 'Labels.py');
    let reloaded = false;
    await exporter.saveToAssets(f.assets, true, enumFile, () => {
      if (reloaded) return;
      exporter.cocoData.categories[0].name = 'in-place mutated label';
      exporter.cocoData.annotations[1].bbox = [999, 999, 5, 5];
      exporter.setRoot(otherRoot);
      exporter.load();
      reloaded = true;
    }, undefined, undefined, format);
    assert(reloaded);
    if (format === 'split') assert.deepEqual(fs.readdirSync(f.target).sort(), ['box_area_30x20_15_8.png', '保存 button_1920x1080_10_20_30x20_2_4.png']);
    else {
      const coco = JSON.parse(fs.readFileSync(path.join(f.assets, 'coco_annotations.json'), 'utf8'));
      assert.deepEqual(coco.categories.map(row => row.name), f.data.categories.map(row => row.name));
      assert(coco.annotations.every(annotation => coco.categories.some(category => category.id === annotation.category_id)));
    }
    const enumeration = fs.readFileSync(enumFile, 'utf8');
    assert(enumeration.includes('class Labels('));
    assert(enumeration.includes('保存 button_1920x1080_10_20'));
    assert(!enumeration.includes('other-project-label'));
  });
});

test('enum validation classifies disappearance between stat and open without masking permissions', () => fixture(async f => {
  const enumFile = path.join(f.assets, 'Labels.py');
  await f.publish({ enumFile });
  for (const race of ['missing', 'replacement', 'unchanged', 'permission']) {
    fs.writeFileSync(enumFile, 'approved enum');
    const expected = readTemplateFileRevision(enumFile);
    const open = fs.openSync;
    const injected = Object.assign(new Error(`injected ${race}`), { code: race === 'permission' ? 'EACCES' : 'ENOENT' });
    let intercepted = false;
    fs.openSync = (file, flags, ...args) => {
      if (file === enumFile && isReadFlag(flags) && !intercepted) {
        intercepted = true;
        if (race === 'missing') fs.unlinkSync(enumFile);
        else if (race === 'replacement') fs.writeFileSync(enumFile, 'replacement enum');
        throw injected;
      }
      return open(file, flags, ...args);
    };
    try {
      if (race === 'permission') assert.throws(() => requireEnumRevision(enumFile, expected), error => error === injected);
      else if (race === 'unchanged') assert.doesNotThrow(() => requireEnumRevision(enumFile, expected));
      else assert.throws(() => requireEnumRevision(enumFile, expected), EnumRevisionChangedError);
    } finally { fs.openSync = open; }
    assert(intercepted);
  }
}));

test('last commit enum checks and captured backups classify confirmed races and preserve permission failures', async () => {
  for (const format of ['packed', 'split']) for (const phase of ['entry', 'backup']) for (const permission of [false, true]) await fixture(async f => {
    const enumFile = path.join(f.assets, 'Labels.py');
    await f.publish({ enumFile, format });
    const expected = snapshot(f.assets);
    if (format === 'split') changeCropSizes(f);
    const open = fs.openSync;
    const lstat = fs.lstatSync;
    const link = fs.linkSync;
    const rename = fs.renameSync;
    let armed = false;
    let intercepted = false;
    const failure = Object.assign(new Error('injected last enum read'), { code: permission ? 'EACCES' : 'ENOENT' });
    fs.linkSync = (from, to) => {
      const result = link(from, to);
      if (format === 'split' && path.basename(from).startsWith('.ok-template-') && path.dirname(to) === f.target) armed = true;
      return result;
    };
    fs.renameSync = (from, to) => {
      const result = rename(from, to);
      if (format === 'packed' && to === path.join(f.assets, 'coco_annotations.json') && path.basename(from) === 'coco_annotations.json') armed = true;
      return result;
    };
    fs.openSync = (file, flags, ...args) => {
      const matches = typeof file === 'string' && phase === 'backup'
        && path.basename(file) === 'Labels.py' && path.basename(path.dirname(file)) === 'old';
      if (isReadFlag(flags) && matches && !intercepted) {
        intercepted = true;
        if (!permission) {
          fs.writeFileSync(file, 'external replacement enum');
          expected['Labels.py'] = Buffer.from('external replacement enum').toString('base64');
        }
        throw failure;
      }
      return open(file, flags, ...args);
    };
    fs.lstatSync = (file, ...args) => {
      if (phase === 'entry' && file === enumFile && armed && !intercepted) {
        intercepted = true;
        if (permission) throw failure;
        fs.unlinkSync(file);
        delete expected['Labels.py'];
      }
      return lstat(file, ...args);
    };
    try {
      await assert.rejects(f.publish({ enumFile, format }), error => {
        const original = error instanceof TemplateExportRolledBackError ? error.cause : error;
        return permission ? original === failure : original instanceof EnumRevisionChangedError;
      });
    } finally { fs.openSync = open; fs.lstatSync = lstat; fs.linkSync = link; fs.renameSync = rename; }
    assert(intercepted, `${format}: inject at ${phase} after the earlier output installs`);
    assert.deepEqual(snapshot(f.assets, false), expected);
  });
});

test('restoration probes use every actual original before any published output moves', async () => {
  for (const format of ['packed', 'split']) await fixture(async f => {
    const enumFile = path.join(f.assets, 'Labels.py');
    await f.publish({ enumFile, format });
    const before = snapshot(f.assets);
    const link = fs.linkSync;
    const rename = fs.renameSync;
    let probedOriginal = false;
    let moved = false;
    fs.linkSync = (from, to) => {
      if (from === enumFile && path.basename(to).startsWith('restore-probe-')) {
        probedOriginal = true;
        throw Object.assign(new Error('original owner forbids hard links'), { code: 'EPERM' });
      }
      return link(from, to);
    };
    fs.renameSync = (...args) => { moved ||= isPublishRename(...args); return rename(...args); };
    try { await assert.rejects(f.publish({ enumFile, format }), /hard-link creation failed. Existing files were kept/); }
    finally { fs.linkSync = link; fs.renameSync = rename; }
    assert(probedOriginal, 'an owned workspace probe cannot replace checking the actual original');
    assert.equal(moved, false);
    assert.deepEqual(snapshot(f.assets), before);
  });
});

test('both formats call fresh validation after all staging and recheck cancellation and enum versions afterwards', async () => {
  for (const format of ['packed', 'split']) for (const action of ['reject', 'cancel', 'enum-change']) await fixture(async f => {
    const enumFile = path.join(f.assets, 'Labels.py');
    await f.publish({ enumFile, format });
    const expected = snapshot(f.assets);
    const token = { isCancellationRequested: false };
    const denied = new Error('fresh project validation rejected the destination');
    let called = 0;
    let moved = false;
    const rename = fs.renameSync;
    fs.renameSync = (...args) => { moved ||= isPublishRename(...args); return rename(...args); };
    const beforeCommit = async () => {
      called++;
      const stageParent = format === 'split' ? f.target : f.assets;
      const stagePrefix = format === 'split' ? '.ok-toolkit-split-' : '.ok-toolkit-export-';
      const stage = fs.readdirSync(stageParent).find(name => name.startsWith(stagePrefix));
      assert(stage, 'rendered output exists before fresh validation');
      assert(fs.readdirSync(path.join(stageParent, stage, format === 'split' ? 'new' : 'images')).length > 0);
      const enumStage = fs.readdirSync(f.assets).find(name => name.startsWith('.ok-toolkit-enum-'));
      assert(fs.existsSync(path.join(f.assets, enumStage, 'new', 'Labels.py')), 'enum rendering also finished');
      await new Promise(resolve => setImmediate(resolve));
      if (action === 'reject') throw denied;
      if (action === 'cancel') token.isCancellationRequested = true;
      if (action === 'enum-change') {
        fs.writeFileSync(enumFile, 'changed while checking current project config');
        expected['Labels.py'] = Buffer.from('changed while checking current project config').toString('base64');
      }
    };
    try {
      await assert.rejects(f.publish({ enumFile, format, token, beforeCommit }),
        error => action === 'reject' ? error === denied : action === 'cancel' ? error instanceof CancellationError : error instanceof EnumRevisionChangedError);
    } finally { fs.renameSync = rename; }
    assert.equal(called, 1);
    assert.equal(moved, false);
    assert.deepEqual(snapshot(f.assets), expected);
  });
});

test('successful publication retains changed or unreadable backups and keeps the new output installed', async () => {
  for (const target of ['split-crop', 'split-enum', 'packed-enum', 'packed-nested-enum', 'unreadable-backup']) await fixture(async f => {
    const format = target.startsWith('packed') ? 'packed' : 'split';
    const enumFile = path.join(f.assets, ...(target === 'packed-nested-enum' ? ['images', 'Labels.py'] : ['Labels.py']));
    await f.publish({ enumFile, format });
    const crop = path.join(f.target, '保存 button_1920x1080_10_20_30x20_2_4.png');
    const originalPath = target === 'split-crop' || target === 'unreadable-backup' ? crop : enumFile;
    const originalBytes = fs.readFileSync(originalPath);
    const open = fs.openSync;
    // On Windows NTFS, an open handle inside assets/images blocks renaming the parent
    // assets/images directory to old-images with EPERM. For packed-nested-enum, capture
    // the descriptor on the moved backup inode immediately after old-images is renamed,
    // before the post-backup revision check and final coco_annotations.json commit.
    let descriptor = target === 'packed-nested-enum' ? undefined : open(originalPath, 'r+');
    const link = fs.linkSync;
    const rename = fs.renameSync;
    let committed = false;
    let observedError;
    const editOldDescriptor = () => {
      committed = true;
      if (target !== 'unreadable-backup' && descriptor !== undefined) {
        const bytes = Buffer.from('external edit through retained descriptor');
        fs.writeSync(descriptor, bytes, 0, bytes.length, 0);
        fs.ftruncateSync(descriptor, bytes.length);
      }
    };
    fs.linkSync = (from, to) => {
      const result = link(from, to);
      if (to === enumFile && path.basename(from).startsWith('.ok-template-')) editOldDescriptor();
      return result;
    };
    fs.renameSync = (from, to) => {
      const result = rename(from, to);
      if (target === 'packed-nested-enum' && from === path.join(f.assets, 'images') && path.basename(to) === 'old-images') {
        descriptor = open(path.join(to, 'Labels.py'), 'r+');
      }
      if (target === 'packed-nested-enum' && to === path.join(f.assets, 'coco_annotations.json') && path.basename(from) === 'coco_annotations.json') editOldDescriptor();
      return result;
    };
    fs.openSync = (file, flags, ...args) => {
      if (target === 'unreadable-backup' && committed && isReadFlag(flags) && path.basename(file) === path.basename(crop)
        && path.basename(path.dirname(file)) === 'old') {
        throw Object.assign(new Error('backup could not be inspected'), { code: 'EACCES' });
      }
      return open(file, flags, ...args);
    };
    f.data.categories[0].name = 'published replacement';
    try {
      await assert.rejects(f.publish({ enumFile, format }), error => {
        observedError = error;
        return error instanceof PublishedTemplateBackupsChangedError;
      });
    } finally {
      fs.linkSync = link;
      fs.renameSync = rename;
      fs.openSync = open;
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
    assert(committed, 'change the old inode after its backup check, at the last successful installation');
    assert(observedError.message.includes('Templates were published'));
    assert(observedError.paths.length > 0);
    const findBackup = directory => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) { const found = findBackup(file); if (found) return found; }
        else if (entry.name === path.basename(originalPath) && ['old', 'old-images'].includes(path.basename(directory))) return file;
      }
    };
    const backup = findBackup(f.assets);
    assert(backup, 'the reported stage keeps the external version recoverable');
    if (target === 'unreadable-backup') assert.deepEqual(fs.readFileSync(backup), originalBytes);
    else assert.equal(fs.readFileSync(backup, 'utf8'), 'external edit through retained descriptor');
    assert(fs.readFileSync(enumFile, 'utf8').includes('published replacement'), 'published enum is not rolled back');
    if (format === 'split') {
      assert(fs.existsSync(path.join(f.target, 'published replacement_30x20_2_4.png')));
      assert(!fs.existsSync(crop), 'stale crop deletion remains published');
    } else {
      const coco = JSON.parse(fs.readFileSync(path.join(f.assets, 'coco_annotations.json'), 'utf8'));
      assert(coco.categories.some(category => category.name === 'published replacement'));
    }
  });
});

test('late extra public files abort Split publication and roll back installed output while retaining external entries', async () => {
  for (const filename of ['.DS_Store', 'box_area_30x20_0_0.png']) await fixture(async f => {
    const enumFile = path.join(f.assets, 'Labels.py');
    await f.publish({ enumFile });
    const expected = snapshot(f.assets);
    f.data.categories[0].name = 'replacement';
    const link = fs.linkSync;
    let added = false;
    fs.linkSync = (from, to) => {
      const result = link(from, to);
      if (to === enumFile && path.basename(from).startsWith('.ok-template-')) {
        fs.writeFileSync(path.join(f.target, filename), 'external late entry');
        added = true;
      }
      return result;
    };
    try { await assert.rejects(f.publish({ enumFile }), /unsupported file|Split output changed during export/); }
    finally { fs.linkSync = link; }
    assert(added, 'add only after the last installation, beyond all precommit checks');
    expected.templates[filename] = Buffer.from('external late entry').toString('base64');
    assert.deepEqual(snapshot(f.assets, false), expected);
  });
});

test('Packed enum directory aliases into ordinary images publish existing and missing enums together', async () => {
  for (const present of [false, true]) await fixture(async f => {
    const images = path.join(f.assets, 'images');
    fs.mkdirSync(images, { recursive: true });
    const alias = path.join(f.root, 'image-alias');
    fs.symlinkSync(images, alias, 'junction');
    const enumFile = path.join(alias, 'Labels.py');
    if (present) fs.writeFileSync(enumFile, 'old enum');
    await f.publish({ enumFile, format: 'packed', enumClassName: 'ApprovedLabels' });
    assert.match(fs.readFileSync(enumFile, 'utf8'), /class ApprovedLabels\(str, Enum\)/);
    assert(fs.existsSync(path.join(images, '1.png')));
    assert.deepEqual(fs.readdirSync(f.assets).sort(), ['coco_annotations.json', 'images']);
  });
});

test('Packed enum paths depending on a link inside images are rejected before rendering', async () => {
  for (const outsideEntry of [false, true]) await fixture(async f => {
    const images = path.join(f.assets, 'images');
    const actual = path.join(images, 'real');
    fs.mkdirSync(actual, { recursive: true });
    fs.writeFileSync(path.join(actual, 'Labels.py'), 'original enum');
    fs.writeFileSync(path.join(f.assets, 'coco_annotations.json'), 'original COCO');
    const internal = path.join(images, 'alias');
    fs.symlinkSync(actual, internal, 'junction');
    const alias = path.join(f.root, 'outside-alias');
    if (outsideEntry) fs.symlinkSync(internal, alias, 'junction');
    const enumFile = path.join(outsideEntry ? alias : internal, 'Labels.py');
    let progress = 0;
    await assert.rejects(f.publish({ enumFile, format: 'packed', progress: () => progress++ }), error =>
      /depends on a link inside the images folder/.test(error.message)
      && error.message.includes(path.join(fs.realpathSync(path.dirname(internal)), path.basename(internal))));
    assert.equal(progress, 0);
    assert.equal(fs.readFileSync(enumFile, 'utf8'), 'original enum');
    assert.equal(fs.readFileSync(path.join(f.assets, 'coco_annotations.json'), 'utf8'), 'original COCO');
    assert(fs.lstatSync(internal).isSymbolicLink());
    assert.deepEqual(fs.readdirSync(f.assets).sort(), ['coco_annotations.json', 'images']);
  });
});

test('a stable external link may appear twice while resolving a not yet created Packed enum', () => fixture(async f => {
  const directory = path.join(f.root, 'enum-directory');
  fs.mkdirSync(path.join(directory, 'sub'), { recursive: true });
  const alias = path.join(f.root, 'a');
  fs.symlinkSync(directory, alias, 'junction');
  fs.symlinkSync(path.join(alias, 'sub'), path.join(directory, 'b'), 'junction');
  const enumFile = path.join(alias, 'b', 'new.py');
  await f.publish({ enumFile, format: 'packed', enumClassName: 'ApprovedLabels' });
  assert.match(fs.readFileSync(enumFile, 'utf8'), /class ApprovedLabels\(str, Enum\)/);
}));

test('case-only Split renames publish the new spelling and failed commits restore the original spelling', async () => {
  for (const insensitive of [false, true]) for (const fail of [false, true]) await fixture(async f => {
    f.data.annotations = [f.data.annotations[0]];
    f.data.categories[0].name = 'Foo';
    const enumFile = path.join(f.assets, 'Labels.py');
    await f.publish({ enumFile });
    const oldName = 'Foo_30x20_2_4.png';
    const newName = 'foo_30x20_2_4.png';
    const oldFile = path.join(f.target, oldName);
    const newFile = path.join(f.target, newName);
    const original = fs.readFileSync(oldFile);
    f.data.categories[0].name = 'foo';
    const lstat = fs.lstatSync;
    const open = fs.openSync;
    const link = fs.linkSync;
    const alias = file => insensitive && file === newFile && !fs.existsSync(newFile) && fs.existsSync(oldFile) ? oldFile : file;
    // Simulate only the filesystem's case-insensitive alias queries; all writes/moves remain real.
    fs.lstatSync = (file, ...args) => lstat(alias(file), ...args);
    fs.openSync = (file, ...args) => open(alias(file), ...args);
    fs.linkSync = (from, to) => {
      if (fail && to === enumFile && path.basename(from).startsWith('.ok-template-')) throw new Error('injected case-only final failure');
      return link(from, to);
    };
    try {
      if (fail) await assert.rejects(f.publish({ enumFile }), TemplateExportRolledBackError);
      else await f.publish({ enumFile });
    } finally { fs.lstatSync = lstat; fs.openSync = open; fs.linkSync = link; }
    assert.deepEqual(fs.readdirSync(f.target).filter(name => !name.startsWith('.ok-toolkit-')), [fail ? oldName : newName]);
    assert.deepEqual(fs.readFileSync(fail ? oldFile : newFile), original);
    if (!fail) assert.deepEqual(fs.readdirSync(f.assets).sort(), ['Labels.py', 'templates'], 'successful exports leave no recovery materials');
  });
});

test('failed publication retains late descriptor writes while restoring the previous Split and nested Packed output', async () => {
  for (const format of ['split', 'packed']) await fixture(async f => {
    const enumFile = path.join(f.assets, ...(format === 'packed' ? ['images', 'Labels.py'] : ['Labels.py']));
    await f.publish({ enumFile, format });
    const destination = format === 'split' ? path.join(f.target, 'box_area_30x20_15_8.png') : enumFile;
    const original = fs.readFileSync(destination);
    if (format === 'split') changeCropSizes(f);
    const link = fs.linkSync;
    const rename = fs.renameSync;
    let descriptor;
    let lateWrite = false;
    fs.linkSync = (from, to) => {
      if (format === 'split' && to === enumFile && path.basename(from).startsWith('.ok-template-')) throw new Error('injected final Split failure');
      const result = link(from, to);
      if (format === 'split' && to === destination) {
        if (path.basename(from).startsWith('.ok-template-')) descriptor = fs.openSync(destination, 'r+');
        else if (path.basename(path.dirname(from)) === 'old' && descriptor !== undefined) {
          fs.writeFileSync(descriptor, 'late external write after the quarantine comparison');
          lateWrite = true;
        }
      }
      return result;
    };
    fs.renameSync = (from, to) => {
      if (format === 'packed' && to === path.join(f.assets, 'coco_annotations.json') && path.basename(from) === 'coco_annotations.json') {
        throw new Error('injected final Packed failure');
      }
      const result = rename(from, to);
      if (format === 'packed' && from === path.join(f.assets, 'images')
        && path.basename(to) === 'images' && path.basename(path.dirname(to)).startsWith('.ok-toolkit-export-')) {
        // On Windows NTFS, open the quarantined inode immediately after the directory move
        // so renaming assets/images -> stage/images is not blocked by an open handle.
        descriptor = fs.openSync(path.join(to, 'Labels.py'), 'r+');
      } else if (format === 'packed' && to === path.join(f.assets, 'images')
        && path.basename(from) === 'old-images' && descriptor !== undefined) {
        fs.writeFileSync(descriptor, 'late external write after the quarantine comparison');
        lateWrite = true;
      }
      return result;
    };
    let failure;
    try {
      await assert.rejects(f.publish({ enumFile, format }), error => { failure = error; return error instanceof TemplateExportRolledBackError; });
    } finally {
      fs.linkSync = link; fs.renameSync = rename;
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
    assert(lateWrite);
    assert.deepEqual(fs.readFileSync(destination), original);
    const capture = failure.captures.find(item => item.file === destination);
    assert(capture && failure.message.includes(capture.captured));
    assert.match(fs.readFileSync(capture.captured, 'utf8'), /^late external write after the quarantine comparison/);
    assert(!/rollback was incomplete|rollback failed/.test(failure.message));
  });
});

test('Packed linked images with physically nested enums fail before rendering and preserve the original layout', async () => {
  for (const viaAlias of [false, true]) await fixture(async f => {
    const images = path.join(f.assets, 'images');
    await f.publish({ format: 'packed', enumFile: path.join(images, 'Labels.py') });
    const physical = path.join(f.root, 'physical-images');
    fs.renameSync(images, physical);
    fs.symlinkSync(physical, images, 'junction');
    const alias = path.join(f.root, 'fixed-alias');
    fs.symlinkSync(physical, alias, 'junction');
    const enumFile = path.join(viaAlias ? alias : images, 'Labels.py');
    const before = snapshot(physical);
    const coco = fs.readFileSync(path.join(f.assets, 'coco_annotations.json'));
    let progress = 0;
    await assert.rejects(f.publish({ enumFile, format: 'packed', progress: () => progress++ }), /inside a linked images folder/);
    assert.equal(progress, 0);
    assert(fs.lstatSync(images).isSymbolicLink());
    assert.deepEqual(snapshot(physical), before);
    assert.deepEqual(fs.readFileSync(path.join(f.assets, 'coco_annotations.json')), coco);
  });
});

test('review snapshots bind the displayed bytes to their revision and unstable reads become enum conflicts', () => fixture(async f => {
  const file = path.join(f.root, 'Labels.py');
  assert.deepEqual(readTemplateFileSnapshot(file), { bytes: Buffer.alloc(0), revision: { exists: false } });
  fs.writeFileSync(file, 'approved enum snapshot');
  const stable = readTemplateFileSnapshot(file);
  assert.equal(stable.bytes.toString('utf8'), 'approved enum snapshot');
  assert.equal(stable.revision.sha256, require('node:crypto').createHash('sha256').update(stable.bytes).digest('hex'));
  assert.deepEqual(stable.revision, readTemplateFileRevision(file));
  for (const reviewRead of [false, true]) {
    fs.writeFileSync(file, 'approved enum snapshot');
    const expected = readTemplateFileRevision(file);
    const read = fs.readSync;
    let changed = false;
    fs.readSync = (...args) => {
      const count = read(...args);
      if (count > 0 && !changed) { changed = true; fs.writeFileSync(file, 'external longer version written during read'); }
      return count;
    };
    try {
      assert.throws(() => reviewRead ? readTemplateFileSnapshot(file) : requireEnumRevision(file, expected),
        reviewRead ? TemplateFileChangedDuringReadError : EnumRevisionChangedError);
    } finally { fs.readSync = read; }
    assert(changed);
    assert.equal(fs.readFileSync(file, 'utf8'), 'external longer version written during read');
  }
}));

test('rollback leaves known directories and links in place and reports captured nonregular recovery paths', async () => {
  for (const race of ['directory', 'symlink', 'captured-directory', 'captured-with-new-public']) await fixture(async f => {
    if (race === 'symlink' && process.platform === 'win32') {
      const probe = path.join(f.root, 'file-link-probe');
      try { fs.symlinkSync(f.sourceJson, probe); fs.unlinkSync(probe); }
      catch (error) { if (error.code === 'EPERM' || error.code === 'EACCES') return; throw error; }
    }
    fs.mkdirSync(f.assets, { recursive: true });
    const destination = path.join(f.assets, 'file.py');
    fs.writeFileSync(destination, 'original');
    const staged = path.join(f.root, 'staged.py');
    fs.writeFileSync(staged, 'generated');
    const backup = path.join(f.root, 'backup.py');
    const workspace = prepareTemplateFileWorkspace(f.assets);
    const changed = new Error('changed during rollback');
    const move = { destination, staged, backup, expected: readTemplateFileRevision(destination), changed: () => changed };
    commitTemplateFile(move, workspace);
    const replace = () => {
      fs.unlinkSync(destination);
      if (race === 'symlink') fs.symlinkSync(staged, destination);
      else { fs.mkdirSync(destination); fs.writeFileSync(path.join(destination, 'keep'), 'external directory'); }
    };
    const rename = fs.renameSync;
    let captured;
    if (race.startsWith('captured')) {
      fs.renameSync = (from, to) => {
        if (from === destination && path.basename(to).startsWith('rollback-')) {
          replace();
          captured = to;
          const result = rename(from, to);
          if (race === 'captured-with-new-public') { fs.mkdirSync(destination); fs.writeFileSync(path.join(destination, 'keep'), 'newer public directory'); }
          return result;
        }
        return rename(from, to);
      };
    } else replace();
    try {
      assert.throws(() => rollbackTemplateFile(move, workspace), error => captured
        ? error.message.includes(destination) && error.message.includes(captured) && /captured entry was kept/.test(error.message)
        : error === changed);
    } finally { fs.renameSync = rename; }
    assert.equal(fs.readFileSync(backup, 'utf8'), 'original');
    if (captured) {
      assert.equal(fs.readFileSync(path.join(captured, 'keep'), 'utf8'), 'external directory');
      if (race === 'captured-with-new-public') assert.equal(fs.readFileSync(path.join(destination, 'keep'), 'utf8'), 'newer public directory');
      else assert(!fs.existsSync(destination));
    } else if (race === 'symlink') assert(fs.lstatSync(destination).isSymbolicLink());
    else assert.equal(fs.readFileSync(path.join(destination, 'keep'), 'utf8'), 'external directory');
  });
});

test('a captured regular entry is exclusively restored even when its revision cannot be read', () => fixture(async f => {
  fs.mkdirSync(f.assets, { recursive: true });
  const destination = path.join(f.assets, 'file.py');
  fs.writeFileSync(destination, 'original');
  const staged = path.join(f.root, 'staged.py');
  fs.writeFileSync(staged, 'generated');
  const backup = path.join(f.root, 'backup.py');
  const workspace = prepareTemplateFileWorkspace(f.assets);
  const move = { destination, staged, backup, expected: readTemplateFileRevision(destination), changed: () => new Error('changed') };
  commitTemplateFile(move, workspace);
  const open = fs.openSync;
  const denied = Object.assign(new Error('captured read denied'), { code: 'EACCES' });
  fs.openSync = (file, ...args) => {
    if (typeof file === 'string' && path.basename(file).startsWith('rollback-')) throw denied;
    return open(file, ...args);
  };
  try { assert.throws(() => rollbackTemplateFile(move, workspace), error => error === denied); }
  finally { fs.openSync = open; }
  assert.equal(fs.readFileSync(destination, 'utf8'), 'generated');
  assert.equal(fs.readFileSync(backup, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(workspace), []);
}));

test('changed crops are prepared before final validation and only sources are read before capture', async () => {
  for (const format of ['packed', 'split']) await fixture(async f => {
    const enumFile = path.join(f.assets, 'Labels.py');
    await f.publish({ enumFile, format });
    if (format === 'split') changeCropSizes(f);
    const link = fs.linkSync;
    const open = fs.openSync;
    const rename = fs.renameSync;
    let approved = false;
    let captured = false;
    let probes = 0;
    let sourceChecks = 0;
    let imageChecks = 0;
    const sourceFile = fs.realpathSync(f.sourceJson);
    const sourceImage = fs.realpathSync(path.join(f.source, 'screen.png'));
    fs.linkSync = (from, to) => {
      if (path.basename(to).startsWith('restore-probe-')) { assert.equal(approved, false); probes++; }
      return link(from, to);
    };
    fs.openSync = (file, flags, ...args) => {
      if (approved && !captured && isReadFlag(flags)) {
        if (file === sourceFile) sourceChecks++;
        else if (file === sourceImage) imageChecks++;
        else assert.fail(`published file read after final validation before capture: ${file}`);
      }
      return open(file, flags, ...args);
    };
    fs.renameSync = (...args) => { captured ||= isPublishRename(...args); return rename(...args); };
    try {
      await f.publish({ enumFile, format, beforeCommit: async () => {
        assert(probes > 0);
        const folders = [f.assets, ...(format === 'split' ? [f.target] : [])];
        const prepared = folders.flatMap(folder => fs.readdirSync(folder).filter(name => name.startsWith('.ok-toolkit-publish-'))
          .flatMap(name => fs.readdirSync(path.join(folder, name)).filter(entry => entry.startsWith('.ok-template-'))));
        assert.equal(prepared.length, format === 'split' ? 3 : 1, 'all install copies already exist before the callback');
        approved = true;
      } });
    } finally { fs.linkSync = link; fs.openSync = open; fs.renameSync = rename; }
    assert(approved && captured);
    assert(sourceChecks > 0, 'the source revision is rechecked after the final callback');
    assert(imageChecks > 0, 'the rendered source image is rechecked after the final callback');
  });
});

test('final callback cannot redirect an enum alias between missing physical files in either format', async () => {
  for (const format of ['packed', 'split']) await fixture(async f => {
    await f.publish({ format });
    const first = path.join(f.assets, 'images', 'a');
    const second = path.join(f.assets, 'images', 'b');
    fs.mkdirSync(first, { recursive: true }); fs.mkdirSync(second);
    const alias = path.join(f.root, 'labels');
    fs.symlinkSync(first, alias, 'junction');
    const before = snapshot(f.assets);
    let called = false;
    await assert.rejects(f.publish({ format, enumFile: path.join(alias, 'Labels.py'), expectedEnumRevision: { exists: false },
      beforeCommit: async () => {
        fs.unlinkSync(alias); fs.symlinkSync(second, alias, 'junction'); called = true;
      } }), EnumRevisionChangedError);
    assert(called);
    assert.deepEqual(snapshot(f.assets), before, 'old output and both enum targets remain unchanged without staging leftovers');
  });
});

test('both formats keep staged output anchored when the requested assets alias is redirected', async () => {
  for (const format of ['packed', 'split']) await fixture(async f => {
    await f.publish({ format });
    const other = path.join(f.root, 'other-assets');
    fs.mkdirSync(other); fs.writeFileSync(path.join(other, 'keep.txt'), 'external target');
    const alias = path.join(f.root, 'publish-assets');
    fs.symlinkSync(f.assets, alias, 'junction');
    const before = snapshot(f.assets), otherBefore = snapshot(other);
    const enumFile = path.join(f.root, 'Labels.py');
    await assert.rejects(f.publish({ format, assets: alias, enumFile, beforeCommit: async () => {
      fs.unlinkSync(alias); fs.symlinkSync(other, alias, 'junction');
    } }), format === 'split' ? /Split output changed/ : /publishing options changed/);
    assert.deepEqual(snapshot(f.assets), before);
    assert.deepEqual(snapshot(other), otherBefore);
    assert(!fs.existsSync(enumFile));
    assert(!fs.readdirSync(f.root).some(name => name.startsWith('.ok-toolkit-')));
  });
});

test('Split templates and Packed images aliases cannot change physical targets in the final callback', async () => {
  for (const format of ['packed', 'split']) await fixture(async f => {
    await f.publish({ format });
    const requested = path.join(f.assets, format === 'split' ? 'templates' : 'images');
    const original = path.join(f.root, 'original-output'), replacement = path.join(f.root, 'replacement-output');
    fs.renameSync(requested, original); fs.mkdirSync(replacement);
    fs.writeFileSync(path.join(replacement, 'keep.txt'), 'external replacement');
    fs.symlinkSync(original, requested, 'junction');
    const oldBefore = snapshot(original), replacementBefore = snapshot(replacement);
    const enumFile = path.join(f.root, 'Labels.py');
    await assert.rejects(f.publish({ format, enumFile, beforeCommit: async () => {
      fs.unlinkSync(requested); fs.symlinkSync(replacement, requested, 'junction');
    } }), format === 'split' ? /Split output changed/ : /publishing options changed/);
    assert.deepEqual(snapshot(original), oldBefore);
    assert.deepEqual(snapshot(replacement), replacementBefore);
    assert(!fs.existsSync(enumFile));
    assert(!fs.readdirSync(f.assets).some(name => name.startsWith('.ok-toolkit-')));
  });
});

test('both formats bind source bytes to the validated path and inode across yields and open races', async () => {
  for (const [format, race] of [['split', 'alias-after-yield'], ['split', 'inode-at-open'], ['packed', 'inode-at-open']]) await fixture(async f => {
    await f.publish({ format });
    const oldOutput = snapshot(f.assets);
    const source = path.join(f.source, 'screen.png');
    const inside = path.join(f.source, 'inside'), outside = path.join(f.root, 'outside');
    fs.mkdirSync(inside); fs.mkdirSync(outside);
    const actual = path.join(inside, 'screen.png');
    fs.renameSync(source, actual);
    const foreign = pixels(30, 20, 41);
    fs.writeFileSync(path.join(outside, 'screen.png'), encodePngRgb(foreign.width, foreign.height, foreign.rgba));
    const alias = path.join(f.source, 'view');
    fs.symlinkSync(inside, alias, 'junction');
    f.data.images[0].file_name = 'view/screen.png';
    const immediate = global.setImmediate, open = fs.openSync;
    let injected = false;
    if (race === 'alias-after-yield') global.setImmediate = (callback, ...args) => immediate(() => {
      if (!injected) { fs.unlinkSync(alias); fs.symlinkSync(outside, alias, 'junction'); injected = true; }
      callback(...args);
    });
    else fs.openSync = (file, ...args) => {
      if (file === fs.realpathSync(actual) && !injected) {
        fs.renameSync(actual, path.join(inside, 'original.png'));
        fs.copyFileSync(path.join(outside, 'screen.png'), actual);
        injected = true;
      }
      return open(file, ...args);
    };
    try { await assert.rejects(f.publish({ format }), /Could not read template source image/); }
    finally { global.setImmediate = immediate; fs.openSync = open; }
    assert(injected);
    assert.deepEqual(snapshot(f.assets), oldOutput);
  });
});

test('revision checks reject nonregular replacements with a typed enum conflict and never block on a FIFO', () => fixture(async f => {
  const file = path.join(f.root, 'Labels.py');
  fs.writeFileSync(file, 'approved enum');
  const expected = readTemplateFileRevision(file);
  fs.unlinkSync(file); fs.mkdirSync(file);
  assert.throws(() => requireEnumRevision(file, expected), EnumRevisionChangedError);
  assert.throws(() => readTemplateFileSnapshot(file), TemplateFileNotRegularError);
  fs.rmdirSync(file);
  if (process.platform === 'win32') return;
  fs.writeFileSync(file, 'approved enum');
  const fifoExpected = readTemplateFileRevision(file);
  const open = fs.openSync;
  let replaced = false;
  fs.openSync = (name, flags, ...rest) => {
    if (name === file && !replaced) {
      assert.equal(typeof flags, 'number');
      assert(flags & fs.constants.O_NONBLOCK, 'the actual FIFO open must be nonblocking');
      assert(flags & fs.constants.O_NOFOLLOW, 'a replacement final link must not be followed');
      fs.unlinkSync(file);
      require('node:child_process').execFileSync('mkfifo', [file]);
      replaced = true;
    }
    return open(name, flags, ...rest);
  };
  try { assert.throws(() => requireEnumRevision(file, fifoExpected), EnumRevisionChangedError); }
  finally { fs.openSync = open; }
  assert(replaced && fs.lstatSync(file).isFIFO());
}));

test('Packed source and native staging failures preserve old output without a legacy fallback', async () => {
  for (const timing of ['before', 'native']) for (const failure of ['crc', 'missing']) await fixture(async f => {
    await f.publish({ format: 'packed' });
    const enumFile = path.join(f.root, 'Labels.py');
    fs.writeFileSync(enumFile, 'approved enum');
    const before = snapshot(f.assets);
    const image = path.join(f.source, 'screen.png');
    const damage = () => {
      if (failure === 'missing') fs.unlinkSync(image);
      else {
        const bytes = fs.readFileSync(image);
        const marker = bytes.indexOf(Buffer.from('IDAT'));
        assert(marker > 0); bytes[marker + 4] ^= 1;
        fs.writeFileSync(image, bytes);
      }
    };
    if (timing === 'before') damage();
    let nativeCalls = 0;
    const renderer = async request => {
      nativeCalls++;
      if (timing === 'native') damage();
      await renderTemplateFixture(request);
    };
    await assert.rejects(f.publish({ format: 'packed', enumFile, renderer }));
    assert.equal(nativeCalls, timing === 'before' && failure === 'missing' ? 0 : 1);
    assert.deepEqual(snapshot(f.assets), before);
    assert.equal(fs.readFileSync(enumFile, 'utf8'), 'approved enum');
  });
});

test('Packed rejects incomplete native identities and invalid pages before replacing published output', async () => {
  for (const failure of ['empty', 'missing-annotation', 'changed-image-id', 'changed-annotation-id', 'changed-category', 'extra-page', 'wrong-dimensions', 'bad-png']) await fixture(async f => {
    await f.publish({ format: 'packed' });
    const before = snapshot(f.assets);
    const renderer = async request => {
      await renderTemplateFixture(request);
      const cocoFile = path.join(request.outputDirectory, 'coco_annotations.json');
      const coco = JSON.parse(fs.readFileSync(cocoFile, 'utf8'));
      if (failure === 'empty') {
        coco.images = []; coco.annotations = []; coco.categories = [];
        fs.unlinkSync(path.join(request.outputDirectory, 'images', '1.png'));
      } else if (failure === 'missing-annotation') coco.annotations.pop();
      else if (failure === 'changed-image-id') {
        coco.images[0].id = 999;
        for (const annotation of coco.annotations) annotation.image_id = 999;
      } else if (failure === 'changed-annotation-id') coco.annotations[0].id = 999;
      else if (failure === 'changed-category') coco.annotations[0].category_id = 2;
      else if (failure === 'extra-page') fs.copyFileSync(path.join(request.outputDirectory, 'images', '1.png'), path.join(request.outputDirectory, 'images', '99.png'));
      else if (failure === 'wrong-dimensions') coco.images[0].width++;
      else fs.writeFileSync(path.join(request.outputDirectory, 'images', '1.png'), 'invalid PNG');
      fs.writeFileSync(cocoFile, JSON.stringify(coco));
    };
    await assert.rejects(f.publish({ format: 'packed', renderer }), /Packed template output is incomplete/);
    assert.deepEqual(snapshot(f.assets), before, failure);
  });
});

test('Packed accepts legitimate empty exports and multiple image identities sharing one native page', async () => {
  await fixture(async f => {
    await f.publish({ format: 'packed' });
    f.data.annotations = [];
    await f.publish({ format: 'packed' });
    const coco = JSON.parse(fs.readFileSync(path.join(f.assets, 'coco_annotations.json'), 'utf8'));
    assert.deepEqual(coco.images, []);
    assert.deepEqual(coco.annotations, []);
    assert.deepEqual(coco.categories, f.data.categories);
    assert.deepEqual(fs.readdirSync(path.join(f.assets, 'images')), []);
  });
  await fixture(async f => {
    fs.copyFileSync(path.join(f.source, 'screen.png'), path.join(f.source, 'second.png'));
    f.data.images.push({ ...f.data.images[0], id: 2, file_name: 'second.png' });
    f.data.annotations[1].image_id = 2;
    await f.publish({ format: 'packed', renderer: async request => {
      await renderTemplateFixture(request);
      const file = path.join(request.outputDirectory, 'coco_annotations.json');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      data.images[1].file_name = data.images[0].file_name;
      fs.unlinkSync(path.join(request.outputDirectory, 'images', '2.png'));
      fs.writeFileSync(file, JSON.stringify(data));
    } });
    const coco = JSON.parse(fs.readFileSync(path.join(f.assets, 'coco_annotations.json'), 'utf8'));
    assert.deepEqual(coco.images.map(image => image.id), [1, 2]);
    assert.deepEqual(fs.readdirSync(path.join(f.assets, 'images')), ['1.png']);
  });
});

test('Packed assets inside the source folder use isolated native staging and local transactional publication', async () => {
  for (const outcome of ['success', 'native-failure', 'copy-failure', 'cancelled', 'commit-failure']) await fixture(async f => {
    const assets = path.join(f.source, 'published');
    await f.publish({ format: 'packed', assets });
    const before = snapshot(assets);
    const sourceJson = fs.readFileSync(f.sourceJson);
    const sourceImage = fs.readFileSync(path.join(f.source, 'screen.png'));
    let nativeWorkspace, nativeJson, nativePng, cancelled = false;
    const renderer = async request => {
      nativeWorkspace = path.dirname(request.outputDirectory);
      assert(!nativeWorkspace.startsWith(f.source + path.sep), 'native output and its sibling snapshot are outside the source');
      fs.writeFileSync(path.join(nativeWorkspace, 'snapshot-fixture'), 'helper-owned sibling snapshot');
      await renderTemplateFixture(request);
      nativeJson = fs.readFileSync(path.join(request.outputDirectory, 'coco_annotations.json'));
      nativePng = fs.readFileSync(path.join(request.outputDirectory, 'images', '1.png'));
      if (outcome === 'native-failure') throw new Error('fixture native failure');
      cancelled = outcome === 'cancelled';
    };
    const rename = fs.renameSync, copy = fs.copyFileSync;
    fs.renameSync = (from, to) => {
      if (nativeWorkspace && String(from).startsWith(nativeWorkspace + path.sep)) throw Object.assign(new Error('cross-volume native rename'), { code: 'EXDEV' });
      return rename(from, to);
    };
    fs.copyFileSync = (from, to, ...args) => {
      if (outcome === 'copy-failure' && nativeWorkspace && String(from).startsWith(nativeWorkspace + path.sep)) throw new Error('fixture copy failure');
      return copy(from, to, ...args);
    };
    try {
      const pending = f.publish({ format: 'packed', assets, renderer, token: { get isCancellationRequested() { return cancelled; } },
        beforeCommit: outcome === 'commit-failure' ? async () => { throw new Error('fixture commit failure'); } : undefined });
      if (outcome === 'success') await pending;
      else await assert.rejects(pending, outcome === 'cancelled' ? CancellationError : /fixture .* failure/);
    } finally { fs.renameSync = rename; fs.copyFileSync = copy; }
    assert(nativeWorkspace && !fs.existsSync(nativeWorkspace), 'native workspace and sibling snapshots are cleaned after every outcome');
    if (outcome === 'success') {
      assert.deepEqual(fs.readFileSync(path.join(assets, 'coco_annotations.json')), nativeJson);
      assert.deepEqual(fs.readFileSync(path.join(assets, 'images', '1.png')), nativePng);
    } else assert.deepEqual(snapshot(assets), before, outcome);
    assert.deepEqual(fs.readFileSync(f.sourceJson), sourceJson);
    assert.deepEqual(fs.readFileSync(path.join(f.source, 'screen.png')), sourceImage);
    assert(!fs.readdirSync(assets).some(name => name.startsWith('.ok-toolkit-')));
  });
});

test('Packed publication rejects destinations that replace source COCO, used or unused images, or an image through the enum', async () => {
  for (const conflict of ['coco', 'used-image', 'unused-image', 'enum']) await fixture(async f => {
    let assets = f.assets, enumFile;
    if (conflict === 'coco') assets = f.source;
    else if (conflict === 'enum') enumFile = path.join(f.source, 'screen.png');
    else {
      assets = path.join(f.source, 'published');
      fs.mkdirSync(path.join(assets, 'images'), { recursive: true });
      fs.copyFileSync(path.join(f.source, 'screen.png'), path.join(assets, 'images', 'source.png'));
      if (conflict === 'used-image') f.data.images[0].file_name = 'published/images/source.png';
      else f.data.images.push({ ...f.data.images[0], id: 2, file_name: 'published/images/source.png' });
    }
    f.write();
    const before = snapshot(f.source);
    let called = false;
    await assert.rejects(f.publish({ format: 'packed', assets, enumFile, renderer: async () => { called = true; } }), /must not replace annotation source files/);
    assert(!called, 'reject conflicting publication before native rendering');
    assert.deepEqual(snapshot(f.source), before, conflict);
  });
});

test('Packed rejects escaped, absolute, linked and nonregular sources before opening image bytes', async () => {
  const cases = ['relative-escape', 'absolute', 'windows-drive', 'directory', 'linked-directory'];
  if (process.platform !== 'win32') cases.push('fifo');
  for (const kind of cases) await fixture(async f => {
    await f.publish({ format: 'packed' });
    const before = snapshot(f.assets);
    const foreignDirectory = path.join(f.root, 'foreign');
    fs.mkdirSync(foreignDirectory);
    const foreign = path.join(foreignDirectory, 'screen.png');
    fs.copyFileSync(path.join(f.source, 'screen.png'), foreign);
    let forbidden = foreign;
    if (kind === 'relative-escape') f.data.images[0].file_name = '../foreign/screen.png';
    else if (kind === 'absolute') f.data.images[0].file_name = foreign;
    else if (kind === 'windows-drive') f.data.images[0].file_name = 'C:\\outside.png';
    else if (kind === 'linked-directory') {
      fs.symlinkSync(foreignDirectory, path.join(f.source, 'linked'), 'junction');
      f.data.images[0].file_name = 'linked/screen.png';
    } else {
      forbidden = path.join(f.source, 'not-a-file.png');
      if (kind === 'directory') fs.mkdirSync(forbidden);
      else require('node:child_process').execFileSync('mkfifo', [forbidden]);
      f.data.images[0].file_name = 'not-a-file.png';
    }
    const open = fs.openSync;
    let opened = false, rendered = false;
    fs.openSync = (file, ...args) => {
      if (String(file) === forbidden) { opened = true; throw new Error('unsafe source opened'); }
      return open(file, ...args);
    };
    try { await assert.rejects(f.publish({ format: 'packed', renderer: async () => { rendered = true; } }), /Could not read template source image/); }
    finally { fs.openSync = open; }
    assert(!opened, `${kind}: invalid input was not opened for hashing`);
    assert(!rendered, `${kind}: renderer was not invoked`);
    assert.deepEqual(snapshot(f.assets), before, kind);
  });
});

test('Split publishes exact native PNG bytes and rejects invalid native file sets, formats and geometry', async () => {
  for (const fault of ['none', 'extra-file', 'dimensions', 'bmp-as-png', 'jpeg-as-png']) await fixture(async f => {
    await f.publish();
    const before = snapshot(f.assets);
    let expected;
    const renderer = async request => {
      await renderTemplateFixture(request);
      const name = '保存 button_1920x1080_10_20_30x20_2_4.png';
      const output = path.join(request.outputDirectory, name);
      const crop = decodeRgba(fs.readFileSync(output));
      const { PNG } = require('pngjs');
      expected = PNG.sync.write({ width: crop.width, height: crop.height, data: crop.rgba }, { colorType: 2, inputColorType: 6, deflateLevel: 9 });
      fs.writeFileSync(output, expected);
      if (fault === 'extra-file') fs.writeFileSync(path.join(request.outputDirectory, 'extra.txt'), 'invalid extra output');
      if (fault === 'dimensions') fs.writeFileSync(output, encodePngRgb(1, 1, Buffer.from([1, 2, 3, 255])));
      if (fault === 'bmp-as-png' || fault === 'jpeg-as-png') {
        let disguised;
        if (fault === 'bmp-as-png') {
          const stride = (crop.width * 3 + 3) & ~3;
          disguised = Buffer.alloc(54 + stride * crop.height);
          disguised.write('BM'); disguised.writeUInt32LE(disguised.length, 2); disguised.writeUInt32LE(54, 10);
          disguised.writeUInt32LE(40, 14); disguised.writeInt32LE(crop.width, 18); disguised.writeInt32LE(crop.height, 22);
          disguised.writeUInt16LE(1, 26); disguised.writeUInt16LE(24, 28);
        } else {
          disguised = require('jpeg-js').encode({ width: crop.width, height: crop.height, data: crop.rgba }, 90).data;
        }
        const decoded = decodeRgba(disguised);
        assert.deepEqual([decoded.width, decoded.height], [crop.width, crop.height], 'the non-PNG image is decodable and has the expected dimensions');
        fs.writeFileSync(output, disguised);
      }
    };
    if (fault === 'none') {
      await f.publish({ renderer });
      assert.deepEqual(fs.readFileSync(path.join(f.target, '保存 button_1920x1080_10_20_30x20_2_4.png')), expected);
    } else {
      await assert.rejects(f.publish({ renderer }), fault.endsWith('-as-png') ? /unsupported file/ : undefined);
      assert.deepEqual(snapshot(f.assets), before);
    }
  });
});

test('source and enum paths are isolated from the split output', () => fixture(async f => {
  await assert.rejects(f.publish({ assets: f.source }), /must not overlap/);
  assert(!fs.existsSync(path.join(f.source, 'templates')));
  await assert.rejects(f.publish({ enumFile: path.join(f.target, 'Labels.py') }), /Enum file must be outside/);
  await assert.rejects(f.publish({ enumFile: path.join(f.source, 'coco_annotations.json') }), /Enum file must be outside/);
  assert(!fs.existsSync(f.target));
  if (process.platform !== 'win32') {
    fs.mkdirSync(f.assets);
    fs.symlinkSync(f.source, f.target, 'junction');
    await assert.rejects(f.publish(), /must not overlap/);
    assert.equal(fs.lstatSync(f.target).isSymbolicLink(), true);
  }
}));

test('filename parser reads from the right and rejects invalid Windows filenames', async () => {
  assert.deepEqual(format.parseSplitTemplateFilename('save button_1920x1080_10_20_30x20_3_4.png'), {
    name: 'save button_1920x1080_10_20', referenceWidth: 30, referenceHeight: 20, x: 3, y: 4,
  });
  for (const filename of ['notes.txt', 'button_0x20_0_4.png', 'button_30x20_-1_4.png',
    'button_30x20_30_4.png', 'CON.foo_30x20_0_4.png', 'a_30x20_0_4.png\n', '\uD800_30x20_0_4.png']) {
    assert.equal(format.parseSplitTemplateFilename(filename), undefined, filename);
  }
  assert.equal(format.splitTemplateFilenameKey('ẞςµﬀ'), 'ssσμff');
  assert.equal(format.splitTemplateFilenameKey('Ꭰꭰ'), 'ᎠᎠ');
  assert.equal(format.splitTemplateFilenameKey('Iı'), 'iı');
  assert.deepEqual([0.5, 1.5, 2.5, 3.5, -0.5, -1.5].map(format.roundTemplateCoordinate), [0, 2, 2, 4, 0, -2]);
});

(async () => {
  for (const { name, run } of tests) {
    await run();
    console.log(`PASS ${name}`);
  }
  console.log(`Split template export: ${tests.length} tests passed`);
})().catch(error => { console.error(error); process.exitCode = 1; });
