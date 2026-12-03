'use strict';
const assert = require('assert');
const jpeg = require('jpeg-js');
const { decodeRgba, jpegExifOrientation, requireUnorientedSplitImage } = require('../out/imageDecode');

function orientedJpeg(orientation, littleEndian = true) {
  const source = jpeg.encode({ width: 3, height: 2, data: Buffer.from([
    255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255,
    255, 255, 0, 255, 0, 255, 255, 255, 255, 0, 255, 255,
  ]) }, 100).data;
  const exif = Buffer.alloc(32);
  exif.write('Exif\0\0', 'ascii');
  exif.write(littleEndian ? 'II' : 'MM', 6, 'ascii');
  const short = (value, at) => littleEndian ? exif.writeUInt16LE(value, at) : exif.writeUInt16BE(value, at);
  const long = (value, at) => littleEndian ? exif.writeUInt32LE(value, at) : exif.writeUInt32BE(value, at);
  short(42, 8); long(8, 10); short(1, 14);
  short(0x112, 16); short(3, 18); long(1, 20); short(orientation, 24);
  const marker = Buffer.from([0xff, 0xe1, 0, exif.length + 2]);
  return Buffer.concat([source.subarray(0, 2), marker, exif, source.subarray(2)]);
}

for (const littleEndian of [true, false]) for (let orientation = 1; orientation <= 8; orientation++) {
  const bytes = orientedJpeg(orientation, littleEndian);
  assert.strictEqual(jpegExifOrientation(bytes), orientation);
  const decoded = decodeRgba(bytes);
  assert.deepStrictEqual([decoded.width, decoded.height], [3, 2], 'existing preview/Packed JPEG decoding keeps its established raw orientation');
  if (orientation === 1) assert.doesNotThrow(() => requireUnorientedSplitImage(bytes));
  else assert.throws(() => requireUnorientedSplitImage(bytes), /Rotate the image and save it as PNG/, 'Split must not publish geometry that disagrees with cv2.imread');
}
assert.strictEqual(jpegExifOrientation(Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0, 99])), 1, 'truncated metadata must not cause an out-of-bounds read');
for (const [first, second] of [[1, 6], [6, 1]]) {
  const left = orientedJpeg(first), right = orientedJpeg(second);
  const duplicate = Buffer.concat([left.subarray(0, 38), right.subarray(2, 38), left.subarray(38)]);
  assert.strictEqual(jpegExifOrientation(duplicate), first, 'like cv2, use the first EXIF orientation rather than a later APP1 segment');
}

function bmp({ headerSize = 108, compression = 3, masks, pixel, bpp = 32 }) {
  const offset = 14 + headerSize + (compression === 3 && headerSize === 40 ? 12 : 0);
  const bytes = Buffer.alloc(offset + 4);
  bytes.write('BM'); bytes.writeUInt32LE(bytes.length, 2); bytes.writeUInt32LE(offset, 10);
  bytes.writeUInt32LE(headerSize, 14); bytes.writeInt32LE(1, 18); bytes.writeInt32LE(1, 22);
  bytes.writeUInt16LE(1, 26); bytes.writeUInt16LE(bpp, 28); bytes.writeUInt32LE(compression, 30);
  if (masks) masks.forEach((mask, index) => bytes.writeUInt32LE(mask >>> 0, 54 + index * 4));
  bytes.writeUInt32LE(pixel >>> 0, offset);
  return bytes;
}
for (const headerSize of [40, 56, 108, 124]) {
  const masks = [0xff, 0xff00, 0xff0000, ...(headerSize >= 56 ? [0xff000000] : [])];
  const decoded = decodeRgba(bmp({ headerSize, masks, pixel: 0xff563412 }));
  assert.deepStrictEqual([...decoded.rgba], [0x12, 0x34, 0x56, 255], 'RGB comes from bitfield masks, including masks after a 40-byte header');
}
for (const [alpha, expected] of [[0, 0], [1, 85], [2, 170], [3, 255]]) {
  const bytes = bmp({ masks: [0x3ff, 0xffc00, 0x3ff00000, 0xc0000000], pixel: (alpha * 0x40000000) + 0x3ff });
  assert.deepStrictEqual([...decodeRgba(bytes).rgba], [255, 0, 0, expected], '10-bit colors and 2-bit alpha scale to RGBA8');
}
for (const [sample, expected] of [[3, 0], [128, 31], [512, 127], [1022, 254]]) {
  assert.strictEqual(decodeRgba(bmp({ masks: [0x3ff, 0xffc00, 0x3ff00000, 0xc0000000], pixel: 0xc0000000 + sample })).rgba[0], expected,
    'native cv2 BMP conversion truncates non-endpoint masked samples');
}
for (const bpp of [24, 32]) {
  assert.deepStrictEqual([...decodeRgba(bmp({ headerSize: 40, compression: 0, pixel: 0x00563412, bpp })).rgba], [0x56, 0x34, 0x12, 255], 'BI_RGB retains BGR and opaque spare-byte behavior');
}
assert.throws(() => decodeRgba(bmp({ masks: [0xff, 0xff, 0xff0000, 0] })), /overlapping/);
console.log('ok  image decoder: BMP channel masks / alpha and explicit Split JPEG orientation policy');

