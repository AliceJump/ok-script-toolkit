const assert = require('assert');
const path = require('path');
const fs = require('fs');
const ts = require('typescript');

// Compile model/provider on the fly and exercise VS Code events without the extension host.
const root = path.resolve(__dirname, '..');
class EventEmitter {
  constructor() { this.listeners = new Set(); }
  event = (listener) => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };
  fire(value) { for (const listener of this.listeners) listener(value); }
  dispose() { this.listeners.clear(); }
}
const vscode = {
  EventEmitter,
  env: { language: 'en' },
  l10n: { t: (message) => message },
  TreeItem: class { constructor(label) { this.label = label; } },
  ThemeIcon: class { constructor(id) { this.id = id; } },
  TreeItemCollapsibleState: { None: 0, Expanded: 2 },
  TreeItemCheckboxState: { Unchecked: 0, Checked: 1 },
};
const moduleCache = new Map();
function loadTs(rel) {
  if (moduleCache.has(rel)) return moduleCache.get(rel).exports;
  const src = fs.readFileSync(path.join(root, rel), 'utf8');
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText;
  const mod = { exports: {} };
  moduleCache.set(rel, mod);
  const dirname = path.dirname(path.join(root, rel));
  const req = (id) => {
    if (id === 'vscode') return vscode;
    if (id.startsWith('.')) {
      const resolved = path.join(dirname, id.endsWith('.ts') ? id : id + '.ts');
      if (fs.existsSync(resolved)) return loadTs(path.relative(root, resolved));
      const jsPath = resolved.replace(/\.ts$/, '.js');
      if (fs.existsSync(jsPath)) return require(jsPath);
    }
    return require(id);
  };
  Function('require', 'module', 'exports', '__dirname', '__filename', js)(req, mod, mod.exports, dirname, path.join(root, rel));
  return mod.exports;
}

const { buildRunTree, taskKeyOf } = loadTs('src/run/treeModel.ts');
const { formatWebviewString, webviewStrings } = loadTs('src/localization.ts');
function translator(locale) {
  const strings = webviewStrings(locale);
  return (key, args) => {
    assert.ok(Object.hasOwn(strings, key), `Missing ${locale} tree string: ${key}`);
    return formatWebviewString(strings, key, args);
  };
}
const en = translator('en');
const zh = translator('zh-cn');

const tasks = [
  { module: 'a', className: 'T1', displayName: '自动对话', kind: 'trigger' },
  { module: 'a', className: 'T2', displayName: '自动战斗', kind: 'trigger' },
  { module: 'b', className: 'Daily', displayName: '每日任务', kind: 'onetime' },
  { module: 'b', className: 'Mail', displayName: '领取邮件', kind: 'onetime' },
];
const schemas = {
  'b::Daily': { fields: [], groupName: '日常' },
  'b::Mail': { fields: [] },
};
const input = {
  game: { connected: true, title: 'Endfield' },
  executor: { status: 'running', paused: false, current: '每日任务', queued: 1, triggers: 1 },
  tasks,
  schemas,
  enabledTriggers: ['a::T1'],
  currentTaskKey: 'b::Daily',
  onetimeQueue: ['b::Mail'],
  globalGroups: [{ name: 'window', displayName: '窗口', fields: [] }],
  globalSnapshots: { window: { w: 1 } },
  accounts: { available: true, names: ['主号'], active: '主号' },
};
const tree = buildRunTree(input, en);

assert.strictEqual(tree.length, 6);
assert.strictEqual(tree[0].kind, 'game');
assert.ok(tree[0].description.includes('Endfield'));
assert.strictEqual(tree[1].kind, 'executor');
assert.ok(tree[1].description.includes('每日任务'));
const triggers = tree[2];
assert.strictEqual(triggers.children.length, 2);
assert.strictEqual(triggers.children[0].checked, true);
assert.strictEqual(triggers.children[1].checked, false);
assert.strictEqual(triggers.description, '1/2 enabled');
const onetimes = tree[3];
assert.strictEqual(onetimes.children.length, 2); // 日常 + 未分组
const daily = onetimes.children.find((g) => g.label === '日常');
assert.ok(daily);
assert.strictEqual(daily.children[0].contextValue, 'run.task.running');
assert.strictEqual(daily.children[0].description, 'Running');
const ungrouped = onetimes.children.find((g) => g.id === 'group:');
assert.strictEqual(ungrouped.label, 'Ungrouped');
assert.strictEqual(ungrouped.children[0].description, 'Queued #1');
assert.strictEqual(tree[4].description, '1 group(s) · 1 snapshot field(s)');
assert.strictEqual(tree[4].children[0].description, '1 snapshot field(s)');
assert.strictEqual(tree[5].children[0].label, '主号');
assert.strictEqual(taskKeyOf(tasks[0]), 'a::T1');
assert.deepStrictEqual(tree.map((node) => node.label), [
  'Game', 'Executor', 'Triggers', 'One-time Tasks', 'Global Configuration', 'Accounts',
]);

