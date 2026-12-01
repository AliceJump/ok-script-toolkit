const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { ScreenshotWorker } = require('../out/screenshotWorker');
const { makeTmpDir } = require('./test-tmp');

async function testUnresolvedTitleContract() {
  const vm = require('vm');
  const out = path.resolve(__dirname, '../out');
  const project = makeTmpDir('capture-title-contract');
  const output = path.join(project, 'shot.png');
  const titleMessage = 'The configured window title or regex flags could not be determined statically. Use a literal title and static regex flags in config.py before connecting or taking screenshots.';
  const configMessage = 'The declared project configuration could not be resolved: {error}';
  const state = { probe: {}, captures: [], prompts: 0, failure: undefined, failureCode: undefined,
    probeExit: null, locale: 'en', input: '^manual$', inputOptions: undefined };
  const worker = class {
    async probe() { return state.probe; }
    async capture(file, config) {
      state.captures.push(config);
      if (state.failure) throw Object.assign(new Error(state.failure), { code: state.failureCode });
      fs.writeFileSync(file, 'frame');
    }
    dispose() {}
  };
  function load(name, mocks) {
    const exports = {};
    vm.runInNewContext(fs.readFileSync(path.join(out, `${name}.js`), 'utf8'), {
      exports, __dirname: out, console, Error,
      require: key => Object.hasOwn(mocks, key) ? mocks[key] : require(key),
    }, { filename: `${name}.js` });
    return exports;
  }
  // Exercise the actual tr wrapper. VS Code's default English locale returns
  // the source message without loading bundle.l10n.json.
  const { tr } = load('localization', { vscode: { l10n: {
    t: (key, args = {}) => {
      const message = state.locale === 'en' ? key : (require(`../l10n/bundle.l10n.${state.locale}.json`)[key] || key);
      return message.replace(/\{(\w+)\}/g, (_match, name) => String(args[name]));
    },
  } } });
  const capture = load('screenshotCapture', {
    vscode: {
      workspace: { getConfiguration: () => ({ get: () => undefined }) },
      window: {
        showInformationMessage() {},
        async showInputBox(options) { state.prompts++; state.inputOptions = options; return state.input; },
      },
    },
    './localization': { tr },
    './projectConfig': { resolveProjectDir: () => project },
    './screenshotWorker': { ScreenshotWorker: worker },
    child_process: { execFile(_python, _args, _options, callback) { callback(state.probeExit, JSON.stringify(state.probe), ''); } },
  });
  try {
    for (const locale of ['en', 'zh-cn']) for (const title of [null, '^game$']) {
      state.locale = locale;
      state.probe = { ok: true, exe: ['game.exe'], title, title_is_regex: true, title_resolved: false };
      assert.strictEqual((await capture.probeWindowConfig(project, 'python')).title_resolved, false);
      const result = await capture.captureGameWindow(output);
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error, tr(titleMessage));
      assert.notStrictEqual(result.error, 'windowTitleUnresolved');
      assert.strictEqual(state.captures.length, 0, 'unknown title must not submit an exe-only capture');
      assert.strictEqual(state.prompts, 0, 'unknown title must not offer an unconstrained fallback');
      assert.strictEqual(fs.existsSync(output), false);
    }
    state.locale = 'en';
    for (const probeExit of [null, new Error('probe exited with status 1')]) {
      state.probeExit = probeExit;
      state.probe = { ok: false, error_code: 'CONFIG_RESOLUTION_FAILED', error: 'Declared app.config is missing' };
      await assert.rejects(capture.probeWindowConfig(project, 'python'),
        error => error.code === 'CONFIG_RESOLUTION_FAILED' && error.message === state.probe.error,
        'structured resolution failures must survive JSON parsing and nonzero process exits');
      const result = await capture.captureGameWindow(output);
      assert.strictEqual(result.ok, false);
      assert.strictEqual(result.error, tr(configMessage, { error: state.probe.error }));
      assert.strictEqual(state.captures.length, 0);
      assert.strictEqual(state.prompts, 0, 'a declared missing configuration cannot fall back to manual capture');
      assert.strictEqual(fs.existsSync(output), false);
    }
    state.probeExit = null;
    state.probe = { ok: true, exe: ['game.exe'], title: '^game$', title_is_regex: true,
      title_regex_flags: 2, title_resolved: true };
    assert.strictEqual((await capture.captureGameWindow(output)).ok, true);
    assert.strictEqual(state.captures[0].title_resolved, true);
    assert.strictEqual(state.captures[0].title_regex_flags, 2);
    assert.strictEqual(state.captures[0].target_source, 'project');
    state.failure = 'WINDOW_TITLE_UNRESOLVED';
    assert.strictEqual((await capture.captureGameWindow(output)).error, titleMessage,
      'worker rejection after a fresh project probe must also be localized');
    state.failure = 'Declared app.config is missing';
    state.failureCode = 'CONFIG_RESOLUTION_FAILED';
    assert.strictEqual((await capture.captureGameWindow(output)).error, tr(configMessage, { error: state.failure }),
      'a configuration error after the initial probe keeps its code and diagnostic detail');
    state.failure = undefined;
    state.failureCode = undefined;
    state.probe = { ok: true, exe: ['game.exe'] };
    await capture.captureGameWindow(output);
    assert.strictEqual(state.captures.at(-1).title_resolved, undefined, 'old probe results must request Python revalidation');
    state.probe = { ok: false, error: 'No configuration was declared' };
    assert.strictEqual(await capture.probeWindowConfig(project, 'python'), undefined);
    await capture.captureGameWindow(output);
    assert.strictEqual(state.prompts, 1);
    assert.strictEqual(state.captures.at(-1).title_resolved, true, 'a user-entered regex explicitly supplies the target');
    assert.strictEqual(state.captures.at(-1).target_source, 'manual');
    assert.strictEqual(state.inputOptions.validateInput('  '), 'Enter a non-empty window title pattern.');
    assert.strictEqual(state.inputOptions.validateInput('.*'), undefined, 'a nonempty explicit wildcard remains valid');
    assert.strictEqual(state.inputOptions.prompt, 'Enter the game window title pattern (regex)');
    const capturesBeforeEmptyInput = state.captures.length;
    for (const input of ['', '  ', '\t']) {
      state.input = input;
      assert.strictEqual((await capture.captureGameWindow(output)).error, 'Enter a non-empty window title pattern.');
    }
    assert.strictEqual(state.captures.length, capturesBeforeEmptyInput, 'blank manual targets never reach Python');
    const promptsBeforeEmptyRegex = state.prompts;
    state.probe = { ok: true, title: '', title_is_regex: true, title_regex_flags: 2, title_resolved: true };
    assert.strictEqual((await capture.captureGameWindow(output)).ok, true);
    assert.strictEqual(state.prompts, promptsBeforeEmptyRegex, 'an explicitly configured empty regex is not a blank manual input');
    assert.strictEqual(state.captures.at(-1).title, '');
    assert.strictEqual(state.captures.at(-1).title_is_regex, true);
    assert.strictEqual(state.captures.at(-1).target_source, 'project');
  } finally { capture.disposeCaptureWorker(); }

  // Use the production runPython function with a real failing subprocess, while
  // omitting unrelated console-panel initialization from this host contract test.
  const ts = require('typescript');
  const consoleSource = fs.readFileSync(path.join(out, 'consolePanel.js'), 'utf8');
  const consoleAst = ts.createSourceFile('consolePanel.js', consoleSource, ts.ScriptTarget.Latest, true);
  const functions = ['parseJsonFromStdout', 'runPython'].map(name => {
    const node = consoleAst.statements.find(item => ts.isFunctionDeclaration(item) && item.name?.text === name);
    assert(node, `production ${name} must exist`);
    return node.getText(consoleAst);
  });
  const nativeConsole = { cp: require('child_process'), process, Error };
  vm.runInNewContext(functions.join('\n') + '\nthis.runPython = runPython;', nativeConsole);
  const failingCommand = "console.log(JSON.stringify({ok:false,error_code:'CONFIG_RESOLUTION_FAILED',error:'Declared app.config is missing'}));process.exit(1)";
  await assert.rejects(nativeConsole.runPython(process.execPath, ['-e', failingCommand], project, 10000),
    error => error.code === 'CONFIG_RESOLUTION_FAILED' && error.message === 'Declared app.config is missing');

  const statuses = [];
  let connectResult;
  const { GameConnectService } = load('toolboxConnect', {
    vscode: {}, './localization': { tr },
    './consolePanel': {
      resolveProjectContext: () => ({ projectDir: project, pythonPath: 'python' }),
      pythonScript: () => 'connect_game.py',
      parseJsonFromStdout: nativeConsole.parseJsonFromStdout,
      runPython: async () => {
        if (connectResult) return connectResult;
        if (state.failureCode) return nativeConsole.runPython(process.execPath, ['-e', failingCommand], project, 10000);
        throw new Error('WINDOW_TITLE_UNRESOLVED');
      },
    },
    './toolboxState': {
      onToolboxStateChange: () => ({ dispose() {} }),
      onExecutorRunningChange: () => ({ dispose() {} }),
    },
  });
  const connect = new GameConnectService({});
  connect.attachUi(message => statuses.push(message), () => {});
  await connect.connect();
  assert(statuses.at(-1).includes(titleMessage), 'default English connection errors must show the source text');
  state.failureCode = 'CONFIG_RESOLUTION_FAILED';
  await connect.connect();
  assert(statuses.at(-1).includes(tr(configMessage, { error: 'Declared app.config is missing' })));
  connectResult = { stdout: JSON.stringify({ ok: false, error_code: 'CONFIG_RESOLUTION_FAILED', error: 'Ambiguous config binding' }) };
  await connect.connect();
  assert(statuses.at(-1).includes(tr(configMessage, { error: 'Ambiguous config binding' })),
    'structured errors also survive successful process exits with an ok:false payload');
}

