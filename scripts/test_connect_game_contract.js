const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { makeTmpDir } = require('./test-tmp');

const projectDir = makeTmpDir('game-connect-contract');
const out = path.resolve(__dirname, '../out');
const vscode = {
  workspace: { workspaceFolders: [{ uri: { fsPath: projectDir } }] },
  Disposable: class { constructor(dispose) { this.dispose = dispose; } },
};
function load(name, mocks) {
  const exports = {};
  vm.runInNewContext(fs.readFileSync(path.join(out, `${name}.js`), 'utf8'), {
    exports, __dirname: out, console, process, Buffer,
    require: name => Object.hasOwn(mocks, name) ? mocks[name] : require(name),
  }, { filename: `${name}.js` });
  return exports;
}
const state = load('toolboxState', { vscode });
const requests = [];
let run;
const { GameConnectService } = load('toolboxConnect', {
  vscode,
  './localization': { tr: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => String(values[key])) },
  './toolboxState': state,
  './consolePanel': {
    resolveProjectContext: () => ({ projectDir, pythonPath: 'python' }),
    pythonScript: () => 'connect_game.py',
    parseJsonFromStdout: stdout => JSON.parse(stdout.trim().split('\n').at(-1)),
    runPython: async (_python, args, cwd) => {
      requests.push({ args: Array.from(args), cwd });
      return run(args);
    },
  },
});
const response = value => ({ stdout: JSON.stringify(value), stderr: '' });
const connection = devicesFolder => ({ ok: true, hwnd: 101, pid: 2, title: 'Game', exe: 'game.exe', devices_folder: devicesFolder });

(async () => {
  const confirmed = path.join(projectDir, 'state at connection');
  run = async args => response(args.includes('--disconnect') ? { ok: true, disconnected: true } : connection(confirmed));
  const first = new GameConnectService({});
  await first.connect();
  assert.strictEqual(state.loadToolboxState(projectDir).game.devicesFolder, confirmed);
  const store = JSON.parse(fs.readFileSync(path.join(projectDir, '.vscode', 'ok-script-toolkit-toolbox.json'), 'utf8'));
  assert.strictEqual(store.projects[projectDir].game.devicesFolder, confirmed, 'the exact store survives an IDE restart');
  first.dispose();
  const reopened = new GameConnectService({});
  await reopened.disconnect();
  assert.deepStrictEqual(requests.at(-1).args,
    ['connect_game.py', projectDir, '--disconnect', '--devices-folder', confirmed]);
  assert.strictEqual(state.loadToolboxState(projectDir).game, null);
  reopened.dispose();

  // A Disconnect queued while Connect is pending must use its eventual path,
  // not the previous connection's path captured when the button was clicked.
  state.saveToolboxStateChecked(projectDir, { game: { ...connection(confirmed), connectedAt: 1, devicesFolder: confirmed } });
  const queuedFolder = path.join(projectDir, 'new state');
  let releaseConnect;
  run = args => args.includes('--disconnect')
    ? Promise.resolve(response({ ok: true, disconnected: true }))
    : new Promise(resolve => { releaseConnect = () => resolve(response(connection(queuedFolder))); });
  const queued = new GameConnectService({});
  const connecting = queued.connect();
  await Promise.resolve();
  assert.strictEqual(typeof releaseConnect, 'function');
  const beforeDisconnect = requests.length;
  const disconnecting = queued.disconnect();
  await Promise.resolve();
  assert.strictEqual(requests.length, beforeDisconnect, 'device mutations remain serialized');
  releaseConnect();
  await Promise.all([connecting, disconnecting]);
  assert.deepStrictEqual(requests.at(-1).args,
    ['connect_game.py', projectDir, '--disconnect', '--devices-folder', queuedFolder]);
  queued.dispose();

  // Legacy state has no confirmed path. Do not invent a configs/ fallback or
  // announce success when the CLI cannot resolve the project's current config.
  const legacyGame = { hwnd: 101, pid: 2, title: 'Game', exe: 'game.exe', connectedAt: 1 };
  state.saveToolboxStateChecked(projectDir, { game: legacyGame });
  run = async () => { throw Object.assign(new Error('missing_settings: missing_config_module'), { code: 'CONFIG_RESOLUTION_FAILED' }); };
  const legacy = new GameConnectService({});
  const statuses = [];
  legacy.attachUi(text => statuses.push(text), () => {});
  let overlayStops = 0;
  legacy.overlayHostProjectDir = projectDir;
  legacy.overlayHost = { kill() { overlayStops++; } };
  await legacy.disconnect();
  assert.deepStrictEqual(requests.at(-1).args, ['connect_game.py', projectDir, '--disconnect']);
  assert.strictEqual(state.loadToolboxState(projectDir).game.hwnd, 101, 'a failed cleanup keeps the diagnostic connection record');
  assert(statuses.at(-1).includes('missing_settings'));
  assert.strictEqual(overlayStops, 1, 'the local overlay remains stoppable even when config resolution fails');
  legacy.dispose();
  console.log('Game connection storage binding and queued disconnect: OK');
})().catch(error => { console.error(error); process.exitCode = 1; });
