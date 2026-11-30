'use strict';

const assert = require('assert');
const cp = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const root = path.resolve(__dirname, '..');
const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-command-init-'));
const first = path.join(workspace, 'first');
const second = path.join(workspace, 'second');
const taskKey = 'tasks.once::Once';
const triggerKey = 'tasks.trigger::Trigger';
let projectDir = first;
let pick = items => items[0];
let parseCount = 0;
const spawned = [];
const notifications = [];
const plain = value => JSON.parse(JSON.stringify(value));
const vscode = {
  EventEmitter: class { event = () => ({ dispose() {} }); fire() {} dispose() {} },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: workspace } }],
    getConfiguration: () => ({ get: key => key === 'okScriptProjectPath' ? projectDir : '' }),
  },
  window: {
    createOutputChannel: () => ({ appendLine() {}, clear() {}, show() {}, dispose() {} }),
    showInformationMessage: async message => { notifications.push(message); },
    showWarningMessage: async message => { notifications.push(message); },
    showErrorMessage: async message => { notifications.push(message); },
    showQuickPick: async items => pick(items),
  },
  commands: { executeCommand: async () => {} },
};
function loadModule(relative) {
  const exports_ = {};
  vm.runInNewContext(fs.readFileSync(path.join(root, 'out', relative + '.js'), 'utf8'), {
  exports: exports_, process, Buffer, setTimeout, clearTimeout,
  require(name) {
    if (name === './run/python') return loadModule('run/python');
    if (name === './run/status') return loadModule('run/status');
    if (name.startsWith('../')) name = './' + name.slice(3);
    if (name === 'vscode') return vscode;
    if (name === 'child_process') return {
      execFile(python, args, options, callback) {
        if (path.basename(args[0]) === 'parse_config_tasks.py') {
          parseCount++;
          return cp.execFile(python, args, options, callback);
        }
        // The command must load persisted state before launching. A background
        // framework import is independent of that contract and needs no GUI here.
        callback(null, JSON.stringify({ ok: false, error: 'No GUI framework in fixture' }), '');
      },
      spawn(python, args, options) {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = new EventEmitter();
        child.stdin.writable = true;
        const writes = [];
        child.stdin.write = value => { writes.push(value); return true; };
        spawned.push({ python, args, options, writes, child });
        return child;
      },
    };
    if (name === './localization') return {
      selectedProjectLocale: () => 'en',
      tr: (key, args = {}) => key.replace(/\{(\w+)\}/g, (_, name) => args[name] ?? `{${name}}`),
    };
    if (name === './projectConfig') return { resolveProjectDir: () => projectDir, i18nPoDirectorySetting: () => 'i18n' };
    if (name === './toolboxState') return { loadToolboxState: () => ({}), notifyExecutorRunning() {} };
    if (name === './taskReconcile') return require('../out/taskReconcile');
    if (name.startsWith('.')) return {};
    return require(name);
  },
});
  return exports_;
}
const exports_ = loadModule('consolePanel');

function createHost() { return new exports_.ConsoleViewProvider({ fsPath: root }, {}); }
function reset() { spawned.length = 0; notifications.length = 0; projectDir = first; pick = items => items[0]; }

(async () => {
  try {
    fs.mkdirSync(first);
    fs.mkdirSync(path.join(second, 'src'), { recursive: true });
    const config = 'config = {"onetime_tasks": [["tasks.once", "Once"]], "trigger_tasks": [["tasks.trigger", "Trigger"]]}\n';
    fs.writeFileSync(path.join(first, 'config.py'), config);
    fs.writeFileSync(path.join(second, 'src', 'config.py'), config);
    fs.mkdirSync(path.join(workspace, '.vscode'));
    fs.writeFileSync(path.join(workspace, '.vscode', 'ok-script-toolkit-tasks.json'), JSON.stringify({
      projects: {
        [first]: { tasks: { [taskKey]: { params: { retries: 7, enabled: false } } }, enabledTriggers: [triggerKey], globalConfigs: { game: { speed: 2.5 } } },
        [second]: { tasks: { [taskKey]: { params: { retries: 2 } } }, enabledTriggers: [], globalConfigs: { game: { speed: 1 } } },
      },
    }));

    const host = createHost();
    const before = parseCount;
    await Promise.all([host.commandStartExecutor(), host.commandStartExecutor()]);
    assert.strictEqual(parseCount, before + 1, 'concurrent cold commands share task initialization');
    assert.strictEqual(spawned.length, 1, 'cold commands must launch just one executor');
    const launched = spawned[0];
    assert.strictEqual(launched.args.at(-1), 'config', 'cold launch must use the actual root config module');
    assert.strictEqual(launched.options.cwd, first);
    assert.deepStrictEqual(JSON.parse(launched.options.env.OK_TOOLKIT_TRIGGERS), [triggerKey]);
    assert.deepStrictEqual(JSON.parse(launched.options.env.OK_LANG_HINTS_INJECT), { [taskKey]: { retries: 7, enabled: false } });
    assert.deepStrictEqual(JSON.parse(launched.options.env.OK_TOOLKIT_GCONFIG), { game: { speed: 2.5 } });
    assert.strictEqual(host.view, null, 'the command must work before a Console webview exists');
    launched.child.emit('close', 0);

    projectDir = second;
    await host.commandStartExecutor();
    assert.strictEqual(spawned[1].args.at(-1), 'src.config', 'a new project must reload its own module');
    assert.deepStrictEqual(JSON.parse(spawned[1].options.env.OK_TOOLKIT_TRIGGERS), []);
    assert.deepStrictEqual(JSON.parse(spawned[1].options.env.OK_LANG_HINTS_INJECT), { [taskKey]: { retries: 2 } });
    spawned[1].child.emit('close', 0);

    reset();
    const runHost = createHost();
    await runHost.commandRunTask();
    assert.strictEqual(spawned.length, 1, 'Run Task must load and offer tasks without first opening Console');
    assert.deepStrictEqual(plain(spawned[0].writes), [`onetime_enqueue ${taskKey}\n`]);
    spawned[0].child.emit('close', 0);

    reset();
    const staleHost = createHost();
    pick = items => { projectDir = second; return items[0]; };
    await staleHost.commandRunTask();
    assert.strictEqual(spawned.length, 0, 'a picker opened for the old project must not launch its task in the new project');
    console.log('Executor commands: cold initialization, persisted state, concurrent start, project switch and stale picker passed');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
