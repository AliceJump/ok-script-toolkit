'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeTmpDir } = require('./test-tmp');

const root = path.resolve(__dirname, '..');
const compiled = fs.readFileSync(process.env.OK_CONFIG_HOST_SOURCE || path.join(root, 'out/consolePanel.js'), 'utf8');
const task = { module: 'tasks.once', className: 'Once', displayName: 'Once', kind: 'onetime' };
const trigger = { module: 'tasks.trigger', className: 'Trigger', displayName: 'Trigger', kind: 'trigger' };
const taskKey = 'tasks.once::Once';
const triggerKey = 'tasks.trigger::Trigger';
const schemas = {
  [taskKey]: { fields: [{ key: 'retries', default: 1 }], kind: 'onetime', displayName: 'Cached Once' },
  [triggerKey]: { fields: [], kind: 'trigger', displayName: 'Cached Trigger' },
};
const resolutionError = { ok: false, error_code: 'CONFIG_RESOLUTION_FAILED', error: 'app: unresolved_config_binding' };
const ordinaryError = { ok: false, error: 'Optional schema dependency is unavailable' };
const astSuccess = module => ({ ok: true, config_module: module,
  onetime: [{ module: task.module, class: task.className }],
  trigger: [{ module: trigger.module, class: trigger.className }],
});
const schemaSuccess = { ok: true, config_module: 'working.settings', schemas, total: 2, globalConfigGroups: [], multiAccount: { available: false } };
const plain = value => JSON.parse(JSON.stringify(value));
const flush = () => new Promise(resolve => setImmediate(resolve));
const delayed = () => ({ deferred: true, resolve: undefined });
let sourceSequence = 0;

function fixture(options = {}) {
  const workspace = options.workspace || makeTmpDir('config-resolution-host');
  const projects = ['first', 'second'].map(name => path.join(workspace, name));
  for (const project of projects) fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
  if (!options.workspace) fs.writeFileSync(path.join(workspace, '.vscode/ok-script-toolkit-tasks.json'), JSON.stringify({ projects:
    Object.fromEntries(projects.map(project => [project, { config_module: 'working.settings',
      tasks: { [taskKey]: { params: { retries: 7 } } }, enabledTriggers: [] }])) }));
  const state = { projectDir: projects[0], messages: [], notices: [], spawned: [], requests: [],
    responses: { ast: [], schema: [] } };
  function cache(project, cachedSchemas = schemas, globalConfigGroups = [], configModule = 'working.settings') {
    fs.writeFileSync(path.join(workspace, '.vscode/ok-script-toolkit-schema.json'), JSON.stringify({
      ok: true, taskMode: 'all', projectDir: project, locale: 'en', schemas: cachedSchemas, configModule,
      globalConfigGroups, multiAccount: { available: false },
    }));
  }
  if (!options.workspace) cache(state.projectDir);
  const exports = {};
  const timers = new Set();
  const vscode = {
    Uri: { joinPath: (uri, ...parts) => ({ fsPath: path.join(uri.fsPath, ...parts) }) },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      getConfiguration: () => ({ get: (key, fallback) => key === 'okScriptProjectPath' ? state.projectDir
        : key === 'okScriptPython' ? state.pythonSetting || fallback : fallback }),
    },
    window: {
      createOutputChannel: () => ({ appendLine() {}, clear() {}, show() {}, dispose() {} }),
      showErrorMessage: async message => { state.notices.push(message); },
      showWarningMessage: async message => { state.notices.push(message); },
    },
  };
  // These are the actual compiled host and reconciliation methods. Only the
  // process and VS Code boundaries are controlled; cache/store files are real.
  vm.runInNewContext(compiled + '\nexports.testBoundary = { parseConfigTasks, probeTaskSchemas, setRunner(fn) { runPython = fn; } };', {
    exports, process, Buffer, Error,
    setTimeout(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
    require(name) {
      if (name === 'fs') return { ...fs, writeFileSync(file, ...args) {
        if (state.failStoreWrite && file === path.join(workspace, '.vscode/ok-script-toolkit-tasks.json')) {
          throw new Error('fixture: task store is not writable');
        }
        return fs.writeFileSync(file, ...args);
      } };
      if (name === 'vscode') return vscode;
      if (name === 'child_process') return {
        execFile(_python, args, options, callback) {
          const type = path.basename(args[0]) === 'parse_config_tasks.py' ? 'ast' : 'schema';
          state.requests.push({ type, projectDir: options.cwd });
          const response = state.responses[type].shift() || ordinaryError;
          if (response.deferred) response.resolve = value => callback(null, JSON.stringify(value), '');
          else if (response.timeout) queueMicrotask(() => callback(Object.assign(new Error('fixture: AST timed out'), { killed: true }), '', ''));
          else queueMicrotask(() => callback(null, JSON.stringify(response), ''));
        },
        spawn(python, args, options) {
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.stdin = new EventEmitter();
          child.stdin.writable = true;
          const launched = { python, args, options, child, writes: [], kills: 0 };
          child.stdin.write = value => { launched.writes.push(value); return true; };
          child.kill = () => { launched.kills++; };
          state.spawned.push(launched);
          return child;
        },
      };
      if (name === './localization') return {
        selectedProjectLocale: () => 'en',
        tr: (key, args = {}) => key.replace(/\{(\w+)\}/g, (_, name) => String(args[name] ?? `{${name}}`)),
      };
      if (name === './projectConfig') return { resolveProjectDir: () => state.projectDir, i18nPoDirectorySetting: () => 'i18n' };
      if (name === './toolboxState') return { loadToolboxState: () => ({}), notifyExecutorRunning() {},
        onToolboxStateChange: () => ({ dispose() {} }) };
      if (name === './taskReconcile') return require('../out/taskReconcile');
      if (name === './webviewHtml') return { getNonce: () => `test-config-source-${++sourceSequence}` };
      if (name.startsWith('.')) return {};
      return require(name);
    },
  }, { filename: 'consolePanel.js' });
  const view = { onDidDispose() {}, webview: {
    onDidReceiveMessage(handler) { state.handler = handler; },
    postMessage(message) {
      state.messages.push(plain(message));
      state.deliver?.(plain(message));
      return Promise.resolve(true);
    },
  } };
  const host = new exports.ConsoleViewProvider({ fsPath: root }, {
    attachUi() {}, detachUi() {}, getStateForProject: project => state.gameStates?.[project] || {},
  });
  host.buildHtml = () => '';
  host.resolveWebviewView(view);
  return { state, host, view, projects, workspace, cache, boundary: exports.testBoundary,
    projectContext: exports.resolveProjectContext,
    storePath: path.join(workspace, '.vscode/ok-script-toolkit-tasks.json'),
    dispatch: message => state.handler(plain(message)),
    runTimers() {
      for (const timer of [...timers]) {
        if (timer.ms !== 400) continue;
        timers.delete(timer);
        timer.fn();
      }
    },
    async refresh(ast, schema = ordinaryError) {
      state.responses.ast.push(ast);
      state.responses.schema.push(schema);
      await host.refreshTasks(view);
      await flush();
      // Explicit AST errors do not launch a schema probe.
      state.responses.schema.length = 0;
    },
    close() {
      for (const item of state.spawned) if (host.executor === item.child) item.child.emit('close', 0);
    },
  };
}

function currentTask(f, key) {
  const message = f.state.messages.filter(item => item.type === 'tasks' || item.type === 'schemas').at(-1);
  return message?.tasks.find(item => `${item.module}::${item.className}` === key);
}

function moduleSnapshot(f, module = f.host.taskConfigModule) {
  const entry = JSON.parse(fs.readFileSync(f.storePath, 'utf8')).projects[f.state.projectDir];
  return entry.modules?.[module] || (entry.config_module === module ? entry : undefined);
}

function mountWebview(f) {
  const { JSDOM, VirtualConsole } = require('jsdom');
  const media = path.join(root, 'media/console');
  let html = fs.readFileSync(path.join(media, 'index.html'), 'utf8')
    .replaceAll('__CSP_NONCE__', 'test').replaceAll('__CSP_SOURCE__', "'self'")
    .replace('__I18N_JSON__', fs.readFileSync(path.join(root, 'l10n/webview.en.json'), 'utf8'));
  for (const [marker, file] of [
    ['CORE', 'core.js'], ['FIELDS', 'fields.js'], ['CONFIG_PANEL', 'configPanel.js'],
    ['TASK_CARD', 'taskCard.js'], ['CONSOLE', 'console.js'], ['APP', 'app.js'],
  ]) {
    html = html.replace(`<script src="__${marker}_SCRIPT_URI__"></script>`,
      `<script>${fs.readFileSync(path.join(media, file), 'utf8')}</script>`);
  }
  const requests = [];
  const sent = [];
  const errors = new VirtualConsole();
  errors.on('jsdomError', error => { throw error; });
  const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: errors,
    beforeParse(window) {
      window.acquireVsCodeApi = () => ({ postMessage(message) {
        sent.push(plain(message));
        // The fixture has already loaded the project before attaching the DOM.
        if (message.type !== 'ready') requests.push(f.dispatch(message));
      } });
    },
  });
  f.state.deliver = data => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data }));
  for (const message of f.state.messages) f.state.deliver(message);
  return { dom, requests, sent, card: key => dom.window.document.querySelector(`.task-card[data-task-key="${key}"]`) };
}

