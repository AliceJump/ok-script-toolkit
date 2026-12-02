import { decode as jpegDecode } from 'jpeg-js';
import { PNG } from 'pngjs';
import { inflateSync } from 'zlib';

/** IFD0 orientation only: thumbnails and non-EXIF APP1 segments do not orient the source. */
export function jpegExifOrientation(buf: Buffer): number {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return 1;
  for (let offset = 2; offset < buf.length;) {
    if (buf[offset++] !== 0xff) return 1;
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    const marker = buf[offset++];
    if (marker === 0xda || marker === 0xd9) return 1;
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > buf.length) return 1;
    const length = buf.readUInt16BE(offset), end = offset + length;
    if (length < 2 || end > buf.length) return 1;
    const start = offset + 2;
    if (marker === 0xe1 && length >= 16 && buf.toString('ascii', start, start + 6) === 'Exif\0\0') {
      const tiff = buf.subarray(start + 6, end);
      const order = tiff.toString('ascii', 0, 2);
      if (order !== 'II' && order !== 'MM') return 1;
      const short = (at: number) => order === 'II' ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at);
      const long = (at: number) => order === 'II' ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at);
      if (short(2) !== 42) return 1;
      const ifd = long(4);
      if (ifd > tiff.length - 2) return 1;
      const count = short(ifd);
      if (count > Math.floor((tiff.length - ifd - 2) / 12)) return 1;
      for (let entry = ifd + 2; entry < ifd + 2 + count * 12; entry += 12) {
        if (short(entry) !== 0x0112 || short(entry + 2) !== 3 || long(entry + 4) !== 1) continue;
        const orientation = short(entry + 8);
        return orientation >= 1 && orientation <= 8 ? orientation : 1;
      }
    }
    offset = end;
  }
  return 1;
}

/** Split geometry follows cv2.imread, which rotates EXIF-oriented JPEGs. */
export function requireUnorientedSplitImage(buf: Buffer): void {
  const orientation = jpegExifOrientation(buf);
  if (orientation !== 1) throw new Error(`JPEG EXIF orientation ${orientation} is not supported for Split sources. Rotate the image and save it as PNG before publishing Split templates.`);
}

// Pure Node image decoding, shared by runtime validation and synchronous previews.
function validatePngInflate(buf: Buffer): number[] | undefined {
  if (buf.length < 33) throw new Error('truncated png header');
  const width = buf.readUInt32BE(16), height = buf.readUInt32BE(20), depth = buf[24], color = buf[25];
  const channels = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]]).get(color);
  const depths = color === 0 ? [1, 2, 4, 8, 16] : color === 3 ? [1, 2, 4, 8] : [8, 16];
  if (!width || !height || !channels || !depths.includes(depth) || buf[28] > 1) throw new Error('invalid png header');
  const passes = buf[28] === 1
    ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
    : [[0, 0, 1, 1]];
  let expected = 0;
  for (const [x, y, stepX, stepY] of passes) {
    const passWidth = Math.max(0, Math.ceil((width - x) / stepX));
    const passHeight = Math.max(0, Math.ceil((height - y) / stepY));
    if (passWidth && passHeight) expected += (Math.ceil(passWidth * channels * depth / 8) + 1) * passHeight;
  }
  if (!Number.isSafeInteger(expected) || expected <= 0) throw new Error('invalid png dimensions');
  const chunks: Buffer[] = [];
  let transparentColor: number[] | undefined;
  for (let offset = 8; offset < buf.length;) {
    if (buf.length - offset < 12) throw new Error('truncated png chunk');
    const length = buf.readUInt32BE(offset);
    if (length > buf.length - offset - 12) throw new Error('truncated png chunk');
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (type === 'IDAT') chunks.push(buf.subarray(offset + 8, offset + 8 + length));
    if (type === 'tRNS' && (color === 0 || color === 2)) {
      if (length !== channels * 2) throw new Error('invalid png transparent color');
      transparentColor = Array.from({ length: channels }, (_, index) => buf.readUInt16BE(offset + 8 + index * 2));
    }
    offset += length + 12;
  }
  // pngjs's non-interlaced sync inflater uses Node internals. Check the entire
  // zlib stream with the public API, bounded by the exact scanline size, first.
  const pixels = inflateSync(Buffer.concat(chunks), { maxOutputLength: expected });
  if (pixels.length !== expected) throw new Error('invalid png pixel stream length');
  return transparentColor;
}

/** 解码 JPEG 为 RGBA8 像素（jpeg-js 纯 JS 实现，有损解码） */
function decodeJpegRgba(buf: Buffer): { width: number; height: number; rgba: Buffer } {
  const img = jpegDecode(buf, { useTArray: true });
  const data = img.data as Uint8Array;
  return {
    width: img.width,
    height: img.height,
    rgba: Buffer.from(data.buffer, data.byteOffset, data.length),
  };
}

