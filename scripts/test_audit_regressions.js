'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');

// Provide a minimal vscode stub for modules that import vscode
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vscode') {
    return {
      workspace: {
        workspaceFolders: undefined,
        getConfiguration: () => ({ get: (_k, d) => d, inspect: () => undefined }),
        createFileSystemWatcher: () => ({ onDidChange: () => {}, onDidCreate: () => {}, onDidDelete: () => {}, dispose: () => {} }),
      },
      window: {
        createOutputChannel: () => ({ appendLine: () => {}, dispose: () => {} }),
      },
      EventEmitter: class { constructor() { this.event = () => {}; } fire() {} dispose() {} },
      RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
      Uri: { file: (f) => ({ fsPath: f }) },
      env: { language: 'en' },
      l10n: { t: (msg, args = {}) => msg.replace(/\{(\w+)\}/g, (_, k) => String(args[k] ?? k)) },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const { parsePo } = require('../out/langData');
const { isPathInsideRoot } = require('../out/saveToAssetsPure');
const { positionPublishOutputFiles } = require('../out/positionPublishStore');

Module._load = originalLoad;

// 1. Character Manager skillTypeOptions hoisting bug regression check
{
  const appJsPath = path.join(root, 'media', 'characterManager', 'app.js');
  const appJs = fs.readFileSync(appJsPath, 'utf8');
  const declarations = [...appJs.matchAll(/function\s+skillTypeOptions\s*\(/g)];
  assert.equal(
    declarations.length,
    1,
    `media/characterManager/app.js must define skillTypeOptions() exactly once (found ${declarations.length})`,
  );
  const snippetStart = appJs.indexOf('const SKILL_TYPE_IDS =');
  const snippetEnd = appJs.indexOf('function selectControl(');
  assert(snippetStart >= 0 && snippetEnd > snippetStart, 'SKILL_TYPE_IDS..skillTypeOptions block should exist');
  const ctx = {
    t: (k) => ({
      skillTypeNormalAttack: 'Normal Attack',
      skillTypeSkill: 'Battle Skill',
      skillTypeCombo: 'Combo Skill',
      skillTypeUltimate: 'Ultimate',
      skillTypeTalent: 'Talent',
      skillTypePotential: 'Potential',
    }[k] || k),
    text: (v) => (v == null ? '' : String(v)),
  };
  vm.runInNewContext(`${appJs.slice(snippetStart, snippetEnd)}\nthis.__opts = skillTypeOptions();`, ctx);
  assert.deepEqual(
    Array.from(ctx.__opts, (o) => o.value),
    ['normal_attack', 'skill', 'combo', 'ultimate', 'talent', 'potential'],
    'skillTypeOptions() must return canonical skill_type IDs as option values',
  );
  assert.equal(ctx.__opts[0].label, 'Normal Attack', 'skillTypeOptions() must preserve localized display label');
  console.log('  ok    characterManager skillTypeOptions() preserves canonical IDs without hoisting overwrite');
}

// 2. parsePo handles fuzzy, msgctxt, msgid_plural, and msgstr[0]
{
  const poContent = [
    '#, fuzzy',
    'msgid "Fuzzy OCR"',
    'msgstr "Bad Fuzzy"',
    '',
    'msgctxt "combat_hud"',
    '"_layer"',
    'msgid "HP [0-9]+"',
    'msgstr "生命 [0-9]+"',
    '',
    'msgid "Enemy"',
    'msgid_plural "Enemies"',
    '"_plural_tail"',
    'msgstr[0] "敌人"',
    'msgstr[1] "多个敌人"',
    '',
  ].join('\n');

  const parsed = parsePo(poContent);
  const byId = new Map(parsed.map((e) => [e.msgid, e.msgstr]));
  assert.equal(byId.has('Fuzzy OCR'), false, 'fuzzy PO entries must be skipped');
  assert.equal(byId.get('HP [0-9]+'), '生命 [0-9]+', 'msgctxt multiline must not corrupt msgid');
  assert.equal(byId.get('Enemy'), '敌人', 'msgid_plural multiline must not corrupt singular msgid and msgstr[0] must be read');
  console.log('  ok    parsePo skips #, fuzzy and isolates msgctxt / msgid_plural / msgstr[0]');
}

// 3. isPathInsideRoot & positionPublishStore preserve nested non-existent segments
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-root-guard-'));
  try {
    const projectRoot = path.join(tmp, 'project');
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(projectRoot, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const validNested = path.join(projectRoot, 'new_dir', 'sub_dir', 'Labels.py');
    assert.equal(isPathInsideRoot(projectRoot, validNested), true);
    assert.deepEqual(
      positionPublishOutputFiles(projectRoot, 'json', {
        rect: true,
        point: true,
        jsonTarget: 'new_dir/sub_dir/positions.json',
        pythonTargetDir: 'src/scene',
      }),
      [path.join(projectRoot, 'new_dir', 'sub_dir', 'positions.json')],
    );

    const trickPath = `${projectRoot}${path.sep}nonexistent_dir${path.sep}..${path.sep}..${path.sep}outside${path.sep}Labels.py`;
    assert.equal(isPathInsideRoot(projectRoot, trickPath), false);

    const escapeLink = path.join(projectRoot, 'linked_out');
    fs.symlinkSync(outsideDir, escapeLink, 'junction');
    const nestedViaLink = path.join(escapeLink, 'brand_new_sub', 'positions.json');
    assert.equal(isPathInsideRoot(projectRoot, nestedViaLink), false);

    assert.deepEqual(
      positionPublishOutputFiles(projectRoot, 'json', {
        rect: true,
        point: true,
        jsonTarget: 'linked_out/brand_new_sub/positions.json',
        pythonTargetDir: 'src/scene',
      }),
      [],
    );
    console.log('  ok    isPathInsideRoot & positionPublishStore preserve nested non-existent segments');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 4. screenshotCapture forwards title_is_regex and top_hwnd_class
{
  const captureSrc = fs.readFileSync(path.join(root, 'src', 'screenshotCapture.ts'), 'utf8');
  assert(captureSrc.includes('title_is_regex'), 'screenshotCapture.ts must forward title_is_regex');
  assert(captureSrc.includes('top_hwnd_class'), 'screenshotCapture.ts must forward top_hwnd_class');
  console.log('  ok    screenshotCapture.ts forwards title_is_regex and top_hwnd_class');
}

console.log('Audit regressions: all checks passed');