async function identityRegressions() {
  const failures = [];
  async function check(name, run) {
    const f = fixture();
    try { await run(f); console.log(`PASS ${name}`); }
    catch (error) { failures.push({ name, error }); console.error(`FAIL ${name}: ${error.message}`); }
    finally { f.close(); }
  }
  await check('blocked refresh does not materialize cached task/global fields or push params', async f => {
    await f.refresh(astSuccess('working.settings'));
    assert.equal(await f.host.ensureExecutor(f.view), true);
    const process = f.state.spawned[0];
    f.host.scheduleParamsPush();
    f.host.globalSnapshots = { Pending: { beforeError: true } };
    f.host.scheduleGParamsPush();
    await f.refresh(resolutionError);
    f.runTimers();
    assert.deepEqual(process.writes, [], 'a classified failure cancels already queued parameter pushes');
    const before = fs.readFileSync(f.storePath, 'utf8');
    f.cache(f.state.projectDir, {
      ...schemas,
      [taskKey]: { ...schemas[taskKey], fields: [...schemas[taskKey].fields, { key: 'stale', default: 99 }] },
    }, [{ name: 'StaleGroup', fields: [{ key: 'staleGlobal', default: 88, value: 88 }] }]);
    const pending = delayed();
    f.state.responses.ast.push(pending);
    const refreshing = f.host.refreshTasks(f.view);
    await flush();
    f.runTimers();
    const pendingStore = fs.readFileSync(f.storePath, 'utf8');
    pending.resolve(ordinaryError);
    await refreshing;
    assert.equal(pendingStore, before, 'waiting for the blocked AST retry must not persist stale cache fields');
    assert.deepEqual(process.writes, [], 'no cached task/global params may reach the blocked process');
    assert.equal(fs.readFileSync(f.storePath, 'utf8'), before);
  });
  await check('a first configuration failure cannot materialize cached fields', async f => {
    f.cache(f.state.projectDir, { [taskKey]: { ...schemas[taskKey], fields: [{ key: 'stale', default: 99 }] } });
    const before = fs.readFileSync(f.storePath, 'utf8');
    await f.refresh(resolutionError);
    assert.equal(fs.readFileSync(f.storePath, 'utf8'), before);
    assertCleared(f);
  });
  await check('configuration failure retains actual UI disable-only control', async f => {
    await f.refresh(astSuccess('working.settings'));
    assert.equal(await f.host.ensureExecutor(f.view), true);
    const originalTask = currentTask(f, taskKey);
    assert.equal(originalTask?.projectDir, f.state.projectDir, 'retain the actual published one-time card before blocking');
    const originalTrigger = currentTask(f, triggerKey);
    await f.dispatch({ type: 'triggerSet', task: originalTrigger, enabled: true });
    const process = f.state.spawned[0];
    process.writes.length = 0;
    const runtimeKey = 'tasks.runtime::RuntimeTrigger';
    await f.refresh(resolutionError);
    // Runtime discovery may arrive after the schema failure has cleared cards.
    process.child.stdout.emit('data', Buffer.from(`OK_TOOLKIT_STATE:${JSON.stringify({
      triggers: [{ key: triggerKey, enabled: true }, { key: runtimeKey, enabled: true }],
    })}\n`));
    const ui = mountWebview(f);
    try {
      const card = ui.card(triggerKey);
      assert(card, 'an active trigger must remain visible after the task list is blocked');
      assert.equal(card.querySelector('[data-role="config-toggle"]'), null, 'blocked cards offer no parameters');
      assert.equal(card.querySelector('[data-role="launch"]'), null);
      const toggle = card.querySelector('[data-role="trigger-toggle"]');
      assert(toggle.checked && !toggle.disabled, 'the enabled trigger must have a usable disable control');
      f.state.projectDir = f.projects[1];
      await f.dispatch({ type: 'triggerSet', task: originalTrigger, enabled: false });
      assert.deepEqual(process.writes, [], 'a trigger from an unselected project cannot control the old process');
      f.state.projectDir = f.projects[0];
      toggle.click();
      await Promise.all(ui.requests);
      assert.deepEqual(process.writes, [`trigger_disable ${triggerKey}\n`], 'actual DOM message must reach the original executor');
      const disabled = ui.card(triggerKey)?.querySelector('[data-role="trigger-toggle"]');
      assert(!disabled || disabled.disabled, 'the blocked UI must not offer re-enabling');
      await f.dispatch({ type: 'triggerSet', task: originalTrigger, enabled: true });
      await f.dispatch({ type: 'enqueue', task: originalTask });
      await f.dispatch({ type: 'triggerSet', task: { ...originalTrigger, className: 'Unknown' }, enabled: false });
      assert.deepEqual(process.writes, [`trigger_disable ${triggerKey}\n`], 'only recognized same-project disables are accepted');
      const runtimeToggle = ui.card(runtimeKey)?.querySelector('[data-role="trigger-toggle"]');
      assert(runtimeToggle?.checked && !runtimeToggle.disabled, 'runtime snapshot triggers absent from the AST retain a disable control');
      runtimeToggle.click();
      await Promise.all(ui.requests);
      assert.equal(process.writes.at(-1), `trigger_disable ${runtimeKey}\n`);
      await f.dispatch({ type: 'stopExecutor' });
      assert.equal(process.writes.at(-1), 'stop\n');
    } finally { f.state.deliver = undefined; ui.dom.window.close(); }
  });
  await check('old project task messages cannot launch the selected project', async f => {
    await f.refresh(astSuccess('first.settings'));
    const oldTask = currentTask(f, taskKey);
    const oldTrigger = currentTask(f, triggerKey);
    f.state.projectDir = f.projects[1];
    await f.dispatch({ type: 'enqueue', task: oldTask });
    assert.equal(f.state.spawned.length, 0, 'the old task must be rejected before ensureExecutor can spawn project B');
    assert.equal(await f.host.ensureExecutor(f.view), false, 'unrefreshed projects cannot reuse the previous module');
    f.cache(f.state.projectDir);
    await f.refresh(astSuccess('second.settings'));
    await f.dispatch({ type: 'enqueue', task: oldTask });
    await f.dispatch({ type: 'triggerSet', task: oldTrigger, enabled: true });
    assert.equal(f.state.spawned.length, 0, 'same keys in a new task list cannot authorize a delayed old-project message');
    assert.equal(f.host.enabledTriggers.has(triggerKey), false);
    await f.dispatch({ type: 'enqueue', task: currentTask(f, taskKey) });
    assert.equal(f.state.spawned.length, 1, 'the fresh project B task is executable');
    assert.equal(f.state.spawned[0].args.at(-1), 'second.settings');
    assert.deepEqual(f.state.spawned[0].writes, [`onetime_enqueue ${taskKey}\n`]);
  });
  await check('running config module changes require restart except disable/stop', async f => {
    await f.refresh(astSuccess('old.settings'));
    assert.equal(await f.host.ensureExecutor(f.view), true);
    await f.dispatch({ type: 'triggerSet', task: currentTask(f, triggerKey), enabled: true });
    const process = f.state.spawned[0];
    process.writes.length = 0;
    await f.refresh(resolutionError);
    await f.refresh(astSuccess('fixed.settings'));
    await f.dispatch({ type: 'enqueue', task: currentTask(f, taskKey) });
    await f.dispatch({ type: 'triggerSet', task: currentTask(f, triggerKey), enabled: true });
    f.host.globalSnapshots = { Updated: { value: 44 } };
    f.host.scheduleParamsPush();
    f.host.scheduleGParamsPush();
    f.runTimers();
    assert.deepEqual(process.writes, [], 'recovered task list must not target a process imported from the old module');
    assert.equal(await f.host.ensureExecutor(f.view), false);
    await f.dispatch({ type: 'triggerSet', task: currentTask(f, triggerKey), enabled: false });
    await f.dispatch({ type: 'stopExecutor' });
    assert.deepEqual(process.writes, [`trigger_disable ${triggerKey}\n`, 'stop\n']);
    f.close();
    await f.dispatch({ type: 'enqueue', task: currentTask(f, taskKey) });
    assert.equal(f.state.spawned[1].args.at(-1), 'fixed.settings');
    assert.deepEqual(f.state.spawned[1].writes, [`onetime_enqueue ${taskKey}\n`]);
    await f.refresh(astSuccess('fixed.settings'));
    await f.dispatch({ type: 'enqueue', task: currentTask(f, taskKey) });
    assert.equal(f.state.spawned.length, 2, 'unchanged module reuses the current executor');
    assert.equal(f.state.spawned[1].writes.length, 2);
    f.host.globalSnapshots = { Pending: { value: 44 } };
    f.host.scheduleParamsPush();
    f.host.scheduleGParamsPush();
    await f.refresh(astSuccess('latest.settings'), { ...schemaSuccess, config_module: 'latest.settings',
      globalConfigGroups: [{ name: 'NewModule', fields: [{ key: 'value', default: 55, value: 55 }] }],
    });
    f.runTimers();
    await f.dispatch({ type: 'enqueue', task: currentTask(f, taskKey) });
    assert.equal(f.state.spawned[1].writes.length, 2,
      'module changes without an intervening error also block pending parameter timers and require restart');
  });
  if (failures.length) throw new AggregateError(failures.map(item => item.error), `${failures.length} executor identity regressions failed`);
}