// UI strings follow the selected dictionary; project-provided labels and node ids do not.
const chineseTree = buildRunTree(input, zh);
assert.deepStrictEqual(chineseTree.map((node) => node.label), ['游戏', '执行器', '触发任务', '一次性任务', '全局配置', '账号']);
assert.strictEqual(chineseTree[3].children.find((node) => node.id === 'group:').label, '未分组');
assert.deepStrictEqual(chineseTree[3].children.map((node) => node.id), onetimes.children.map((node) => node.id));
const namedUngrouped = buildRunTree({
  ...input, schemas: { ...schemas, 'b::Daily': { fields: [], groupName: '未分组' } },
}, zh)[3].children;
assert.deepStrictEqual(namedUngrouped.map((node) => node.id), ['group:未分组', 'group:']);
assert.strictEqual(namedUngrouped[0].children[0].taskKey, 'b::Daily');
assert.strictEqual(namedUngrouped[1].children[0].taskKey, 'b::Mail');

// Cover state branches with dictionary-backed formatting, including empty and paused states.
const idle = { status: 'idle', paused: false, current: '', queued: 0, triggers: 0 };
const empty = buildRunTree({
  ...input, game: { connected: false }, executor: idle, tasks: [], currentTaskKey: null,
  enabledTriggers: [], onetimeQueue: [], globalGroups: [], globalSnapshots: {}, accounts: undefined,
}, en);
assert.strictEqual(empty[0].description, 'Disconnected');
assert.strictEqual(empty[1].description, 'Executor stopped');
assert.deepStrictEqual(empty.slice(2, 5).map((node) => node.description), ['None', 'None', 'None']);
assert.strictEqual(empty[5].description, 'Unavailable');
const connecting = buildRunTree({ ...input, game: { connected: true }, executor: { ...idle, status: 'connecting' } }, en);
assert.strictEqual(connecting[0].description, 'Connected');
assert.strictEqual(connecting[1].description, 'Starting executor…');
assert.strictEqual(connecting[2].children[0].description, 'Armed');
const paused = buildRunTree({ ...input, executor: { ...input.executor, paused: true } }, en);
assert.strictEqual(paused[1].description, 'Paused · 每日任务');
assert.strictEqual(paused[3].children[0].children[0].description, 'Paused');
assert.strictEqual(buildRunTree({ ...input, executor: { ...input.executor, current: '', paused: true } }, en)[1].description, 'Paused');
assert.strictEqual(buildRunTree({ ...input, executor: { ...input.executor, current: '' } }, en)[1].description, 'Ready');
assert.strictEqual(buildRunTree({ ...input, currentTaskKey: 'a::T1' }, en)[2].children[0].description, 'Polling');
assert.strictEqual(buildRunTree({ ...input, globalSnapshots: {} }, en)[4].description, '1 group(s)');

const { RunTreeDataProvider } = loadTs('src/run/runTree.ts');
const treeChange = new EventEmitter();
const executorChange = new EventEmitter();
const selectionChange = new EventEmitter();
const checkboxChange = new EventEmitter();
const triggerUpdates = [];
let snapshot = {
  ...input, projectDir: '/projects/alpha', multiAccount: { available: true }, accountNames: ['主号'],
};
const backend = {
  onDidChangeTree: treeChange.event,
  onDidChangeExecutorState: executorChange.event,
  getRunSnapshot: () => snapshot,
  executorState: () => input.executor,
  setTriggerEnabledByKey: async (key, enabled) => { triggerUpdates.push([key, enabled]); },
};
const provider = new RunTreeDataProvider(backend);
provider.attachTreeView({
  onDidChangeSelection: selectionChange.event,
  onDidChangeCheckboxState: checkboxChange.event,
});
const selectionEvents = [];
provider.onDidChangeSelection((node) => selectionEvents.push(node));
provider.refresh();
const selected = provider.getNode('task:b::Daily');
const alphaTrigger = provider.getNode('trigger:a::T1');
assert.strictEqual(provider.isCurrentNode(alphaTrigger), true);
const alphaItemId = provider.getTreeItem(selected).id;
selectionChange.fire({ selection: [selected] });
assert.strictEqual(provider.getSelection(), selected);
assert.strictEqual(selectionEvents.length, 1);