// Export validation can remember dimensions only after a complete decode. A
// changed byte sequence must be validated again even with identical dimensions.
const { cachedTemplateImageSize, validatedTemplateImageSize } = require('../out/templateImageValidation');
const { PNG } = require('pngjs');
const image = new PNG({ width: 3, height: 2 });
image.data.fill(127);
const encoded = PNG.sync.write(image);
const encodedHash = require('node:crypto').createHash('sha256').update(encoded).digest('hex');
const originalPngRead = PNG.sync.read;
let pngDecodes = 0;
PNG.sync.read = function (...args) { pngDecodes++; return originalPngRead.apply(this, args); };
try {
  assert.strictEqual(cachedTemplateImageSize(encodedHash), undefined, 'unvalidated bytes have no reusable dimensions');
  const size = validatedTemplateImageSize(encoded);
  assert.deepStrictEqual(size, { width: 3, height: 2 });
  assert.strictEqual(pngDecodes, 1);
  assert.strictEqual(cachedTemplateImageSize(encodedHash), size, 'a freshly computed digest can reuse the immutable size without another decode');
  assert.deepStrictEqual(validatedTemplateImageSize(Buffer.from(encoded)), size);
  assert.strictEqual(pngDecodes, 1, 'identical content at a different buffer/location reuses successful validation');
  assert.throws(() => { size.width = 100; }, TypeError, 'callers cannot corrupt cached dimensions');
  const corrupt = Buffer.from(encoded);
  corrupt[corrupt.length - 5] ^= 1;
  assert.throws(() => validatedTemplateImageSize(corrupt), 'a same-length changed PNG must not reuse prior validation');
  const beforeRepeat = pngDecodes;
  assert.deepStrictEqual(validatedTemplateImageSize(encoded), { width: 3, height: 2 });
  assert.strictEqual(pngDecodes, beforeRepeat, 'failed validation must not replace an earlier valid entry');
  for (let index = 0; index < 1023; index++) {
    validatedTemplateImageSize(bmp({ headerSize: 40, compression: 0, pixel: index }));
  }
  assert.strictEqual(cachedTemplateImageSize(encodedHash), size);
  validatedTemplateImageSize(bmp({ headerSize: 40, compression: 0, pixel: 1023 }));
  assert.strictEqual(cachedTemplateImageSize(encodedHash), size, 'hot digest lookups refresh LRU use even without another decode');
  for (let index = 1024; index < 2048; index++) {
    validatedTemplateImageSize(bmp({ headerSize: 40, compression: 0, pixel: index }));
  }
  assert.strictEqual(cachedTemplateImageSize(encodedHash), undefined, 'digest lookup respects eviction');
  validatedTemplateImageSize(encoded);
  assert.strictEqual(pngDecodes, beforeRepeat + 1, 'the bounded cache evicts old entries and decodes them again');
} finally { PNG.sync.read = originalPngRead; }
console.log('ok  export image validation: content identity, corrupt input, immutable dimensions and bounded retention');

module.exports = { orientedJpeg };