async function review302Regressions() {
  const failures = [];
  async function check(name, run) {
    const f = fixture();
    try { await run(f); console.log(`PASS ${name}`); }
    catch (error) { failures.push({ name, error }); console.error(`FAIL ${name}: ${error.message}`); }
    finally { f.close(); }
  }
  const sendSnapshot = (process, triggers) => process.child.stdout.emit('data',
    Buffer.from(`OK_TOOLKIT_STATE:${JSON.stringify({ triggers })}\n`));
  const readStore = f => JSON.parse(fs.readFileSync(f.storePath, 'utf8'));
  const clearStore = f => fs.writeFileSync(f.storePath, JSON.stringify({ projects: {
    [f.state.projectDir]: { tasks: {}, enabledTriggers: [] },
  } }));

  await check('failed trigger persistence cannot hide the actual running disable control', async f => {
    await f.refresh(astSuccess('working.settings'));
    assert.equal(await f.host.ensureExecutor(f.view), true);
    const process = f.state.spawned[0];
    const card = currentTask(f, triggerKey);
    f.state.failStoreWrite = true;
    await f.dispatch({ type: 'triggerSet', task: card, enabled: true });
    assert(f.state.notices.some(message => message.includes('task store is not writable')));
    f.state.failStoreWrite = false;
    assert.equal(process.writes.at(-1), `trigger_enable ${triggerKey}\n`);
    sendSnapshot(process, [{ key: triggerKey, enabled: true }]);
    assert.deepEqual(readStore(f).projects[f.state.projectDir].enabledTriggers, [],
      'an executor acknowledgement must not silently change persisted startup intent');
    await f.refresh(resolutionError);
    const ui = mountWebview(f);
    try {
      const toggle = ui.card(triggerKey)?.querySelector('[data-role="trigger-toggle"]');
      assert(toggle?.checked && !toggle.disabled, 'disk rollback must retain the live process disable control');
      toggle.click();
      await Promise.all(ui.requests);
      assert.equal(process.writes.at(-1), `trigger_disable ${triggerKey}\n`);
      sendSnapshot(process, [{ key: triggerKey, enabled: false }]);
      assert(!ui.card(triggerKey)?.querySelector('[data-role="trigger-toggle"]')?.checked);
    } finally { f.state.deliver = undefined; ui.dom.window.close(); }
  });

  await check('returning to A during AST probing never saves B settings into A', async f => {
    const [first, second] = f.projects;
    const stores = {
      [first]: { config_module: 'src.config', tasks: { [taskKey]: { params: { retries: 11 } } }, globalConfigs: { Global: { owner: 'A' } }, enabledTriggers: [] },
      [second]: { config_module: 'second.settings', tasks: { [taskKey]: { params: { retries: 22 } } }, globalConfigs: { Global: { owner: 'B' } }, enabledTriggers: [] },
    };
    fs.writeFileSync(f.storePath, JSON.stringify({ projects: stores }));
    await f.refresh(astSuccess('src.config'));
    assert.equal(await f.host.ensureExecutor(f.view), true);
    const process = f.state.spawned[0];
    f.state.projectDir = second;
    await f.refresh(astSuccess('second.settings'));
    assert.equal(f.host.taskConfigs[taskKey].params.retries, 22);
    const pending = delayed();
    f.state.responses.ast.push(pending);
    f.state.projectDir = first;
    const returning = f.host.refreshTasks(f.view);
    await flush();
    sendSnapshot(process, [{ key: triggerKey, enabled: true }]);
    // This real UI write used to serialize the still-loaded B store under A.
    await f.dispatch({ type: 'saveUiState', key: 'expanded', value: true });
    f.host.scheduleParamsPush();
    f.host.scheduleGParamsPush();
    f.runTimers();
    assert.deepEqual(process.writes, [], 'unloaded project settings cannot be sent to its matching-name executor');
    const whilePending = readStore(f);
    pending.resolve(astSuccess('src.config'));
    await returning;
    await flush();
    assert.deepEqual(whilePending.projects, stores, 'a runtime snapshot must not persist another project\'s in-memory settings');
    assert.deepEqual(readStore(f).projects, stores);
    assert.equal(f.host.taskConfigs[taskKey].params.retries, 11);
    const uiState = f.state.messages.filter(message => message.type === 'executor').at(-1);
    assert(uiState.enabledTriggers.includes(triggerKey), 'the returned project still exposes its actual running trigger');
  });

  for (const cacheModule of ['old.settings', null]) {
    await check(`schema cache ${cacheModule || 'without provenance'} cannot materialize a different module`, async f => {
      clearStore(f);
      const oldSchemas = { [taskKey]: { ...schemas[taskKey], fields: [{ key: 'retries', value: 7, default: 7 }] } };
      f.cache(f.state.projectDir, oldSchemas,
        [{ name: 'Global', fields: [{ key: 'retries', value: 8, default: 8 }] }], cacheModule);
      const before = fs.readFileSync(f.storePath, 'utf8');
      const pending = delayed();
      await f.refresh(astSuccess('fixed.settings'), pending);
      const beforeProbe = fs.readFileSync(f.storePath, 'utf8');
      const fresh = { ...schemaSuccess, config_module: 'fixed.settings',
        schemas: { [taskKey]: { ...schemas[taskKey], fields: [{ key: 'retries', value: 1, default: 1 }] } },
        globalConfigGroups: [{ name: 'Global', fields: [{ key: 'retries', value: 2, default: 2 }] }],
      };
      pending.resolve(fresh);
      await flush();
      assert.equal(beforeProbe, before, 'untrusted cache must not seed a snapshot before the current module replies');
      const entry = moduleSnapshot(f);
      assert.equal(entry.tasks[taskKey].params.retries, 1);
      assert.equal(entry.globalConfigs.Global.retries, 2);
      const cache = JSON.parse(fs.readFileSync(path.join(path.dirname(f.storePath), 'ok-script-toolkit-schema.json'), 'utf8'));
      assert.equal(cache.configModule, 'fixed.settings');
    });
  }

  await check('unknown AST source cannot authorize a matching-looking cached default module', async f => {
    clearStore(f);
    f.cache(f.state.projectDir, { [taskKey]: { ...schemas[taskKey], fields: [{ key: 'retries', value: 7, default: 7 }] } }, [], 'src.config');
    const before = fs.readFileSync(f.storePath, 'utf8');
    await f.refresh(ordinaryError);
    assert.equal(fs.readFileSync(f.storePath, 'utf8'), before);
    assert.equal(await f.host.ensureExecutor(f.view), false, 'a fallback module name is not a resolved source');
  });

  await check('fresh AST kind owns cached task controls', async f => {
    const pending = delayed();
    await f.refresh({ ...astSuccess('working.settings'), onetime: [], trigger: [
      { module: task.module, class: task.className }, { module: trigger.module, class: trigger.className },
    ] }, pending);
    const card = currentTask(f, taskKey);
    pending.resolve(ordinaryError);
    await flush();
    assert.equal(card.kind, 'trigger', 'the same-key stale onetime schema must not override the AST registration');
    await f.dispatch({ type: 'enqueue', task: card });
    assert.equal(f.state.spawned.length, 0);
    await f.dispatch({ type: 'triggerSet', task: card, enabled: true });
    assert(f.host.enabledTriggers.has(taskKey), 'the actual current trigger control is accepted');
  });

  for (const actualModule of ['other.settings', null]) {
    await check(`schema reply from ${actualModule || 'unknown module'} cannot alter the AST module or executor params`, async f => {
      clearStore(f);
      f.cache(f.state.projectDir, {}, [], 'working.settings');
      const pending = delayed();
      await f.refresh(astSuccess('working.settings'), pending);
      assert.equal(await f.host.ensureExecutor(f.view), true);
      const process = f.state.spawned[0];
      const before = fs.readFileSync(f.storePath, 'utf8');
      const cachePath = path.join(path.dirname(f.storePath), 'ok-script-toolkit-schema.json');
      const oldCache = fs.readFileSync(cachePath, 'utf8');
      pending.resolve({ ...schemaSuccess, config_module: actualModule,
        schemas: { [taskKey]: { ...schemas[taskKey], fields: [{ key: 'retries', value: 99, default: 99 }] } },
        globalConfigGroups: [{ name: 'WrongModule', fields: [{ key: 'value', value: 88, default: 88 }] }],
      });
      await flush();
      f.runTimers();
      assert.equal(fs.readFileSync(f.storePath, 'utf8'), before);
      assert.equal(fs.readFileSync(cachePath, 'utf8'), oldCache);
      assert.deepEqual(plain(f.host.schemas), {});
      assert.deepEqual(process.writes, []);
      assert.equal(f.host.configModule, 'working.settings');
    });
  }

  await check('schema bridge preserves the actual imported config module', async f => {
    f.state.responses.schema.push({ ...schemaSuccess, config_module: 'actual.imported' });
    const result = await f.boundary.probeTaskSchemas({ fsPath: root }, f.state.projectDir, 'python', 'en', 'i18n');
    assert.equal(result.configModule, 'actual.imported');
  });

  for (const transition of ['blocked', 'new-generation', 'new-project', 'current']) {
    await check(`account get response respects ${transition} project/generation/config state`, async f => {
      await f.refresh(astSuccess('working.settings'), { ...schemaSuccess,
        multiAccount: { available: true, enabledTasks: {}, hasStoreModule: true },
      });
      const account = f.state.spawned.find(item => path.basename(item.args[0]) === 'account_store.py');
      assert(account, 'the successful real schema handler must start account get');
      if (transition === 'blocked') await f.refresh(resolutionError);
      else if (transition === 'new-generation') await f.refresh(astSuccess('new.settings'));
      else if (transition === 'new-project') f.state.projectDir = f.projects[1];
      const before = f.state.messages.filter(message => message.type === 'accountStore').length;
      account.child.stdout.emit('data', Buffer.from(JSON.stringify({ ok: true, account_list_text: 'old account' })));
      account.child.emit('close', 0);
      if (transition === 'current') {
        assert.equal(f.host.accountStoreData?.accountListText, 'old account');
        assert.equal(f.state.messages.filter(message => message.type === 'accountStore').length, before + 1);
      } else {
        assert.equal(f.host.accountStoreData, null, 'stale get must not repopulate cleared/current state');
        assert.equal(f.state.messages.filter(message => message.type === 'accountStore').length, before);
      }
    });
  }
  if (failures.length) throw new AggregateError(failures.map(item => item.error), `${failures.length} review 302 regressions failed`);
}

