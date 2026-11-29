/**
 * pngCropWorker.ts — 独立 worker 线程，用纯 JS 处理图像裁剪与缩放。
 *
 * 每条任务 = 一张原图 + N 个 bbox：
 *   { id, imagePath, bboxes: [{ bbox, targetHeight }], thumbDir }
 *
 * 与主线程共用 PNG / JPEG / BMP 解码器；同一原图只 decode 一次。
 * 逐 bbox crop+resize+encode，返回：
 *   { id, results: [{ bbox, dataUrl, filePath }], error? }
 */
import { parentPort } from 'worker_threads';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as zlib from 'zlib';
import { decodeRgba } from './imageDecode';
import { TEMPLATE_THUMB_PREFIX } from './thumbnailCacheVersion';
import { annotatedFileName, renderAnnotatedPixels } from './annotatedImage';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer, start = 0, end = buf.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width: number, height: number, rgba: Buffer): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 1 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0)),
  ]);
}

function cropAndEncodeSync(
  rgba: Buffer,
  width: number,
  height: number,
  bbox: [number, number, number, number],
  targetHeight: number,
): string {
  const [bx, by, bw, bh] = bbox;
  const cx = Math.max(0, Math.min(bx, width));
  const cy = Math.max(0, Math.min(by, height));
  const cw = Math.max(1, Math.min(bw, width - cx));
  const ch = Math.max(1, Math.min(bh, height - cy));
  const cropped = Buffer.alloc(cw * ch * 4);
  for (let y = 0; y < ch; y++) {
    const srcStart = ((cy + y) * width + cx) * 4;
    rgba.copy(cropped, y * cw * 4, srcStart, srcStart + cw * 4);
  }
  const scale = targetHeight / ch;
  const outW = Math.max(1, Math.round(cw * scale));
  const outH = Math.max(1, Math.round(ch * scale));
  const pixels = Buffer.alloc(outW * outH * 4);
  for (let y = 0; y < outH; y++) {
    const sy = Math.min(ch - 1, Math.floor(y / scale));
    for (let x = 0; x < outW; x++) {
      const sx = Math.min(cw - 1, Math.floor(x / scale));
      cropped.copy(pixels, (y * outW + x) * 4, (sy * cw + sx) * 4, (sy * cw + sx) * 4 + 4);
    }
  }
  return `data:image/png;base64,${encodePng(outW, outH, pixels).toString('base64')}`;
}

/* ==================== 缩略图文件名 ==================== */

/**
 * 缩略图文件名 = hash(原图内容 hash + bbox + 目标高度)。
 * 必须与主线程 pngCrop.ts 的 thumbFileName 完全一致，否则主线程按名查找会 miss。
 * 内容 hash 优先取主线程传入值；缺省时按同一算法（全文件 sha1 前 16 hex）现算。
 */
function thumbFileName(contentHash: string, bbox: [number, number, number, number], targetHeight: number): string {
  const key = `${contentHash}|${bbox.join(',')}|${targetHeight}`;
  const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 16);
  return `${TEMPLATE_THUMB_PREFIX}_${hash}.png`;
}

/* ==================== 消息处理 ==================== */

interface CropTask {
  id: number;
  imagePath: string;
  bboxes: Array<{
    bbox: [number, number, number, number];
    targetHeight: number;
  }>;
  thumbDir: string;
  /** 主线程传入的原图内容 hash（缺省时本地按同一算法现算） */
  contentHash?: string;
  annotated?: boolean;
}

/** 单个 bbox 的裁剪结果 */
interface WorkerCropResult {
  bbox: [number, number, number, number];
  dataUrl: string;
  filePath: string;
  /** true = 直接读的盘上已有缩略图（**没有**重新裁剪） */
  fromDisk?: boolean;
}

/** 读取盘上已有的缩略图并转成 data URL；不存在 / 空文件 / 不是 PNG / 读失败返回 undefined。 */
function readThumbDataUrl(filePath: string): string | undefined {
  try {
    const png = fs.readFileSync(filePath);
    // 校验 PNG 魔数：半截/损坏的文件当作未命中，走重切自愈
    if (png.length < 8 || png.readUInt32BE(0) !== 0x89504e47) return undefined;
    return `data:image/png;base64,${png.toString('base64')}`;
  } catch {
    return undefined;
  }
}

parentPort?.on('message', (task: CropTask) => {
  try {
    const results: WorkerCropResult[] = [];
    let source: Buffer | undefined;
    let contentHash = task.contentHash;
    if (!contentHash) {
      source = fs.readFileSync(task.imagePath);
      contentHash = crypto.createHash('sha1').update(source).digest('hex').slice(0, 16);
    }
    const toCrop: Array<{ item: CropTask['bboxes'][number]; filePath: string }> = [];
    for (const item of task.bboxes) {
      const fileName = task.annotated ? annotatedFileName(contentHash, item.bbox)
        : thumbFileName(contentHash, item.bbox, item.targetHeight);
      const filePath = path.join(task.thumbDir, fileName);
      const cached = readThumbDataUrl(filePath);
      if (cached) results.push({ bbox: item.bbox, dataUrl: cached, filePath, fromDisk: true });
      else toCrop.push({ item, filePath });
    }
    if (toCrop.length) {
      const decoded = decodeRgba(source ?? fs.readFileSync(task.imagePath));
      if (decoded.width === 0 || decoded.height === 0) throw new Error('invalid image');
      for (const { item, filePath } of toCrop) {
        let dataUrl: string;
        if (task.annotated) {
          const preview = renderAnnotatedPixels(decoded, item.bbox);
          if (!preview) continue;
          dataUrl = `data:image/png;base64,${encodePng(preview.width, preview.height, preview.rgba).toString('base64')}`;
        } else {
          dataUrl = cropAndEncodeSync(decoded.rgba, decoded.width, decoded.height, item.bbox, item.targetHeight);
        }
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'));
        results.push({ bbox: item.bbox, dataUrl, filePath, fromDisk: false });
      }
    }
    parentPort?.postMessage({ id: task.id, results });
  } catch (err) {
    parentPort?.postMessage({ id: task.id, results: [], error: String(err) });
  }
});
