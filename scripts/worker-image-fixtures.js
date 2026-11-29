const zlib = require('zlib');
const { Worker } = require('worker_threads');

function chunk(type, bytes) {
  const result = Buffer.alloc(bytes.length + 12);
  result.writeUInt32BE(bytes.length);
  result.write(type, 4, 'ascii');
  bytes.copy(result, 8);
  let crc = 0xffffffff;
  for (const value of result.subarray(4, -4)) {
    crc ^= value;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  result.writeUInt32BE((crc ^ 0xffffffff) >>> 0, result.length - 4);
  return result;
}

// Write known scanline samples directly; expected pixels do not depend on a decoder.
function fixture({ name, width, height, depth, color, pixel, rgba, interlaced = false, palette, transparency }) {
  const channels = color === 3 ? 1 : 3;
  const passes = interlaced
    ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
    : [[0, 0, 1, 1]];
  const rows = [];
  for (const [startX, startY, stepX, stepY] of passes) {
    if (startX >= width || startY >= height) continue;
    for (let y = startY; y < height; y += stepY) {
      const row = Buffer.alloc(1 + Math.ceil(Math.ceil((width - startX) / stepX) * channels * depth / 8));
      let bit = 0;
      for (let x = startX; x < width; x += stepX) for (const sample of pixel(x, y)) {
        if (depth === 16) row.writeUInt16BE(sample, 1 + bit / 8);
        else row[1 + Math.floor(bit / 8)] |= sample << (8 - depth - bit % 8);
        bit += depth;
      }
      rows.push(row);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4);
  header[8] = depth; header[9] = color; header[12] = Number(interlaced);
  const bytes = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    ...(palette ? [chunk('PLTE', Buffer.from(palette.flat()))] : []),
    ...(transparency ? [chunk('tRNS', transparency)] : []),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0)),
  ]);
  const expected = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) expected.set(rgba(x, y), (y * width + x) * 4);
  return { name, width, height, bytes, expected };
}

function pngWorkerFixtures() {
  const samples = [0, 128, 129, 255, 256, 32768, 32896, 65535];
  const rgb16 = (x, y) => [samples[x], samples[(x + y + 2) % samples.length], samples[(x + 5) % samples.length]];
  const palette = [[12, 34, 56], [210, 220, 230], [5, 111, 201], [83, 72, 61]];
  const alpha = [0, 64, 128, 255];
  const rgb8 = x => x % 2 ? [90, 80, 70] : [12, 34, 56];
  const transparent16 = Buffer.alloc(6);
  [129, 255, 32768].forEach((value, index) => transparent16.writeUInt16BE(value, index * 2));
  return [
    fixture({ name: 'adam7-rgb8', width: 9, height: 9, depth: 8, color: 2, interlaced: true,
      pixel: (x, y) => [1 + x * 7 + y * 3, 2 + x * 2 + y * 19, 3 + x * 23 + y * 5],
      rgba: (x, y) => [1 + x * 7 + y * 3, 2 + x * 2 + y * 19, 3 + x * 23 + y * 5, 255] }),
    fixture({ name: 'rgb16', width: 8, height: 2, depth: 16, color: 2,
      pixel: rgb16, rgba: (x, y) => [...rgb16(x, y).map(value => value >>> 8), 255] }),
    fixture({ name: 'palette2-alpha', width: 9, height: 3, depth: 2, color: 3, palette,
      transparency: Buffer.from(alpha), pixel: (x, y) => [(x + y) % 4],
      rgba: (x, y) => [...palette[(x + y) % 4], alpha[(x + y) % 4]] }),
    fixture({ name: 'rgb8-trns', width: 3, height: 2, depth: 8, color: 2,
      transparency: Buffer.from([0, 12, 0, 34, 0, 56]), pixel: rgb8,
      rgba: x => [...rgb8(x), x % 2 ? 255 : 0] }),
    fixture({ name: 'rgb16-trns', width: 2, height: 2, depth: 16, color: 2,
      transparency: transparent16, pixel: () => [129, 255, 32768], rgba: () => [0, 0, 128, 0] }),
  ];
}

function corruptPixelCrc(bytes) {
  const broken = Buffer.from(bytes);
  const idat = broken.indexOf(Buffer.from('IDAT'));
  broken[idat + 4 + broken.readUInt32BE(idat - 4)] ^= 1;
  return broken;
}

async function workerMessage(script, task) {
  const worker = new Worker(script);
  let timeout;
  try {
    return await new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(`worker response timed out: ${script}`)), 10000);
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error(`worker exited before replying: ${code}`)));
      worker.postMessage(task);
    });
  } finally {
    clearTimeout(timeout);
    await worker.terminate();
  }
}

module.exports = { pngWorkerFixtures, corruptPixelCrc, workerMessage };
