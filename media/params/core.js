(() => {
  const vscode = acquireVsCodeApi();
  const strings = JSON.parse(document.getElementById('paramsI18n')?.textContent || '{}');
  const state = { currentTasks: [], taskConfigs: {} };
  const savedState = vscode.getState?.() || {};
  const collapsed = savedState.collapsed || {};
  const taskKey = task => task.key;
  globalThis.TaskLauncherCore = {
    state,
    taskKey,
    t: (key, args = {}) => (strings[key] || key).replace(/\{(\w+)\}/g, (_, name) => String(args[name] ?? '{' + name + '}')),
    post: message => {
      if (message.type !== 'saveConfig') return;
      const { task, config } = message;
      const values = config.params || Object.fromEntries(task.fields.map(field => [
        field.key, field.default !== undefined ? field.default : field.value,
      ]));
      config.params = values;
      vscode.postMessage({ type: 'save', target: task.target, key: task.key, context: task.context, values });
    },
    uiState: {
      get: (key, fallback) => Object.hasOwn(collapsed, key) ? collapsed[key] : fallback,
      set: (key, value) => { collapsed[key] = value; vscode.setState?.({ ...savedState, collapsed }); },
    },
  };
  globalThis.ParamsApi = vscode;
})();