async function review8ceRegressions() {
  const failures = [];
  async function check(name, run) {
    const f = fixture();
    try { await run(f); console.log(`PASS ${name}`); }
    catch (error) { failures.push({ name, error }); console.error(`FAIL ${name}: ${error.message}`); }
    finally { f.close(); }
  }
  const readEntry = f => JSON.parse(fs.readFileSync(f.storePath, 'utf8')).projects[f.state.projectDir];
  const schemaFor = (module, taskValue, globalValue) => ({ ...schemaSuccess, config_module: module,
    schemas: { ...schemas, [taskKey]: { ...schemas[taskKey], fields: [{ key: 'retries', value: taskValue, default: taskValue }] } },
    globalConfigGroups: [{ name: 'Global', fields: [{ key: 'retries', value: globalValue, default: globalValue }] }],
  });
  const freshStore = f => fs.writeFileSync(f.storePath, JSON.stringify({ projects: {
    [f.state.projectDir]: { tasks: {}, enabledTriggers: [], uiState: { expanded: true } },
  } }));
  const assertInjected = (spawned, taskValue, globalValue) => {
    assert.equal(JSON.parse(spawned.options.env.OK_LANG_HINTS_INJECT)[taskKey].retries, taskValue);
    assert.equal(JSON.parse(spawned.options.env.OK_TOOLKIT_GCONFIG).Global.retries, globalValue);
  };

  await check('switching config modules cannot inject previously materialized task or global snapshots', async f => {
    freshStore(f);
    await f.refresh(astSuccess('old.settings'), schemaFor('old.settings', 7, 8));
    assert.equal(moduleSnapshot(f).tasks[taskKey].params.retries, 7);
    assert.equal(moduleSnapshot(f).globalConfigs.Global.retries, 8);
    await f.refresh(astSuccess('fixed.settings'), schemaFor('fixed.settings', 1, 2));
    assert.equal(await f.host.ensureExecutor(f.view), true);
    assertInjected(f.state.spawned.at(-1), 1, 2);
    const current = readEntry(f);
    assert.equal(current.modules['fixed.settings'].tasks[taskKey].params.retries, 1);
    assert.equal(current.modules['fixed.settings'].globalConfigs.Global.retries, 2);
    assert.deepEqual(current.uiState, { expanded: true });
  });

  for (const storedModule of [undefined, null, 9, 'different.settings']) {
    await check(`snapshot source ${String(storedModule)} cannot be adopted by the current module`, async f => {
      fs.writeFileSync(f.storePath, JSON.stringify({ projects: { [f.state.projectDir]: {
        config_module: storedModule, tasks: { [taskKey]: { params: { retries: 91 }, extraArgs: '--legacy' } },
        globalConfigs: { Global: { retries: 92 } }, enabledTriggers: [triggerKey], uiState: { expanded: true },
      } } }));
      await f.refresh(astSuccess('fixed.settings'), schemaFor('fixed.settings', 1, 2));
      assert.equal(await f.host.ensureExecutor(f.view), true);
      assertInjected(f.state.spawned.at(-1), 1, 2);
      assert(moduleSnapshot(f, 'fixed.settings'));
      assert.deepEqual(readEntry(f).enabledTriggers, [triggerKey], 'project startup intent remains independent of parameter provenance');
      assert.equal(moduleSnapshot(f).tasks[taskKey].extraArgs, '--legacy');
    });
  }

  await check('same-module host reopen and executor restart restore saved task and global values', async f => {
    freshStore(f);
    await f.refresh(astSuccess('working.settings'), schemaFor('working.settings', 1, 2));
    await f.dispatch({ type: 'saveConfig', task: currentTask(f, taskKey), config: { params: { retries: 31 } } });
    await f.dispatch({ type: 'setGlobalValue', group: 'Global', key: 'retries', value: 32,
      configSource: f.host.configSourceId });
    assert(moduleSnapshot(f, 'working.settings'));
    const reopened = fixture({ workspace: f.workspace });
    try {
      await reopened.refresh(astSuccess('working.settings'), schemaFor('working.settings', 1, 2));
      assert.equal(await reopened.host.ensureExecutor(reopened.view), true);
      assertInjected(reopened.state.spawned.at(-1), 31, 32);
      reopened.close();
      assert.equal(await reopened.host.ensureExecutor(reopened.view), true);
      assertInjected(reopened.state.spawned.at(-1), 31, 32);
    } finally { reopened.close(); }
  });

  for (const metadata of ['ui', 'disable']) {
    await check(`unconfirmed ${metadata} save preserves legacy top-level non-parameter settings`, async f => {
      const legacy = { tasks: { [taskKey]: { extraArgs: '--legacy', env: { DEMO: 'legacy' }, params: { retries: 91 } } },
        enabledTriggers: [triggerKey] };
      fs.writeFileSync(f.storePath, JSON.stringify(legacy));
      f.cache(f.state.projectDir, {}, [], 'working.settings');
      let runningTrigger;
      if (metadata === 'disable') {
        await f.refresh(astSuccess('working.settings'));
        runningTrigger = currentTask(f, triggerKey);
        assert.equal(await f.host.ensureExecutor(f.view), true);
        assert.equal(JSON.parse(fs.readFileSync(f.storePath, 'utf8')).projects, undefined,
          'no parameter materialization or explicit intent write has migrated the legacy file yet');
      }
      await f.refresh(ordinaryError);
      if (metadata === 'disable') await f.dispatch({ type: 'triggerSet', task: runningTrigger, enabled: false });
      else await f.dispatch({ type: 'saveUiState', key: 'expanded', value: true });
      assert.equal(readEntry(f).config_module, undefined, 'unconfirmed metadata cannot claim legacy snapshot ownership');
      f.close();
      await f.refresh(astSuccess('working.settings'), schemaFor('working.settings', 1, 2));
      const current = moduleSnapshot(f);
      assert.equal(current.tasks[taskKey].extraArgs, '--legacy');
      assert.deepEqual(current.tasks[taskKey].env, { DEMO: 'legacy' });
      assert.equal(current.tasks[taskKey].params.retries, 1, 'legacy parameter values remain untrusted');
      assert(readEntry(f).modules['working.settings']);
    });
  }

  for (const failure of [ordinaryError, { timeout: true }]) {
    await check(`${failure.timeout ? 'timed out' : 'ordinary failed'} AST refresh keeps old cache read-only until current source is confirmed`, async f => {
      freshStore(f);
      await f.refresh(astSuccess('old.settings'), schemaFor('old.settings', 7, 8));
      assert.equal(await f.host.ensureExecutor(f.view), true);
      f.close();
      const oldTask = currentTask(f, taskKey);
      const oldTrigger = currentTask(f, triggerKey);
      const before = fs.readFileSync(f.storePath, 'utf8');
      await f.refresh(failure, schemaFor('fixed.settings', 1, 2));
      assert(f.host.knownTasks.length > 0, 'the previous confirmed module cache remains visible');
      assert.equal(await f.host.ensureExecutor(f.view), false, 'only a success from this refresh may authorize a new launch');
      await f.dispatch({ type: 'enqueue', task: oldTask });
      await f.dispatch({ type: 'triggerSet', task: oldTrigger, enabled: true });
      await f.dispatch({ type: 'saveConfig', task: oldTask, config: { params: { retries: 99 } } });
      await f.dispatch({ type: 'setGlobalValue', group: 'Global', key: 'retries', value: 99 });
      await f.dispatch({ type: 'resetDefault', target: 'task', name: taskKey });
      assert.equal(f.state.spawned.length, 1);
      assert.equal(fs.readFileSync(f.storePath, 'utf8'), before, 'read-only cache actions cannot save parameters or arm triggers');
      const ui = mountWebview(f);
      try {
        const card = ui.card(taskKey);
        assert(card, 'cached task title is still shown');
        assert.equal(card.querySelector('[data-role="config-toggle"]'), null);
        const launch = card.querySelector('[data-role="launch"]');
        assert(!launch || launch.disabled, 'a cached card must not present an active launch control');
      } finally { f.state.deliver = undefined; ui.dom.window.close(); }
      await f.refresh(ordinaryError);
      assert(f.host.knownTasks.length > 0, 'repeated failures still retain the read-only cache');
      assert.equal(await f.host.ensureExecutor(f.view), false);
      await f.refresh(astSuccess('fixed.settings'), schemaFor('fixed.settings', 1, 2));
      assert.equal(await f.host.ensureExecutor(f.view), true);
      assert.equal(f.state.spawned.at(-1).args.at(-1), 'fixed.settings');
      assertInjected(f.state.spawned.at(-1), 1, 2);
    });
  }

  await check('refresh revokes parameter authority before awaiting AST while running disable and stop remain available', async f => {
    freshStore(f);
    await f.refresh(astSuccess('old.settings'), schemaFor('old.settings', 7, 8));
    assert.equal(await f.host.ensureExecutor(f.view), true);
    const running = f.state.spawned[0];
    const oldTask = currentTask(f, taskKey);
    const oldTrigger = currentTask(f, triggerKey);
    await f.dispatch({ type: 'triggerSet', task: oldTrigger, enabled: true });
    running.writes.length = 0;
    f.host.scheduleParamsPush();
    f.host.scheduleGParamsPush();
    const pending = delayed();
    f.state.responses.ast.push(pending);
    const refreshing = f.host.refreshTasks(f.view);
    await flush();
    f.runTimers();
    const before = readEntry(f);
    assert.deepEqual(running.writes, [], 'parameter timers must recheck the current refresh authority');
    assert.equal(await f.host.ensureExecutor(f.view), false, 'active executor reuse also needs the current AST confirmation');
    await f.dispatch({ type: 'triggerSet', task: oldTrigger, enabled: false });
    await f.dispatch({ type: 'saveUiState', key: 'expanded', value: false });
    const during = readEntry(f);
    assert.equal(during.config_module, before.config_module);
    assert.deepEqual(during.tasks, before.tasks);
    assert.deepEqual(during.globalConfigs, before.globalConfigs);
    assert.deepEqual(during.enabledTriggers, []);
    assert.equal(during.uiState.expanded, false);
    pending.resolve(ordinaryError);
    await refreshing;
    await flush();
    const lateRuntimeKey = 'tasks.runtime::LateTrigger';
    running.child.stdout.emit('data', Buffer.from(`OK_TOOLKIT_STATE:${JSON.stringify({
      triggers: [{ key: lateRuntimeKey, enabled: true }],
    })}\n`));
    const ui = mountWebview(f);
    try {
      const toggle = ui.card(lateRuntimeKey)?.querySelector('[data-role="trigger-toggle"]');
      assert(toggle?.checked && !toggle.disabled, 'a late running trigger still has its actual disable control after ordinary AST failure');
      toggle.click();
      await Promise.all(ui.requests);
    } finally { f.state.deliver = undefined; ui.dom.window.close(); }
    await f.dispatch({ type: 'enqueue', task: oldTask });
    await f.dispatch({ type: 'triggerSet', task: oldTrigger, enabled: true });
    await f.dispatch({ type: 'stopExecutor' });
    assert.deepEqual(running.writes, [`trigger_disable ${triggerKey}\n`, `trigger_disable ${lateRuntimeKey}\n`, 'stop\n']);
  });
  if (failures.length) throw new AggregateError(failures.map(item => item.error), `${failures.length} review 8ce regressions failed`);
}

