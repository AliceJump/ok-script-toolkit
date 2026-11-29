'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');
const zlib = require('zlib');
const out = path.resolve(__dirname, '../out');
let clockOffset = 0;
function load(name, dependencies) {
  const filename = path.join(out, name + '.js');
  const exports = {};
  const realRequire = createRequire(filename);
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    exports, Buffer, process, setImmediate, setTimeout, clearTimeout, performance,
    Date: class extends Date { static now() { return Date.now() + clockOffset; } },
    require: key => Object.hasOwn(dependencies, key) ? dependencies[key] : realRequire(key),
  }, { filename });
  return exports;
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-split-runtime-'));
const customRoot = path.join(root, 'ok_tasks');
const { resolveSplitFeatureFolders } = require('../out/splitFeaturePathPure');
const { parseSplitTemplateFilename } = require('../out/splitTemplateFormat');
let configuredFolder;
let declared = false;
let folderResolved = true;
let preferredCoco;
const mainCoco = path.join(root, 'assets/coco_annotations.json');
const customCoco = path.join(customRoot, 'assets/coco_annotations.json');
const warnings = [];
let decodeCalls = 0;
let unreadableImage;
let failedImageReads = 0;
const imageDecode = require('../out/imageDecode');
const featuresModule = load('featureData', {
  fs: { ...fs, readFileSync(file, ...args) {
    if (file === unreadableImage) {
      failedImageReads++;
      throw Object.assign(new Error('temporary image read failure'), { code: 'EIO' });
    }
    return fs.readFileSync(file, ...args);
  } },
  vscode: { window: { showWarningMessage: message => warnings.push(message) } },
  './localization': { tr: (key, values) => key.replace(/\{(\w+)\}/g, (_, name) => String(values?.[name])) },
  './projectConfig': { templatesDirectory: () => 'ok_templates' },
  './imageDecode': { ...imageDecode, decodeRgba: bytes => { decodeCalls++; return imageDecode.decodeRgba(bytes); } },
  './cocoFeaturePath': {
    cocoFeatureFiles: () => (preferredCoco && fs.existsSync(preferredCoco) ? [preferredCoco] : [mainCoco, customCoco]).filter(file => fs.existsSync(file)),
    cocoFeaturePlan: () => ({ preferred: preferredCoco }),
    splitFeatureFolders: project => resolveSplitFeatureFolders(project, configuredFolder, declared, folderResolved),
  },
});
const png = load('pngCrop', { './featureData': featuresModule });
const { FeatureData, findOkTemplateCocoEntry, findRuntimeTemplateSource, readSplitTemplateSource } = featuresModule;
const plain = value => JSON.parse(JSON.stringify(value));
function writeImage(file, width, height, color = 80) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, png.encodePngRgb(width, height, Buffer.alloc(width * height * 4, color)));
}
function pngChunk(type, bytes) {
  const chunk = Buffer.alloc(bytes.length + 12);
  chunk.writeUInt32BE(bytes.length);
  chunk.write(type, 4, 'ascii');
  bytes.copy(chunk, 8);
  let crc = 0xffffffff;
  for (const value of chunk.subarray(4, -4)) {
    crc ^= value;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, chunk.length - 4);
  return chunk;
}
function pngFixture(bitDepth, colorType, interlaced) {
  const width = 9, height = 9;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4);
  header[8] = bitDepth; header[9] = colorType; header[12] = interlaced ? 1 : 0;
  const passes = interlaced
    ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
    : [[0, 0, 1, 1]];
  const rows = [];
  for (const [x, y, stepX, stepY] of passes) {
    const passWidth = Math.ceil((width - x) / stepX), passHeight = Math.ceil((height - y) / stepY);
    rows.push(Buffer.alloc((Math.ceil(passWidth * channels * bitDepth / 8) + 1) * passHeight));
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', header),
    ...(colorType === 3 ? [pngChunk('PLTE', Buffer.from([12, 34, 56, 210, 220, 230]))] : []),
    pngChunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
function pngRow(bitDepth, samples, transparentColor) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(samples.length / 3); header.writeUInt32BE(1, 4);
  header[8] = bitDepth; header[9] = 2;
  const pixels = Buffer.alloc(1 + samples.length * bitDepth / 8);
  samples.forEach((value, index) => {
    if (bitDepth === 16) pixels.writeUInt16BE(value, 1 + index * 2);
    else pixels[1 + index] = value;
  });
  const transparency = transparentColor && Buffer.alloc(6);
  transparentColor?.forEach((value, index) => transparency.writeUInt16BE(value, index * 2));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), pngChunk('IHDR', header),
    ...(transparency ? [pngChunk('tRNS', transparency)] : []),
    pngChunk('IDAT', zlib.deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0))]);
}
function writeCoco(file, imageFile, names, bbox = [10, 20, 4, 5]) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    images: [{ id: 1, file_name: imageFile, width: 100, height: 80 }],
    categories: names.map((name, i) => ({ id: i + 1, name })),
    annotations: names.map((_, i) => ({ id: i + 1, image_id: 1, category_id: i + 1, bbox, area: bbox[2] * bbox[3], iscrowd: 0 })),
  }));
}
try {
  assert.deepStrictEqual(resolveSplitFeatureFolders(root), {
    main: path.join(root, 'assets/templates'), custom: path.join(customRoot, 'assets/templates'), mainResolved: true,
  });
  assert.strictEqual(resolveSplitFeatureFolders(root, null, true).main, undefined);
  assert.strictEqual(resolveSplitFeatureFolders(root, null, false).main, path.join(root, 'assets/templates'));
  assert.strictEqual(resolveSplitFeatureFolders(root, 'runtime/crops', true).main, path.join(root, 'runtime/crops'));
  for (const declared of [false, true]) {
    assert.deepStrictEqual(resolveSplitFeatureFolders(root, null, declared, false), {
      main: undefined, custom: path.join(customRoot, 'assets/templates'), mainResolved: false,
    }, 'an unknown source cannot fall back to the default or disable the known custom source');
  }

  const mainSplit = path.join(root, 'assets/templates/button_100x80_10_20.png');
  const customSplit = path.join(customRoot, 'assets/templates/button_100x80_40_30.png');
  const customOnly = path.join(customRoot, 'assets/templates/custom_only_100x80_40_30.png');
  writeImage(mainSplit, 4, 6, 120);
  writeImage(customSplit, 6, 7, 210);
  writeImage(customOnly, 6, 7, 220);
  writeImage(path.join(root, 'assets/images/1.png'), 100, 80);
  writeImage(path.join(customRoot, 'assets/images/1.png'), 100, 80);
  writeCoco(mainCoco, 'images/1.png', ['button']);
  writeCoco(customCoco, 'images/1.png', ['button', 'custom_only']);
  const mainSource = path.join(root, 'ok_templates/original.png');
  const customSource = path.join(customRoot, 'ok_templates/custom.png');
  writeImage(mainSource, 100, 80);
  writeImage(customSource, 100, 80);
  const mainAuthoring = path.join(root, 'ok_templates/coco_annotations.json');
  const customAuthoring = path.join(customRoot, 'ok_templates/coco_annotations.json');
  writeCoco(mainAuthoring, 'original.png', ['button', 'from_main'], [10.5, 20.5, 4, 5]);
  writeCoco(customAuthoring, 'custom.png', ['button', 'custom_only'], [40, 30, 6, 7]);
  const mainToCustom = path.join(customRoot, 'assets/templates/from_main_100x80_10_20.png');
  writeImage(mainToCustom, 4, 6);
  const sourceBytes = fs.readFileSync(mainAuthoring, 'utf8');
  const data = new FeatureData(root);
  data.refresh(true);
  const button = data.entry('button');
  assert.strictEqual(button.imagePath, mainSplit, 'main Split overrides its COCO and custom-script assets');
  assert.deepStrictEqual(plain(button.bbox), [0, 0, 4, 6], 'preview geometry is local to the cropped PNG');
  assert.strictEqual(button.sourceRoot, root);
  assert.deepStrictEqual(plain(button.referenceGeometry), parseSplitTemplateFilename(path.basename(mainSplit)),
    'Split provenance is recorded by the loader rather than inferred by each consumer');
  assert.strictEqual(data.entry('custom_only').sourceRoot, customRoot);
  const original = findRuntimeTemplateSource(root, 'button', button.imagePath);
  assert.strictEqual(original.imagePath, mainSource);
  assert.strictEqual(original.sourceRoot, root);
  assert.strictEqual(original.sourceCocoPath, mainAuthoring);
  assert.deepStrictEqual(plain(original.bbox), [10, 20, 4, 6], 'original preview retains Python-rounded source endpoints');
  assert.deepStrictEqual(plain(findOkTemplateCocoEntry(root, 'button').bbox), [11, 21, 4, 5],
    'legacy original lookup keeps per-component Math.round instead of Python-rounded endpoints');
  assert.deepStrictEqual(plain(findRuntimeTemplateSource(root, 'button', path.join(root, 'assets/images/1.png')).bbox), [11, 21, 4, 5],
    'packed lookup uses the same legacy geometry even after the Split index has been cached');
  assert.deepStrictEqual(plain(findRuntimeTemplateSource(root, 'button', mainSplit).bbox), [10, 20, 4, 6],
    'packed and Split reverse-lookup cache entries cannot contaminate each other');
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', customSplit).imagePath, customSource,
    'different geometry distinguishes same-name originals across the two authoring roots');
  assert.strictEqual(findRuntimeTemplateSource(root, 'from_main', mainToCustom).imagePath, mainSource,
    'publishing main authoring to ok_tasks/assets still opens the main screenshot');
  assert.strictEqual(findRuntimeTemplateSource(root, 'from_main', mainToCustom).sourceRoot, root);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', path.join(customRoot, 'assets/images/1.png')).imagePath, mainSource,
    'packed image lookup retains the existing main-project-first behavior');
  const preview = png.cropTemplateToDataUrlCached(button.imagePath, button.bbox, button.height);
  const decoded = png.decodeRgba(Buffer.from(preview.split(',')[1], 'base64'));
  assert.strictEqual(decoded.width, 4);
  assert.strictEqual(decoded.height, 6);
  assert.strictEqual(decoded.rgba[0], 120, 'small-image preview reads the whole Split crop, not source x/y');
  assert(png.openAnnotatedImage(button.imagePath, button.name, button.bbox, path.join(root, 'thumbs'), root, button.referenceGeometry));
  assert(png.openAnnotatedImage(mainToCustom, 'from_main', [0, 0, 4, 6], path.join(root, 'thumbs'), root, parseSplitTemplateFilename(path.basename(mainToCustom))));
  assert.strictEqual(fs.readFileSync(mainAuthoring, 'utf8'), sourceBytes, 'preview and reverse lookup never rewrite annotations');

  for (const annotationId of [undefined, 'invalid', 1.5]) {
    const invalidId = JSON.parse(sourceBytes);
    if (annotationId === undefined) delete invalidId.annotations[0].id;
    else invalidId.annotations[0].id = annotationId;
    fs.writeFileSync(mainAuthoring, JSON.stringify(invalidId));
    assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit), undefined,
      'Split refuses missing or invalid source IDs instead of falling back to the first same-name editor box');
    assert.strictEqual(findRuntimeTemplateSource(root, 'button', path.join(root, 'assets/images/1.png')).imagePath, mainSource,
      'Packed original lookup preserves its prior handling of missing or invalid IDs');
  }
  fs.writeFileSync(mainAuthoring, sourceBytes);

  const packedFilename = path.join(root, 'assets/images/button_100x80_10_20.png');
  writeImage(packedFilename, 100, 80);
  const mainRuntimeBytes = fs.readFileSync(mainCoco, 'utf8');
  writeCoco(mainCoco, 'images/button_100x80_10_20.png', ['button']);
  configuredFolder = null; declared = true;
  data.refresh(true);
  const packedNamedLikeSplit = data.entry('button');
  assert.strictEqual(packedNamedLikeSplit.imagePath, packedFilename);
  assert.strictEqual(packedNamedLikeSplit.referenceGeometry, undefined, 'a COCO filename never assigns Split provenance');
  assert.deepStrictEqual(plain(findRuntimeTemplateSource(root, 'button', packedFilename).bbox), [11, 21, 4, 5],
    'legacy path-only lookup does not classify arbitrary COCO page names as Split');
  assert(png.openAnnotatedImage(packedFilename, 'button', packedNamedLikeSplit.bbox, path.join(root, 'thumbs'), root),
    'the existing five-argument annotated-image API still opens Packed pages with Split-shaped filenames');
  configuredFolder = undefined; declared = false;
  assert.deepStrictEqual(plain(findRuntimeTemplateSource(root, 'button', mainSplit, null).bbox), [11, 21, 4, 5],
    'explicit Packed provenance bypasses filename inference even inside an active Split directory');
  assert.strictEqual(png.openAnnotatedImage(mainSplit, 'button', [0, 0, 4, 6], path.join(root, 'thumbs'), root),
    png.annotatedImageFile(mainSource, [11, 21, 4, 5], path.join(root, 'thumbs')),
    'the five-argument helper stays Packed even when its page has a Split filename inside an active Split directory');
  assert.notStrictEqual(png.openAnnotatedImage(mainSplit, 'button', [0, 0, 4, 6], path.join(root, 'thumbs'), root),
    png.openAnnotatedImage(mainSplit, 'button', [0, 0, 4, 6], path.join(root, 'thumbs'), root, button.referenceGeometry),
    'only explicit Split provenance chooses the Python-rounded authoring box');
  configuredFolder = null; declared = true;

  fs.unlinkSync(mainCoco);
  preferredCoco = customCoco;
  data.refresh(true);
  assert.strictEqual(data.entry('button').imagePath, path.join(customRoot, 'assets/images/1.png'),
    'an explicitly preferred custom COCO is the main source and outranks custom Split when main Split is disabled');
  assert.strictEqual(data.entry('button').sourceRoot, root);
  configuredFolder = 'runtime/not-yet-created';
  data.refresh(true);
  assert.strictEqual(data.entry('button').imagePath, path.join(customRoot, 'assets/images/1.png'),
    'the explicitly preferred custom COCO also wins when the main Split folder is absent');
  preferredCoco = undefined;
  data.refresh(true);
  assert.strictEqual(data.entry('button').imagePath, customSplit,
    'default fallback custom COCO stays in the custom group where Split wins');
  assert.strictEqual(data.entry('button').sourceRoot, customRoot);
  fs.writeFileSync(mainCoco, mainRuntimeBytes);
  configuredFolder = undefined; declared = false;
  data.refresh(true);

  const mainFolder = path.dirname(mainSplit);
  const mainOnly = path.join(mainFolder, 'main_only_100x80_1_2.png');
  const metadata = path.join(mainFolder, '.DS_Store');
  writeImage(mainOnly, 4, 6);
  assert.strictEqual(readSplitTemplateSource(mainFolder).size, 2);
  assert.strictEqual(readSplitTemplateSource(path.join(root, 'missing-split')).size, 0);
  fs.writeFileSync(metadata, 'desktop metadata');
  assert.throws(() => readSplitTemplateSource(mainFolder), /unsupported file.*\.DS_Store/,
    'every ordinary file is validated, including dotfiles, as the framework requires');
  data.refresh(true);
  assert.strictEqual(data.entry('button').imagePath, path.join(root, 'assets/images/1.png'),
    'an invalid Split source falls back to its COCO instead of exposing partial crops');
  assert.strictEqual(data.entry('main_only'), undefined, 'no entries from the invalid source survive');
  assert.strictEqual(data.entry('custom_only').imagePath, customOnly, 'another valid source remains usable');
  assert.strictEqual(warnings.length, 1);
  assert(warnings[0].includes(mainFolder) && warnings[0].includes('.DS_Store'), 'the IDE warning identifies the source and invalid file');
  data.refresh(true);
  assert.strictEqual(warnings.length, 1, 'force refresh does not repeat the same warning');
  fs.unlinkSync(metadata);
  data.refresh(true);
  assert.strictEqual(data.entry('main_only').imagePath, mainOnly, 'repairing the source restores all valid crops');
  fs.writeFileSync(metadata, 'metadata appeared again');
  data.refresh(true);
  assert.strictEqual(warnings.length, 2, 'a new failure after recovery is visible again');
  fs.unlinkSync(metadata);
  const unreadable = path.join(mainFolder, 'broken_100x80_0_0.png');
  fs.writeFileSync(unreadable, 'not an image');
  assert.throws(() => readSplitTemplateSource(mainFolder), /Could not read.*broken/);
  fs.unlinkSync(unreadable);

  const warningsBeforeUnknown = warnings.length;
  configuredFolder = null; declared = true; folderResolved = false;
  data.refresh(true);
  assert.strictEqual(data.entry('button').imagePath, path.join(root, 'assets/images/1.png'),
    'an unknown main Split folder preserves main COCO fallback');
  assert.strictEqual(data.entry('main_only'), undefined, 'unknown is never interpreted as the default Split folder');
  assert.strictEqual(data.entry('custom_only').imagePath, customOnly, 'the known custom Split source remains available');
  assert.strictEqual(warnings.length, warningsBeforeUnknown + 1);
  assert(warnings.at(-1).includes('could not be determined statically'));
  data.refresh(true);
  assert.strictEqual(warnings.length, warningsBeforeUnknown + 1, 'unchanged unknown configuration warns only once');
  configuredFolder = undefined; declared = false; folderResolved = true;
  data.refresh(true);
  assert.strictEqual(data.entry('button').imagePath, mainSplit, 'a known omitted field restores the framework default');
  assert.strictEqual(data.entry('main_only').imagePath, mainOnly);

  const validPixels = fs.readFileSync(mainSplit);
  const idatOffset = validPixels.indexOf(Buffer.from('IDAT'));
  const idatLength = validPixels.readUInt32BE(idatOffset - 4);
  const brokenCrc = Buffer.from(validPixels);
  brokenCrc[idatOffset + 4 + idatLength] ^= 1;
  const brokenIdat = Buffer.concat([validPixels.subarray(0, idatOffset - 4),
    pngChunk('IDAT', Buffer.alloc(idatLength)), validPixels.subarray(idatOffset + 8 + idatLength)]);
  const missingTrailer = Buffer.concat([validPixels.subarray(0, idatOffset - 4),
    pngChunk('IDAT', validPixels.subarray(idatOffset + 4, idatOffset + idatLength)),
    validPixels.subarray(idatOffset + 8 + idatLength)]);
  data.refresh(true);
  const unchangedDecodeCalls = decodeCalls;
  clockOffset += 1000;
  data.refresh();
  assert.strictEqual(decodeCalls, unchangedDecodeCalls, 'an unchanged source signature reuses previously validated crops');
  data.refresh(true);
  data.refresh(true);
  assert.strictEqual(decodeCalls, unchangedDecodeCalls, 'forced gallery refresh still scans but reuses unchanged successful decodes');
  writeImage(mainOnly, 4, 6, 150);
  data.refresh(true);
  assert.strictEqual(decodeCalls, unchangedDecodeCalls + 1, 'changing one crop decodes only that file, including during a forced refresh');
  fs.writeFileSync(mainSplit, validPixels);
  unreadableImage = mainSplit;
  data.refresh(true);
  assert.strictEqual(data.entry('button').imagePath, path.join(root, 'assets/images/1.png'),
    'a transient image read failure preserves the complete-source Packed fallback');
  assert.strictEqual(failedImageReads, 1);
  for (let i = 0; i < 20; i++) data.entry('button');
  assert.strictEqual(failedImageReads, 1, 'ordinary accessors throttle transient retries');
  clockOffset += 1000;
  data.entry('button');
  assert.strictEqual(failedImageReads, 2, 'the next scan retries the same file version after transient IO');
  unreadableImage = undefined;
  clockOffset += 1000;
  assert.strictEqual(data.entry('button').imagePath, mainSplit,
    'a readable Split file recovers on ordinary access without a version change or forced refresh');
  for (const bytes of [validPixels.subarray(0, 33), brokenCrc, brokenIdat, missingTrailer]) {
    const stamp = fs.statSync(mainSplit);
    fs.writeFileSync(mainSplit, bytes);
    fs.utimesSync(mainSplit, stamp.atime, stamp.mtime);
    clockOffset += 1000;
    data.refresh();
    assert.strictEqual(data.entry('button').imagePath, path.join(root, 'assets/images/1.png'),
      'header-readable PNGs with missing pixels, invalid CRC, invalid IDAT or missing zlib trailer cannot shadow Packed');
    assert.strictEqual(data.entry('main_only'), undefined, 'invalid pixels reject the entire Split source');
    assert.strictEqual(data.entry('custom_only').imagePath, customOnly, 'other Split sources remain usable');
    const invalidDecodeCalls = decodeCalls;
    clockOffset += 1000;
    data.refresh();
    data.refresh(true);
    assert.strictEqual(decodeCalls, invalidDecodeCalls, 'confirmed invalid content does not enter the transient retry path');
    assert.throws(() => readSplitTemplateSource(mainFolder), /Could not read.*button/);
    fs.writeFileSync(mainSplit, validPixels);
    fs.utimesSync(mainSplit, stamp.atime, stamp.mtime);
    clockOffset += 1000;
    data.refresh();
    assert.strictEqual(data.entry('button').imagePath, mainSplit,
      'content repair invalidates the cache even with the original mtime and file size');
  }
  const variantsFolder = path.join(root, 'png-variants');
  fs.mkdirSync(variantsFolder);
  const pngFormats = [[0, 1], [0, 2], [0, 4], [0, 8], [0, 16], [2, 8], [2, 16],
    [3, 1], [3, 2], [3, 4], [3, 8], [4, 8], [4, 16], [6, 8], [6, 16]];
  for (const [colorType, bitDepth] of pngFormats) for (const interlaced of [false, true]) {
    const name = `format_${colorType}_${bitDepth}_${interlaced}`;
    const file = path.join(variantsFolder, `${name}_100x80_0_0.png`);
    fs.writeFileSync(file, pngFixture(bitDepth, colorType, interlaced));
    const feature = readSplitTemplateSource(variantsFolder).get(name);
    assert.deepStrictEqual(plain(feature.bbox), [0, 0, 9, 9], `${name} remains a valid runtime PNG`);
    const rendered = png.cropTemplateToDataUrlCached(file, feature.bbox, 9);
    assert(rendered, `${name} is also accepted by the shared synchronous preview decoder`);
    assert.strictEqual(png.decodeRgba(Buffer.from(rendered.split(',')[1], 'base64')).width, 9);
  }
  const samples16 = [0, 128, 129, 255, 256, 32768, 32896, 65535];
  const decoded16 = png.decodeRgba(pngRow(16, samples16.flatMap(value => [value, value, value])));
  assert.deepStrictEqual(Array.from(decoded16.rgba).filter((_, index) => index % 4 === 0),
    [0, 0, 0, 0, 1, 128, 128, 255], '16-bit conversion matches cv2 ordinary imread high-byte truncation');
  for (const [depth, color] of [[8, [12, 34, 56]], [16, [129, 255, 32768]]]) {
    const rgba = png.decodeRgba(pngRow(depth, color, color)).rgba;
    assert.deepStrictEqual(Array.from(rgba), [...color.map(value => depth === 16 ? value >>> 8 : value), 0],
      'tRNS transparency retains the original RGB used by Packed and Split RGB exporters');
  }
  const duplicate = path.join(mainFolder, 'button_100x80_11_20.png');
  writeImage(duplicate, 4, 6);
  assert.throws(() => readSplitTemplateSource(mainFolder), /Multiple different split templates.*button/);
  fs.unlinkSync(duplicate);
  const outOfBounds = path.join(mainFolder, 'outside_100x80_99_79.png');
  writeImage(outOfBounds, 4, 6);
  assert.throws(() => readSplitTemplateSource(mainFolder), /Invalid split template geometry.*outside/);
  fs.unlinkSync(outOfBounds);
  fs.mkdirSync(path.join(mainFolder, 'nested'));
  fs.writeFileSync(path.join(mainFolder, 'nested/README.txt'), 'ignored nested directory');
  assert.strictEqual(readSplitTemplateSource(mainFolder).size, 2, 'directories are not ordinary template files');
  if (process.platform !== 'win32') {
    const linked = path.join(mainFolder, 'linked_100x80_1_2.png');
    fs.symlinkSync(mainSplit, linked);
    assert(readSplitTemplateSource(mainFolder).has('linked'), 'links to ordinary files follow the same candidate rule as Python');
    fs.unlinkSync(linked);
  }
  fs.unlinkSync(mainOnly);
  data.refresh(true);

  const duplicatedSource = JSON.parse(sourceBytes);
  duplicatedSource.annotations.push({ ...duplicatedSource.annotations[0] });
  for (const id of [99, duplicatedSource.annotations[0].id]) {
    duplicatedSource.annotations[duplicatedSource.annotations.length - 1].id = id;
    fs.writeFileSync(mainAuthoring, JSON.stringify(duplicatedSource));
    assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit), undefined,
      'distinct annotation rows remain ambiguous even when their image, raw box and IDs are equal');
    assert.strictEqual(png.openAnnotatedImage(mainSplit, 'button', [0, 0, 4, 6], path.join(root, 'thumbs'), root, parseSplitTemplateFilename(path.basename(mainSplit))), undefined);
  }
  duplicatedSource.annotations[duplicatedSource.annotations.length - 1].bbox = [60, 30, 4, 5];
  fs.writeFileSync(mainAuthoring, JSON.stringify(duplicatedSource));
  assert.deepStrictEqual(plain(findOkTemplateCocoEntry(root, 'button').bbox), [11, 21, 4, 5],
    'packed reverse lookup keeps the first matching annotation when later same-name rows differ');
  fs.writeFileSync(mainAuthoring, sourceBytes);

  const roundedSplit = path.join(mainFolder, 'rounded_collision_100x80_10_20.png');
  writeImage(roundedSplit, 4, 5);
  const roundedSource = JSON.parse(sourceBytes);
  roundedSource.categories[0].name = 'rounded_collision';
  const originalRow = { ...roundedSource.annotations[0], id: 73, bbox: [10.2, 20, 4, 5] };
  const insertedRow = { ...originalRow, id: 11, bbox: [10.1, 20, 4, 5] };
  roundedSource.annotations = [originalRow];
  fs.writeFileSync(mainAuthoring, JSON.stringify(roundedSource));
  assert.strictEqual(findRuntimeTemplateSource(root, 'rounded_collision', roundedSplit).annotationId, 73);
  for (const rows of [[insertedRow, originalRow], [originalRow, insertedRow]]) {
    roundedSource.annotations = rows;
    fs.writeFileSync(mainAuthoring, JSON.stringify(roundedSource));
    assert.strictEqual(findRuntimeTemplateSource(root, 'rounded_collision', roundedSplit), undefined,
      'inserting a different raw box with the same rounded crop must not select either source row');
    assert.strictEqual(findOkTemplateCocoEntry(root, 'rounded_collision').annotationId, rows[0].id,
      'Packed lookup retains its existing first-row behavior');
  }
  fs.writeFileSync(mainAuthoring, sourceBytes);
  fs.unlinkSync(roundedSplit);

  const customAuthoringBytes = fs.readFileSync(customAuthoring, 'utf8');
  writeCoco(customAuthoring, '../../ok_templates/original.png', ['button'], [10.5, 20.5, 4, 5]);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit), undefined,
    'two authoring COCO files sharing an image, box, name and ID are still distinct editable sources');
  writeCoco(customAuthoring, '../../ok_templates/original.png', ['button'], [40, 30, 6, 7]);
  const sharedImageSource = findRuntimeTemplateSource(root, 'button', customSplit);
  assert.strictEqual(sharedImageSource.imagePath, mainSource);
  assert.strictEqual(sharedImageSource.sourceRoot, customRoot);
  assert.strictEqual(sharedImageSource.sourceCocoPath, customAuthoring,
    'geometry may select a custom COCO record without transferring its ID to the main authoring file');
  fs.writeFileSync(customAuthoring, customAuthoringBytes);
  if (process.platform !== 'win32') {
    const authoringFolder = path.dirname(customAuthoring);
    const backupFolder = authoringFolder + '-saved';
    fs.renameSync(authoringFolder, backupFolder);
    try {
      fs.symlinkSync(path.dirname(mainAuthoring), authoringFolder, 'dir');
      assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit).sourceCocoPath, mainAuthoring,
        'two path aliases of one physical authoring file still represent one source');
    } finally {
      fs.unlinkSync(authoringFolder);
      fs.renameSync(backupFolder, authoringFolder);
    }
  }

  const hardlinkRoot = path.join(root, 'hardlink-project');
  const hardlinkMain = path.join(hardlinkRoot, 'ok_templates/coco_annotations.json');
  const hardlinkImage = path.join(hardlinkRoot, 'ok_templates/original.png');
  const hardlinkCustom = path.join(hardlinkRoot, 'ok_tasks/ok_templates/coco_annotations.json');
  const hardlinkCustomImage = path.join(hardlinkRoot, 'ok_tasks/ok_templates/original.png');
  const hardlinkCrop = path.join(hardlinkRoot, 'assets/templates/button_100x80_10_20.png');
  writeImage(hardlinkImage, 100, 80);
  writeImage(hardlinkCrop, 4, 6);
  writeCoco(hardlinkMain, 'original.png', ['button'], [10.5, 20.5, 4, 5]);
  fs.mkdirSync(path.dirname(hardlinkCustom), { recursive: true });
  fs.linkSync(hardlinkMain, hardlinkCustom);
  fs.linkSync(hardlinkImage, hardlinkCustomImage);
  assert.notStrictEqual(fs.realpathSync(hardlinkMain), fs.realpathSync(hardlinkCustom));
  assert.strictEqual(fs.statSync(hardlinkMain).ino, fs.statSync(hardlinkCustom).ino,
    'the fixture uses actual hard links instead of normalized path aliases');
  const hardlinkGeometry = parseSplitTemplateFilename(path.basename(hardlinkCrop));
  const linkedSource = () => findRuntimeTemplateSource(hardlinkRoot, 'button', hardlinkCrop, hardlinkGeometry);
  assert.strictEqual(linkedSource().sourceCocoPath, hardlinkMain);
  assert.strictEqual(linkedSource().imagePath, hardlinkImage, 'hard links retain one precise original and its authoring source');
  assert.strictEqual(linkedSource().annotationId, 1);
  fs.unlinkSync(hardlinkCustom);
  fs.copyFileSync(hardlinkMain, hardlinkCustom);
  assert.strictEqual(linkedSource(), undefined, 'independent identical COCO files remain separate ambiguous sources');
  fs.unlinkSync(hardlinkCustom);
  fs.linkSync(hardlinkMain, hardlinkCustom);
  fs.unlinkSync(hardlinkCustomImage);
  fs.copyFileSync(hardlinkImage, hardlinkCustomImage);
  assert.strictEqual(linkedSource(), undefined, 'the same physical COCO row resolving to independent images remains ambiguous');

  const originalPixels = fs.readFileSync(mainSource);
  const originalStamp = fs.statSync(mainSource);
  fs.writeFileSync(mainSource, originalPixels.subarray(0, 33));
  fs.utimesSync(mainSource, originalStamp.atime, originalStamp.mtime);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit), undefined,
    'matching headers and geometry cannot authorize an original with truncated pixels');
  assert.strictEqual(findOkTemplateCocoEntry(root, 'button').imagePath, mainSource,
    'legacy Packed lookup keeps its prior metadata-only source rule');
  fs.writeFileSync(mainSource, originalPixels);
  fs.utimesSync(mainSource, originalStamp.atime, originalStamp.mtime);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit).imagePath, mainSource,
    'repairing original pixels invalidates failed validation even with a restored mtime');
  const checkedOriginalDecodeCalls = decodeCalls;
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit).imagePath, mainSource);
  assert.strictEqual(decodeCalls, checkedOriginalDecodeCalls, 'an unchanged valid original reuses its successful full decode');

  writeCoco(customAuthoring, 'custom.png', ['button', 'custom_only'], [10.5, 20.5, 4, 5]);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit), undefined,
    'same-name originals with identical geometry are ambiguous and must not be guessed');
  assert.strictEqual(png.openAnnotatedImage(mainSplit, 'button', [0, 0, 4, 6], path.join(root, 'thumbs'), root, parseSplitTemplateFilename(path.basename(mainSplit))), undefined);
  writeImage(customSource, 120, 90);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit).imagePath, mainSource,
    'source dimensions come from the actual image, even when COCO metadata is stale');
  writeImage(customSource, 100, 80);
  writeCoco(customAuthoring, 'custom.png', ['button', 'custom_only'], [40, 30, 6, 7]);
  fs.unlinkSync(mainSource);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit), undefined,
    'deleting the matching main image must not redirect its crop to a surviving custom image with different geometry');
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', customSplit).imagePath, customSource);
  writeImage(mainSource, 100, 80);
  const unmatchedSplit = path.join(root, 'unmatched/button_100x80_60_60.png');
  writeImage(unmatchedSplit, 4, 6);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', unmatchedSplit, parseSplitTemplateFilename(path.basename(unmatchedSplit))), undefined,
    'multiple candidates with no matching geometry do not fall back to the first screenshot');

  const movedSource = path.join(root, 'ok_templates/moved-original.png');
  writeImage(movedSource, 100, 80);
  writeCoco(customAuthoring, 'custom.png', ['custom_only'], [40, 30, 6, 7]);
  writeCoco(mainAuthoring, 'moved-original.png', ['button'], [12, 24, 4, 5]);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit), undefined,
    'a changed source box cannot be inferred from an older crop even when its name is unique');
  assert.strictEqual(findOkTemplateCocoEntry(root, 'button').imagePath, movedSource,
    'the current source remains available to direct authoring lookup');
  const republished = path.join(root, 'republished/button_100x80_12_24.png');
  writeImage(republished, 4, 5);
  const republishedGeometry = readSplitTemplateSource(path.dirname(republished)).get('button').referenceGeometry;
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', republished, republishedGeometry).imagePath, movedSource,
    're-exporting the changed box restores a matching original');
  assert.deepStrictEqual(plain(findRuntimeTemplateSource(root, 'button', republished, republishedGeometry).bbox), [12, 24, 4, 5]);
  writeImage(movedSource, 120, 90);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', republished, republishedGeometry), undefined,
    'even a unique candidate must have the actual reference image dimensions');
  writeImage(movedSource, 100, 80);
  writeImage(republished, 4, 6);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', republished, republishedGeometry), undefined,
    'even a unique candidate must match the actual crop dimensions');
  writeImage(republished, 4, 5);
  fs.unlinkSync(mainAuthoring);
  assert.strictEqual(findOkTemplateCocoEntry(root, 'button', root), undefined,
    'explicit root lookup retains its legacy scope');
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit), undefined, 'no current source yields no original');
  writeCoco(customAuthoring, 'custom.png', ['button', 'custom_only'], [40, 30, 6, 7]);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit), undefined,
    'deleting the main annotations must not redirect an old main crop to the only remaining name');
  assert(png.openAnnotatedImage(customSplit, 'button', [0, 0, 6, 7], path.join(root, 'thumbs'), root, parseSplitTemplateFilename(path.basename(customSplit))),
    'annotated previews share the current-source resolver');
  fs.unlinkSync(customAuthoring);
  assert.strictEqual(png.openAnnotatedImage(mainSplit, 'button', [0, 0, 4, 6], path.join(root, 'thumbs'), root, parseSplitTemplateFilename(path.basename(mainSplit))), undefined);
  assert.strictEqual(png.openAnnotatedImage(customSplit, 'button', [0, 0, 6, 7], path.join(root, 'thumbs'), root, parseSplitTemplateFilename(path.basename(customSplit))), undefined);

  fs.unlinkSync(mainSplit);
  data.refresh(true);
  assert.strictEqual(data.entry('button').imagePath, path.join(root, 'assets/images/1.png'), 'removing Split restores its source COCO');
  fs.unlinkSync(mainCoco);
  data.refresh(true);
  assert.strictEqual(data.entry('button').imagePath, customSplit, 'removed runtime entries do not linger in cache');
  configuredFolder = 'runtime/crops'; declared = true;
  const configuredSplit = path.join(root, configuredFolder, 'button_100x80_10_20.png');
  writeImage(configuredSplit, 4, 5);
  data.refresh(true);
  assert.strictEqual(data.entry('button').imagePath, configuredSplit, 'declared template_folder is used');
  configuredFolder = null;
  data.refresh(true);
  assert.strictEqual(data.entry('button').imagePath, customSplit, 'explicit None disables only the main source');
  fs.unlinkSync(customOnly);
  fs.unlinkSync(customCoco);
  data.refresh(true);
  assert.strictEqual(data.entry('custom_only'), undefined);
  data.setRoot(path.join(root, 'empty-project'));
  assert.deepStrictEqual(Array.from(data.names()), [], 'changing projects clears runtime and provenance caches');
  console.log('Split runtime: source precedence, PNG previews, live original lookup, custom provenance, configuration and deletion passed');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
