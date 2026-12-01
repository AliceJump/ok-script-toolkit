const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');
const { makeTmpDir } = require('./test-tmp');

const projectDir = makeTmpDir('game-connect-contract');
const out = path.resolve(__dirname, '../out');
let selectedProjectDir = projectDir;
const pythonByProject = new Map();
const vscode = {
  workspace: { workspaceFolders: [{ uri: { fsPath: projectDir } }] },
  Disposable: class { constructor(dispose) { this.dispose = dispose; } },
  window: { createOutputChannel: () => ({ append() {}, appendLine() {}, dispose() {} }) },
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
const overlaySpawns = [];
let run;
const { GameConnectService } = load('toolboxConnect', {
  vscode,
  child_process: {
    spawn: (python, args, options) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.killed = false;
      child.kill = () => { child.killed = true; };
      overlaySpawns.push({ python, args: Array.from(args), cwd: options.cwd, child });
      return child;
    },
  },
  './localization': { tr: (text, values = {}) => text.replace(/\{(\w+)\}/g, (_, key) => String(values[key])) },
  './toolboxState': state,
  './consolePanel': {
    resolveProjectContext: (targetProjectDir = selectedProjectDir) => ({
      projectDir: targetProjectDir, pythonPath: pythonByProject.get(targetProjectDir) || 'python',
    }),
    pythonScript: (_extension, name) => name,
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

  // A first connection whose IDE write failed has no disk game to fall back to.
  // Both overlay entry points must follow the same confirmed in-memory state
  // shown by currentState(), including executor-exit events for another root.
  state.saveToolboxStateChecked(projectDir, { game: null, overlay: false });
  const overlayConnection = new GameConnectService({});
  fs.renameSync = (...args) => {
    if (String(args[1]).endsWith('ok-script-toolkit-toolbox.json')) throw new Error('simulated toolbox write failure');
    return originalRename(...args);
  };
  try { await overlayConnection.connect(); } finally { fs.renameSync = originalRename; }
  assert.strictEqual(state.loadToolboxState(projectDir).game, null);
  assert.strictEqual(overlayConnection.currentState().game.devicesFolder, unsavedFolder);
  const beforeOverlay = overlaySpawns.length;
  overlayConnection.setOverlay(true);
  assert.strictEqual(overlaySpawns.length, beforeOverlay + 1, 'turning on the overlay uses the Python-confirmed connection');
  assert.deepStrictEqual(overlaySpawns.at(-1).args, ['overlay_host.py', projectDir]);
  state.notifyExecutorRunning(true, projectDir);
  assert(overlaySpawns.at(-1).child.killed, 'the executor takes exclusive ownership of the overlay');
  const anotherProject = path.join(projectDir, 'other-overlay-project');
  pythonByProject.set(projectDir, path.join(projectDir, '.venv', 'Scripts', 'python.exe'));
  pythonByProject.set(anotherProject, path.join(anotherProject, '.venv', 'Scripts', 'python.exe'));
  selectedProjectDir = anotherProject;
  state.saveToolboxStateChecked(anotherProject, { overlay: true, game: null });
  overlayConnection.setOverlay(true);
  assert.strictEqual(overlaySpawns.length, beforeOverlay + 1, 'another root cannot inherit the pending connection');
  state.notifyExecutorRunning(false, projectDir);
  assert.strictEqual(overlaySpawns.length, beforeOverlay + 2, 'executor exit restores the overlay for its confirmed root');
  assert.deepStrictEqual(overlaySpawns.at(-1).args, ['overlay_host.py', projectDir]);
  assert.strictEqual(overlaySpawns.at(-1).python, pythonByProject.get(projectDir),
    'restoring A after selecting B must use A\'s interpreter');
  selectedProjectDir = projectDir;
  overlayConnection.setOverlay(false);
  await overlayConnection.disconnect();
  overlayConnection.dispose();

  // An enabled overlay must start from Python's confirmed connection even
  // when the host store fails, without replacing the persistence diagnostic.
  state.saveToolboxStateChecked(projectDir, { game: null, overlay: true });
  const alreadyEnabled = new GameConnectService({});
  const persistenceStatuses = [];
  alreadyEnabled.attachUi(text => persistenceStatuses.push(text), () => {});
  const beforeEnabledConnect = overlaySpawns.length;
  fs.renameSync = (...args) => {
    if (String(args[1]).endsWith('ok-script-toolkit-toolbox.json')) throw new Error('simulated toolbox write failure');
    return originalRename(...args);
  };
  try { await alreadyEnabled.connect(); } finally { fs.renameSync = originalRename; }
  assert.strictEqual(overlaySpawns.length, beforeEnabledConnect + 1,
    'a failed IDE save cannot skip the already enabled overlay');
  assert.strictEqual(alreadyEnabled.getStateForProject(projectDir).game.devicesFolder, unsavedFolder);
  assert(persistenceStatuses.at(-1).includes('simulated toolbox write failure'));
  overlaySpawns.at(-1).child.stdout.emit('data', Buffer.from('OK_TOOLKIT_OVERLAY_HOST_READY'));
  assert(persistenceStatuses.at(-1).includes('simulated toolbox write failure'),
    'overlay readiness must retain the failed-save diagnostic');
  alreadyEnabled.dispose();

  // Buffered READY output from the replaced A host cannot overwrite the
  // current B connection's persistence failure.
  const replacedHost = new GameConnectService({});
  const replacedStatuses = [];
  replacedHost.attachUi(text => replacedStatuses.push(text), () => {});
  run = async () => response(connection(confirmed));
  await replacedHost.connect();
  const oldHost = overlaySpawns.at(-1).child;
  selectedProjectDir = anotherProject;
  fs.renameSync = (...args) => {
    if (String(args[1]).endsWith('ok-script-toolkit-toolbox.json')) throw new Error('B toolbox write failure');
    return originalRename(...args);
  };
  try { await replacedHost.connect(); } finally { fs.renameSync = originalRename; }
  assert(oldHost.killed, 'the previous project host was stopped');
  assert(replacedStatuses.at(-1).includes('B toolbox write failure'));
  oldHost.stdout.emit('data', Buffer.from('OK_TOOLKIT_OVERLAY_HOST_READY'));
  assert(replacedStatuses.at(-1).includes('B toolbox write failure'),
    'the replaced host cannot publish status into the new project');
  replacedHost.dispose();
  selectedProjectDir = projectDir;

  // Failed Python connections and executor-owned overlays must never spawn
  // another overlay just because the preference is enabled.
  const failedConnection = new GameConnectService({});
  run = async () => response({ ok: false, error: 'no matching game' });
  const beforeFailedConnection = overlaySpawns.length;
  await failedConnection.connect();
  assert.strictEqual(overlaySpawns.length, beforeFailedConnection);
  failedConnection.dispose();
  const executorOwned = new GameConnectService({});
  state.notifyExecutorRunning(true, projectDir);
  run = async () => response(connection(confirmed));
  fs.renameSync = (...args) => {
    if (String(args[1]).endsWith('ok-script-toolkit-toolbox.json')) throw new Error('simulated toolbox write failure');
    return originalRename(...args);
  };
  try { await executorOwned.connect(); } finally { fs.renameSync = originalRename; }
  assert.strictEqual(overlaySpawns.length, beforeFailedConnection,
    'the running executor retains exclusive overlay ownership');
  executorOwned.dispose();
  state.notifyExecutorRunning(false, projectDir);

  const persistedOverlay = new GameConnectService({});
  state.saveToolboxStateChecked(projectDir, { overlay: false,
    game: { ...connection(confirmed), connectedAt: 3, devicesFolder: confirmed } });
  const beforePersisted = overlaySpawns.length;
  persistedOverlay.setOverlay(true);
  assert.strictEqual(overlaySpawns.length, beforePersisted + 1, 'ordinary persisted connections still start an overlay');
  state.notifyExecutorRunning(true, projectDir);
  state.notifyExecutorRunning(false, projectDir);
  assert.strictEqual(overlaySpawns.length, beforePersisted + 2, 'ordinary persisted connections still restore after executor exit');
  persistedOverlay.dispose();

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
