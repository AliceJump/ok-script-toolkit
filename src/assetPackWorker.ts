/**
 * assetPackWorker.ts — 独立 worker 线程，渲染 saveToAssets 的单个打包 page。
 *
 * 任务 = 一个 page：{ id, W, H, outPath, sources: [{ imagePath, rects }] }
 * 与主线程共用 PNG / JPEG / BMP 解码器，每个来源原图在任务内只 decode 一次。
 * 贴完即释放引用（4K 解码约 33MB RGBA，
 * 同一时刻内存里只有画布 + 一张解码图），随后 level-6 deflate 全画布编码并
 * 直接在 worker 内写盘。解码/滤波/deflate 全部离开扩展宿主主线程。
 *
 * 回包：{ id, bytes, skipped, error? } —— skipped 为解码失败的来源文件名
 * （对齐主线程旧行为：单张源图失败只跳过该图，page 照常产出）。
 */
import { parentPort } from 'worker_threads';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { decodeRgba } from './imageDecode';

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

/**
 * RGBA 像素编码为 RGB PNG（Sub 滤波 + level-6 deflate，对齐 ok-script
 * compress_coco 的压缩效果）。与 pngCrop.ts 的 encodePngRgb 保持一致。
 */
function encodePngRgb(width: number, height: number, rgba: Buffer): Buffer {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rawRowStart = y * (stride + 1);
    raw[rawRowStart] = 1;
    const rgbaRowStart = y * width * 4;
    const rowStart = rawRowStart + 1;
    raw[rowStart] = rgba[rgbaRowStart];
    raw[rowStart + 1] = rgba[rgbaRowStart + 1];
    raw[rowStart + 2] = rgba[rgbaRowStart + 2];
    for (let x = 1; x < width; x++) {
      const di = rowStart + x * 3;
      const si = rgbaRowStart + x * 4;
      const pi = rgbaRowStart + (x - 1) * 4;
      raw[di] = (rgba[si] - rgba[pi]) & 0xff;
      raw[di + 1] = (rgba[si + 1] - rgba[pi + 1]) & 0xff;
      raw[di + 2] = (rgba[si + 2] - rgba[pi + 2]) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ==================== 消息处理 ==================== */

export interface AssetPackSourceMsg {
  imagePath: string;
  /** 原始 bbox [x, y, w, h]（贴到画布同坐标，越界部分裁掉） */
  rects: Array<[number, number, number, number]>;
}

export interface AssetPackPageTaskMsg {
  id: number;
  W: number;
  H: number;
  /** worker 直接把 PNG 写到这里（省一次大 Buffer 回传） */
  outPath: string;
  sources: AssetPackSourceMsg[];
}

export interface AssetPackPageReply {
  id: number;
  bytes: number;
  skipped: string[];
  error?: string;
}

parentPort?.on('message', (task: AssetPackPageTaskMsg) => {
  const skipped: string[] = [];
  try {
    // 白色画布（RGBA 255,255,255,255），对齐旧行为
    const canvasRgba = Buffer.alloc(task.W * task.H * 4, 255);

    // 逐来源：解码 → 贴全部 bbox → 释放解码引用，峰值内存 ≈ 画布 + 一张解码图
    for (const src of task.sources) {
      let decoded: { width: number; height: number; rgba: Buffer };
      try {
        decoded = decodeRgba(fs.readFileSync(src.imagePath));
      } catch {
        skipped.push(path.basename(src.imagePath));
        continue;
      }
      for (const [bx, by, bw, bh] of src.rects) {
        const x1 = Math.max(0, bx);
        const y1 = Math.max(0, by);
        const x2 = Math.min(task.W, bx + bw);
        const y2 = Math.min(task.H, by + bh);
        if (x2 <= x1 || y2 <= y1) continue;
        for (let y = y1; y < y2; y++) {
          const srcStart = (y * decoded.width + x1) * 4;
          const dstStart = (y * task.W + x1) * 4;
          decoded.rgba.copy(canvasRgba, dstStart, srcStart, srcStart + (x2 - x1) * 4);
        }
      }
      decoded.rgba = Buffer.alloc(0); // 贴完即释放，encode 前腾出 ~33MB
    }

    const pagePng = encodePngRgb(task.W, task.H, canvasRgba);
    fs.mkdirSync(path.dirname(task.outPath), { recursive: true });
    fs.writeFileSync(task.outPath, pagePng);

    const reply: AssetPackPageReply = { id: task.id, bytes: pagePng.length, skipped };
    parentPort?.postMessage(reply);
  } catch (err) {
    const reply: AssetPackPageReply = { id: task.id, bytes: 0, skipped, error: String(err) };
    parentPort?.postMessage(reply);
  }
});
