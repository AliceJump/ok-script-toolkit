const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { buildPublishPreview, readPublishedTemplateNames } = require(path.join(__dirname, '..', 'out', 'publishPreview'));
const p = buildPublishPreview({
  template: { format: 'packed', targetLabel: 'assets/', enumPath: 'src/LabelEnum.py', draftNames: ['b', 'a', 'a'], publishedNames: ['a', 'old'] },
  position: { format: 'json', files: ['assets/positions.json'], rect: true, point: false },
});
assert.deepStrictEqual(p.files.map((f) => f.label), [
  'assets/coco_annotations.json', 'assets/images/', 'src/LabelEnum.py', 'assets/positions.json',
]);
assert.deepStrictEqual(p.templates.map((r) => `${r.kind}:${r.label}`), ['keep:a', 'add:b', 'remove:old']);
assert.deepStrictEqual(p.counts, { add: 1, keep: 1, remove: 1 });
const empty = buildPublishPreview({});
assert.deepStrictEqual(empty.files, []);
const split = buildPublishPreview({ template: { format: 'split', targetLabel: 'custom/assets/',
  draftNames: ['crop'], publishedNames: ['previous'] } });
assert.deepStrictEqual(split.files.map(item => item.label), ['custom/assets/templates/']);
assert.deepStrictEqual(split.templates.map(item => item.kind), ['add', 'remove']);
const unknown = buildPublishPreview({ template: { format: 'packed', targetLabel: 'assets', draftNames: ['a'] } });
assert.strictEqual(unknown.comparisonAvailable, false);
assert.deepStrictEqual(unknown.templates, [], 'unknown existing names must not be claimed as new or unchanged');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-preview-'));
try {
  for (const folder of ['main', 'custom']) {
    const target = path.join(tmp, folder);
    fs.mkdirSync(path.join(target, 'templates'), { recursive: true });
    fs.writeFileSync(path.join(target, 'templates', folder + '_2x2_0_0.png'), 'existing crop');
    fs.writeFileSync(path.join(target, 'coco_annotations.json'), JSON.stringify({
      annotations: [{ category_id: 1 }], categories: [{ id: 1, name: folder + '_packed' }, { id: 2, name: 'unused' }],
    }));
  }
  assert.deepStrictEqual(readPublishedTemplateNames(path.join(tmp, 'custom'), 'split'), ['custom']);
  assert.deepStrictEqual(readPublishedTemplateNames(path.join(tmp, 'custom'), 'packed'), ['custom_packed']);
  assert.deepStrictEqual(readPublishedTemplateNames(path.join(tmp, 'absent'), 'packed'), []);
  fs.writeFileSync(path.join(tmp, 'custom', 'coco_annotations.json'), '{invalid');
  assert.strictEqual(readPublishedTemplateNames(path.join(tmp, 'custom'), 'packed'), undefined);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
console.log('ok  publish preview');