async function review0aRegressions() {
  const failures = [];
  async function check(name, run) {
    const f = fixture();
    try { await run(f); console.log(`PASS ${name}`); }
    catch (error) { failures.push({ name, error }); console.error(`FAIL ${name}: ${error.message}`); }
    finally { f.close(); }
  }
  const schemaFor = (module, taskValue = 1, globalValue = 2) => ({ ...schemaSuccess, config_module: module,
    schemas: { ...schemas, [taskKey]: { ...schemas[taskKey], fields: [{ key: 'retries', value: taskValue, default: taskValue }] } },
    globalConfigGroups: [{ name: 'Global', fields: [{ key: 'retries', value: globalValue, default: globalValue }] }],
  });
  const sendSnapshot = (process, triggers) => process.child.stdout.emit('data',
    Buffer.from(`OK_TOOLKIT_STATE:${JSON.stringify({ triggers })}\n`));

  await check('detached task/global forms and default buttons cannot write across config sources', async f => {
    await f.refresh(astSuccess('first.settings'), schemaFor('first.settings'));
    f.host.setGlobalGroupExpanded('Global', true);
    const oldTask = currentTask(f, taskKey);
    const oldTrigger = currentTask(f, triggerKey);
    const ui = mountWebview(f);
    try {
      const taskInput = ui.card(taskKey).querySelector('[data-key="retries"] input');
      const globalInput = ui.dom.window.document.querySelector('.gconfig-card [data-key="retries"] input');
      const taskReset = ui.card(taskKey).querySelectorAll('.task-card__snap')[1];
      const globalReset = ui.dom.window.document.querySelectorAll('.gconfig-card .btn-mini')[1];
      assert(taskInput && globalInput && taskReset && globalReset, 'retain the actual old-source DOM controls');
      await f.refresh(astSuccess('second.settings'), schemaFor('second.settings', 11, 12));
      const before = fs.readFileSync(f.storePath, 'utf8');
      const statusStart = f.state.messages.length;
      taskInput.value = '91';
      taskInput.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
      await Promise.all(ui.requests);
      assert.equal(fs.readFileSync(f.storePath, 'utf8'), before, 'a detached task form cannot overwrite another module');
      globalInput.value = '92';
      globalInput.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
      await Promise.all(ui.requests);
      assert.equal(fs.readFileSync(f.storePath, 'utf8'), before, 'a detached global form cannot overwrite another module');
      taskReset.click();
      globalReset.click();
      await Promise.all(ui.requests);
      await f.dispatch({ type: 'enqueue', task: oldTask });
      await f.dispatch({ type: 'triggerSet', task: oldTrigger, enabled: true });
      assert.equal(fs.readFileSync(f.storePath, 'utf8'), before, 'old forms cannot change the selected module');
      assert.equal(ui.dom.window.TaskLauncherCore.state.taskConfigs[taskKey].params.retries, 11,
        'a detached old form must not corrupt the current webview cache');
      assert.equal(f.state.spawned.length, 0, 'old cards cannot launch or arm the same task key in the new module');
      const statuses = f.state.messages.slice(statusStart).filter(message => message.type === 'status');
      assert(statuses.some(message => message.level === 'warn'));
      assert(statuses.every(message => message.level !== 'ok'), 'rejected defaults must not report success');
      await f.refresh(astSuccess('first.settings'), schemaFor('first.settings'));
      const returned = fs.readFileSync(f.storePath, 'utf8');
      await f.dispatch({ type: 'saveConfig', task: oldTask, config: { params: { retries: 99 } } });
      assert.equal(fs.readFileSync(f.storePath, 'utf8'), returned, 'A→B→A must still reject the old A publication');
      assert.notEqual(currentTask(f, taskKey).configSource, oldTask.configSource);
    } finally { f.state.deliver = undefined; ui.dom.window.close(); }
  });

  await check('confirmed snapshots survive A→B→A and reopen without assigning legacy values', async f => {
    const legacy = { tasks: { [taskKey]: { params: { retries: 91 } } }, globalConfigs: { Global: { retries: 92 } } };
    fs.writeFileSync(f.storePath, JSON.stringify({ projects: { [f.state.projectDir]: legacy } }));
    for (const [module, value] of [['first.settings', 31], ['second.settings', 41]]) {
      await f.refresh(astSuccess(module), schemaFor(module));
      await f.dispatch({ type: 'saveConfig', task: currentTask(f, taskKey), config: { params: { retries: value } } });
      await f.dispatch({ type: 'setGlobalValue', group: 'Global', key: 'retries', value: value + 1,
        configSource: currentTask(f, taskKey).configSource });
    }
    const raw = JSON.parse(fs.readFileSync(f.storePath, 'utf8')).projects[f.state.projectDir];
    assert.deepEqual(raw.tasks, legacy.tasks, 'unassigned legacy parameters remain unassigned');
    assert.deepEqual(raw.globalConfigs, legacy.globalConfigs);
    assert.equal(raw.config_module, undefined);
    assert.deepEqual(Object.keys(raw.modules).sort(), ['first.settings', 'second.settings']);
    for (const [module, value] of [['first.settings', 31], ['second.settings', 41]]) {
      const reopened = fixture({ workspace: f.workspace });
      try {
        await reopened.refresh(astSuccess(module), schemaFor(module));
        assert.equal(reopened.host.taskConfigs[taskKey].params.retries, value);
        assert.equal(reopened.host.globalSnapshots.Global.retries, value + 1);
        assert.equal(moduleSnapshot(reopened).tasks[taskKey].params.retries, value);
      } finally { reopened.close(); }
    }
  });

  await check('default operations distinguish rejection, failed persistence and a valid no-op', async f => {
    await f.refresh(astSuccess('working.settings'), schemaFor('working.settings'));
    const source = currentTask(f, taskKey).configSource;
    await f.dispatch({ type: 'syncDefault', target: 'task', name: taskKey, configSource: source });
    assert.match(f.state.messages.at(-1).text, /Snapshot already covers/);
    const before = fs.readFileSync(f.storePath, 'utf8');
    f.state.failStoreWrite = true;
    const previous = plain(f.host.taskConfigs);
    await f.dispatch({ type: 'resetDefault', target: 'task', name: taskKey, configSource: source });
    assert.equal(f.state.messages.at(-1).level, 'error');
    assert.deepEqual(plain(f.host.taskConfigs), previous);
    assert.equal(fs.readFileSync(f.storePath, 'utf8'), before);
    f.state.failStoreWrite = false;
    await f.refresh(ordinaryError);
    assert.equal(f.host.syncDefaultToSnapshot('task', taskKey), undefined);
    assert.equal(f.host.resetSnapshotToDefault('task', taskKey), undefined);
    await f.dispatch({ type: 'resetDefault', target: 'task', name: taskKey, configSource: source });
    assert.equal(f.state.messages.at(-1).level, 'warn');
    assert.equal(fs.readFileSync(f.storePath, 'utf8'), before);
  });

  await check('a conflicting schema source revokes launch authority while old triggers can stop', async f => {
    const pending = delayed();
    await f.refresh(astSuccess('working.settings'), pending);
    const oldTask = currentTask(f, taskKey);
    const oldTrigger = currentTask(f, triggerKey);
    assert.equal(await f.host.ensureExecutor(f.view), true);
    await f.dispatch({ type: 'triggerSet', task: oldTrigger, enabled: true });
    const process = f.state.spawned[0];
    process.writes.length = 0;
    pending.resolve(schemaFor('other.settings'));
    await flush();
    assert.equal(f.host.configModuleResolved, false);
    assert.equal(await f.host.ensureExecutor(f.view), false);
    await f.dispatch({ type: 'enqueue', task: oldTask });
    await f.dispatch({ type: 'triggerSet', task: oldTrigger, enabled: true });
    assert.deepEqual(process.writes, []);
    await f.dispatch({ type: 'triggerSet', task: oldTrigger, enabled: false });
    assert.deepEqual(process.writes, [`trigger_disable ${triggerKey}\n`]);
    await f.refresh(astSuccess('working.settings'), schemaFor('working.settings'));
    assert.equal(await f.host.ensureExecutor(f.view), true);
  });

  await check('runtime-only enabled triggers add and remove disable cards without repainting ordinary toggles', async f => {
    await f.refresh(astSuccess('working.settings'), schemaFor('working.settings'));
    assert.equal(await f.host.ensureExecutor(f.view), true);
    const process = f.state.spawned[0];
    const ui = mountWebview(f);
    const taskMessages = () => f.state.messages.filter(message => message.type === 'tasks').length;
    try {
      const before = taskMessages();
      sendSnapshot(process, [{ key: triggerKey, enabled: true }]);
      assert.equal(taskMessages(), before, 'an ordinary checkbox update needs only executor state');
      const runtimeKey = 'tasks.runtime::RuntimeTrigger';
      sendSnapshot(process, [{ key: triggerKey, enabled: true }, { key: runtimeKey, enabled: true }]);
      const card = ui.card(runtimeKey);
      assert(card, 'current AST success must not hide a newly discovered runtime trigger');
      assert.equal(card.dataset.disableOnly, 'true');
      assert.equal(card.querySelector('[data-role="config-toggle"]'), null);
      card.querySelector('[data-role="trigger-toggle"]').click();
      await Promise.all(ui.requests);
      assert.equal(process.writes.at(-1), `trigger_disable ${runtimeKey}\n`);
      sendSnapshot(process, [{ key: runtimeKey, enabled: false }]);
      assert.equal(ui.card(runtimeKey), null, 'a supplemental stopped trigger should leave the list');
    } finally { f.state.deliver = undefined; ui.dom.window.close(); }
  });

  await check('saved badge waits for the matching successful host persistence acknowledgement', async f => {
    await f.refresh(astSuccess('working.settings'), schemaFor('working.settings'));
    const ui = mountWebview(f);
    const deliver = f.state.deliver;
    const replies = [];
    f.state.deliver = message => message.type === 'configSaved' ? replies.push(message) : deliver(message);
    try {
      const panel = ui.card(taskKey).querySelector('.config-panel');
      const input = panel.querySelector('[data-key="retries"] input');
      const saved = panel.querySelector('.config-saved');
      const change = async value => {
        input.value = String(value);
        input.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
        await Promise.all(ui.requests);
      };
      await change(31);
      assert.equal(moduleSnapshot(f).tasks[taskKey].params.retries, 31);
      assert(saved.hidden, 'sending the request is not a successful write acknowledgement');
      f.state.failStoreWrite = true;
      await change(32);
      assert.equal(moduleSnapshot(f).tasks[taskKey].params.retries, 31);
      replies.splice(0).forEach(deliver);
      assert(saved.hidden, 'an old success or the current failure cannot mark this edit saved');
      f.state.failStoreWrite = false;
      await change(33);
      replies.splice(0).forEach(deliver);
      assert.equal(saved.hidden, false);
      assert.equal(moduleSnapshot(f).tasks[taskKey].params.retries, 33);
    } finally { f.state.deliver = undefined; ui.dom.window.close(); }
  });

  await check('account form acknowledgements wait for the asynchronous store result and reject stale completions', async f => {
    await f.refresh(astSuccess('working.settings'), schemaFor('working.settings'));
    const save = async requestId => {
      const configSource = currentTask(f, taskKey).configSource;
      await f.dispatch({ type: 'saveConfig', task: { module: '__account__::test-account', className: 'Once', configSource },
        config: { params: { retries: 31 } }, configSource, requestId });
      return f.state.spawned.at(-1);
    };
    const replies = () => f.state.messages.filter(message => message.type === 'configSaved');
    const failed = await save(101);
    assert.equal(replies().length, 0, 'starting the store command cannot acknowledge success');
    failed.child.stdout.emit('data', Buffer.from(JSON.stringify({ ok: false, error: 'fixture: failed write' })));
    failed.child.emit('close', 1);
    assert.equal(replies().at(-1).ok, false);
    const success = await save(102);
    success.child.stdout.emit('data', Buffer.from(JSON.stringify({ ok: true })));
    success.child.emit('close', 0);
    assert.equal(replies().at(-1).requestId, 102);
    assert.equal(replies().at(-1).ok, true);
    assert.equal(f.state.spawned.at(-1).args[2], 'get', 'a completed write still refreshes the authoritative store');
    const stale = await save(103);
    await f.refresh(astSuccess('working.settings'), schemaFor('working.settings'));
    stale.child.stdout.emit('data', Buffer.from(JSON.stringify({ ok: true })));
    stale.child.emit('close', 0);
    assert.equal(replies().at(-1).requestId, 103);
    assert.equal(replies().at(-1).ok, false);
    const launchError = await save(104);
    launchError.child.emit('error', new Error('fixture: cannot launch store'));
    launchError.child.emit('close', 1);
    assert.equal(replies().filter(message => message.requestId === 104).length, 1);
    assert.equal(replies().at(-1).ok, false);
  });

  for (const transition of ['module', 'project', 'store path']) {
    await check(`every account write retains its card source after a ${transition} switch`, async f => {
      const accountSchema = (module, storePath = 'same-account-store-path') => ({ ...schemaFor(module), multiAccount: {
        available: true, hasStoreModule: true, storePath,
        enabledTasks: { [taskKey]: { storageName: 'Once', keys: ['retries'] },
          Global: { global: true, storageName: 'Global', keys: ['retries'] } },
      } });
      const reads = () => f.state.spawned.filter(item => item.args[2] === 'get');
      const writes = () => f.state.spawned.filter(item => item.args[2] !== 'get');
      const completeRead = (account, value) => {
        const process = reads().at(-1);
        process.child.stdout.emit('data', Buffer.from(JSON.stringify({ ok: true, account_list_text: account,
          registry: { shared: { username: account } },
          accounts: { shared: { Once: { retries: value }, Global: { retries: value + 1 } } },
          map_contents: { shared: `${account} map` },
        })));
        process.child.emit('close', 0);
      };
      await f.refresh(astSuccess('first.settings'), accountSchema('first.settings'));
      completeRead('account-A', 7);
      const sourceA = currentTask(f, taskKey).configSource;
      const ui = mountWebview(f);
      const document = ui.dom.window.document;
      const change = (element, value) => {
        element.value = value;
        element.dispatchEvent(new ui.dom.window.Event('change', { bubbles: true }));
      };
      try {
        const [oldList, oldOverride, oldMap] = [...document.querySelectorAll('#accountList .gconfig-card')];
        assert(oldList && oldOverride && oldMap);
        const [oldAccountSelect, oldTargetSelect] = oldOverride.querySelectorAll('select');
        const oldTaskInput = oldOverride.querySelector('[data-key="retries"] input');
        const oldTaskClear = oldOverride.querySelector('.account-override-form .btn-mini');
        change(oldTargetSelect, 'global:Global');
        const oldGlobalClear = oldOverride.querySelector('.account-override-form .btn-mini');
        oldList.querySelector('textarea').value = 'account-A unsaved list';
        oldMap.querySelector('textarea').value = 'account-A unsaved map';
        if (transition === 'project') f.state.projectDir = f.projects[1];
        const nextModule = transition === 'store path' ? 'first.settings' : 'second.settings';
        const nextPath = transition === 'store path' ? 'other-account-store-path' : 'same-account-store-path';
        await f.refresh(astSuccess(nextModule), accountSchema(nextModule, nextPath));
        assert.equal(document.querySelector('#accountList textarea'), null,
          'a new source must wait for its own store instead of rebuilding old store data with a new token');
        f.state.deliver({ type: 'accountStore', configSource: sourceA,
          data: { accountListText: 'late account-A', accounts: {}, registry: {}, mapContents: {} } });
        assert.equal(document.querySelector('#accountList textarea'), null, 'a late old-source response cannot restore cards');
        completeRead('account-B', 27);
        const sourceB = currentTask(f, taskKey).configSource;
        assert.notEqual(sourceB, sourceA);
        assert.equal(document.querySelector('[data-account-list-editor]').value, 'account-B');
        assert.equal(document.querySelector('[data-account-map-editor]').value, 'account-B map');
        const cacheBefore = plain(ui.dom.window.TaskLauncherCore.state.taskConfigs);
        const messagesBefore = ui.sent.length;
        // Retained old selects must not rebuild A's captured store with B's live source.
        change(oldAccountSelect, 'account-A');
        change(oldTargetSelect, `task:${taskKey}`);
        change(oldOverride.querySelector('[data-key="retries"] input'), '99');
        change(oldTaskInput, '98');
        oldTaskClear.click();
        oldGlobalClear.click();
        oldList.querySelector('.btn-mini').click();
        change(oldMap.querySelector('select'), 'account-A');
        oldMap.querySelector('.btn-mini').click();
        await Promise.all(ui.requests);
        const mutations = ui.sent.slice(messagesBefore).filter(message =>
          ['saveConfig', 'saveAccountList', 'saveAccountMap', 'clearAccountOverride'].includes(message.type));
        assert.equal(mutations.length, 6);
        assert(mutations.every(message => message.configSource === sourceA), 'old controls retain their original source');
        assert.equal(writes().length, 0, 'none of the stale account writes may launch a store subprocess');
        assert.deepEqual(plain(ui.dom.window.TaskLauncherCore.state.taskConfigs), cacheBefore,
          'stale selector changes must not poison the current account form cache');
        for (const message of [
          { type: 'saveAccountList', text: 'missing source' },
          { type: 'saveAccountMap', account: 'account-B', content: 'missing source' },
          { type: 'clearAccountOverride', account: 'account-B', taskName: 'Once' },
        ]) await f.dispatch(message);
        assert.equal(writes().length, 0, 'missing provenance is refused at every account write entry');
        f.host.runAccountStore(['get']);
        completeRead('account-B', 27);
        assert.equal(document.querySelector('[data-account-list-editor]').value, 'account-B');
        assert.equal(document.querySelector('[data-account-map-editor]').value, 'account-B map',
          'stale map selectors cannot move their drafts into the current source');
        const [list, override, map] = [...document.querySelectorAll('#accountList .gconfig-card')];
        change(override.querySelector('[data-key="retries"] input'), '31');
        override.querySelector('.account-override-form .btn-mini').click();
        change(override.querySelectorAll('select')[1], 'global:Global');
        change(override.querySelector('[data-key="retries"] input'), '32');
        override.querySelector('.account-override-form .btn-mini').click();
        list.querySelector('.btn-mini').click();
        map.querySelector('.btn-mini').click();
        await Promise.all(ui.requests);
        assert.deepEqual(writes().map(item => item.args[2]),
          ['set_override', 'clear_override', 'set_override', 'clear_override', 'set_list', 'set_map']);
        assert(writes().every(item => item.options.cwd === f.state.projectDir));
      } finally { f.state.deliver = undefined; ui.dom.window.close(); }
    });
  }

  for (const cacheMode of ['cached schema', 'missing schema cache', 'temporarily unresolved source']) {
    await check(`same-source task refresh preserves account drafts with ${cacheMode} and renews write authority`, async f => {
      const schema = { ...schemaFor('working.settings'), multiAccount: {
        available: true, hasStoreModule: true, storePath: 'same-account-store-path',
        enabledTasks: { [taskKey]: { storageName: 'Once', keys: ['retries'] } },
      } };
      const completeRead = () => {
        const process = f.state.spawned.filter(item => item.args[2] === 'get').at(-1);
        process.child.stdout.emit('data', Buffer.from(JSON.stringify({ ok: true, account_list_text: 'account-A',
          registry: { account_1: { username: 'account-A' } }, accounts: { account_1: {} },
          map_contents: { account_1: 'persisted map' },
        })));
        process.child.emit('close', 0);
      };
      await f.refresh(astSuccess('working.settings'), schema);
      completeRead();
      const sourceA = currentTask(f, taskKey).configSource;
      const ui = mountWebview(f);
      const document = ui.dom.window.document;
      try {
        const list = document.querySelector('[data-account-list-editor]');
        const map = document.querySelector('[data-account-map-editor]');
        list.value = 'account-A\nunsaved account';
        map.value = 'unsaved map content';
        const oldListSave = list.closest('.gconfig-card').querySelector('.btn-mini');
        const oldMapSave = map.closest('.gconfig-card').querySelector('.btn-mini');
        if (cacheMode === 'missing schema cache') {
          fs.unlinkSync(path.join(f.workspace, '.vscode/ok-script-toolkit-schema.json'));
        } else if (cacheMode === 'temporarily unresolved source') {
          await f.refresh(ordinaryError);
          assert.equal(document.querySelector('[data-account-list-editor]'), null);
        }
        await f.refresh(astSuccess('working.settings'), schema);
        const sourceB = currentTask(f, taskKey).configSource;
        assert.notEqual(sourceB, sourceA, 'the refresh must still revoke the previous write token');
        assert.equal(document.querySelector('[data-account-list-editor]'), null,
          'renewing write authority must not re-label the previous account store response');
        f.state.deliver({ type: 'accountStore', configSource: sourceA,
          data: { accountListText: 'stale account', registry: {}, accounts: {}, mapContents: {} } });
        assert.equal(document.querySelector('[data-account-list-editor]'), null,
          'a late response with the previous token remains unusable even for the same identity');
        oldListSave.click();
        oldMapSave.click();
        await Promise.all(ui.requests);
        assert.equal(f.state.spawned.filter(item => item.args[2] !== 'get').length, 0,
          'the retained old controls cannot write after an otherwise identical refresh');
        completeRead();
        const refreshedList = document.querySelector('[data-account-list-editor]');
        const refreshedMap = document.querySelector('[data-account-map-editor]');
        assert.equal(refreshedList.value, 'account-A\nunsaved account', 'same-identity refresh retains the account list draft');
        assert.equal(refreshedMap.value, 'unsaved map content', 'same-identity refresh retains the map draft');
        refreshedList.closest('.gconfig-card').querySelector('.btn-mini').click();
        refreshedMap.closest('.gconfig-card').querySelector('.btn-mini').click();
        await Promise.all(ui.requests);
        const writes = f.state.spawned.filter(item => item.args[2] !== 'get');
        assert.deepEqual(writes.map(item => item.args[2]), ['set_list', 'set_map']);
        assert.equal(JSON.parse(writes[0].args.at(-1)), 'account-A\nunsaved account');
        assert.equal(JSON.parse(writes[1].args.at(-1)), 'unsaved map content');
        assert(ui.sent.slice(-2).every(message => message.configSource === sourceB),
          'the preserved drafts are submitted only by newly published controls');
      } finally { f.state.deliver = undefined; ui.dom.window.close(); }
    });
  }

  await check('Console connection state comes from the service for the displayed project', async f => {
    f.state.gameStates = { [f.projects[0]]: { game: { hwnd: 11, title: 'confirmed A' }, overlay: true },
      [f.projects[1]]: { game: { hwnd: 22, title: 'confirmed B' }, overlay: false } };
    await f.refresh(astSuccess('working.settings'));
    f.host.pushGameState();
    assert.deepEqual(f.state.messages.at(-1), { type: 'game', game: { hwnd: 11, title: 'confirmed A' }, overlay: true });
    f.state.projectDir = f.projects[1];
    await f.refresh(astSuccess('second.settings'));
    f.host.pushGameState();
    assert.deepEqual(f.state.messages.at(-1), { type: 'game', game: { hwnd: 22, title: 'confirmed B' }, overlay: false });
  });

  await check('target project context selects its own interpreter and preserves explicit Python settings', async f => {
    for (const project of f.projects) {
      const executable = path.join(project, '.venv', 'Scripts', 'python.exe');
      fs.mkdirSync(path.dirname(executable), { recursive: true });
      fs.writeFileSync(executable, 'fixture');
    }
    f.state.projectDir = f.projects[1];
    assert.equal(f.projectContext().pythonPath, path.join(f.projects[1], '.venv', 'Scripts', 'python.exe'));
    const target = f.projectContext(f.projects[0]);
    assert.equal(target.projectDir, f.projects[0]);
    assert.equal(target.pythonPath, path.join(f.projects[0], '.venv', 'Scripts', 'python.exe'));
    f.state.pythonSetting = path.join(f.workspace, 'explicit-python.exe');
    assert.equal(f.projectContext(f.projects[0]).pythonPath, f.state.pythonSetting);
  });
  if (failures.length) throw new AggregateError(failures.map(item => item.error), `${failures.length} latest review regressions failed`);
}

