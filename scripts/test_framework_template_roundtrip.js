'use strict';

/** Actual VS Code host -> Python CLI -> pinned upstream exporter, without renderer injection. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { spawnSync } = require('node:child_process');
const { makeTmpDir } = require('./test-tmp');

const frameworkSource = process.env.OK_SCRIPT_FRAMEWORK_SOURCE;
const python = process.env.OK_SCRIPT_EXPORT_PYTHON;
if (!frameworkSource || !python) {
  console.log('SKIP native host roundtrip: set OK_SCRIPT_FRAMEWORK_SOURCE and OK_SCRIPT_EXPORT_PYTHON');
  process.exit(0);
}

const root = makeTmpDir('framework-host-roundtrip');
const project = path.join(root, 'project');
const source = path.join(project, 'ok_templates');
const tests = path.resolve(__dirname, '..', 'python', 'tests');
const childEnvironment = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };

function runPython(script, args = []) {
  const result = spawnSync(python, ['-c', script, ...args], {
    cwd: root, encoding: 'utf8', env: childEnvironment, timeout: 30_000,
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  return result.stdout;
}

function snapshot(directory) {
  const result = {};
  function visit(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(current, entry.name);
      assert(!entry.isSymbolicLink(), 'fixtures and generated outputs must not contain symlinks');
      if (entry.isDirectory()) visit(file);
      else result[path.relative(directory, file).split(path.sep).join('/')] = fs.readFileSync(file);
    }
  }
  visit(directory);
  return result;
}

// Keep the native implementation in its upstream source. Only desktop import wiring
// is stubbed; the real functions use real OpenCV, NumPy and Pillow in both paths.
const prepareFixture = String.raw`
import json, os, sys
from pathlib import Path
sys.path.insert(0, sys.argv[2])
from framework_export_oracle import load_exports
native = load_exports(os.environ['OK_SCRIPT_FRAMEWORK_SOURCE'])
np, cv2 = native['np'], native['cv2']
project = Path(sys.argv[1])
source = project / 'ok_templates'
source.mkdir(parents=True)
for image_id in (17, 29, 37):
    pixels = ((np.arange(48 * 32 * 3, dtype=np.uint16) + image_id * 19) % 256).astype(np.uint8).reshape(32, 48, 3)
    assert cv2.imwrite(str(source / f'screen-{image_id}.png'), pixels)
data = {
    'info': {'description': 'native metadata \u4fdd\u771f', 'version': 12},
    'licenses': [{'id': 4, 'name': 'project original assets'}],
    'images': [{'id': image_id, 'file_name': f'screen-{image_id}.png', 'width': 48, 'height': 32,
                'license': 4, 'capture_id': f'capture-{image_id}'} for image_id in (17, 29, 37)],
    'annotations': [
        {'id': 71, 'image_id': 17, 'category_id': 9, 'bbox': [2.5, 3.5, 6.5, 5.5], 'area': 35.75,
         'iscrowd': 0, 'custom': {'source': 'author', 'confidence': 0.9}},
        {'id': 82, 'image_id': 29, 'category_id': 13, 'bbox': [20, 10, 6, 5], 'area': 30,
         'iscrowd': 0, 'custom': {'source': 'second'}},
        {'id': 93, 'image_id': 17, 'category_id': 25, 'bbox': [35, 20, 4, 4], 'area': 16,
         'iscrowd': 0, 'custom': {'source': 'box'}},
    ],
    'categories': [
        {'id': 9, 'name': '\u4fdd\u5b58_button', 'supercategory': 'ui', 'custom': 'category-metadata'},
        {'id': 13, 'name': 'another_button', 'supercategory': 'ui'},
        {'id': 25, 'name': 'box_region', 'supercategory': 'ui'},
    ],
}
(source / 'coco_annotations.json').write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
package = project / 'ok' / 'feature'
package.mkdir(parents=True)
(package.parent / '__init__.py').write_text('', encoding='utf-8')
(package / '__init__.py').write_text('', encoding='utf-8')
(package / 'FeatureSet.py').write_text(
    'import os, sys\n'
    + 'from pathlib import Path\n'
    + f'sys.path.insert(0, {sys.argv[2]!r})\n'
    + 'from framework_export_oracle import load_exports\n'
    + "_exports = load_exports(os.environ['OK_SCRIPT_FRAMEWORK_SOURCE'])\n"
    + 'def _record(function):\n'
    + '    def export(*args, **kwargs):\n'
    + f'        with open({str(project / "native-calls.log")!r}, "a", encoding="utf-8") as stream:\n'
    + '            stream.write(function.__name__ + "\\n")\n'
    + '        return function(*args, **kwargs)\n'
    + '    return export\n'
    + "generate_templates = _record(_exports['generate_templates'])\n"
    + "compress_copy_coco = _record(_exports['compress_copy_coco'])\n"
    + "print('upstream exporter import diagnostic')\n", encoding='utf-8')
(project / 'src').mkdir()
(project / 'src' / '__init__.py').write_text('', encoding='utf-8')
(project / 'src' / 'config.py').write_text("raise AssertionError('export imported src.config')\n", encoding='utf-8')
`;

const directReference = String.raw`
import os, sys
from pathlib import Path
sys.path.insert(0, sys.argv[3])
from framework_export_oracle import load_exports
native = load_exports(os.environ['OK_SCRIPT_FRAMEWORK_SOURCE'])
source, output = Path(sys.argv[1]), Path(sys.argv[2])
name = 'generate_templates' if sys.argv[4] == 'split' else 'compress_copy_coco'
native[name](str(source / 'coco_annotations.json'), str(output), str(source), generate_label_enmu=None)
`;

async function main() {
  runPython(prepareFixture, [project, tests]);
  const originalSource = snapshot(source);
  const originalData = JSON.parse(fs.readFileSync(path.join(source, 'coco_annotations.json'), 'utf8'));
  const oldLoad = Module._load;
  let observedInterpreterRoot;
  Module._load = function (request, parent, mainModule) {
    if (request === 'vscode') return {
      Uri: { file: fsPath => ({ fsPath }) },
      workspace: { workspaceFolders: undefined, getConfiguration: (_section, scope) => ({
        get: (_key, fallback) => fallback,
        inspect: key => {
          if (key !== 'okScriptPython') return undefined;
          observedInterpreterRoot = scope?.fsPath;
          return { workspaceFolderValue: python };
        },
      }) },
      env: { language: 'en' },
      l10n: { t: (message, values = {}) => message.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? key)) },
      CancellationError: class CancellationError extends Error {},
    };
    return oldLoad.call(this, request, parent, mainModule);
  };
  let TemplateAssetData;
  try { ({ TemplateAssetData } = require('../out/templateAssetData')); }
  finally { Module._load = oldLoad; }

  // Deliberately omit the injectable renderer: exercise the shipped default.
  const service = new TemplateAssetData(project);
  service.load();
  assert.deepEqual(service.readErrors, []);
  for (const format of ['split', 'packed']) {
    const target = path.join(project, `assets-${format}`);
    const actual = format === 'split' ? path.join(target, 'templates') : target;
    const expected = path.join(root, `native-${format}`);
    runPython(directReference, [source, expected, tests, format]);
    await service.saveToAssets(target, false, undefined, undefined, undefined, undefined, format);
    assert.equal(observedInterpreterRoot, project, 'the default bridge uses the bound project interpreter');
    assert.deepEqual(snapshot(actual), snapshot(expected), `${format}: host bytes equal a direct native export`);
    assert.deepEqual(snapshot(source), originalSource, `${format}: source images and COCO are unchanged`);
    const first = snapshot(actual);
    runPython(directReference, [source, expected, tests, format]);
    await service.saveToAssets(target, false, undefined, undefined, undefined, undefined, format);
    assert.deepEqual(snapshot(actual), first, `${format}: repeated host export is byte-stable`);
    assert.deepEqual(snapshot(actual), snapshot(expected), `${format}: repeated host/native outputs stay equal`);
    assert.deepEqual(snapshot(source), originalSource, `${format}: repeated export preserves authoring bytes`);
    if (format === 'packed') {
      const outputData = JSON.parse(fs.readFileSync(path.join(target, 'coco_annotations.json'), 'utf8'));
      assert.deepEqual(outputData.info, originalData.info);
      assert.deepEqual(outputData.licenses, originalData.licenses);
      assert.deepEqual(outputData.annotations.map(item => item.custom), originalData.annotations.map(item => item.custom));
      assert.deepEqual(outputData.images.map(item => item.capture_id), ['capture-17', 'capture-29']);
      assert.equal(outputData.categories[0].custom, 'category-metadata');
    }
  }
  assert.deepEqual(fs.readFileSync(path.join(project, 'native-calls.log'), 'utf8').trim().split(/\r?\n/),
    ['generate_templates', 'generate_templates', 'compress_copy_coco', 'compress_copy_coco'],
    'the actual CLI called the original native APIs for every host export');
  console.log('PASS native host roundtrip: default renderer, real CLI, Split/Packed bytes, repeat stability, source and metadata preservation');
}

main().finally(() => fs.rmSync(root, { recursive: true, force: true }))
  .catch(error => { console.error(error); process.exitCode = 1; });
