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
const schemaSuccess = { ok: true, schemas, total: 2, globalConfigGroups: [], multiAccount: { available: false } };
const plain = value => JSON.parse(JSON.stringify(value));
const flush = () => new Promise(resolve => setImmediate(resolve));
const delayed = () => ({ deferred: true, resolve: undefined });

function fixture() {
  const workspace = makeTmpDir('config-resolution-host');
  const projects = ['first', 'second'].map(name => path.join(workspace, name));
  for (const project of projects) fs.mkdirSync(project);
  fs.mkdirSync(path.join(workspace, '.vscode'));
  fs.writeFileSync(path.join(workspace, '.vscode/ok-script-toolkit-tasks.json'), JSON.stringify({ projects:
    Object.fromEntries(projects.map(project => [project, { tasks: { [taskKey]: { params: { retries: 7 } } }, enabledTriggers: [] }])) }));
  const state = { projectDir: projects[0], messages: [], notices: [], spawned: [], requests: [],
    responses: { ast: [], schema: [] } };
  function cache(project, cachedSchemas = schemas, globalConfigGroups = []) {
    fs.writeFileSync(path.join(workspace, '.vscode/ok-script-toolkit-schema.json'), JSON.stringify({
      ok: true, taskMode: 'all', projectDir: project, locale: 'en', schemas: cachedSchemas,
      globalConfigGroups, multiAccount: { available: false },
    }));
  }
  cache(state.projectDir);
  const exports = {};
  const timers = new Set();
  const vscode = {
    Uri: { joinPath: (uri, ...parts) => ({ fsPath: path.join(uri.fsPath, ...parts) }) },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      getConfiguration: () => ({ get: (key, fallback) => key === 'okScriptProjectPath' ? state.projectDir : fallback }),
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
      if (name === 'vscode') return vscode;
      if (name === 'child_process') return {
        execFile(_python, args, options, callback) {
          const type = path.basename(args[0]) === 'parse_config_tasks.py' ? 'ast' : 'schema';
          state.requests.push({ type, projectDir: options.cwd });
          const response = state.responses[type].shift() || ordinaryError;
          if (response.deferred) response.resolve = value => callback(null, JSON.stringify(value), '');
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
  const host = new exports.ConsoleViewProvider({ fsPath: root }, { attachUi() {}, detachUi() {} });
  host.buildHtml = () => '';
  host.resolveWebviewView(view);
  return { state, host, view, projects, cache, boundary: exports.testBoundary,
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
  const errors = new VirtualConsole();
  errors.on('jsdomError', error => { throw error; });
  const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: errors,
    beforeParse(window) {
      window.acquireVsCodeApi = () => ({ postMessage(message) {
        // The fixture has already loaded the project before attaching the DOM.
        if (message.type !== 'ready') requests.push(f.dispatch(message));
      } });
    },
  });
  f.state.deliver = data => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data }));
  for (const message of f.state.messages) f.state.deliver(message);
  return { dom, requests, card: key => dom.window.document.querySelector(`.task-card[data-task-key="${key}"]`) };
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
      await f.dispatch({ type: 'enqueue', task: currentTask(f, taskKey) || task });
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
    await f.refresh(astSuccess('latest.settings'), { ...schemaSuccess,
      globalConfigGroups: [{ name: 'NewModule', fields: [{ key: 'value', default: 55, value: 55 }] }],
    });
    f.runTimers();
    await f.dispatch({ type: 'enqueue', task: currentTask(f, taskKey) });
    assert.equal(f.state.spawned[1].writes.length, 2,
      'module changes without an intervening error also block pending parameter timers and require restart');
  });
  if (failures.length) throw new AggregateError(failures.map(item => item.error), `${failures.length} executor identity regressions failed`);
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
  assert.equal(await ordinary.host.ensureExecutor(ordinary.view), true);
  assert.equal(ordinary.state.spawned[0].args.at(-1), 'working.settings');
  ordinary.close();

  const dynamic = fixture();
  const pending = delayed();
  await dynamic.refresh(astSuccess('working.settings'), pending);
  assert.equal(await dynamic.host.ensureExecutor(dynamic.view), true);
  const child = dynamic.state.spawned[0];
  const dynamicTrigger = currentTask(dynamic, triggerKey);
  await dynamic.dispatch({ type: 'triggerSet', task: dynamicTrigger, enabled: true });
  child.writes.length = 0;
  pending.resolve(resolutionError);
  await flush();
  assertCleared(dynamic);
  assert.equal(dynamic.host.executor, child.child, 'a configuration error must not kill an existing executor');
  assert.equal(await dynamic.host.ensureExecutor(dynamic.view), false, 'the running-executor fast path must honor the gate');
  await dynamic.host.enqueueOnetime(dynamic.view, task);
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
