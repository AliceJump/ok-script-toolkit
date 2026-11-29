/**
 * 缩略图缓存「以原图内容 hash 为唯一标识」回归测试。
 *
 * 背景：缓存 key 与磁盘文件名早先由 imagePath 参与哈希。同名图片被替换后
 * key 不变 → 旧缩略图被直接复用 → 面板里看到的图与点击打开的图不一致。
 * 现在 key = hash(内容 hash + bbox + 目标高度)，本测试锁住这个行为。
 *
 * 覆盖：
 *  - 同名图片内容变化 → 内容 hash 变化
 *  - 磁盘缩略图落到新文件，且二进制内容不同（不再复用旧图）
 *  - 内容未变时仍命中同一份缓存（不能误判为失效）
 *  - 内存 data URL 缓存同样按内容 hash 隔离
 *  - 图片被替换后 removeTemplateThumbFile 删掉的是「改动前」那份
 *  - purgeLegacyThumbFiles 清理 t_/a_ 与旧解码器 t2_/a2_，保留当前 t3_/a3_
 *  - worker 落盘的文件名与主线程按内容 hash 算出的名字一致
 *  - worker 实际消息入口保留 Adam7 / 16-bit / palette / tRNS 像素，拒绝损坏 CRC
 *
 * out/pngCrop.js 经 featureData 间接依赖 vscode（扩展宿主注入的模块），
 * Node 下 require 不到，这里做一个空壳桩顶上；被测函数只用 fs/path/crypto。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const Module = require('module');
const { makeTmpDir } = require('./test-tmp');
const { pngWorkerFixtures, corruptPixelCrc, workerMessage } = require('./worker-image-fixtures');
const stubDir = makeTmpDir('ok-vscode-stub');
const VSCODE_STUB = path.join(stubDir, 'vscode.js');
fs.writeFileSync(VSCODE_STUB, 'module.exports = {};\n');
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'vscode') return VSCODE_STUB;
  return origResolve.call(this, request, ...rest);
};

const root = path.resolve(__dirname, '..');
const pngCrop = require(path.join(root, 'out', 'pngCrop.js'));

const BBOX = [0, 0, 8, 8];
const RED = [220, 40, 40];
const BLUE = [40, 80, 220];
const GREEN = [40, 200, 90];

/** 生成纯色 PNG（借用被测模块的编码器，保证是合法图片） */
function solidPng(size, rgb) {
  const rgba = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    rgba[i * 4] = rgb[0];
    rgba[i * 4 + 1] = rgb[1];
    rgba[i * 4 + 2] = rgb[2];
    rgba[i * 4 + 3] = 255;
  }
  return pngCrop.encodePngRgb(size, size, rgba);
}

// 覆盖写可能被文件系统截断到同一毫秒 → 显式推进 mtime，保证 stat 指纹一定变化
let clockOffset = 1000;
function writeImage(imgPath, rgb) {
  fs.mkdirSync(path.dirname(imgPath), { recursive: true });
  fs.writeFileSync(imgPath, solidPng(8, rgb));
  const t = new Date(Date.now() + (clockOffset += 1000));
  fs.utimesSync(imgPath, t, t);
}

