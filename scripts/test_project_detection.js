#!/usr/bin/env node
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { hasProjectConfig } = require('../out/projectDetection');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-project-detection-'));
const projects = [];
function fixture(files) {
  const dir = path.join(temp, String(projects.length));
  projects.push(dir);
  fs.mkdirSync(dir);
  for (const [file, content] of Object.entries(files)) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

try {
  for (const file of ['config.py', 'src/config.py', 'config/__init__.py', 'src/config/__init__.py']) {
    assert(hasProjectConfig(fixture({ [file]: 'config = {}' })), file);
  }
  for (const entry of ['main.py', 'run.py', 'run_task.py']) {
    for (const [statement, target] of [
      ['from app.settings import config as active_config', 'app/settings.py'],
      ['if True: from app.settings import config', 'app/settings.py'],
      ['from .app.settings import config', 'app/settings.py'],
      ['from.app.settings import config', 'app/settings.py'],
      ['from app . settings import config', 'app/settings.py'],
      ['from app.settings import(config)', 'app/settings.py'],
      ['from app.settings import (\n other, # comment\n config as active_config,\n)', 'app/settings/__init__.py'],
      ['from app import config', 'app/config.py'],
      ['from app import config', 'app/config/__init__.py'],
      ['import os, app.config as active_config', 'app/config.py'],
      ['if True:\n    from app.settings import \\\n config', 'app/settings.py'],
    ]) {
      assert(hasProjectConfig(fixture({ [entry]: statement, [target]: 'raise AssertionError("do not execute project code")' })), `${entry}: ${statement}`);
    }
  }
  for (const source of [
    '# from app.settings import config',
    '"""\nfrom app.settings import config\n"""',
    "'''\nfrom app.settings import config\n'''",
    'message = "from app.settings import config"',
    'from app.settings import other',
    'from missing.settings import config',
    'import app.settings',
  ]) {
    assert.strictEqual(hasProjectConfig(fixture({ 'main.py': source, 'app/settings.py': 'config = {}' })), false, source);
  }
  assert.strictEqual(hasProjectConfig(''), false);
  assert.strictEqual(hasProjectConfig(path.join(temp, 'missing')), false);
  const live = fixture({ 'main.py': 'from app.settings import other', 'app/settings.py': 'config = {}' });
  assert.strictEqual(hasProjectConfig(live), false);
  fs.writeFileSync(path.join(live, 'main.py'), 'from app.settings import config');
  assert(hasProjectConfig(live), 'entry edits enable the project immediately');
  fs.unlinkSync(path.join(live, 'app/settings.py'));
  assert.strictEqual(hasProjectConfig(live), false, 'deleting a config disables the project');
  fs.writeFileSync(path.join(live, 'app/settings.py'), 'config = {}');

  // Exercise the real project resolver and entrypoint gate with a project outside
  // the open workspace. Watcher events must reevaluate the currently selected root.
  let configured = '';
  const watchers = [];
  const contexts = [];
  let captureCount = 0;
  let captureHotkey;
  const disposable = () => ({ dispose() {} });
  const vscode = {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: live } }],
      getConfiguration: () => ({ get: key => key === 'okScriptProjectPath' ? configured : undefined }),
      onDidChangeWorkspaceFolders: disposable,
      onDidChangeConfiguration: disposable,
      createFileSystemWatcher(pattern) {
        const watcher = { pattern, dispose() {} };
        for (const event of ['Create', 'Change', 'Delete']) {
          watcher[`onDid${event}`] = callback => { watcher[event] = callback; return disposable(); };
        }
        watchers.push(watcher);
        return watcher;
      },
    },
    commands: {
      executeCommand: (...args) => { contexts.push(args); return Promise.resolve(); },
      registerCommand: disposable,
    },
    Disposable: class { constructor(dispose) { this.dispose = dispose; } },
    RelativePattern: class { constructor(base, pattern) { this.base = base; this.pattern = pattern; } },
  };
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === 'vscode') return vscode;
    if (parent?.filename.endsWith(`${path.sep}entrypoint.js`)) {
      if (request === './extension') return { activate() {}, deactivate() {} };
      if (request === './globalScreenshotHotkey') return { GlobalScreenshotHotkey: class {
        constructor(_path, _python, capture) { captureHotkey = capture; }
        dispose() {}
      } };
      if (request === './backgroundScreenshot') return { captureInboxScreenshotInBackground: async () => { captureCount++; return false; } };
      if (request === './screenshotCapture') return { getProjectConfig: () => ({ pythonPath: 'python' }) };
    }
    return originalLoad.apply(this, arguments);
  };
  try {
    const projectConfig = require('../out/projectConfig');
    assert.strictEqual(projectConfig.resolveProjectDir(), live, 'custom module auto-detects workspace root');
    configured = live;
    vscode.workspace.workspaceFolders = [];
    require('../out/entrypoint').activate({ extensionPath: temp, extension: { id: 'test.toolkit' }, subscriptions: [] });
    captureHotkey();
    assert.strictEqual(captureCount, 1, 'the global shortcut reaches the same inbox capture entrypoint');
    const external = watchers.find(watcher => watcher.pattern.base === live);
    assert(external && external.pattern.pattern === '**/*.py', 'configured external projects have a Python watcher');
    assert.deepStrictEqual(contexts.at(-1), ['setContext', 'okScriptToolkit.projectReady', true]);
    fs.writeFileSync(path.join(live, 'main.py'), 'from app.settings import other');
    external.Change();
    assert.strictEqual(contexts.at(-1)[2], false, 'changing the entry refreshes the command gate');
    fs.writeFileSync(path.join(live, 'main.py'), 'from app.settings import config');
    external.Change();
    assert.strictEqual(contexts.at(-1)[2], true);
    fs.unlinkSync(path.join(live, 'app/settings.py'));
    external.Delete();
    assert.strictEqual(contexts.at(-1)[2], false);
    fs.writeFileSync(path.join(live, 'app/settings.py'), 'config = {}');
    external.Create();
    assert.strictEqual(contexts.at(-1)[2], true);
  } finally {
    Module._load = originalLoad;
  }
  console.log('Project detection: module/package imports, inert literals, auto roots and external watcher gate passed');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
