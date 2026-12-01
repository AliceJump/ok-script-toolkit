/**
 * Host export staging, publication, enum, and source-authoring regression tests.
 * Native packing/pixel/metadata assertions live in the Python framework oracle suite.
 */
const fs = require('fs');
const path = require('path');
const { renderTemplateFixture } = require('./template-export-fixture');

const { makeTmpDir } = require('./test-tmp');

/* ---------- mock vscode 模块（TemplateAssetData 需要） ---------- */

/**
 * 桩必须覆盖 `TemplateAssetData` 真正会碰到的那几个 API —— **不是"能 require 就行"**。
 *
 * 2026-09-21：这份测试有段时间**跑不起来**（8 个用例全挂在
 * `vscode.workspace.getConfiguration is not a function`），根因是 `templateAssetData`
 * 接上「项目约定文件」取值链后开始读 `ideSetting()`，而桩里只有 `workspaceFolders`。
 * 当时没修桩、只是把它从 `npm test` 链里摘了出去 —— **等于整份测试静默失效**。
 * 现已补全并重新接入链（`test:save-to-assets`）。
 *
 * - `getConfiguration().inspect()` 返回 `undefined` = **没有个人覆盖**，
 *   于是取值链落到项目约定 / 内置默认，正是这份测试要的干净起点。
 */
const VSCODE_STUB = `module.exports = {
  workspace: {
    workspaceFolders: undefined,
    getConfiguration: () => ({
      get: (_key, fallback) => fallback,
      inspect: () => undefined,
    }),
  },
  env: { language: 'en' },
  l10n: { t: (message) => message },
  CancellationError: class CancellationError extends Error {},
};`;

const vscodeMockPath = path.join(__dirname, '..', 'node_modules', 'vscode');
const vscodeAlreadyExists = fs.existsSync(vscodeMockPath);
if (!vscodeAlreadyExists) {
  fs.mkdirSync(vscodeMockPath, { recursive: true });
  fs.writeFileSync(path.join(vscodeMockPath, 'index.js'), VSCODE_STUB);
}

let TemplateAssetData, labelEnumQuote, pythonStringLiteral;
try {
  ({ TemplateAssetData, labelEnumQuote, pythonStringLiteral } = require('../out/templateAssetData'));
} finally {
  if (!vscodeAlreadyExists) {
    fs.rmSync(vscodeMockPath, { recursive: true, force: true });
  }
}

/* ---------- 辅助：断言 ---------- */

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/* ---------- 辅助：生成纯色 PNG ---------- */

function createPng(width, height, r, g, b) {
  const zlib = require('zlib');

  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // bit depth
  ihdrData[9] = 2; // color type: RGB
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      const offset = y * (stride + 1) + 1 + x * 3;
      raw[offset] = r;
      raw[offset + 1] = g;
      raw[offset + 2] = b;
    }
  }

  const idatData = zlib.deflateSync(raw);

  function crc32(buf) {
    let c = 0xffffffff;
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let cc = n;
      for (let k = 0; k < 8; k++) cc = cc & 1 ? 0xedb88320 ^ (cc >>> 1) : cc >>> 1;
      table[n] = cc >>> 0;
    }
    for (let i = 0; i < buf.length; i++) {
      c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  function makeChunk(type, data) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makeChunk('IHDR', ihdrData),
    makeChunk('IDAT', idatData),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------- 辅助：创建临时目录 ---------- */

let tmpDir;
let templateDir;
let targetDir;

function setup() {
  tmpDir = makeTmpDir('ok-save-test');
  templateDir = path.join(tmpDir, 'ok_templates');
  targetDir = path.join(tmpDir, 'assets');
  fs.mkdirSync(templateDir, { recursive: true });
  fs.mkdirSync(targetDir, { recursive: true });
}

function teardown() {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
}

function nativeSourceFixture() {
  const image = createPng(10, 10, 17, 33, 65);
  const source = {
    images: [{ id: 3, file_name: 'source.png', width: 10, height: 10 }],
    annotations: [{ id: 4, image_id: 3, category_id: 5, bbox: [1, 2, 3, 4], area: 12, iscrowd: 0 }],
    categories: [{ id: 5, name: 'label', supercategory: '' }],
  };
  const coco = path.join(templateDir, 'coco_annotations.json');
  fs.writeFileSync(path.join(templateDir, 'source.png'), image);
  fs.writeFileSync(coco, JSON.stringify(source));
  return { source, image, coco };
}

function savedFiles(directory) {
  const result = new Map();
  if (fs.existsSync(directory)) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        for (const [name, bytes] of savedFiles(file)) result.set(path.join(entry.name, name), bytes);
      } else result.set(entry.name, fs.readFileSync(file));
    }
  }
  return result;
}

async function test_nativePackedRejectsNonPngPages() {
  setup();
  try {
    const fixture = nativeSourceFixture();
    fs.mkdirSync(path.join(targetDir, 'images'));
    fs.writeFileSync(path.join(targetDir, 'images', 'previous.png'), 'previous image');
    fs.writeFileSync(path.join(targetDir, 'coco_annotations.json'), 'previous COCO');
    const before = savedFiles(targetDir);
    const jpeg = require('jpeg-js').encode({ width: 10, height: 10, data: Buffer.alloc(10 * 10 * 4, 255) }, 90).data;
    assert(require('../out/imageDecode').decodeRgba(jpeg).width === 10, 'wrong-container fixture is a decodable matching-size JPEG');
    const data = new TemplateAssetData(tmpDir, undefined, async request => {
      await renderTemplateFixture(request);
      fs.writeFileSync(path.join(request.outputDirectory, 'images', '3.png'), jpeg);
    });
    data.load();
    await require('node:assert/strict').rejects(data.saveToAssets(targetDir), /Packed template output is incomplete/);
    const after = savedFiles(targetDir);
    assert(after.size === before.size, 'invalid native container leaves no new public files');
    for (const [name, bytes] of before) assert(after.get(name)?.equals(bytes), 'invalid native container preserves ' + name);
    assert(fs.readFileSync(path.join(templateDir, 'source.png')).equals(fixture.image), 'invalid native container preserves the source');
  } finally { teardown(); }
}