const tmp = makeTmpDir('capture-worker');
const script = path.join(tmp, 'worker.js');
fs.writeFileSync(script, `
const fs = require('fs');
const path = require('path');
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', line => {
  const r = JSON.parse(line);
  fs.appendFileSync(path.join(r.project_dir, 'requests.jsonl'), JSON.stringify(r) + '\\n');
  if (r.op === 'warmup') {
    if (r.method === 'hang') return;
    setTimeout(() => console.log(JSON.stringify({ capture_response: r.id, ok: r.method !== 'error', frame_ready: true, error: 'warmup failed' })), 80);
    return;
  }
  if (r.op === 'probe') {
    console.log(JSON.stringify({ capture_response: r.id, ok: true,
      config: { ok: true, exe: [fs.readFileSync(path.join(r.project_dir, 'exe.txt'), 'utf8')] } }));
    return;
  }
  if (r.output_path === 'hang') return;
  if (r.output_path === 'config-error') {
    console.log(JSON.stringify({ capture_response: r.id, ok: false,
      error_code: 'CONFIG_RESOLUTION_FAILED', error: 'Declared app.config is missing' }));
    return;
  }
  if (r.output_path === 'exit') return process.exit(7);
  if (r.output_path === 'restart' && !fs.existsSync(path.join(r.project_dir, 'restarted'))) {
    fs.writeFileSync(path.join(r.project_dir, 'restarted'), '1');
    const reply = JSON.stringify({ capture_response: r.id, restart: true }) + '\\n';
    const tailCode = 'setTimeout(() => process.stdout.write(' + JSON.stringify(reply) + '), 30)';
    const tail = require('child_process').spawn(process.execPath, ['-e', tailCode], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', 'inherit', 'ignore'],
    });
    tail.unref();
    return process.exit(0);
  }
  for (let i = 0; i < 1000; i++) process.stderr.write('log\\n');
  console.log('framework output');
  setTimeout(() => console.log(JSON.stringify({ capture_response: r.id, ok: r.output_path !== 'error', error: 'capture failed' })), 10);
});
`);

