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
  function cache(project) {
    fs.writeFileSync(path.join(workspace, '.vscode/ok-script-toolkit-schema.json'), JSON.stringify({
      ok: true, taskMode: 'all', projectDir: project, locale: 'en', schemas,
      globalConfigGroups: [], multiAccount: { available: false },
    }));
  }
  cache(state.projectDir);
  const exports = {};
  const vscode = {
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
    exports, process, Buffer, Error, setTimeout, clearTimeout,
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
      if (name === './toolboxState') return { loadToolboxState: () => ({}), notifyExecutorRunning() {} };
      if (name === './taskReconcile') return require('../out/taskReconcile');
      if (name.startsWith('.')) return {};
      return require(name);
    },
  }, { filename: 'consolePanel.js' });
  const view = { webview: { postMessage(message) { state.messages.push(plain(message)); return Promise.resolve(true); } } };
  const host = new exports.ConsoleViewProvider({ fsPath: root }, {});
  host.view = view;
  return { state, host, view, projects, cache, boundary: exports.testBoundary,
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

function assertCleared(f) {
  assert.deepEqual(plain(f.host.knownTasks), [], 'an explicit configuration failure must remove cached task membership');
  const last = f.state.messages.filter(message => message.type === 'tasks').at(-1);
  assert.deepEqual(last.tasks, [], 'the webview must receive an empty task list');
  assert.deepEqual(last.schemas, {}, 'old parameter cards must be cleared');
  assert(f.state.messages.some(message => message.type === 'status' && message.level === 'error'
    && message.text.includes(resolutionError.error)), 'the actual resolution failure must remain visible');
}

(async () => {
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
  await dynamic.host.setTriggerEnabled(dynamic.view, trigger, true);
  child.writes.length = 0;
  pending.resolve(resolutionError);
  await flush();
  assertCleared(dynamic);
  assert.equal(dynamic.host.executor, child.child, 'a configuration error must not kill an existing executor');
  assert.equal(await dynamic.host.ensureExecutor(dynamic.view), false, 'the running-executor fast path must honor the gate');
  await dynamic.host.enqueueOnetime(dynamic.view, task);
  await dynamic.host.setTriggerEnabled(dynamic.view, trigger, true);
  assert.deepEqual(child.writes, [], 'no enqueue or trigger-enable command may reach the running process');
  await dynamic.host.setTriggerEnabled(dynamic.view, trigger, false);
  dynamic.host.stopExecutor();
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
  await race.host.enqueueOnetime(race.view, task);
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