async function test_nativePackedDoesNotOpenNonRegularHistory() {
  for (const kind of ['directory', 'fifo']) {
    if (kind === 'fifo' && process.platform === 'win32') continue;
    setup();
    const originalOpen = fs.openSync;
    try {
      nativeSourceFixture();
      const history = path.join(targetDir, 'coco_annotations.json');
      if (kind === 'directory') fs.mkdirSync(history);
      else {
        const result = require('child_process').spawnSync('mkfifo', [history], { timeout: 1000 });
        assert(result.status === 0, 'create a real FIFO history fixture');
      }
      const before = fs.lstatSync(history);
      let opened = 0, rendered = 0;
      fs.openSync = function(file, ...args) {
        if (file === history) { opened++; throw new Error('non-regular history must not be opened'); }
        return originalOpen.call(fs, file, ...args);
      };
      const data = new TemplateAssetData(tmpDir, undefined, async () => { rendered++; });
      data.load();
      await require('node:assert/strict').rejects(data.saveToAssets(targetDir), /not a regular file/);
      assert(opened === 0 && rendered === 0, 'reject non-regular history before open or renderer');
      assert(fs.lstatSync(history).ino === before.ino, 'preserve the non-regular target instead of replacing it');
      assert(fs.readdirSync(targetDir).join(',') === 'coco_annotations.json', 'no staging remains after early rejection');
    } finally { fs.openSync = originalOpen; teardown(); }
  }
}

async function test_packedProtectsSourcesRegisteredDuringExport() {
  for (const phase of ['renderer', 'before-commit', 'memory', 'after-source-guard']) {
    setup();
    try {
      targetDir = path.join(templateDir, 'runtime');
      fs.mkdirSync(targetDir);
      const fixture = nativeSourceFixture();
      const data = new TemplateAssetData(tmpDir, undefined, renderTemplateFixture);
      data.load();
      await data.saveToAssets(targetDir, true, 'labels.py');
      const oldFiles = savedFiles(targetDir);
      const enumFile = path.join(tmpDir, 'labels.py'), oldEnum = fs.readFileSync(enumFile);
      const newSource = path.join(targetDir, 'images', '9.png');
      const newImage = createPng(10, 10, 91, 22, 6);
      let expectedSource = fs.readFileSync(fixture.coco);
      const registerSource = () => {
        fs.writeFileSync(newSource, newImage);
        const image = { id: 9, file_name: 'runtime/images/9.png', width: 10, height: 10 };
        if (phase === 'memory') data.data.images.push(image);
        else {
          const edited = structuredClone(fixture.source);
          edited.images.push(image);
          expectedSource = Buffer.from(JSON.stringify(edited));
          fs.writeFileSync(fixture.coco, expectedSource);
        }
      };
      data.renderTemplates = async request => {
        await renderTemplateFixture(request);
        if (phase === 'renderer' || phase === 'memory') registerSource();
      };
      const beforeCommit = phase === 'before-commit' ? async () => registerSource()
        : phase === 'after-source-guard' ? async () => { queueMicrotask(() => queueMicrotask(registerSource)); } : undefined;
      const publication = data.saveToAssets(targetDir, true, 'labels.py', undefined, undefined, undefined,
        'packed', undefined, undefined, beforeCommit);
      // With no async boundary after the source guard, this registration runs after
      // the synchronous commit and must survive the old-images backup cleanup.
      if (phase === 'after-source-guard') await publication;
      else await require('node:assert/strict').rejects(publication, /annotation source changed during export/);
      for (const [name, bytes] of oldFiles) assert(fs.readFileSync(path.join(targetDir, name)).equals(bytes), phase + ': preserve previous ' + name);
      assert(fs.readFileSync(newSource).equals(newImage), phase + ': keep the newly registered source image');
      assert(fs.readFileSync(fixture.coco).equals(expectedSource), phase + ': keep the current authoring COCO');
      assert(fs.readFileSync(enumFile).equals(oldEnum), phase + ': preserve the existing enum');
      assert(fs.readFileSync(path.join(templateDir, 'source.png')).equals(fixture.image), phase + ': preserve the original source image');
      assert(!fs.readdirSync(targetDir).some(name => name.startsWith('.ok-')), phase + ': remove private staging');
    } finally { teardown(); }
  }
}