(async () => {
  await testUnresolvedTitleContract();
  const logs = [];
  const worker = new ScreenshotWorker(process.execPath, script, tmp, line => logs.push(line), 2000);
  try {
    const warming = worker.prewarm('auto');
    assert.strictEqual(worker.prewarm('auto'), warming, 'Concurrent triggers must share one warmup');
    assert.strictEqual(await warming, true);
    assert.strictEqual(fs.readFileSync(path.join(tmp, 'requests.jsonl'), 'utf8').trim().split('\n').length, 1);
    fs.writeFileSync(path.join(tmp, 'exe.txt'), 'game.exe');
    assert.deepStrictEqual(await worker.probe(), { ok: true, exe: ['game.exe'] });
    await Promise.all([worker.capture('one', {}, 'auto'), worker.capture('two', {}, 'bitblt')]);
    fs.writeFileSync(path.join(tmp, 'exe.txt'), 'edited.exe');
    assert.deepStrictEqual(await worker.probe(), { ok: true, exe: ['edited.exe'] });
    assert.strictEqual(logs.filter(line => line.includes('worker_started')).length, 1);
    await assert.rejects(worker.prewarm('error'), /warmup failed/);
    await worker.prewarm('auto');
    await assert.rejects(worker.capture('error', {}, 'auto'), /capture failed/);
    await assert.rejects(worker.capture('config-error', {}, 'auto'),
      error => error.code === 'CONFIG_RESOLUTION_FAILED' && error.message === 'Declared app.config is missing');
    await worker.capture('restart', {}, 'auto');
    assert.strictEqual(logs.filter(line => line.includes('worker_started')).length, 2);
    await assert.rejects(worker.capture('exit', {}, 'auto'), /exited/);
    await worker.capture('after-exit', {}, 'auto');
    assert.strictEqual(logs.filter(line => line.includes('worker_started')).length, 3);
  } finally { worker.dispose(); }
  await assert.rejects(worker.capture('disposed', {}, 'auto'), /disposed/);

  const hung = new ScreenshotWorker(process.execPath, script, tmp, () => {}, 200);
  try {
    const started = Date.now();
    await assert.rejects(hung.prewarm('hang'), /timed out/);
    assert(Date.now() - started < 2500);
    await hung.capture('recovered', {}, 'auto');
  } finally { hung.dispose(); }

  const idleLogs = [];
  const idle = new ScreenshotWorker(process.execPath, script, tmp, line => idleLogs.push(line), 2000, 50);
  try {
    await idle.prewarm('auto');
    await new Promise(resolve => setTimeout(resolve, 150));
    await idle.capture('second', {}, 'auto');
    assert.strictEqual(idleLogs.filter(line => line.includes('worker_started')).length, 2);
  } finally { idle.dispose(); }
  console.log('test_screenshot_worker: OK');
})().catch(error => { console.error(error); process.exitCode = 1; });
