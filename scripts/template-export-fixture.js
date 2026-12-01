'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PNG } = require('pngjs');
const { decodeRgba } = require('../out/imageDecode');

/**
 * Transaction fixture only: it does not reproduce native packing or PNG metadata.
 * Split copies validation crops; Packed emits each source as a genuine fixture PNG.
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
    const validation = path.join(path.dirname(outputDirectory), 'validation');
    for (const file of fs.readdirSync(validation)) {
      fs.copyFileSync(path.join(validation, file), path.join(outputDirectory, file));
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