async function main() {
  const tmpRoot = makeTmpDir('ok-thumb-hash');
  const thumbDir = path.join(tmpRoot, 'thumbs');
  fs.mkdirSync(thumbDir, { recursive: true });
  const imgA = path.join(tmpRoot, 'assets', 'images', 'same_name.png');

  /* ---- 1. 内容 hash 随内容变化 ---- */
  writeImage(imgA, RED);
  const hashRed = pngCrop.imageContentHash(imgA);
  assert.ok(hashRed, '应算出内容 hash');
  writeImage(imgA, BLUE);
  const hashBlue = pngCrop.imageContentHash(imgA);
  assert.notStrictEqual(hashBlue, hashRed, '同名图片内容变化后 hash 必须变化');

  /* ---- 2. 磁盘缩略图不再复用旧图 ---- */
  writeImage(imgA, RED);
  const fileRed = await pngCrop.cropTemplateThumbFileAsync(imgA, BBOX, thumbDir);
  assert.ok(fileRed && fs.existsSync(fileRed), '应生成缩略图文件');
  const bytesRed = fs.readFileSync(fileRed);

  writeImage(imgA, BLUE);
  const fileBlue = await pngCrop.cropTemplateThumbFileAsync(imgA, BBOX, thumbDir);
  assert.ok(fileBlue && fs.existsSync(fileBlue), '内容变化后应生成新的缩略图文件');
  assert.notStrictEqual(fileBlue, fileRed, '内容变化后必须落到新文件，不能复用旧缩略图');
  assert.notStrictEqual(
    fs.readFileSync(fileBlue).toString('base64'),
    bytesRed.toString('base64'),
    '两次缩略图的像素内容必须不同',
  );

  /* ---- 3. 内容未变时命中同一份缓存 ---- */
  const fileAgain = await pngCrop.cropTemplateThumbFileAsync(imgA, BBOX, thumbDir);
  assert.strictEqual(fileAgain, fileBlue, '内容未变时应命中同一份缓存');

  /* ---- 4. 内存 data URL 缓存同样按内容 hash 隔离 ---- */
  const urlBlue = pngCrop.cropTemplateToDataUrlCached(imgA, BBOX);
  assert.ok(urlBlue, '应拿到 data URL');
  writeImage(imgA, GREEN);
  const urlGreen = pngCrop.cropTemplateToDataUrlCached(imgA, BBOX);
  assert.notStrictEqual(urlGreen, urlBlue, '内存缓存也要以内容 hash 为 key');

  /* ---- 5. 图片被替换后，删除的是「改动前」那份缩略图 ---- */
  writeImage(imgA, RED);
  const fileBeforeReplace = await pngCrop.cropTemplateThumbFileAsync(imgA, BBOX, thumbDir);
  assert.ok(fs.existsSync(fileBeforeReplace));
  writeImage(imgA, BLUE); // 替换内容，此时还没人重算 hash
  pngCrop.removeTemplateThumbFile(imgA, BBOX, thumbDir);
  assert.ok(!fs.existsSync(fileBeforeReplace), '旧内容对应的缩略图应被删除');

  /* ---- 6. 清理旧命名及旧解码器缓存 ---- */
  const legacyDir = path.join(tmpRoot, 'legacy');
  fs.mkdirSync(path.join(legacyDir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(legacyDir, 'annotated'), { recursive: true });
  const files = {
    legacyThumb: path.join(legacyDir, 'assets', 't_0123456789abcdef.png'),
    previousThumb: path.join(legacyDir, 'assets', 't2_0123456789abcdef.png'),
    modernThumb: path.join(legacyDir, 'assets', 't3_0123456789abcdef.png'),
    legacyAnn: path.join(legacyDir, 'annotated', 'a_0123456789abcdef.png'),
    previousAnn: path.join(legacyDir, 'annotated', 'a2_0123456789abcdef.png'),
    modernAnn: path.join(legacyDir, 'annotated', 'a3_0123456789abcdef.png'),
  };
  for (const f of Object.values(files)) fs.writeFileSync(f, 'x');
  pngCrop.purgeLegacyThumbFiles(legacyDir);
  assert.ok(!fs.existsSync(files.legacyThumb), '旧 t_ 缩略图应被清理');
  assert.ok(!fs.existsSync(files.legacyAnn), '旧 a_ 标注图应被清理');
  assert.ok(!fs.existsSync(files.previousThumb), '旧解码器的 t2_ 缩略图应被清理');
  assert.ok(fs.existsSync(files.modernThumb), '当前 t3_ 缩略图必须保留');
  assert.ok(!fs.existsSync(files.previousAnn), '旧解码器的 a2_ 标注图应被清理');
  assert.ok(fs.existsSync(files.modernAnn), '当前 a3_ 标注图必须保留');

  /* ---- 7. worker 落盘文件名必须与主线程一致 ---- */
  pngCrop.initCropWorkerPool(root, 1);
  const imgB = path.join(tmpRoot, 'ok_templates', 'worker.png');
  try {
    writeImage(imgB, RED);
    const wFile1 = await pngCrop.cropTemplateThumbFileAsync(imgB, BBOX, thumbDir);
    assert.ok(wFile1 && fs.existsSync(wFile1), 'worker 应把缩略图写到主线程预期的位置');
    writeImage(imgB, GREEN);
    const wFile2 = await pngCrop.cropTemplateThumbFileAsync(imgB, BBOX, thumbDir);
    assert.ok(
      fs.existsSync(wFile2),
      'worker 落盘文件名必须与主线程按内容 hash 算出的名字一致',
    );
    assert.notStrictEqual(wFile2, wFile1, '内容变化后 worker 应写到新文件');
  } finally {
    pngCrop.disposeCropWorkerPool();
  }

  // Direct messages guarantee these cases exercise the worker, not the synchronous cache-miss fallback.
  for (const image of pngWorkerFixtures()) {
    const imagePath = path.join(tmpRoot, 'worker-formats', `${image.name}.png`);
    fs.mkdirSync(path.dirname(imagePath), { recursive: true });
    fs.writeFileSync(imagePath, image.bytes);
    const bbox = [0, 0, image.width, image.height];
    const currentCache = pngCrop.templateThumbFilePath(imagePath, bbox, path.join(thumbDir, 'worker-formats'), image.height);
    const oldCache = path.join(thumbDir, 'worker-formats', path.basename(currentCache).replace(/^t3_/, 't2_'));
    fs.mkdirSync(path.dirname(oldCache), { recursive: true });
    fs.writeFileSync(oldCache, 'obsolete decoder cache');
    const reply = await workerMessage(path.join(root, 'out', 'pngCropWorker.js'), {
      id: image.name, imagePath, bboxes: [{ bbox, targetHeight: image.height }],
      thumbDir: path.join(thumbDir, 'worker-formats'),
    });
    assert.ok(!reply.error, `${image.name}: ${reply.error}`);
    assert.strictEqual(reply.results.length, 1, `${image.name}: the actual worker returns a crop`);
    assert.strictEqual(reply.results[0].fromDisk, false, `${image.name}: the worker decoded these pixels`);
    const workerBytes = fs.readFileSync(reply.results[0].filePath);
    const workerImage = pngCrop.decodeRgba(workerBytes);
    assert.deepStrictEqual([workerImage.width, workerImage.height], [image.width, image.height]);
    assert.deepStrictEqual(workerImage.rgba, image.expected, `${image.name}: worker output preserves the source samples`);
    const inlineUrl = pngCrop.cropTemplateToDataUrlCached(imagePath, bbox, image.height);
    assert.ok(inlineUrl);
    assert.deepStrictEqual(workerBytes, Buffer.from(inlineUrl.split(',')[1], 'base64'),
      `${image.name}: worker and synchronous crop pixels and encoding agree`);
    const cachedReply = await workerMessage(path.join(root, 'out', 'pngCropWorker.js'), {
      id: `${image.name}-cached`, imagePath, bboxes: [{ bbox, targetHeight: image.height }],
      thumbDir: path.join(thumbDir, 'worker-formats'),
    });
    assert.strictEqual(cachedReply.results[0].fromDisk, true, 'the same current decoder version still reuses disk output');
    assert.match(path.basename(reply.results[0].filePath), /^t3_/);
  }
  const corruptPath = path.join(tmpRoot, 'worker-formats', 'bad-pixel-crc.png');
  fs.writeFileSync(corruptPath, corruptPixelCrc(solidPng(8, RED)));
  const corruptReply = await workerMessage(path.join(root, 'out', 'pngCropWorker.js'), {
    id: 'crc', imagePath: corruptPath, bboxes: [{ bbox: BBOX, targetHeight: 8 }],
    thumbDir: path.join(thumbDir, 'worker-formats'),
  });
  assert.ok(corruptReply.error, 'the worker reports a damaged CRC instead of caching invalid pixels');
  assert.deepStrictEqual(corruptReply.results, []);
  console.log('ok  thumbnail worker PNG pixels: Adam7 / 16-bit / palette / tRNS + CRC rejection');

  /* ---- 8. 模板目录名可配：来源判定必须跟着注入值走 ---- */
  //
  // `thumbSourceSubdir` 决定缩略图落到哪个子目录，也决定"改了哪张 PNG 就只清哪一批"。
  // 目录名可配（`projectConfig.templatesDirectory`），但 `pngCrop` **刻意不自己读配置**
  // —— 本测试就是那条约束本身（纯 Node 沙箱，vscode 只有空壳桩），所以改由宿主注入。
  // 这一组同时钉住"注入生效"与"按路径段匹配"两条。
  assert.strictEqual(
    pngCrop.thumbSourceSubdir(path.join(tmpRoot, 'ok_templates', 'a.png')),
    'ok_templates',
    '默认目录名下的图归 ok_templates 来源',
  );
  pngCrop.setTemplatesDirName('my_templates');
  assert.strictEqual(
    pngCrop.thumbSourceSubdir(path.join(tmpRoot, 'my_templates', 'a.png')),
    'my_templates',
    '**注入的模板目录名必须被识别** —— 否则缩略图会落到 assets/ 桶里，改了图也不清旧缩略图',
  );
  assert.strictEqual(
    pngCrop.thumbSourceSubdir('D:/my_ok_tasks_proj/ok_templates/a.png'),
    'assets',
    '按**路径段**匹配：目录名只是"含" ok_tasks 字样的路径不该被误判成 ok_tasks 来源',
  );
  assert.strictEqual(
    pngCrop.thumbSourceSubdir(path.join(tmpRoot, 'ok_tasks', 'my_templates', 'a.png')),
    'ok_tasks',
    'ok_tasks 下的模板仍归 ok_tasks 来源（先判它，与目录名是否可配无关）',
  );
  pngCrop.setTemplatesDirName('');
  assert.strictEqual(
    pngCrop.thumbSourceSubdir(path.join(tmpRoot, 'ok_templates', 'a.png')),
    'ok_templates',
    '注入空值时退回默认目录名（不能让来源判定变成"永远匹配不上"）',
  );

  // Box previews share the source crop used by View Original, including context and the red marker.
  const source = path.join(tmpRoot, 'box-source.png');
  const bbox = [250, 250, 20, 40];
  fs.writeFileSync(source, solidPng(800, GREEN));
  const previewUrl = pngCrop.annotatedImageToDataUrlCached(source, bbox);
  assert.ok(previewUrl);
  const preview = pngCrop.decodeRgba(Buffer.from(previewUrl.split(',')[1], 'base64'));
  assert.deepStrictEqual([preview.width, preview.height], [382, 400], 'adds 200px of context on each side, then fits within 400px');
  const pixel = (x, y) => [...preview.rgba.subarray((y * preview.width + x) * 4, (y * preview.width + x) * 4 + 3)];
  assert.deepStrictEqual(pixel(10, 10), GREEN, 'surrounding source pixels remain visible');
  assert.deepStrictEqual(pixel(182, 182), [255, 40, 40], 'box position is marked red');
  const annotatedFile = pngCrop.annotatedImageFile(source, bbox, thumbDir);
  assert.deepStrictEqual(fs.readFileSync(annotatedFile), Buffer.from(previewUrl.split(',')[1], 'base64'), 'viewing and hover use the same rendered PNG');
  assert.strictEqual(pngCrop.annotatedImageFile(source, bbox, thumbDir), annotatedFile);
  pngCrop.initCropWorkerPool(root, 1);
  try {
    const workerDir = path.join(thumbDir, 'worker-annotated');
    const secondBox = [0, 0, 20, 40];
    let yielded = false;
    setImmediate(() => { yielded = true; });
    const files = await pngCrop.annotatedImageFilesAsync([
      { imagePath: source, bbox }, { imagePath: source, bbox: secondBox },
      { imagePath: source, bbox: [800, 0, 2, 2] },
    ], workerDir);
    assert(yielded, 'a cache-miss batch lets the extension host service the event loop');
    assert.strictEqual(path.basename(files[0]), path.basename(annotatedFile), 'worker retains the content hash and bbox cache key');
    assert.deepStrictEqual(fs.readFileSync(files[0]), fs.readFileSync(annotatedFile), 'worker and synchronous viewer render identical PNGs');
    assert.deepStrictEqual(fs.readFileSync(files[1]), Buffer.from(pngCrop.annotatedImageToDataUrlCached(source, secondBox).split(',')[1], 'base64'));
    assert.strictEqual(files[2], undefined, 'an out-of-image box does not abort valid previews');
    const mtime = fs.statSync(files[0]).mtimeMs;
    assert.deepStrictEqual(await pngCrop.annotatedImageFilesAsync([{ imagePath: source, bbox }], workerDir), [files[0]]);
    assert.strictEqual(fs.statSync(files[0]).mtimeMs, mtime, 'cached worker previews are not rewritten');
    fs.writeFileSync(source, solidPng(800, BLUE));
    const changed = await pngCrop.annotatedImageFilesAsync([{ imagePath: source, bbox }], workerDir);
    assert.notStrictEqual(changed[0], files[0], 'the worker detects changed source bytes without the main-thread hash cache');
    assert.deepStrictEqual(await pngCrop.annotatedImageFilesAsync([{ imagePath: source + '.missing', bbox }], workerDir), [undefined]);
    fs.writeFileSync(source, solidPng(800, GREEN));
  } finally { pngCrop.disposeCropWorkerPool(); }
  const edgeUrl = pngCrop.annotatedImageToDataUrlCached(source, [0, 0, 20, 40]);
  const edge = pngCrop.decodeRgba(Buffer.from(edgeUrl.split(',')[1], 'base64'));
  assert.deepStrictEqual([edge.width, edge.height], [220, 240], 'context clips to the source image edge');
  for (const invalid of [[0, 0, 0, 2], [800, 0, 2, 2], [NaN, 0, 2, 2]]) {
    assert.strictEqual(pngCrop.annotatedImageToDataUrlCached(source, invalid), undefined);
  }
  fs.writeFileSync(source, solidPng(800, BLUE));
  const changedTime = new Date(Date.now() + 10000);
  fs.utimesSync(source, changedTime, changedTime);
  assert.notStrictEqual(pngCrop.annotatedImageFile(source, bbox, thumbDir), annotatedFile, 'replaced source invalidates annotated image');

  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.rmSync(stubDir, { recursive: true, force: true });
  console.log('test_thumb_content_hash: all assertions passed');
}

main().catch((err) => {
  console.error('test_thumb_content_hash FAILED:', err);
  process.exit(1);
});
