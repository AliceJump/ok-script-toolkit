const assert = require('assert');
const path = require('path');
const { findReferencesInText } = require(path.join(__dirname, '..', 'out', 'templateReferences'));
const src = [
  'box = self.find_one(fL.btn_claim)',
  'self.click(Features.btn_claim)',
  '# fL.btn_claim in a comment is ignored',
  'other = fL.btn_claim_all  # different template',
  'self.pos.btn_claim.to_box()',
  'self.find_feature("btn_claim")',
].join('\n');
const refs = findReferencesInText(src, 'btn_claim', ['fL', 'Features']);
assert.deepStrictEqual(refs.map((r) => [r.line, r.kind]), [
  [0, 'feature'], [1, 'feature'], [4, 'position'], [5, 'key'],
]);
assert.strictEqual(refs[0].column, 20);
assert.deepStrictEqual(findReferencesInText(src, '', ['fL']), []);
assert.strictEqual(findReferencesInText('fL.a.b', 'a.b', ['fL']).length, 1); // 点号按字面匹配
assert.deepStrictEqual(findReferencesInText([
  'pass  # fL.btn_claim and "btn_claim" are only comments',
  '"""Example:', 'fL.btn_claim', '"""',
  'note = "example fL.btn_claim"',
  'real = fL . btn_claim',
  'prefix = fL.btn_claim更多',
  'nested = object.fL.btn_claim',
  'key = "btn_claim" # trailing comment fL.btn_claim',
].join('\n'), 'btn_claim', ['fL']).map(ref => [ref.line, ref.kind]), [[5, 'feature'], [8, 'key']]);
assert.strictEqual(findReferencesInText('模板.按钮', '按钮', ['模板'])[0].column, 0);
assert.strictEqual(findReferencesInText('other = \'escaped\\\' fL.btn_claim\'\nreal = fL.btn_claim', 'btn_claim', ['fL']).length, 1);
console.log('ok  template references');
