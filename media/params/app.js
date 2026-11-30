(function () {
  const vscode = globalThis.ParamsApi;
  const { t, state } = globalThis.TaskLauncherCore;
  let current;
  const empty = document.getElementById('empty');
  const body = document.getElementById('body');
  const formHost = document.getElementById('formHost');
  document.getElementById('emptyTitle').textContent = t('paramsEmptyTitle');
  document.getElementById('emptyBody').textContent = t('paramsEmptyBody');

  function showEmpty() {
    current = undefined;
    state.currentTasks = [];
    state.taskConfigs = {};
    empty.hidden = false;
    body.hidden = true;
    formHost.replaceChildren();
  }

  function render(msg) {
    current = msg;
    empty.hidden = true;
    body.hidden = false;
    document.getElementById('title').textContent = msg.title || '';
    document.getElementById('subtitle').textContent = msg.subtitle || '';
    document.getElementById('status').textContent = msg.statusText || t('paramsSandboxHint');
    formHost.replaceChildren();
    const schema = msg.schema || { fields: [] };
    const task = { key: msg.key, target: msg.target, context: msg.context, fields: schema.fields || [] };
    state.currentTasks = [task];
    state.taskConfigs = { [task.key]: { params: msg.values || {} } };
    formHost.appendChild(globalThis.TaskLauncherConfigPanel.buildConfigPanel(task, schema, { defaultGroupOpen: true }));
  }

  // The shared reset action requests a rerender after persisting factory values.
  globalThis.TaskLauncherTaskCard = { renderTasks: () => {
    if (current) render({ ...current, values: state.taskConfigs[current.key]?.params || {} });
  } };

  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (msg?.type === 'clear') showEmpty();
    if (msg?.type === 'params') render(msg);
  });
  showEmpty();
  vscode.postMessage({ type: 'ready' });
})();