/** 解码 BMP 为 RGBA8 像素（支持 24/32bpp BI_RGB 与 BI_BITFIELDS） */
function decodeBmpRgba(buf: Buffer): { width: number; height: number; rgba: Buffer } {
  if (buf.length < 54 || buf[0] !== 0x42 || buf[1] !== 0x4d) throw new Error('not a bmp');
  const pixelOffset = buf.readUInt32LE(10);
  const headerSize = buf.readUInt32LE(14);
  if (headerSize < 40) throw new Error(`unsupported bmp header size ${headerSize}`);
  if (headerSize > buf.length - 14 || pixelOffset < 14 + headerSize) throw new Error('truncated bmp header');
  const width = buf.readInt32LE(18);
  const heightRaw = buf.readInt32LE(22);
  const height = Math.abs(heightRaw);
  const bottomUp = heightRaw > 0;
  const bpp = buf.readUInt16LE(28);
  const compression = buf.readUInt32LE(30);
  if (width <= 0 || height <= 0) throw new Error('invalid bmp dimensions');
  if (compression !== 0 && compression !== 3) throw new Error(`unsupported bmp compression ${compression}`);
  if (bpp !== 24 && bpp !== 32) throw new Error(`unsupported bmp bpp ${bpp}`);
  const bitfields = bpp === 32 && compression === 3;
  if (compression === 3 && !bitfields) throw new Error('unsupported bmp bitfields depth');
  // RGB masks follow BITMAPINFOHEADER, or occupy the same offsets inside V2+ headers.
  if (bitfields && (buf.length < 66 || pixelOffset < 66)) throw new Error('truncated bmp masks');
  const rgbMasks = bitfields ? [buf.readUInt32LE(54), buf.readUInt32LE(58), buf.readUInt32LE(62)] : [];
  const alphaMask = bitfields && headerSize >= 56 ? buf.readUInt32LE(66) : 0;
  const channel = (mask: number): ((pixel: number) => number) => {
    if (!mask) throw new Error('invalid bmp channel mask');
    let shift = 0;
    while (((mask >>> shift) & 1) === 0) shift++;
    const maximum = mask >>> shift;
    if ((maximum & (maximum + 1)) !== 0) throw new Error('noncontiguous bmp channel mask');
    return pixel => Math.floor(((pixel & mask) >>> shift) * 255 / maximum);
  };
  const masks = [...rgbMasks, ...(alphaMask ? [alphaMask] : [])];
  if (masks.some((mask, index) => masks.slice(index + 1).some(other => (mask & other) !== 0))) throw new Error('overlapping bmp channel masks');
  const rgb = rgbMasks.map(channel), alpha = alphaMask ? channel(alphaMask) : undefined;
  const rowBytes = (bpp * width + 7) >> 3;
  const rowSize = (rowBytes + 3) & ~3; // 每行按 4 字节对齐
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcRow = pixelOffset + (bottomUp ? height - 1 - y : y) * rowSize;
    if (srcRow + rowBytes > buf.length) throw new Error('truncated bmp');
    let src = srcRow;
    let dst = y * width * 4;
    for (let x = 0; x < width; x++, src += bpp / 8, dst += 4) {
      if (bitfields) {
        const pixel = buf.readUInt32LE(src);
        rgba[dst] = rgb[0](pixel);
        rgba[dst + 1] = rgb[1](pixel);
        rgba[dst + 2] = rgb[2](pixel);
        rgba[dst + 3] = alpha ? alpha(pixel) : 255;
      } else {
        rgba[dst] = buf[src + 2]; // BI_RGB stores BGR bytes; its spare byte is not alpha.
        rgba[dst + 1] = buf[src + 1];
        rgba[dst + 2] = buf[src];
        rgba[dst + 3] = 255;
      }
    }
  }
  return { width, height, rgba };
}

/** Verify the full PNG signature before accepting a native export as a PNG file. */
export function hasPngSignature(bytes: Buffer): boolean {
  return bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a;
}

/** 按魔数分发解码：PNG / JPEG / BMP 统一输出 RGBA8 */
export function decodeRgba(buf: Buffer): { width: number; height: number; rgba: Buffer } {
  if (hasPngSignature(buf)) {
    const transparentColor = validatePngInflate(buf);
    const sixteenBit = buf[24] === 16;
    const decoded = PNG.sync.read(buf, { skipRescale: sixteenBit });
    if (transparentColor) {
      // Keep the source RGB under tRNS transparency: PNG previews retain alpha,
      // while exporters that omit alpha must keep cv2.imread's original colors.
      const colors = transparentColor.map(sample => sixteenBit ? sample : Math.round(sample * 255 / (2 ** buf[24] - 1)));
      for (let offset = 0; offset < decoded.data.length; offset += 4) {
        if (decoded.data[offset + 3] === 0) {
          decoded.data[offset] = colors[0];
          decoded.data[offset + 1] = colors[1] ?? colors[0];
          decoded.data[offset + 2] = colors[2] ?? colors[0];
        }
      }
    }
    let rgba = decoded.data;
    if (sixteenBit) {
      // cv2.imread's ordinary 8-bit mode keeps the high byte instead of rounding / 257.
      rgba = Buffer.alloc(decoded.data.length);
      for (let index = 0; index < rgba.length; index++) rgba[index] = decoded.data[index] >>> 8;
    }
    return { width: decoded.width, height: decoded.height, rgba };
  }
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return decodeJpegRgba(buf);
  if (buf.length > 2 && buf[0] === 0x42 && buf[1] === 0x4d) return decodeBmpRgba(buf);
  throw new Error('unsupported image format');
}
