import { decode as jpegDecode } from 'jpeg-js';
import { PNG } from 'pngjs';
import { inflateSync } from 'zlib';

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
  if (buf.length < 26 || buf[0] !== 0x42 || buf[1] !== 0x4d) throw new Error('not a bmp');
  const pixelOffset = buf.readUInt32LE(10);
  const headerSize = buf.readUInt32LE(14);
  if (headerSize < 40) throw new Error(`unsupported bmp header size ${headerSize}`);
  const width = buf.readInt32LE(18);
  const heightRaw = buf.readInt32LE(22);
  const height = Math.abs(heightRaw);
  const bottomUp = heightRaw > 0;
  const bpp = buf.readUInt16LE(28);
  const compression = buf.readUInt32LE(30);
  if (width <= 0 || height <= 0) throw new Error('invalid bmp dimensions');
  if (compression !== 0 && compression !== 3) throw new Error(`unsupported bmp compression ${compression}`);
  if (bpp !== 24 && bpp !== 32) throw new Error(`unsupported bmp bpp ${bpp}`);
  // BITMAPV4HEADER（108 字节）起才有显式 alpha 掩码；BI_RGB 32bpp 第 4 字节视作不透明
  const alphaMask = bpp === 32 && compression === 3 && headerSize >= 108 ? buf.readUInt32LE(66) >>> 0 : 0;
  const maskShift = (mask: number) => {
    let m = mask;
    let s = 0;
    while (m > 0 && (m & 1) === 0) { m >>>= 1; s++; }
    return s;
  };
  const alphaShift = alphaMask ? maskShift(alphaMask) : 24;
  const rowBytes = (bpp * width + 7) >> 3;
  const rowSize = (rowBytes + 3) & ~3; // 每行按 4 字节对齐
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcRow = pixelOffset + (bottomUp ? height - 1 - y : y) * rowSize;
    if (srcRow + rowBytes > buf.length) throw new Error('truncated bmp');
    let src = srcRow;
    let dst = y * width * 4;
    for (let x = 0; x < width; x++, src += bpp / 8, dst += 4) {
      rgba[dst] = buf[src + 2];     // BGR 内存序 → RGBA
      rgba[dst + 1] = buf[src + 1];
      rgba[dst + 2] = buf[src];
      rgba[dst + 3] = bpp === 24 ? 255 : alphaMask ? (buf.readUInt32LE(src) & alphaMask) >>> alphaShift : 255;
    }
  }
  return { width, height, rgba };
}

/** 按魔数分发解码：PNG / JPEG / BMP 统一输出 RGBA8 */
export function decodeRgba(buf: Buffer): { width: number; height: number; rgba: Buffer } {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47) {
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
