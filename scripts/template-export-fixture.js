'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PNG } = require('pngjs');
const { decodeRgba } = require('../out/imageDecode');
const { roundTemplateCoordinate } = require('../out/splitTemplateFormat');

/**
 * Transaction fixture only: it does not reproduce native packing or PNG metadata.
 * Split emits test-only RGB crops; Packed emits each source as a genuine fixture PNG.
 * Native generation, metadata, and packing are exercised in the Python oracle tests.
 */
async function renderTemplateFixture(request) {
  const { data, sourceDirectory, outputDirectory, sourceHashes = {} } = request;
  const used = new Set(data.annotations.map(annotation => annotation.image_id));
  const images = data.images.filter(image => used.has(image.id));
  for (const image of images) {
    const bytes = fs.readFileSync(path.resolve(sourceDirectory, image.file_name));
    decodeRgba(bytes);
    const hash = crypto.createHash('sha256').update(bytes).digest('hex');
    if (sourceHashes[String(image.id)] && sourceHashes[String(image.id)] !== hash) throw new Error('fixture source changed');
  }
  fs.mkdirSync(outputDirectory, { recursive: true });
  if (request.format === 'split') {
    const categories = new Map(data.categories.map(category => [category.id, category.name]));
    for (const info of images) {
      const image = decodeRgba(fs.readFileSync(path.resolve(sourceDirectory, info.file_name)));
      for (const annotation of data.annotations.filter(row => row.image_id === info.id)) {
        const name = categories.get(annotation.category_id);
        const [x, y, width, height] = annotation.bbox;
        const [x1, y1, x2, y2] = [x, y, x + width, y + height].map(roundTemplateCoordinate);
        const crop = { width: x2 - x1, height: y2 - y1, data: Buffer.alloc((x2 - x1) * (y2 - y1) * 4, 255) };
        if (!name.startsWith('box_')) {
          for (let row = 0; row < crop.height; row++) {
            const offset = ((y1 + row) * image.width + x1) * 4;
            image.rgba.copy(crop.data, row * crop.width * 4, offset, offset + crop.width * 4);
          }
          for (let alpha = 3; alpha < crop.data.length; alpha += 4) crop.data[alpha] = 255;
        }
        const file = `${name}_${image.width}x${image.height}_${x1}_${y1}.png`;
        fs.writeFileSync(path.join(outputDirectory, file), PNG.sync.write(crop, { colorType: 2 }));
      }
    }
    return;
  }
  fs.mkdirSync(path.join(outputDirectory, 'images'));
  const exportedImages = images.map(image => {
    const fileName = `images/${image.id}.png`;
    const source = path.resolve(sourceDirectory, image.file_name);
    const { width, height, rgba } = decodeRgba(fs.readFileSync(source));
    fs.writeFileSync(path.join(outputDirectory, fileName), PNG.sync.write({ width, height, data: rgba }));
    return { ...image, file_name: fileName, width, height };
  });
  fs.writeFileSync(path.join(outputDirectory, 'coco_annotations.json'), JSON.stringify({
    ...data, images: exportedImages, annotations: data.annotations, categories: data.categories,
  }, null, 4));
}

module.exports = { renderTemplateFixture };