async function test_sourceDirectoryAliasesStayBoundWithSharedCoco() {
  for (const format of ['packed', 'split']) for (const phase of ['snapshot-read', 'renderer-start', 'before-commit']) {
    setup();
    const originalOpen = fs.openSync;
    try {
      const fixture = nativeSourceFixture();
      const first = path.join(tmpDir, 'first-source'), second = path.join(tmpDir, 'second-source');
      const sharedCoco = path.join(tmpDir, 'shared-coco.json');
      fs.renameSync(templateDir, first);
      fs.mkdirSync(second);
      fs.renameSync(path.join(first, 'coco_annotations.json'), sharedCoco);
      try {
        for (const directory of [first, second]) fs.symlinkSync(sharedCoco, path.join(directory, 'coco_annotations.json'));
      } catch (error) {
        if (['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(error.code)) {
          console.log('[SKIP] shared-COCO source alias regression: file symlinks are unavailable');
          return;
        }
        throw error;
      }
      const otherImage = createPng(10, 10, 91, 22, 6);
      fs.writeFileSync(path.join(second, 'source.png'), otherImage);
      fs.symlinkSync(first, templateDir, 'junction');
      const data = new TemplateAssetData(tmpDir, undefined, renderTemplateFixture);
      data.load();
      // A stable source-directory alias remains supported in both formats.
      await data.saveToAssets(targetDir, false, undefined, undefined, undefined, undefined, format);
      const before = savedFiles(targetDir), sourceBytes = fs.readFileSync(sharedCoco);
      const physicalFirst = fs.realpathSync.native(first), physicalCoco = fs.realpathSync.native(sharedCoco);
      let redirected = false, renderedSource;
      const redirect = () => {
        fs.unlinkSync(templateDir);
        fs.symlinkSync(second, templateDir, 'junction');
        redirected = true;
        assert(fs.realpathSync.native(path.join(templateDir, 'coco_annotations.json')) === physicalCoco,
          'COCO identity stays exactly the same while the screenshot directory changes');
      };
      if (phase === 'snapshot-read') fs.openSync = function(file, ...args) {
        const descriptor = originalOpen.call(fs, file, ...args);
        if (file === physicalCoco && !redirected) redirect();
        return descriptor;
      };
      data.renderTemplates = async request => {
        if (phase === 'renderer-start') redirect();
        renderedSource = request.sourceDirectory;
        await renderTemplateFixture(request);
      };
      await require('node:assert/strict').rejects(data.saveToAssets(targetDir, false, undefined, undefined, undefined, undefined,
        format, undefined, undefined, phase === 'before-commit' ? async () => redirect() : undefined), /annotation source changed during export/);
      assert(redirected, phase + ': exercise the source-directory retarget');
      assert(renderedSource === physicalFirst, phase + ': native rendering uses the initially bound physical directory');
      const after = savedFiles(targetDir);
      assert(after.size === before.size, phase + ': source retarget leaves no extra output');
      for (const [name, bytes] of before) assert(after.get(name)?.equals(bytes), phase + ': preserve published ' + name);
      assert(fs.readFileSync(path.join(first, 'source.png')).equals(fixture.image), phase + ': preserve the original source pixels');
      assert(fs.readFileSync(path.join(second, 'source.png')).equals(otherImage), phase + ': preserve the replacement source pixels');
      assert(fs.readFileSync(sharedCoco).equals(sourceBytes), phase + ': preserve shared source metadata');
    } finally { fs.openSync = originalOpen; teardown(); }
  }
}

async function test_splitRejectsSourceChangesBeforeCommit() {
  setup();
  try {
    const fixture = nativeSourceFixture();
    const data = new TemplateAssetData(tmpDir, undefined, renderTemplateFixture);
    data.load();
    await data.saveToAssets(targetDir, false, undefined, undefined, undefined, undefined, 'split');
    const before = savedFiles(targetDir);
    const changed = Buffer.from(JSON.stringify({ ...fixture.source, info: { editor: 'new revision' } }));
    await require('node:assert/strict').rejects(data.saveToAssets(targetDir, false, undefined, undefined, undefined, undefined,
      'split', undefined, undefined, async () => fs.writeFileSync(fixture.coco, changed)), /annotation source changed during export/);
    const after = savedFiles(targetDir);
    assert(after.size === before.size, 'source change does not add or remove Split output');
    for (const [name, bytes] of before) assert(after.get(name)?.equals(bytes), 'source change preserves Split ' + name);
    assert(fs.readFileSync(fixture.coco).equals(changed), 'keep the newly saved source revision');
  } finally { teardown(); }
}

async function test_imageOnlyChangesBeforeCommitPreservePublishedOutput() {
  for (const format of ['packed', 'split']) {
    setup();
    try {
      const fixture = nativeSourceFixture();
      const data = new TemplateAssetData(tmpDir, undefined, renderTemplateFixture);
      data.load();
      await data.saveToAssets(targetDir, true, 'labels.py', undefined, undefined, undefined, format);
      const before = savedFiles(targetDir), sourceCoco = fs.readFileSync(fixture.coco);
      const enumFile = path.join(tmpDir, 'labels.py'), enumBytes = fs.readFileSync(enumFile);
      const replacement = createPng(10, 10, 91, 22, 6);
      await require('node:assert/strict').rejects(data.saveToAssets(targetDir, true, 'labels.py', undefined,
        undefined, undefined, format, undefined, undefined,
        async () => fs.writeFileSync(path.join(templateDir, 'source.png'), replacement)), /annotation source changed during export/);
      const after = savedFiles(targetDir);
      assert(after.size === before.size, format + ': image replacement leaves no extra output or staging');
      for (const [name, bytes] of before) assert(after.get(name)?.equals(bytes), format + ': preserve published ' + name);
      assert(fs.readFileSync(enumFile).equals(enumBytes), format + ': preserve the previous enum');
      assert(fs.readFileSync(fixture.coco).equals(sourceCoco), format + ': source COCO was never changed');
      assert(fs.readFileSync(path.join(templateDir, 'source.png')).equals(replacement), format + ': keep the new source pixels');
    } finally { teardown(); }
  }
}

async function test_projectSwitchWithSharedCocoKeepsOriginalExport() {
  for (const format of ['packed', 'split']) {
    setup();
    try {
      const fixture = nativeSourceFixture();
      const otherProject = path.join(tmpDir, 'other-project');
      const otherSource = path.join(otherProject, 'ok_templates');
      fs.mkdirSync(otherSource, { recursive: true });
      try { fs.symlinkSync(fixture.coco, path.join(otherSource, 'coco_annotations.json')); }
      catch (error) {
        if (['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(error.code)) {
          console.log('[SKIP] shared-COCO project switch: file symlinks are unavailable');
          return;
        }
        throw error;
      }
      const otherImage = createPng(10, 10, 91, 22, 6);
      fs.writeFileSync(path.join(otherSource, 'source.png'), otherImage);
      const sourceCoco = fs.readFileSync(fixture.coco);
      let rendered;
      const data = new TemplateAssetData(tmpDir, undefined, async request => {
        await renderTemplateFixture(request);
        rendered = savedFiles(request.outputDirectory);
      });
      data.load();
      await data.saveToAssets(targetDir, false, undefined, undefined, undefined, undefined, format,
        undefined, undefined, async () => {
          data.setRoot(otherProject);
          data.load();
          data.data.images.push({ id: 9, file_name: '9.png', width: 10, height: 10 });
        });
      const published = savedFiles(format === 'split' ? path.join(targetDir, 'templates') : targetDir);
      assert(published.size === rendered.size, format + ': publish the complete original native result');
      for (const [name, bytes] of rendered) assert(published.get(name)?.equals(bytes), format + ': keep the original project pixels in ' + name);
      assert(data.data.images.some(image => image.id === 9), format + ': retain the other project memory edit');
      assert(fs.readFileSync(fixture.coco).equals(sourceCoco), format + ': preserve the shared COCO');
      assert(fs.readFileSync(path.join(templateDir, 'source.png')).equals(fixture.image), format + ': preserve original source pixels');
      assert(fs.readFileSync(path.join(otherSource, 'source.png')).equals(otherImage), format + ': preserve other source pixels');
    } finally { teardown(); }
  }
}

async function test_nativeStagingOwnsPublishedBytesAndPreservesSource() {
  setup();
  try {
    fs.writeFileSync(path.join(templateDir, 'source.png'), createPng(10, 10, 17, 33, 65));
    const sourceData = {
      info: { description: 'original authoring metadata', revision: 12 },
      licenses: [{ id: 4, name: 'project assets' }],
      images: [{ id: 31, file_name: 'source.png', width: 10, height: 10 }],
      annotations: [{ id: 71, image_id: 31, category_id: 9, bbox: [1, 2, 3, 4], area: 12, iscrowd: 0 }],
      categories: [{ id: 9, name: 'native_label', supercategory: '' }],
    };
    const sourceJson = JSON.stringify(sourceData, null, 2);
    const expectedData = structuredClone(sourceData);
    expectedData.annotations[0].bbox = [2, 1, 4, 3];
    const previousJson = JSON.stringify({ images: [{ id: 31, file_name: 'images/8.png', width: 10, height: 10 }], annotations: [], categories: [] });
    fs.writeFileSync(path.join(templateDir, 'coco_annotations.json'), sourceJson);
    fs.writeFileSync(path.join(targetDir, 'coco_annotations.json'), previousJson);
    let captured;
    let generatedJson;
    let generatedPng;
    const data = new TemplateAssetData(tmpDir, undefined, async (request, context) => {
      captured = { request, context };
      assert(request.previousCoco === previousJson, 'pass the exact existing COCO to native staging');
      assert(context.projectRoot === tmpDir, 'bind the exporter to the original source project');
      assert(JSON.stringify(request.data) === JSON.stringify(expectedData), 'delegate loaded metadata and IDs with the current unsaved annotation edits');
      assert(request.outputDirectory !== targetDir, 'never pass public assets to the native exporter');
      assert(fs.readFileSync(path.join(targetDir, 'coco_annotations.json'), 'utf8') === previousJson, 'public output is untouched during native generation');
      await renderTemplateFixture(request);
      generatedJson = fs.readFileSync(path.join(request.outputDirectory, 'coco_annotations.json'));
      generatedPng = fs.readFileSync(path.join(request.outputDirectory, 'images', '31.png'));
    });
    data.load();
    data.data.annotations[0].bbox = [...expectedData.annotations[0].bbox];
    await data.saveToAssets(targetDir);
    assert(captured.request.format === 'packed', 'the native format is explicit');
    assert(captured.request.sourceHashes['31'].length === 64, 'native snapshot receives a source content hash');
    assert(fs.readFileSync(path.join(targetDir, 'coco_annotations.json')).equals(generatedJson), 'publish the exact native JSON without reformatting or renumbering');
    assert(JSON.stringify(JSON.parse(generatedJson).info) === JSON.stringify(sourceData.info), 'loaded top-level info reaches native output');
    assert(JSON.stringify(JSON.parse(generatedJson).licenses) === JSON.stringify(sourceData.licenses), 'loaded top-level licenses reach native output');
    assert(fs.readFileSync(path.join(targetDir, 'images', '31.png')).equals(generatedPng), 'publish the exact native image bytes without re-encoding');
    assert(fs.readFileSync(path.join(templateDir, 'coco_annotations.json'), 'utf8') === sourceJson, 'source authoring data remains unchanged');
    assert(!fs.existsSync(captured.request.outputDirectory), 'private staging is removed after publication');
  } finally { teardown(); }
}

async function test_nativeFailureKeepsPublishedOutput() {
  setup();
  try {
    fs.writeFileSync(path.join(templateDir, 'source.png'), createPng(10, 10, 17, 33, 65));
    const sourceData = {
      images: [{ id: 3, file_name: 'source.png', width: 10, height: 10 }],
      annotations: [{ id: 4, image_id: 3, category_id: 5, bbox: [1, 2, 3, 4], area: 12, iscrowd: 0 }],
      categories: [{ id: 5, name: 'label', supercategory: '' }],
    };
    fs.writeFileSync(path.join(templateDir, 'coco_annotations.json'), JSON.stringify(sourceData));
    fs.mkdirSync(path.join(targetDir, 'images'));
    fs.writeFileSync(path.join(targetDir, 'images', 'previous.png'), 'previous image');
    fs.writeFileSync(path.join(targetDir, 'coco_annotations.json'), 'previous COCO');
    const data = new TemplateAssetData(tmpDir, undefined, async request => {
      fs.mkdirSync(request.outputDirectory);
      fs.writeFileSync(path.join(request.outputDirectory, 'partial'), 'unfinished native output');
      throw new Error('native exporter failed');
    });
    data.load();
    let failed = false;
    try { await data.saveToAssets(targetDir); } catch (error) { failed = error.message === 'native exporter failed'; }
    assert(failed, 'propagate native failure instead of using a legacy encoder');
    assert(fs.readFileSync(path.join(targetDir, 'images', 'previous.png'), 'utf8') === 'previous image', 'previous image is preserved');
    assert(fs.readFileSync(path.join(targetDir, 'coco_annotations.json'), 'utf8') === 'previous COCO', 'previous COCO is preserved');
    assert(fs.readdirSync(targetDir).sort().join(',') === 'coco_annotations.json,images', 'remove failed private staging');
  } finally { teardown(); }
}

async function test_enumPathOutsideWorkspaceRejectedBeforeWriting() {
  setup();
  const outsideDir = path.join(path.dirname(tmpDir), `${path.basename(tmpDir)}-outside`);
  const outside = path.join(outsideDir, 'LabelEnum.py');
  try {
    fs.writeFileSync(path.join(templateDir, 'coco_annotations.json'), JSON.stringify({
      images: [], annotations: [], categories: [],
    }));
    const data = new TemplateAssetData(tmpDir, undefined, renderTemplateFixture);
    data.load();
    let rejected = false;
    try {
      await data.saveToAssets(targetDir, true, outside);
    } catch (error) {
      rejected = String(error).includes('workspace root');
    }
    assert(rejected, 'an enum path outside the workspace should be rejected');
    assert(!fs.existsSync(outside), 'the outside enum file must not be generated');
    assert(!fs.existsSync(path.join(targetDir, 'coco_annotations.json')), 'validation should happen before export writes');
    console.log('[PASS] test_enumPathOutsideWorkspaceRejectedBeforeWriting');
  } finally {
    fs.rmSync(outsideDir, { recursive: true, force: true });
    teardown();
  }
}

/* ========== 测试 10：标注交换一次保存，写入失败时完整回滚 ========== */

async function test_annotationSwapPersistsOrRollsBack() {
  setup();
  const cocoPath = path.join(templateDir, 'coco_annotations.json');
  const imageA = path.join(templateDir, 'a.png');
  const imageB = path.join(templateDir, 'b.png');
  const originalRename = fs.renameSync;
  try {
    const initial = {
      images: [
        { id: 1, file_name: 'a.png', width: 100, height: 100 },
        { id: 2, file_name: 'b.png', width: 200, height: 100 },
      ],
      annotations: [
        { id: 1, image_id: 1, category_id: 1, bbox: [1, 2, 3, 4], area: 12, iscrowd: 0 },
        { id: 2, image_id: 2, category_id: 2, bbox: [5, 6, 7, 8], area: 56, iscrowd: 0 },
      ],
      categories: [
        { id: 1, name: 'first', supercategory: '' },
        { id: 2, name: 'second', supercategory: '' },
      ],
    };
    fs.writeFileSync(cocoPath, JSON.stringify(initial));
    const data = new TemplateAssetData(tmpDir, undefined, renderTemplateFixture);
    data.load();

    const swapped = data.swapAnnotationsForImages(
      imageA, imageB,
      [{ category: 'second', x: 10, y: 12, w: 14, h: 16 }],
      [{ category: 'first', x: 2, y: 4, w: 6, h: 8 }],
    );
    assert(swapped, 'registered images should swap');
    const persisted = JSON.parse(fs.readFileSync(cocoPath, 'utf-8'));
    assert(persisted.annotations.length === 2, 'both annotations should be saved together');
    assert(persisted.annotations.find((a) => a.image_id === 1).category_id === 2,
      'A should receive B\'s category with its original ID');
    assert(persisted.annotations.find((a) => a.image_id === 2).category_id === 1,
      'B should receive A\'s category with its original ID');
    assert(JSON.stringify(persisted) === JSON.stringify(data.data), 'memory should match disk');

    let attempts = 0;
    fs.renameSync = (...args) => {
      attempts++;
      if (attempts < 3) {
        const error = new Error('temporary lock');
        error.code = 'EPERM';
        throw error;
      }
      return originalRename(...args);
    };
    assert(data.swapAnnotationsForImages(imageA, imageB, [], []), 'transient lock should be retried');
    assert(attempts === 3, `transient lock should take 3 attempts, got ${attempts}`);

    const beforeFailure = fs.readFileSync(cocoPath, 'utf-8');
    const inMemoryBeforeFailure = data.data;
    attempts = 0;
    fs.renameSync = () => {
      attempts++;
      const error = new Error('persistent lock');
      error.code = 'EBUSY';
      throw error;
    };
    let failed = false;
    try {
      data.swapAnnotationsForImages(
        imageA, imageB,
        [{ category: 'new-category', x: 1, y: 1, w: 1, h: 1 }],
        [],
      );
    } catch (error) {
      failed = String(error).includes('persistent lock');
    }
    assert(failed, 'save failure should reach the caller');
    assert(attempts === 4, `persistent lock should stop after 4 attempts, got ${attempts}`);
    assert(fs.readFileSync(cocoPath, 'utf-8') === beforeFailure, 'failed save must preserve disk data');
    assert(data.data === inMemoryBeforeFailure, 'failed save must restore the in-memory data');
    assert(!fs.readdirSync(templateDir).some((name) => name.endsWith('.tmp')),
      'failed save should remove its temporary file');

    attempts = 0;
    fs.renameSync = () => {
      attempts++;
      const error = new Error('non-transient failure');
      error.code = 'EIO';
      throw error;
    };
    let nonTransientFailure;
    try { data.swapAnnotationsForImages(imageA, imageB, [], []); }
    catch (error) { nonTransientFailure = error; }
    assert(String(nonTransientFailure).includes('non-transient failure'),
      'non-transient error should propagate');
    assert(attempts === 1, `non-transient error should not be retried, got ${attempts}`);
    assert(data.data === inMemoryBeforeFailure, 'non-transient failure must restore memory');
    assert(data.swapAnnotationsForImages(imageA, imageA, [], []) === false,
      'same-image swap should be rejected without writing');
    console.log('[PASS] test_annotationSwapPersistsOrRollsBack');
  } finally {
    fs.renameSync = originalRename;
    teardown();
  }
}

/* ========== 测试 11：同名不同扩展名不能把另一张图的标注当作交换输入 ========== */

async function test_annotationSwapUsesExactFileName() {
  setup();
  const cocoPath = path.join(templateDir, 'coco_annotations.json');
  try {
    const initial = {
      images: [
        { id: 1, file_name: 'same.png', width: 100, height: 100 },
        { id: 2, file_name: 'same.jpg', width: 100, height: 100 },
        { id: 3, file_name: 'other.png', width: 100, height: 100 },
      ],
      annotations: [
        { id: 1, image_id: 1, category_id: 1, bbox: [1, 1, 10, 10], area: 100, iscrowd: 0 },
        { id: 2, image_id: 2, category_id: 2, bbox: [2, 2, 10, 10], area: 100, iscrowd: 0 },
      ],
      categories: [
        { id: 1, name: 'png-mark', supercategory: '' },
        { id: 2, name: 'jpg-mark', supercategory: '' },
      ],
    };
    fs.writeFileSync(cocoPath, JSON.stringify(initial));
    const data = new TemplateAssetData(tmpDir, undefined, renderTemplateFixture);
    data.load();
    const jpg = path.join(templateDir, 'same.jpg');
    const png = path.join(templateDir, 'same.png');
    const other = path.join(templateDir, 'other.png');
    assert(data.getSwapImageEntry(jpg)?.id === 2, 'swap lookup must select the JPG entry');
    assert(data.getAnnotationsForImage(jpg, true)[0]?.categoryName === 'jpg-mark',
      'swap boxes must come from the selected JPG');
    assert(data.swapAnnotationsForImages(jpg, other,
      [{ category: 'new-mark', x: 3, y: 3, w: 3, h: 3 }], []), 'exactly registered images should swap');
    const saved = JSON.parse(fs.readFileSync(cocoPath, 'utf-8'));
    assert(saved.annotations.some((ann) => ann.image_id === 1 && ann.category_id === 1),
      'PNG annotations must remain unchanged');
    assert(!data.getSwapImageEntry(path.join(templateDir, 'same.bmp')),
      'an unregistered same-stem file must not resolve to another image');
    assert(data.swapAnnotationsForImages(path.join(templateDir, 'same.bmp'), png, [], []) === false,
      'an unregistered same-stem file must not write annotations');
    const bmp = path.join(templateDir, 'same.bmp');
    fs.writeFileSync(bmp, createPng(20, 10, 1, 2, 3));
    assert(data.setAnnotationsForImage(bmp, [
      { category: 'bmp-only', x: 1, y: 1, w: 2, h: 2 },
    ]), 'same stem with another extension must be registered on its own');
    data.save();
    const afterDraw = JSON.parse(fs.readFileSync(cocoPath, 'utf-8'));
    assert(afterDraw.annotations.some((ann) => ann.image_id === 1 && ann.category_id === 1),
      'drawing on another extension must not replace the PNG boxes');
    const bmpEntry = afterDraw.images.find((img) => img.file_name === 'same.bmp');
    assert(bmpEntry && afterDraw.annotations.some((ann) => ann.image_id === bmpEntry.id),
      'the new extension keeps its own box');
    data.deleteImage(bmp);
    const afterDelete = JSON.parse(fs.readFileSync(cocoPath, 'utf-8'));
    assert(afterDelete.images.some((img) => img.file_name === 'same.png'),
      'deleting one extension must leave the other image record');
    assert(afterDelete.annotations.some((ann) => ann.image_id === 1),
      'deleting one extension must leave the other image boxes');
    assert(!afterDelete.images.some((img) => img.file_name === 'same.bmp'),
      'deleting the new extension removes only that record');
    assert(afterDelete.images.some((img) => img.file_name === 'same.jpg'),
      'deleting the bmp must leave the JPG record');
    assert(afterDelete.annotations.some((ann) => ann.image_id === 1),
      'the PNG boxes survive deleting another extension');
    console.log('[PASS] test_annotationSwapUsesExactFileName');
  } finally {
    teardown();
  }
}

/* ========== 测试 12：大小写回退只接受同一真实文件，尺寸回退也按所选文件取 ========== */

async function test_annotationSwapFallbackRequiresSameFile() {
  setup();
  const cocoPath = path.join(templateDir, 'coco_annotations.json');
  try {
    fs.writeFileSync(cocoPath, JSON.stringify({
      images: [
        { id: 1, file_name: 'shot.png', width: 40, height: 30 },
        { id: 2, file_name: 'ghost.png', width: 40, height: 30 },
        { id: 3, file_name: 'size.png', width: 10, height: 10 },
        { id: 4, file_name: 'size.jpg', width: 50, height: 40 },
      ],
      annotations: [],
      categories: [],
    }));
    const shot = path.join(templateDir, 'Shot.png');
    fs.writeFileSync(shot, 'not an image');
    fs.writeFileSync(path.join(templateDir, 'size.jpg'), 'not an image');
    const data = new TemplateAssetData(tmpDir, undefined, renderTemplateFixture);
    data.load();

    // Only a case-insensitive disk makes `shot.png` the same file as `Shot.png`.
    const caseInsensitiveDisk = fs.existsSync(path.join(templateDir, 'shot.png'));
    assert((data.getSwapImageEntry(shot)?.id === 1) === caseInsensitiveDisk,
      'case fallback must follow whether both names resolve to the same file');
    assert(data.getSwapImageEntry(path.join(templateDir, 'Ghost.png')) === undefined,
      'case fallback must reject a COCO entry without the selected file behind it');
    const size = data.resolveImageSize(path.join(templateDir, 'size.jpg'));
    assert(size?.width === 50 && size?.height === 40,
      `size fallback must use the selected file's COCO entry, got ${JSON.stringify(size)}`);
    console.log('[PASS] test_annotationSwapFallbackRequiresSameFile');
  } finally {
    teardown();
  }
}

/* ========== 测试 13：没登记进标注文件的图也能交换，空的一侧交换后仍是空的 ========== */

async function test_annotationSwapRegistersImageWithoutBoxes() {
  setup();
  const cocoPath = path.join(templateDir, 'coco_annotations.json');
  try {
    fs.writeFileSync(cocoPath, JSON.stringify({
      images: [{ id: 1, file_name: 'a.png', width: 100, height: 50 }],
      annotations: [
        { id: 1, image_id: 1, category_id: 1, bbox: [1, 2, 3, 4], area: 12, iscrowd: 0 },
      ],
      categories: [{ id: 1, name: 'mark', supercategory: '' }],
    }));
    const data = new TemplateAssetData(tmpDir, undefined, renderTemplateFixture);
    data.load();
    const registered = path.join(templateDir, 'a.png');
    const fresh = path.join(templateDir, 'fish_ok_page.png');
    const swapped = data.swapAnnotationsForImages(
      fresh,
      registered,
      [{ category: 'mark', x: 10, y: 20, w: 30, h: 40 }],
      [],
      { width: 1920, height: 1080 },
      { width: 100, height: 50 },
    );
    assert(swapped, 'an image that is only on disk should still swap');
    const saved = JSON.parse(fs.readFileSync(cocoPath, 'utf-8'));
    const fish = saved.images.find((img) => img.file_name === 'fish_ok_page.png');
    assert(fish && fish.width === 1920 && fish.height === 1080, 'the new image is recorded with its real size');
    assert(saved.annotations.length === 1 && saved.annotations[0].image_id === fish.id,
      'the boxes move onto the previously empty image');
    assert(!saved.annotations.some((ann) => ann.image_id === 1), 'the other image is left with no boxes');
    console.log('[PASS] test_annotationSwapRegistersImageWithoutBoxes');
  } finally {
    teardown();
  }
}

/* ========== 测试 14：没登记的图上画框会补登记并写入标注 ========== */

async function test_setAnnotationsRegistersMissingImage() {
  setup();
  const cocoPath = path.join(templateDir, 'coco_annotations.json');
  try {
    fs.writeFileSync(cocoPath, JSON.stringify({ images: [], annotations: [], categories: [] }));
    fs.writeFileSync(path.join(templateDir, 'fish_ok_page.png'), createPng(80, 40, 10, 20, 30));
    const data = new TemplateAssetData(tmpDir, undefined, renderTemplateFixture);
    data.load();
    const image = path.join(templateDir, 'fish_ok_page.png');
    assert(data.setAnnotationsForImage(image, [{ category: 'hook', x: 1, y: 2, w: 3, h: 4 }]),
      'drawing on an unregistered image should save');
    data.save();
    const saved = JSON.parse(fs.readFileSync(cocoPath, 'utf-8'));
    const fish = saved.images.find((img) => img.file_name === 'fish_ok_page.png');
    assert(fish && fish.width === 80 && fish.height === 40, 'the image is registered from its header');
    assert(saved.annotations.length === 1 && saved.annotations[0].image_id === fish.id,
      'the new box is stored on that image');
    assert(saved.categories.some((cat) => cat.name === 'hook'), 'the category is created');
    console.log('[PASS] test_setAnnotationsRegistersMissingImage');
  } finally {
    teardown();
  }
}

/* ========== 测试 15：导入图片不写 coco_annotations.json ========== */

async function test_importImageLeavesCocoUntouched() {
  setup();
  const cocoPath = path.join(templateDir, 'coco_annotations.json');
  try {
    const existing = {
      images: [{ id: 1, file_name: '1.png', width: 10, height: 10 }],
      annotations: [],
      categories: [],
    };
    fs.writeFileSync(cocoPath, JSON.stringify(existing, null, 2));
    const before = fs.readFileSync(cocoPath, 'utf-8');
    const source = path.join(tmpDir, 'incoming.png');
    fs.writeFileSync(source, createPng(12, 8, 1, 2, 3));

    const data = new TemplateAssetData(tmpDir, undefined, renderTemplateFixture);
    data.load();
    const dst = data.importImageFile(source);
    assert(dst === path.join(templateDir, '2.png'),
      `import takes the next free number and does not reuse the COCO one, got ${dst}`);
    assert(fs.existsSync(dst), 'the imported file lands on disk');

    assert(fs.readFileSync(cocoPath, 'utf-8') === before,
      'importing an image must leave coco_annotations.json byte-identical');
    const after = JSON.parse(fs.readFileSync(cocoPath, 'utf-8'));
    assert(after.images.length === 1 && after.images[0].file_name === '1.png',
      'the imported image is not registered as a COCO image');
    console.log('[PASS] test_importImageLeavesCocoUntouched');
  } finally {
    teardown();
  }
}

/* ========== 测试 16：导入不会凭空造出标注文件 ========== */

async function test_importImageDoesNotCreateCocoFile() {
  setup();
  const cocoPath = path.join(templateDir, 'coco_annotations.json');
  try {
    const source = path.join(tmpDir, 'incoming.png');
    fs.writeFileSync(source, createPng(5, 5, 0, 0, 0));

    const data = new TemplateAssetData(tmpDir, undefined, renderTemplateFixture);
    data.load();
    assert(data.importImageFile(source), 'the import itself succeeds');
    assert(!fs.existsSync(cocoPath),
      'import must not create coco_annotations.json just because a file was copied in');
    console.log('[PASS] test_importImageDoesNotCreateCocoFile');
  } finally {
    teardown();
  }
}

/* ========== 测试 17：截图流程不再有"登记进 COCO"的入口 ========== */

async function test_screenshotFlowHasNoCocoRegistrationEntryPoint() {
  // 截图只落盘（`capture_game_window.py` 直接写文件）并刷新素材列表；COCO 图片登记
  // 的**唯一**入口是标注保存（`setAnnotationsForImage` → `ensureSwapImage`，
  // 见测试 14）。这里守住"不给截图流程重新开一个登记入口"：
  // 之前正是 `TemplateAssetData.addImageToCoco` 让每截一张图都往标注文件塞一条空记录。
  assert(TemplateAssetData.addImageToCoco === undefined,
    'the screenshot flow must not expose a static COCO registration helper');
  assert(TemplateAssetData.prototype.addScreenshot === undefined,
    'the unused base64 screenshot helper must not come back with COCO registration');
  console.log('[PASS] test_screenshotFlowHasNoCocoRegistrationEntryPoint');
}

/* ========== 运行所有测试 ========== */

async function test_deleteImageCleansAllAuthoringSourcesAndRollsBack() {
  for (const outcome of ['success', 'template-failure', 'invalid-point', 'invalid-rect']) {
    setup();
    try {
      const image = path.join(templateDir, 'a.png');
      const imageBytes = createPng(100, 100, 128, 128, 128);
      fs.writeFileSync(image, imageBytes);
      fs.writeFileSync(path.join(templateDir, 'a.jpg'), imageBytes);
      const files = ['coco_annotations.json', 'boxes.json', 'points.json'];
      const snapshots = new Map();
      for (const file of files) {
        const point = file === 'points.json';
        const template = file === 'coco_annotations.json';
        let text = JSON.stringify({
          images: [{ id: 1, file_name: 'a.png', width: 100, height: 100 }, { id: 2, file_name: 'a.jpg', width: 100, height: 100 }],
          categories: [{ id: 1, name: template ? 'button' : 'screen.first' }, { id: 2, name: template ? 'other' : 'screen.second' }],
          annotations: [
            { id: 1, image_id: 1, category_id: 1, bbox: point ? [10, 20, 0, 0] : [10, 20, 3, 4], area: point ? 0 : 12, iscrowd: 0 },
            { id: 2, image_id: 2, category_id: 2, bbox: point ? [20, 30, 0, 0] : [20, 30, 3, 4], area: point ? 0 : 12, iscrowd: 0 },
          ],
        });
        if (point) {
          const raw = JSON.parse(text);
          raw.images.push({ id: 17, file_name: '0017.png', width: 100, height: 100, note: 'reserved without annotations' });
          raw.images[1].license = 42;
          raw.annotations[1].id = 23;
          raw.annotations[1].bbox = [20.25, 30.75, 0, 0];
          raw.annotations[1].note = 'keep fractional point and metadata';
          raw.info = { description: 'retain document metadata' };
          text = JSON.stringify(raw);
        }
        if ((outcome === 'invalid-point' && point) || (outcome === 'invalid-rect' && file === 'boxes.json')) text = '{ invalid';
        fs.writeFileSync(path.join(templateDir, file), text);
        snapshots.set(file, text);
      }
      const data = new TemplateAssetData(tmpDir, undefined, renderTemplateFixture);
      data.load();
      if (outcome === 'template-failure') data.save = () => { throw new Error('injected template write failure'); };
      const deleted = data.deleteImage(image);
      assert(deleted === (outcome === 'success'), outcome + ': delete result');
      if (outcome === 'success') {
        assert(!fs.existsSync(image), 'selected image removed');
        for (const file of files) {
          const actual = JSON.parse(fs.readFileSync(path.join(templateDir, file), 'utf8'));
          assert(actual.images.every(row => row.file_name !== 'a.png'), file + ': no orphan image reference');
          assert(actual.images.some(row => row.file_name === 'a.jpg'), file + ': same-stem JPG preserved');
          assert(actual.annotations.length === 1, file + ': only the selected image annotations removed');
          if (file === 'points.json') {
            const original = JSON.parse(snapshots.get(file));
            require('assert').deepStrictEqual(actual, {
              ...original,
              images: original.images.filter(row => row.id !== 1),
              annotations: original.annotations.filter(row => row.image_id !== 1),
            }, 'Point cleanup preserves empty image reservations, fractional coordinates, IDs and metadata');
          }
        }
      } else {
        assert(fs.readFileSync(image).equals(imageBytes), 'failure retains original image bytes');
        for (const [file, text] of snapshots) assert(fs.readFileSync(path.join(templateDir, file), 'utf8') === text, file + ': failure restores exact source');
      }
    } finally { teardown(); }
  }
  console.log('[PASS] image deletion cleans all three authoring sources and rolls back on failure');
}

function test_tempBmpPromotionPreservesPixelsAndImportSemantics() {
  setup();
  try {
    const { decodeRgba } = require('../out/pngCrop');
    // 两行不同颜色，包含 BMP 行填充和自底向上的排列。
    const bmp = Buffer.alloc(54 + 24);
    bmp.write('BM'); bmp.writeUInt32LE(bmp.length, 2); bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14); bmp.writeInt32LE(3, 18); bmp.writeInt32LE(2, 22);
    bmp.writeUInt16LE(1, 26); bmp.writeUInt16LE(24, 28);
    for (let y = 0; y < 2; y++) for (let x = 0; x < 3; x++) {
      const i = 54 + y * 12 + x * 3;
      bmp[i] = 7 + x; bmp[i + 1] = 40 + y; bmp[i + 2] = 120 + x + y;
    }
    const source = path.join(tmpDir, 'shot.bmp'); fs.writeFileSync(source, bmp);
    const data = new TemplateAssetData(tmpDir, undefined, renderTemplateFixture);
    const promoted = data.importImageFile(source, true);
    assert(promoted && path.extname(promoted) === '.png', '临时 BMP 入库应转 PNG');
    const before = decodeRgba(bmp), after = decodeRgba(fs.readFileSync(promoted));
    assert(before.width === after.width && before.height === after.height && before.rgba.equals(after.rgba), '像素与尺寸必须完全一致');
    const imported = data.importImageFile(source);
    assert(path.extname(imported) === '.bmp' && fs.readFileSync(imported).equals(bmp), '普通导入保留原格式');
    assert(!fs.existsSync(path.join(templateDir, 'coco_annotations.json')), '入库不应提前登记标注');
  } finally { teardown(); }
}

async function test_enumOverwriteKeepsQuotes() {
  const strict = require('assert').strict;
  const { spawnSync } = require('child_process');
  const python = [process.env.PYTHON, 'python', 'python3'].filter(Boolean)
    .find(exe => spawnSync(exe, ['--version']).status === 0);
  strict.equal(labelEnumQuote(''), "'");
  strict.equal(labelEnumQuote(`class Labels(str, Enum):
    """
    fake = 'example'
    other = 'example'
    """
    # ignored = 'comment'
    first = "first" # 'comment'
    second: str = r"second"
    third = 'third'
`), '"');
  strict.equal(labelEnumQuote(`    a = "a"\n    b = 'b'\n`), '"');
  strict.equal(labelEnumQuote(`    a = 'a'\n    b = "b"\n`), "'");
  strict.equal(labelEnumQuote('    中文 = "中文"\n'), '"');
  strict.equal(labelEnumQuote('    ℘ = "symbol"\n    𐐀 = "non-bmp"\n'), '"');
  const labels = ['plain', 'it\'s "quoted"', 'a\\b\n\t\x07', '中文'];
  for (const originalQuote of [undefined, "'", '"']) {
    const quote = originalQuote ?? "'";
    for (const inImages of [false, true]) {
      setup();
      try {
        const enumFile = path.join(inImages ? path.join(targetDir, 'images') : tmpDir, 'Labels.py');
        fs.mkdirSync(path.dirname(enumFile), { recursive: true });
        if (originalQuote) fs.writeFileSync(enumFile, `from enum import Enum\nclass Labels(str, Enum):\n    old = ${quote}old${quote}\n`);
        fs.writeFileSync(path.join(templateDir, '1.png'), createPng(100, 100, 128, 128, 128));
        fs.writeFileSync(path.join(templateDir, 'coco_annotations.json'), JSON.stringify({
          images: [{ id: 1, file_name: '1.png', width: 100, height: 100 }],
          annotations: labels.map((_, id) => ({ id, image_id: 1, category_id: id, bbox: [id * 20, 0, 10, 10], area: 100, iscrowd: 0 })),
          categories: labels.map((name, id) => ({ id, name, supercategory: '' })),
        }));
        const data = new TemplateAssetData(tmpDir, undefined, renderTemplateFixture);
        data.load();
        await data.saveToAssets(targetDir, true, enumFile);
        const output = fs.readFileSync(enumFile, 'utf8');
        strict.equal(labelEnumQuote(output), quote, '必须从覆盖目标读取风格，而不是临时文件');
        for (const label of labels) strict.ok(output.includes(` = ${pythonStringLiteral(label, quote)}\n`));
        if (python) {
          const evaluated = spawnSync(python, ['-c', 'import json,sys; ns={}; exec(sys.stdin.read(),ns); print(json.dumps([x.value for x in ns["Labels"]],ensure_ascii=False))'], { input: output, encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
          strict.equal(evaluated.status, 0, evaluated.stderr);
          strict.deepEqual(JSON.parse(evaluated.stdout), [...labels].sort(), 'Python 实际执行后所有标签值必须保持不变');
        }
      } finally { teardown(); }
    }
  }
  if (!python) console.log('[SKIP] Python 不可用，跳过生成枚举的实际执行检查');
  console.log('[PASS] enum overwrite preserves quote style and Python values through staging');
}

const tests = [
  test_nativePackedRejectsNonPngPages,
  test_nativePackedDoesNotOpenNonRegularHistory,
  test_packedProtectsSourcesRegisteredDuringExport,
  test_sourceDirectoryAliasesStayBoundWithSharedCoco,
  test_splitRejectsSourceChangesBeforeCommit,
  test_imageOnlyChangesBeforeCommitPreservePublishedOutput,
  test_projectSwitchWithSharedCocoKeepsOriginalExport,
  test_nativeStagingOwnsPublishedBytesAndPreservesSource,
  test_nativeFailureKeepsPublishedOutput,
  test_enumOverwriteKeepsQuotes,
  test_tempBmpPromotionPreservesPixelsAndImportSemantics,
  test_deleteImageCleansAllAuthoringSourcesAndRollsBack,
  test_enumPathOutsideWorkspaceRejectedBeforeWriting,
  test_annotationSwapPersistsOrRollsBack,
  test_annotationSwapUsesExactFileName,
  test_annotationSwapFallbackRequiresSameFile,
  test_annotationSwapRegistersImageWithoutBoxes,
  test_setAnnotationsRegistersMissingImage,
  test_importImageLeavesCocoUntouched,
  test_importImageDoesNotCreateCocoFile,
  test_screenshotFlowHasNoCocoRegistrationEntryPoint,
];

let passed = 0;
let failed = 0;

// `saveToAssets` 是 **async**（迁移到 worker 线程池那次改造引入的），用例必须 `await` ——
// 否则测试读到的是"还没写出来"的输出文件，报 ENOENT（8 个用例曾因此全部静默失效，
// 后来整份测试被摘出 npm test 链；2026-09-21 修复并重新接入）。
(async () => {
for (const test of tests) {
  try {
    await test();
    passed++;
  } catch (e) {
    console.error(`[FAIL] ${test.name}: ${e.message}`);
    console.error(e.stack.split('\n').slice(0,3).join('\n'));
    failed++;
  }
}

console.log(`\n========== Results: ${passed} passed, ${failed} failed ==========`);
if (failed > 0) process.exit(1);
})();
