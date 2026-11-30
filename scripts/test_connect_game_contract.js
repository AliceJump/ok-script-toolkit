const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { makeTmpDir } = require('./test-tmp');

const projectDir = makeTmpDir('game-connect-contract');
const out = path.resolve(__dirname, '../out');
let selectedProjectDir = projectDir;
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
    resolveProjectContext: () => ({ projectDir: selectedProjectDir, pythonPath: 'python' }),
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
  const originalRename = fs.renameSync;
  let failConnectSave = true;
  fs.renameSync = (...args) => {
    if (failConnectSave && String(args[1]).endsWith('ok-script-toolkit-toolbox.json')) {
      failConnectSave = false;
      throw Object.assign(new Error('simulated toolbox write failure'), { code: 'EACCES' });
    }
    return originalRename(...args);
  };
  try {
    releaseConnect();
    await Promise.all([connecting, disconnecting]);
  } finally { fs.renameSync = originalRename; }
  assert.deepStrictEqual(requests.at(-1).args,
    ['connect_game.py', projectDir, '--disconnect', '--devices-folder', queuedFolder]);
  queued.dispose();

  // Python's successful mutation remains recoverable even if the IDE state
  // write fails. Expose that real connection and retain its directory by root.
  state.saveToolboxStateChecked(projectDir, { game: { ...connection(confirmed), connectedAt: 1, devicesFolder: confirmed } });
  const unsavedFolder = path.join(projectDir, 'python confirmed but not persisted');
  run = async args => response(args.includes('--disconnect') ? { ok: true, disconnected: true } : connection(unsavedFolder));
  const unsaved = new GameConnectService({});
  const reflectedConnections = [];
  unsaved.attachUi(() => {}, () => { reflectedConnections.push(unsaved.currentState().game?.devicesFolder ?? null); });
  fs.renameSync = (...args) => {
    if (String(args[1]).endsWith('ok-script-toolkit-toolbox.json')) throw new Error('simulated toolbox write failure');
    return originalRename(...args);
  };
  try { await unsaved.connect(); } finally { fs.renameSync = originalRename; }
  assert.strictEqual(state.loadToolboxState(projectDir).game.devicesFolder, confirmed, 'the disk record deliberately stayed old');
  assert.strictEqual(unsaved.currentState().game.devicesFolder, unsavedFolder, 'Disconnect stays available for the actual Python connection');
  assert.strictEqual(reflectedConnections.at(-1), unsavedFolder, 'a failed host save still refreshes the recoverable connection controls');
  selectedProjectDir = path.join(projectDir, 'other-project');
  assert(!unsaved.currentState().game, 'another project cannot inherit the unpersisted connection');
  selectedProjectDir = projectDir;
  await unsaved.disconnect();
  assert.deepStrictEqual(requests.at(-1).args, ['connect_game.py', projectDir, '--disconnect', '--devices-folder', unsavedFolder]);
  assert.strictEqual(unsaved.currentState().game, null);
  assert.strictEqual(reflectedConnections.at(-1), null, 'successful cleanup also clears the visible recovery connection');
  // After successful cleanup, a newly persisted connection must take precedence.
  const laterFolder = path.join(projectDir, 'later persisted connection');
  state.saveToolboxStateChecked(projectDir, { game: { ...connection(laterFolder), connectedAt: 2, devicesFolder: laterFolder } });
  await unsaved.disconnect();
  assert.deepStrictEqual(requests.at(-1).args, ['connect_game.py', projectDir, '--disconnect', '--devices-folder', laterFolder]);
  unsaved.dispose();

  // The released legacy record is recognizable by its connection with no path;
  // explicitly ask Python to clean the old fixed configs directory.
  const legacyGame = { hwnd: 101, pid: 2, title: 'Game', exe: 'game.exe', connectedAt: 1 };
  state.saveToolboxStateChecked(projectDir, { game: legacyGame });
  run = async () => { throw new Error('device store is not writable'); };
  const legacy = new GameConnectService({});
  const statuses = [];
  legacy.attachUi(text => statuses.push(text), () => {});
  let overlayStops = 0;
  legacy.overlayHostProjectDir = projectDir;
  legacy.overlayHost = { kill() { overlayStops++; } };
  await legacy.disconnect();
  assert.deepStrictEqual(requests.at(-1).args, ['connect_game.py', projectDir, '--disconnect', '--legacy-devices']);
  assert.strictEqual(state.loadToolboxState(projectDir).game.hwnd, 101, 'a failed cleanup keeps the diagnostic connection record');
  assert(statuses.at(-1).includes('not writable'));
  assert.strictEqual(overlayStops, 1, 'the local overlay remains stoppable even when config resolution fails');
  legacy.dispose();
  console.log('Game connection storage binding and queued disconnect: OK');
})().catch(error => { console.error(error); process.exitCode = 1; });