function assertCleared(f) {
  assert.deepEqual(plain(f.host.knownTasks), [], 'an explicit configuration failure must remove cached task membership');
  const last = f.state.messages.filter(message => message.type === 'tasks').at(-1);
  assert(last.tasks.every(task => task.kind === 'trigger' && task.disableOnly === true),
    'the webview may retain only disable-only controls for running triggers');
  assert.deepEqual(last.schemas, {}, 'old parameter cards must be cleared');
  assert(f.state.messages.some(message => message.type === 'status' && message.level === 'error'
    && message.text.includes(resolutionError.error)), 'the actual resolution failure must remain visible');
}

(async () => {
  await review0aRegressions();
  if (process.env.OK_CONFIG_HOST_REVIEW_ONLY === 'latest') return;
  await review8ceRegressions();
  await review302Regressions();
  await identityRegressions();
  const f = fixture();
  f.host.configModule = 'old.settings';
  await f.refresh(resolutionError);
  assertCleared(f);
  assert.equal(f.state.requests.filter(request => request.type === 'schema').length, 0);
  assert.equal(await f.host.ensureExecutor(f.view), false);
  await f.host.enqueueOnetime(f.view, task);
  await f.host.setTriggerEnabled(f.view, trigger, true);
  assert.equal(f.state.spawned.length, 0, 'cached configModule must never launch after a resolution failure');
  assert.equal(f.host.enabledTriggers.has(triggerKey), false, 'blocked triggers must not become armed');

  await f.refresh(ordinaryError);
  assertCleared(f);
  assert.equal(await f.host.ensureExecutor(f.view), false, 'ordinary retry failure must not forget a known broken declaration');
  f.state.responses.schema.push(schemaSuccess);
  await f.host.probeSchemasInBackground(f.view, f.state.projectDir, 'python', 'en', f.host.refreshGeneration);
  assert.equal(await f.host.ensureExecutor(f.view), false, 'schema success alone cannot choose a new config module');
  assertCleared(f);
  await f.refresh(astSuccess('fixed.settings'));
  assert.equal(await f.host.ensureExecutor(f.view), true, 'a fresh successful AST result unblocks its project');
  assert.equal(f.state.spawned.at(-1).args.at(-1), 'fixed.settings', 'recovery uses the newly resolved module');
  f.close();

  const ordinary = fixture();
  await ordinary.refresh(astSuccess('working.settings'));
  await ordinary.refresh(ordinaryError);
  assert(ordinary.host.knownTasks.length > 0, 'ordinary schema/AST failures still use the matching disk cache');
  assert.equal(await ordinary.host.ensureExecutor(ordinary.view), false, 'cached names do not confirm the source for this refresh');
  assert.equal(ordinary.state.spawned.length, 0);
  ordinary.close();

  const dynamic = fixture();
  const pending = delayed();
  await dynamic.refresh(astSuccess('working.settings'), pending);
  assert.equal(await dynamic.host.ensureExecutor(dynamic.view), true);
  const child = dynamic.state.spawned[0];
  const dynamicTrigger = currentTask(dynamic, triggerKey);
  const dynamicTask = currentTask(dynamic, taskKey);
  assert.equal(dynamicTask?.projectDir, dynamic.state.projectDir);
  await dynamic.dispatch({ type: 'triggerSet', task: dynamicTrigger, enabled: true });
  child.writes.length = 0;
  pending.resolve(resolutionError);
  await flush();
  assertCleared(dynamic);
  assert.equal(dynamic.host.executor, child.child, 'a configuration error must not kill an existing executor');
  assert.equal(await dynamic.host.ensureExecutor(dynamic.view), false, 'the running-executor fast path must honor the gate');
  await dynamic.dispatch({ type: 'enqueue', task: dynamicTask });
  await dynamic.dispatch({ type: 'triggerSet', task: dynamicTrigger, enabled: true });
  assert.deepEqual(child.writes, [], 'no enqueue or trigger-enable command may reach the running process');
  await dynamic.dispatch({ type: 'triggerSet', task: dynamicTrigger, enabled: false });
  await dynamic.dispatch({ type: 'stopExecutor' });
  assert.deepEqual(child.writes, [`trigger_disable ${triggerKey}\n`, 'stop\n'], 'disable/stop remain available');
  assert.equal(child.kills, 0);
  dynamic.close();

  const switching = fixture();
  await switching.refresh(resolutionError);
  switching.state.projectDir = switching.projects[1];
  switching.cache(switching.state.projectDir);
  await switching.refresh(astSuccess('second.settings'));
  assert.equal(await switching.host.ensureExecutor(switching.view), true, 'another valid project is not blocked');
  switching.close();
  switching.state.projectDir = switching.projects[0];
  switching.cache(switching.state.projectDir);
  await switching.refresh(ordinaryError);
  assertCleared(switching);
  assert.equal(await switching.host.ensureExecutor(switching.view), false, 'returning to the broken project must remember its gate');
  await switching.refresh(astSuccess('first.fixed'));
  assert.equal(await switching.host.ensureExecutor(switching.view), true);
  assert.equal(switching.state.spawned.at(-1).args.at(-1), 'first.fixed');
  switching.close();

  const staleAst = fixture();
  const oldAst = delayed();
  staleAst.state.responses.ast.push(oldAst);
  const oldRefresh = staleAst.host.refreshTasks(staleAst.view);
  await flush();
  await staleAst.refresh(resolutionError);
  oldAst.resolve(astSuccess('stale.settings'));
  await oldRefresh;
  assertCleared(staleAst);
  assert.equal(await staleAst.host.ensureExecutor(staleAst.view), false, 'an older AST success cannot clear a newer failure');

  const stalePaint = fixture();
  const post = stalePaint.view.webview.postMessage;
  let releasePaint;
  stalePaint.view.webview.postMessage = message => {
    const sent = post(message);
    if (message.type === 'tasks' && message.tasks.length && !releasePaint) {
      return new Promise(resolve => { releasePaint = resolve; });
    }
    return sent;
  };
  stalePaint.state.responses.ast.push(astSuccess('older.settings'));
  const painting = stalePaint.host.refreshTasks(stalePaint.view);
  await flush();
  await stalePaint.refresh(resolutionError);
  releasePaint(true);
  await painting;
  assert.equal(stalePaint.state.messages.filter(message => message.type === 'status').at(-1).level, 'error',
    'an older paint completion cannot overwrite the new configuration error with ready status');

  for (const oldResponse of [schemaSuccess, resolutionError]) {
    const staleSchema = fixture();
    const previous = delayed();
    await staleSchema.refresh(astSuccess('older.settings'), previous);
    const recover = oldResponse === resolutionError;
    await staleSchema.refresh(recover ? astSuccess('latest.settings') : resolutionError);
    previous.resolve(oldResponse);
    await flush();
    assert.equal(await staleSchema.host.ensureExecutor(staleSchema.view), recover,
      'older schema responses may neither resurrect cached tasks nor block a recovered generation');
    if (recover) assert.equal(staleSchema.state.spawned[0].args.at(-1), 'latest.settings');
    else assertCleared(staleSchema);
    staleSchema.close();
  }

  const changed = fixture();
  const late = delayed();
  changed.state.responses.ast.push(late);
  const refresh = changed.host.refreshTasks(changed.view);
  await flush();
  changed.state.projectDir = changed.projects[1];
  late.resolve(astSuccess('first.late'));
  await refresh;
  assert.equal(changed.host.configModule, 'src.config', 'a response for an unselected project cannot replace the module');
  assert.deepEqual(plain(changed.host.knownTasks), []);

  const race = fixture();
  await race.refresh(astSuccess('running.settings'));
  assert.equal(await race.host.ensureExecutor(race.view), true);
  const originalEnsure = race.host.ensureExecutor.bind(race.host);
  race.host.ensureExecutor = async view => {
    const ready = await originalEnsure(view);
    race.state.responses.schema.push(resolutionError);
    await race.host.probeSchemasInBackground(view, race.state.projectDir, 'python', 'en', race.host.refreshGeneration);
    return ready;
  };
  await race.dispatch({ type: 'enqueue', task: currentTask(race, taskKey) });
  assert.deepEqual(race.state.spawned[0].writes, [], 'enqueue must recheck after its awaited executor preparation');
  race.close();

  // runPython's nonzero-exit JSON -> Error.code transport has its own regression
  // test. Exercise both consuming catch clauses with that exact boundary value.
  const caught = fixture();
  caught.boundary.setRunner(async () => { throw Object.assign(new Error('declared config is missing'),
    { code: 'CONFIG_RESOLUTION_FAILED' }); });
  for (const result of [
    await caught.boundary.parseConfigTasks({ fsPath: root }, caught.state.projectDir, 'python'),
    await caught.boundary.probeTaskSchemas({ fsPath: root }, caught.state.projectDir, 'python', 'en', 'i18n'),
  ]) {
    assert.equal(result.ok, false);
    assert.equal(result.errorCode, 'CONFIG_RESOLUTION_FAILED');
    assert.equal(result.error, 'declared config is missing');
  }
  console.log('Config resolution host: disk cache, static/dynamic errors, recovery, project/generation races and stop controls passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
