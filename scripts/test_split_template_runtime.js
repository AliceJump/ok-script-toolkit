'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { createRequire } = require('module');
const out = path.resolve(__dirname, '../out');
function load(name, dependencies) {
  const filename = path.join(out, name + '.js');
  const exports = {};
  const realRequire = createRequire(filename);
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    exports, Buffer, process, setImmediate, setTimeout, clearTimeout, performance,
    require: key => Object.hasOwn(dependencies, key) ? dependencies[key] : realRequire(key),
  }, { filename });
  return exports;
}
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-split-runtime-'));
const customRoot = path.join(root, 'ok_tasks');
const { resolveSplitFeatureFolders } = require('../out/splitFeaturePathPure');
let configuredFolder;
let declared = false;
const mainCoco = path.join(root, 'assets/coco_annotations.json');
const customCoco = path.join(customRoot, 'assets/coco_annotations.json');
const featuresModule = load('featureData', {
  './projectConfig': { templatesDirectory: () => 'ok_templates' },
  './cocoFeaturePath': {
    cocoFeatureFiles: () => [mainCoco, customCoco].filter(file => fs.existsSync(file)),
    splitFeatureFolders: project => resolveSplitFeatureFolders(project, configuredFolder, declared),
  },
});
const png = load('pngCrop', { './featureData': featuresModule });
const { FeatureData, findOkTemplateCocoEntry, findRuntimeTemplateSource } = featuresModule;
const plain = value => JSON.parse(JSON.stringify(value));
function writeImage(file, width, height, color = 80) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, png.encodePngRgb(width, height, Buffer.alloc(width * height * 4, color)));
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
    main: path.join(root, 'assets/templates'), custom: path.join(customRoot, 'assets/templates'),
  });
  assert.strictEqual(resolveSplitFeatureFolders(root, null, true).main, undefined);
  assert.strictEqual(resolveSplitFeatureFolders(root, null, false).main, path.join(root, 'assets/templates'));
  assert.strictEqual(resolveSplitFeatureFolders(root, 'runtime/crops', true).main, path.join(root, 'runtime/crops'));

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
  assert.strictEqual(data.entry('custom_only').sourceRoot, customRoot);
  const original = findRuntimeTemplateSource(root, 'button', button.imagePath);
  assert.strictEqual(original.imagePath, mainSource);
  assert.strictEqual(original.sourceRoot, root);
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
  assert(png.openAnnotatedImage(button.imagePath, button.name, button.bbox, path.join(root, 'thumbs'), root));
  assert(png.openAnnotatedImage(mainToCustom, 'from_main', [0, 0, 4, 6], path.join(root, 'thumbs'), root));
  assert.strictEqual(fs.readFileSync(mainAuthoring, 'utf8'), sourceBytes, 'preview and reverse lookup never rewrite annotations');

  const duplicatedSource = JSON.parse(sourceBytes);
  duplicatedSource.annotations.push({ ...duplicatedSource.annotations[0], id: 99 });
  fs.writeFileSync(mainAuthoring, JSON.stringify(duplicatedSource));
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit).imagePath, mainSource,
    'identical annotation rows for one original are one candidate, as in Split export deduplication');
  assert(png.openAnnotatedImage(mainSplit, 'button', [0, 0, 4, 6], path.join(root, 'thumbs'), root));
  duplicatedSource.annotations[duplicatedSource.annotations.length - 1].bbox = [60, 30, 4, 5];
  fs.writeFileSync(mainAuthoring, JSON.stringify(duplicatedSource));
  assert.deepStrictEqual(plain(findOkTemplateCocoEntry(root, 'button').bbox), [11, 21, 4, 5],
    'packed reverse lookup keeps the first matching annotation when later same-name rows differ');
  fs.writeFileSync(mainAuthoring, sourceBytes);

  writeCoco(customAuthoring, 'custom.png', ['button', 'custom_only'], [10.5, 20.5, 4, 5]);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit), undefined,
    'same-name originals with identical geometry are ambiguous and must not be guessed');
  assert.strictEqual(png.openAnnotatedImage(mainSplit, 'button', [0, 0, 4, 6], path.join(root, 'thumbs'), root), undefined);
  writeImage(customSource, 120, 90);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit).imagePath, mainSource,
    'source dimensions come from the actual image, even when COCO metadata is stale');
  writeImage(customSource, 100, 80);
  writeCoco(customAuthoring, 'custom.png', ['button', 'custom_only'], [40, 30, 6, 7]);
  const unmatchedSplit = path.join(root, 'unmatched/button_100x80_60_60.png');
  writeImage(unmatchedSplit, 4, 6);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', unmatchedSplit), undefined,
    'multiple candidates with no matching geometry do not fall back to the first screenshot');

  const movedSource = path.join(root, 'ok_templates/moved-original.png');
  writeImage(movedSource, 100, 80);
  writeCoco(customAuthoring, 'custom.png', ['custom_only'], [40, 30, 6, 7]);
  writeCoco(mainAuthoring, 'moved-original.png', ['button'], [12, 24, 4, 5]);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit).imagePath, movedSource,
    'the unique original updates immediately even before the changed box is re-exported');
  assert.deepStrictEqual(plain(findRuntimeTemplateSource(root, 'button', mainSplit).bbox), [12, 24, 4, 5]);
  fs.unlinkSync(mainAuthoring);
  assert.strictEqual(findOkTemplateCocoEntry(root, 'button', root), undefined,
    'explicit root lookup retains its legacy scope');
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit), undefined, 'no current source yields no original');
  writeCoco(customAuthoring, 'custom.png', ['button', 'custom_only'], [40, 30, 6, 7]);
  assert.strictEqual(findRuntimeTemplateSource(root, 'button', mainSplit).imagePath, customSource,
    'a unique surviving source is resolved by annotations rather than the runtime output path');
  assert(png.openAnnotatedImage(customSplit, 'button', [0, 0, 6, 7], path.join(root, 'thumbs'), root),
    'annotated previews share the current-source resolver');
  fs.unlinkSync(customAuthoring);
  assert.strictEqual(png.openAnnotatedImage(mainSplit, 'button', [0, 0, 4, 6], path.join(root, 'thumbs'), root), undefined);
  assert.strictEqual(png.openAnnotatedImage(customSplit, 'button', [0, 0, 6, 7], path.join(root, 'thumbs'), root), undefined);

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