// Refresh and executor ticks replace the selected object without resetting the parameters form.
snapshot = { ...snapshot, tasks: tasks.map((task) => ({ ...task, displayName: task.displayName + ' updated' })) };
treeChange.fire();
const rebound = provider.getNode(selected.id);
assert.notStrictEqual(rebound, selected);
assert.strictEqual(provider.getSelection(), rebound);
assert.strictEqual(rebound.label, '每日任务 updated');
assert.strictEqual(provider.getTreeItem(rebound).id, alphaItemId);
assert.strictEqual(selectionEvents.length, 1, 'same-id refresh must not rebuild Parameters');
selectionChange.fire({ selection: [selected] });
assert.strictEqual(provider.getSelection(), rebound, 'same-project stale references rebind to the current node');
assert.strictEqual(selectionEvents.length, 1);
executorChange.fire();
assert.strictEqual(provider.getSelection(), provider.getNode(selected.id));
assert.strictEqual(selectionEvents.length, 1);

snapshot = { ...snapshot, tasks: snapshot.tasks.filter((task) => taskKeyOf(task) !== 'b::Daily') };
treeChange.fire();
assert.strictEqual(provider.getSelection(), undefined);
assert.strictEqual(selectionEvents.length, 2);
assert.strictEqual(selectionEvents[1], undefined, 'removed selection clears Parameters');
assert.strictEqual(provider.isCurrentNode(selected), false, 'removed nodes cannot run commands');
provider.refresh();
assert.strictEqual(selectionEvents.length, 2, 'clearing an already empty selection stays silent');

// Switching projects must clear even when the next project has the identical task key.
snapshot = { ...snapshot, tasks };
treeChange.fire();
const alphaTask = provider.getNode('task:b::Daily');
selectionChange.fire({ selection: [alphaTask] });
snapshot = { ...snapshot, projectDir: '/projects/beta' };
treeChange.fire();
const betaTask = provider.getNode(alphaTask.id);
assert.ok(betaTask);
assert.strictEqual(provider.isCurrentNode(alphaTask), false);
assert.strictEqual(provider.isCurrentNode(betaTask), true);
assert.strictEqual(provider.isCurrentNode({ ...betaTask }), false, 'command arguments must originate from the tree');
assert.strictEqual(provider.getSelection(), undefined);
assert.strictEqual(selectionEvents.length, 4);
assert.strictEqual(selectionEvents[3], undefined);
assert.notStrictEqual(provider.getTreeItem(betaTask).id, alphaItemId, 'VS Code selection ids must be project-scoped');
selectionChange.fire({ selection: [alphaTask] });
assert.strictEqual(provider.getSelection(), undefined, 'late events from the previous project must not reselect a task');
assert.strictEqual(selectionEvents.length, 4);
checkboxChange.fire({ items: [[alphaTrigger, vscode.TreeItemCheckboxState.Checked]] });
assert.deepStrictEqual(triggerUpdates, [], 'late checkboxes must not change a same-key task in the next project');
checkboxChange.fire({ items: [[provider.getNode(alphaTrigger.id), vscode.TreeItemCheckboxState.Checked]] });
assert.deepStrictEqual(triggerUpdates, [['a::T1', true]]);
selectionChange.fire({ selection: [betaTask] });
assert.strictEqual(provider.getSelection(), betaTask);
selectionChange.fire({ selection: [] });
assert.strictEqual(provider.getSelection(), undefined);
assert.strictEqual(selectionEvents.length, 6);
provider.dispose();
console.log('ok  run tree localization, grouping, and project-scoped selection');
