const assert = require('assert');
const path = require('path');
const fs = require('fs');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'src/run/characterDiagnostics.ts'), 'utf8');
const js = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const mod = { exports: {} };
Function('exports', js)(mod.exports);
const { issuesToDiagnostics } = mod.exports;
const out = issuesToDiagnostics(
  [{ message: 'missing id', severity: 'error', source: { fileName: 'char_a.json' } }],
  { characterDir: '/proj/skills' },
);
assert.strictEqual(out.length, 1);
assert.strictEqual(out[0].line, 0);
assert.ok(out[0].file.includes('char_a.json'));
const mapped = issuesToDiagnostics([
  { message: 'bad translation', severity: 'error', source: { kind: 'locale' } },
  { message: 'bad effect', severity: 'error', source: { kind: 'effects' } },
], { masterFile: '/custom/master.json', localeFile: '/custom/names.json', effectsFile: '/custom/effects.py' });
assert.strictEqual(mapped[0].file, '/custom/names.json');
assert.strictEqual(mapped[1].file, '/custom/effects.py');
console.log('ok  character diagnostics');
