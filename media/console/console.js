/**
 * ok-script 控制台 —— 前端控制层。
 *
 * 职责：
 * 1. 分段切换（任务 / 游戏）与全局状态条游戏行、游戏分段卡片的渲染；
 * 2. 参数抽屉：点击任务卡片「参数」按钮把该任务的参数表单**搬运**进抽屉。
 *    表单 DOM 仍由 configPanel.js 随卡片构建（保持既有契约与测试兼容），
 *    抽屉只是它的另一个宿主位置，关闭时归还原位；
 * 3. 静态文案绑定与一次性事件接线（app.js 加载后调用 init()）。
 */
(() => {
  const { t, post, state, elements, taskKey, uiState } = globalThis.TaskLauncherCore;

  const $ = (id) => document.getElementById(id);

  // ── 分段切换 ─────────────────────────────────────────────────────────

  function switchSeg(seg) {
    // 弹出层规范：切 Tab 后 1.2s 内抑制悬停弹出 + 目标页内容淡入重放
    globalThis.TaskLauncherTaskCard?.suppressPopups?.();
    for (const item of document.querySelectorAll('.lay-side__item')) {
      const active = item.dataset.seg === seg;
      item.classList.toggle('is-active', active);
      item.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    $('pageTasks').hidden = seg !== 'tasks';
    $('pageGame').hidden = seg !== 'game';
    $('pageConfig').hidden = seg !== 'config';
    $('pageAccounts').hidden = seg !== 'accounts';
    const target = document.getElementById(`page${seg.charAt(0).toUpperCase()}${seg.slice(1)}`);
    if (target) {
      target.classList.remove('is-entering');
      void target.offsetWidth; // 强制 reflow，保证动画每次都重放
      target.classList.add('is-entering');
    }
  }

  // ── 配置分段：全局配置组卡片（复用 configPanel，伪 task = __global__::组名） ──

  const GLOBAL_MODULE = '__global__';

  /** 把全局组快照镜像进 taskConfigs 的伪键，让 buildConfigPanel 的读写路径原样工作 */
  function syncGlobalPseudoTasks(groups, snapshots) {
    for (const group of groups) {
      const key = `${GLOBAL_MODULE}::${group.name}`;
      if (!state.taskConfigs[key]) state.taskConfigs[key] = {};
      state.taskConfigs[key] = {
        ...state.taskConfigs[key],
        params: { ...(snapshots[group.name] || {}) },
      };
    }
  }

  function renderConfig(groups, snapshots, expanded) {
    // 折叠切换/快照刷新会重建全部配置卡：旧卡被移除后悬停弹层成了幽灵，先收掉。
    // 不用 suppressPopups——那会上 1.2s 抑制窗口，初始加载时 globalGroups 先于
    // tasks 到达会把任务卡的悬停弹出一起闷掉（CDP 场景实测踩中）。
    globalThis.TaskLauncherTaskCard?.hideHoverPop?.(true);
    state.globalGroups = groups || [];
    state.globalSnapshots = snapshots || {};
    state.expandedGlobalGroups = Array.isArray(expanded) ? expanded : [];
    syncGlobalPseudoTasks(state.globalGroups, state.globalSnapshots);
    const host = $('configList');
    if (!host) return;
    host.replaceChildren();
    if (!state.globalGroups.length) {
      const empty = document.createElement('div');
      empty.className = 'config-empty';
      empty.textContent = t('noConfigParameters');
      host.appendChild(empty);
      renderHealth();
      return;
    }
    for (const group of state.globalGroups) {
      host.appendChild(buildGlobalCard(group, state.expandedGlobalGroups.includes(group.name)));
    }
    renderHealth();
  }

  /** 配置健康度条：快照组 / 快照字段 / 已定制任务（全部来自既有真实数据） */
  function renderHealth() {
    const strip = $('healthStrip');
    if (!strip) return;
    const groups = state.globalGroups || [];
    if (!groups.length) {
      strip.hidden = true;
      strip.textContent = '';
      return;
    }
    let fieldCount = 0;
    for (const group of groups) fieldCount += (group.fields || []).length;
    // 已定制任务按数据计数（state.currentTasks + 快照≠出厂），不依赖卡片 DOM——
    // 搜索过滤/分组折叠会改变可见卡片数，DOM 计数会跟着漂移（CodeRabbit review）
    const owned = (state.currentTasks || [])
      .filter((task) => globalThis.TaskLauncherTaskCard.snapshotDiffersFromFactory(taskKey(task)))
      .length;
    strip.textContent = '';
    const head = document.createElement('div');
    head.className = 'rc-health__head';
    const title = document.createElement('span');
    title.className = 'rc-health__title';
    title.textContent = t('healthTitle');
    const cells = document.createElement('div');
    cells.className = 'rc-health__cells';
    const defs = [
      ['healthGroups', groups.length, 'ok'],
      ['healthFields', fieldCount, 'ok'],
      ['healthOwned', owned, owned > 0 ? 'warn' : 'ok'],
    ];
    for (const [key, value, tone] of defs) {
      const cell = document.createElement('div');
      cell.className = `rc-cell is-${tone}`;
      const label = document.createElement('div');
      label.className = 'rc-cell__label';
      label.textContent = t(key);
      const num = document.createElement('div');
      num.className = 'rc-cell__value';
      num.textContent = String(value);
      cell.append(label, num);
      cells.appendChild(cell);
    }
    head.append(title, cells);
    strip.append(head);
    strip.hidden = false;
  }

  function buildGlobalCard(group, expanded) {
    const fakeTask = { module: GLOBAL_MODULE, className: group.name, displayName: group.displayName || group.name,
      configSource: state.configSource };
    const fakeSchema = { fields: group.fields || [], configGroups: {}, groupLabels: {}, groupSelector: '' };

    const card = document.createElement('section');
    card.className = 'gconfig-card';
    card.dataset.group = group.name;

    const head = document.createElement('header');
    head.className = 'gconfig-card__head gconfig-card__head--toggle';
    head.setAttribute('role', 'button');
    head.tabIndex = 0;
    const chev = document.createElement('span');
    chev.className = 'gconfig-card__chev';
    chev.textContent = expanded ? '▾' : '▸';
    const title = document.createElement('div');
    title.className = 'gconfig-card__name';
    title.textContent = group.displayName || group.name;
    if (group.source === 'project_store') {
      const tag = document.createElement('span');
      tag.className = 'tag--store';
      tag.textContent = t('projectStoreTag');
      title.appendChild(tag);
    }
    const desc = document.createElement('div');
    desc.className = 'gconfig-card__desc';
    desc.textContent = group.description || '';
    const meta = document.createElement('div');
    meta.className = 'gconfig-card__meta';
    meta.textContent = t('itemsCount', { count: (group.fields || []).length });
    head.append(chev, title, desc, meta);

    // 折叠切换（头部按钮区不触发切换）：展开状态由宿主持久化，重开面板按上次状态
    const toggle = () => {
      post({ type: 'toggleGlobalGroup', name: group.name, expanded: !expanded });
    };
    head.addEventListener('click', (event) => {
      if (event.target.closest('button')) return;
      toggle();
    });
    head.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggle();
      }
    });

    const actions = document.createElement('div');
    actions.className = 'gconfig-card__actions';
    const sync = document.createElement('button');
    sync.className = 'btn-mini';
    sync.textContent = `⇄ ${t('syncDefaultBtn')}`;
    sync.addEventListener('click', () => post({ type: 'syncDefault', target: 'global', name: group.name,
      configSource: fakeTask.configSource }));
    const reset = document.createElement('button');
    reset.className = 'btn-mini';
    reset.textContent = `⟲ ${t('resetDefaultBtn')}`;
    reset.addEventListener('click', () => post({ type: 'resetDefault', target: 'global', name: group.name,
      configSource: fakeTask.configSource }));
    actions.append(sync, reset);
    head.appendChild(actions);

    // 收起的组不构建表单 DOM（伸缩性）；展开状态由宿主 globalGroups 消息驱动重渲染
    const body = document.createElement('div');
    body.className = 'gconfig-card__body';
    body.hidden = !expanded;
    if (expanded) {
      body.appendChild(globalThis.TaskLauncherConfigPanel.buildConfigPanel(fakeTask, fakeSchema));
    }

    card.append(head, body);
    // 悬停参数概要弹层（与任务卡同款）：全局组字段与任务 schema 同构，直接复用
    // groupPopContent —— 条件链按「分组吸收显隐」归属，深层拍平徽标。
    globalThis.TaskLauncherTaskCard?.bindHoverPop?.(card, fakeTask, fakeSchema);
    return card;
  }

  // ── 账号分段：多账户存储只读概要（Phase 6 只读呈现，编辑器列后续） ──

  /** 账号选择（模块级保持，重渲染不丢） */
  let accountSelection = { account: '', target: '' };
  let accountListDraft = null;
  let selectedMapAccount = '';
  let accountStorePath = '';
  let accountConfigSource;
  let accountConfigIdentity;
  const mapDrafts = new Map();

  function recordMapDraft(store, username, text) {
    const id = resolveAccId(store, username);
    if (!id) return;
    const persisted = (store?.mapContents || {})[id] || '';
    if (text === persisted) mapDrafts.delete(id);
    else mapDrafts.set(id, text);
  }

  function mapTextFor(store, username) {
    const id = resolveAccId(store, username);
    if (!id) return '';
    const persisted = (store?.mapContents || {})[id] || '';
    const draft = mapDrafts.get(id);
    if (draft === undefined) return persisted;
    if (draft === persisted) {
      mapDrafts.delete(id);
      return persisted;
    }
    return draft;
  }

  function captureAccountDrafts(host, store) {
    if (!store) return;
    const list = host.querySelector('textarea[data-account-list-editor]');
    if (list) {
      const persisted = store.accountListText || '';
      accountListDraft = list.value === persisted ? null : list.value;
    }
    const select = host.querySelector('select[data-account-map-select]');
    const map = host.querySelector('textarea[data-account-map-editor]');
    if (select && map) {
      selectedMapAccount = select.value;
      recordMapDraft(store, select.value, map.value);
    }
  }

  function renderMultiAccount(info, store, storeError) {
    const host = $('accountList');
    const nextStorePath = info?.storePath || '';
    const nextConfigIdentity = state.configIdentity;
    const changedConfig = nextConfigIdentity && accountConfigIdentity && nextConfigIdentity !== accountConfigIdentity;
    const changedIdentity = changedConfig || (accountStorePath && nextStorePath && accountStorePath !== nextStorePath);
    if (changedIdentity) {
      accountSelection = { account: '', target: '' };
      accountListDraft = null;
      selectedMapAccount = '';
      mapDrafts.clear();
    } else if (host) {
      // A refresh renews write authority but does not change who owns these drafts.
      // Retain the last confirmed identity while AST/schema data is unavailable.
      captureAccountDrafts(host, state.accountStore);
    }
    if (changedIdentity || accountConfigSource !== state.configSource) {
      if (store === state.accountStore) store = null;
    }
    accountConfigSource = state.configSource;
    if (changedConfig) accountStorePath = '';
    if (nextConfigIdentity) accountConfigIdentity = nextConfigIdentity;
    if (nextStorePath) accountStorePath = nextStorePath;
    state.multiAccount = info || { available: false };
    state.accountStore = store || null;
    if (!host) return;
    host.replaceChildren();
    if (!info || (info.available !== true && info.hasStoreModule !== true)) {
      const empty = document.createElement('div');
      empty.className = 'config-empty';
      empty.textContent = t('accountNotAvailable');
      host.appendChild(empty);
      return;
    }
    // 卡 1：账号列表（account_list_text 编辑 + 保存，经 account_store.py 同步注册表）
    // 卡 2：账号 × 任务覆盖编辑器。store 缺失 = account_store.py 读取失败（项目无
    // account_scope_store / venv 缺 ok）——显示具体原因（输出频道有完整细节），绝不显示
    // 可编辑空卡（否则保存必然失败，制造「保存后被重置」的假象）。
    // schemas 未就绪 = probe 还在采集（任务/键筛选数据来自 probe）——显示加载态，
    // 不能显示「未检测到」（probe 完成前无法判定）。
    if (store && !Object.keys(state.schemas || {}).length) {
      const loading = document.createElement('div');
      loading.className = 'config-empty';
      loading.textContent = t('accountLoading');
      host.appendChild(loading);
      return;
    }
    if (store) {
      host.appendChild(buildAccountListCard(info, store));
      host.appendChild(buildAccountOverrideCard(info, store));
      host.appendChild(buildMapCard(info, store));
    } else if (info.hasStoreModule === false) {
      const warn = document.createElement('div');
      warn.className = 'config-broken';
      warn.textContent = `⚠ ${t('accountNoEditor')}`;
      host.appendChild(warn);
    } else {
      const warn = document.createElement('div');
      warn.className = 'config-broken';
      warn.textContent = `⚠ ${t('accountStoreUnavailable')}${storeError ? `\n${storeError}` : ''}\n${t('accountStoreSeeOutput')}`;
      host.appendChild(warn);
    }
  }

  function buildAccountListCard(info, store) {
    const configSource = state.configSource;
    const card = document.createElement('section');
    card.className = 'gconfig-card';
    const head = document.createElement('header');
    head.className = 'gconfig-card__head';
    const title = document.createElement('div');
    title.className = 'gconfig-card__name';
    title.textContent = t('accountStoreTitle');
    head.appendChild(title);
    const actions = document.createElement('div');
    actions.className = 'gconfig-card__actions';
    const save = document.createElement('button');
    save.className = 'btn-mini';
    save.textContent = t('saveBtn');
    const textarea = document.createElement('textarea');
    textarea.rows = Math.min(6, Math.max(2, (store?.accountListText || '').split('\n').length));
    textarea.dataset.accountListEditor = '';
    const persisted = store?.accountListText || '';
    if (accountListDraft === persisted) accountListDraft = null;
    textarea.value = accountListDraft === null ? persisted : accountListDraft;
    textarea.style.width = '100%';
    save.addEventListener('click', () => {
      post({ type: 'saveAccountList', text: textarea.value, configSource });
      textarea.disabled = true;
      setTimeout(() => { textarea.disabled = false; }, 600);
    });
    const open = document.createElement('button');
    open.className = 'btn-mini';
    open.textContent = t('openDataBtn');
    open.addEventListener('click', () => post({ type: 'openPath', path: info.storePath }));
    actions.append(save, open);
    head.appendChild(actions);
    const body = document.createElement('div');
    body.className = 'gconfig-card__body';
    const row = document.createElement('div');
    row.className = 'row';
    const label = document.createElement('div');
    label.className = 'label';
    const kt = document.createElement('div');
    kt.className = 'k';
    kt.textContent = t('accountListLabel');
    label.appendChild(kt);
    row.appendChild(label);
    body.appendChild(row);
    const fieldWrap = document.createElement('div');
    fieldWrap.className = 'config-field';
    textarea.style.minHeight = '0';
    fieldWrap.appendChild(textarea);
    body.appendChild(fieldWrap);
    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = t('accountListHint');
    body.appendChild(hint);
    card.append(head, body);
    return card;
  }

  /** registry/账号名 解析出 accounts 表的实际键（acc_id，兼容旧结构的账号名直键） */
  function resolveAccId(store, username) {
    const registry = store?.registry || {};
    for (const [id, meta] of Object.entries(registry)) {
      if (meta && meta.username === username) return id;
      if (meta && Array.isArray(meta.aliases) && meta.aliases.includes(username)) return id;
    }
    const accounts = store?.accounts || {};
    return username in accounts ? username : '';
  }

  /** 覆盖值（acc_id 下该任务的键值表；无覆盖返回空表）。值按 schema 类型自愈矫正。 */
  function accountOverrideFor(store, username, taskClassName, fields) {
    const accId = resolveAccId(store, username);
    const taskMap = accId ? (store.accounts || {})[accId] : null;
    const raw = (taskMap && taskMap[taskClassName]) || {};
    const fieldsByKey = Object.fromEntries((fields || []).map(f => [f.key, f]));
    const fixed = {};
    for (const [key, value] of Object.entries(raw)) {
      const field = fieldsByKey[key];
      fixed[key] = field ? coerceToFieldType(field, value) : value;
    }
    return fixed;
  }

  /**
   * 把存储值矫正回 schema 字段的类型：早先文本框渲染期间保存过字符串 "True"/"False"，
   * 会在账号覆盖里留下与任务 schema 类型不符的值（bool 键渲染回文本框、sub_configs
   * 分支判断失效）。以 field.default / field.value 的类型为准强制转换。
   */
  function coerceToFieldType(field, value) {
    if (value === undefined || value === null) return value;
    const reference = field.default !== undefined ? field.default : field.value;
    if (typeof reference === 'boolean' && typeof value !== 'boolean') {
      const lowered = String(value).trim().toLowerCase();
      if (lowered === 'true' || lowered === '1') return true;
      if (lowered === 'false' || lowered === '0' || lowered === '') return false;
      return value;
    }
    if (typeof reference === 'number' && typeof value === 'string') {
      const num = Number(value);
      if (!Number.isNaN(num)) return num;
    }
    return value;
  }

  /**
   * 可编辑的任务清单：仅列出「可进多账户」的任务（probe 按项目自己的
   * account_config_rules 算出每个任务的可编辑键集），并附 storageName/键集。
   */
  function editableTasks() {
    const enabled = state.multiAccount?.enabledTasks || {};
    return Object.entries(state.schemas)
      .filter(([key, schema]) => !schema.broken && schema.fields?.length && enabled[key]?.keys?.length)
      .map(([key, schema]) => ({
        key,
        className: enabled[key].storageName || key.split('::')[1] || key,
        name: schema.displayName || key,
        keys: enabled[key].keys,
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  }

  function buildAccountOverrideCard(info, store) {
    const configSource = state.configSource;
    const card = document.createElement('section');
    card.className = 'gconfig-card';
    const head = document.createElement('header');
    head.className = 'gconfig-card__head gconfig-card__head--toggle';
    head.setAttribute('role', 'button');
    head.tabIndex = 0;
    const chev = document.createElement('span');
    chev.className = 'gconfig-card__chev';
    chev.textContent = '▾';
    const title = document.createElement('div');
    title.className = 'gconfig-card__name';
    title.textContent = t('overrideTitle');
    // 折叠可见性：箭头必须真实入 DOM（此前漏 append 导致整卡可折叠但无任何提示），
    // 再配 tooltip 与 aria-expanded 让「可折叠」有明确 affordance。
    head.title = t('overrideToggleHint');
    head.append(chev, title);
    const body = document.createElement('div');
    body.className = 'gconfig-card__body';
    // 整卡可折叠——点组头把表单收起只留标题行；状态落盘（uiState）重开复用
    const cardKey = 'cardCollapsed::accountOverride';
    const applyCardOpen = open => {
      chev.textContent = open ? '▾' : '▸';
      head.setAttribute('aria-expanded', String(open));
      body.hidden = !open;
      head.setAttribute('aria-expanded', String(open));
    };
    const setCardOpen = (open, persist = true) => {
      applyCardOpen(open);
      if (persist) uiState.set(cardKey, !open);
    };
    applyCardOpen(uiState.get(cardKey, false) !== true);
    head.addEventListener('click', e => {
      if (e.target.closest('button, select, input, textarea')) return;
      setCardOpen(body.hidden);
    });
    head.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.target.closest('button, select, input, textarea')) return;
      e.preventDefault();
      setCardOpen(body.hidden);
    });

    const accounts = (store.accountListText || '').split('\n').map(line => line.trim()).filter(Boolean);
    const taskEntries = editableTasks();
    // 全局组条目只列 enabledTasks 里标 global 的（probe 按项目 Proxy 声明/存储证据判定）——
    // 不是全部全局组（ok-end-field 只有键位/滑索两个组支持账号覆盖）
    const enabledGlobals = new Set(
      Object.entries(state.multiAccount?.enabledTasks || {})
        .filter(([, v]) => v && v.global === true)
        .map(([k]) => k),
    );
    const groupEntries = (state.globalGroups || [])
      .filter(g => enabledGlobals.has(g.name))
      .map(g => ({
        value: `global:${g.name}`,
        label: g.displayName || g.name,
        fields: g.fields || [],
        storageName: g.name,
      }));
    if (!accounts.length || (!taskEntries.length && !groupEntries.length)) {
      const empty = document.createElement('div');
      empty.className = 'config-empty';
      empty.textContent = t('accountNotAvailable');
      body.appendChild(empty);
      card.append(head, body);
      return card;
    }

    const pickRow = (labelText, select) => {
      const row = document.createElement('div');
      row.className = 'row';
      const label = document.createElement('div');
      label.className = 'label';
      const kt = document.createElement('div');
      kt.className = 'k';
      kt.textContent = labelText;
      label.appendChild(kt);
      // .config-field 作用域让 select 命中主样式（否则是浏览器原生外观）
      const wrap = document.createElement('div');
      wrap.className = 'config-field';
      wrap.appendChild(select);
      row.append(label, wrap);
      return row;
    };

    const accountSelect = document.createElement('select');
    for (const name of accounts) {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      accountSelect.appendChild(opt);
    }
    const targetSelect = document.createElement('select');
    if (taskEntries.length) {
      const og = document.createElement('optgroup');
      og.label = t('taskLabel');
      for (const t of taskEntries) {
        const opt = document.createElement('option');
        opt.value = `task:${t.key}`;
        opt.textContent = t.name;
        og.appendChild(opt);
      }
      targetSelect.appendChild(og);
    }
    if (groupEntries.length) {
      const og = document.createElement('optgroup');
      og.label = t('globalGroupLabel');
      for (const g of groupEntries) {
        const opt = document.createElement('option');
        opt.value = g.value;
        opt.textContent = g.label;
        og.appendChild(opt);
      }
      targetSelect.appendChild(og);
    }
    if (!accounts.includes(accountSelection.account)) accountSelection.account = accounts[0];
    accountSelect.value = accountSelection.account;
    if (![...targetSelect.options].some(o => o.value === accountSelection.target)) {
      accountSelection.target = targetSelect.value;
    }
    targetSelect.value = accountSelection.target;

    const formHost = document.createElement('div');
    formHost.className = 'account-override-form';
    const rebuildForm = () => {
      if (configSource !== state.configSource) return;
      const account = accountSelection.account;
      const target = accountSelection.target || '';
      if (target.startsWith('global:')) {
        // 全局配置组的按账号覆盖（如滑索/键位）：fields 来自 probe 的 globalConfigGroups
        const groupName = target.slice('global:'.length);
        const group = (state.globalGroups || []).find(g => g.name === groupName);
        const override = accountOverrideFor(store, account, groupName, group?.fields);
        const fakeTask = { module: `__account__::${account}`, className: groupName, configSource };
        const fakeKey = taskKey(fakeTask);
        state.taskConfigs[fakeKey] = { params: { ...override } };
        const fakeSchema = {
          fields: (group?.fields || []).map(f => ({
            ...f,
            value: (f.key in override) ? override[f.key] : (f.default !== undefined ? f.default : f.value),
          })),
          configGroups: {},
          groupLabels: {},
          groupSelector: '',
        };
        formHost.replaceChildren(
          globalThis.TaskLauncherConfigPanel.buildConfigPanel(fakeTask, fakeSchema, { defaultGroupOpen: true }),
        );
        const clearG = document.createElement('div');
        clearG.style.padding = '6px 12px';
        const clearGBtn = document.createElement('button');
        clearGBtn.className = 'btn-mini';
        clearGBtn.textContent = t('clearOverrideBtn');
        clearGBtn.addEventListener('click', () => {
          post({ type: 'clearAccountOverride', account, taskName: groupName, configSource });
        });
        clearG.appendChild(clearGBtn);
        formHost.appendChild(clearG);
        return;
      }
      const taskKeySel = target.slice('task:'.length);
      const taskInfo = taskEntries.find(t => t.key === taskKeySel);
      const taskClassName = taskInfo
        ? taskInfo.className
        : (taskKeySel.split('::')[1] || '');
      const allowedKeys = new Set(taskInfo ? taskInfo.keys : []);
      const override = accountOverrideFor(
        store, account, taskClassName, state.schemas[taskKeySel]?.fields,
      );
      const schema = state.schemas[taskKeySel];
      const fakeTask = { module: `__account__::${account}`, className: taskClassName, configSource };
      const fakeKey = taskKey(fakeTask);
      state.taskConfigs[fakeKey] = { params: { ...override } };
      const fakeSchema = {
        // 只保留「可进多账户」的配置键（probe 按项目 account_config_rules 算出）
        fields: (schema?.fields || [])
          .filter(f => allowedKeys.has(f.key))
          .map(f => ({
            ...f,
            value: (f.key in override) ? override[f.key] : (f.default !== undefined ? f.default : f.value),
          })),
        configGroups: schema?.configGroups || {},
        groupLabels: schema?.groupLabels || {},
        groupSelector: schema?.groupSelector || '',
      };
      formHost.replaceChildren(
        globalThis.TaskLauncherConfigPanel.buildConfigPanel(fakeTask, fakeSchema, { defaultGroupOpen: true }),
      );
      const clear = document.createElement('div');
      clear.style.padding = '6px 12px';
      const clearBtn = document.createElement('button');
      clearBtn.className = 'btn-mini';
      clearBtn.textContent = t('clearOverrideBtn');
      clearBtn.addEventListener('click', () => {
        post({ type: 'clearAccountOverride', account, taskName: taskClassName, configSource });
      });
      clear.appendChild(clearBtn);
      formHost.appendChild(clear);
    };
    accountSelect.addEventListener('change', () => {
      if (configSource !== state.configSource) return;
      accountSelection.account = accountSelect.value;
      rebuildForm();
    });
    targetSelect.addEventListener('change', () => {
      if (configSource !== state.configSource) return;
      accountSelection.target = targetSelect.value;
      rebuildForm();
    });
    body.append(
      pickRow(t('accountLabel'), accountSelect),
      pickRow(t('targetLabel'), targetSelect),
    );
    body.appendChild(formHost);
    rebuildForm();

    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = t('overrideHint');
    body.appendChild(hint);

    card.append(head, body);
    return card;
  }

  // ── 游戏状态（状态条第一行 + 游戏分段卡片） ──────────────────────────

  function renderGame(game, overlay) {
    const connected = Boolean(game);
    const row = $('gameRow');
    row.classList.toggle('is-ok', connected);
    row.classList.toggle('is-warn', !connected);
    $('gameState').textContent = connected
      ? t('toolboxGameConnected', { title: game.title || String(game.hwnd), pid: game.pid })
      : t('gbarGameIdle');
    $('connectGame').hidden = connected;
    $('disconnectGame').hidden = !connected;

    $('gameCardTitle').textContent = connected ? (game.title || String(game.hwnd)) : t('toolboxGameSection');
    $('gameCardSub').textContent = connected
      ? `PID ${game.pid}${game.exe ? ` · ${game.exe}` : ''}`
      : t('toolboxGameNotConnected');
    $('gameCardConnect').hidden = connected;
    $('gameCardDisconnect').hidden = !connected;
    $('overlayToggle').checked = overlay === true;
  }

  /** 连接流程结束（成功或失败）后解锁连接按钮 */
  function onConnectDone() {
    $('connectGame').disabled = false;
    $('gameCardConnect').disabled = false;
  }

  // ── 参数抽屉（把卡片里的 config-panel 搬运进来，关闭时归还原位） ────

  let drawerTask = null;

  function showDrawer(open) {
    $('drawerBackdrop').hidden = !open;
    $('drawer').hidden = !open;
    $('drawer').setAttribute('aria-hidden', open ? 'false' : 'true');
    $('drawer').classList.toggle('is-open', open);
  }

  /** 抽屉里的面板放回卡片原位（原卡片已被重渲染丢弃时静默跳过） */
  function restorePanel() {
    const panel = $('drawerBody').firstElementChild;
    if (!panel) return;
    const origin = panel.__drawerOrigin;
    if (origin && origin.parent.isConnected) {
      origin.parent.insertBefore(panel, origin.next);
      panel.classList.remove('drawer-hosted');
    }
  }

  /** 把任务卡片里的参数面板搬进抽屉；卡片不在列表中（被搜索过滤）时返回 false */
  function mountPanel(task) {
    const card = elements.tasks.querySelector(`.task-card[data-task-key="${taskKey(task)}"]`);
    const panel = card && card.querySelector('.config-panel');
    if (!panel) return false;
    panel.__drawerOrigin = { parent: panel.parentNode, next: panel.nextSibling };
    panel.classList.add('drawer-hosted');
    $('drawerBody').replaceChildren(panel);
    return true;
  }

  function openDrawer(task) {
    if (!mountPanel(task)) return;
    drawerTask = task;
    const schema = state.schemas[taskKey(task)];
    $('drawerTitle').textContent = schema?.displayName || task.displayName || task.className;
    $('drawerAutoSave').textContent = t('saved');
    showDrawer(true);
  }

  function closeDrawer() {
    restorePanel();
    drawerTask = null;
    showDrawer(false);
  }

  /**
   * 任务列表重渲染（schemas/taskConfigs/搜索更新都会触发）后由 app.js 调用：
   * 旧卡片连同里面的参数面板一起被丢弃了，把当前任务的**新面板**重新搬进抽屉；
   * 任务已不在列表中（过滤/项目切换）则关闭抽屉。
   */
  function refreshDrawer() {
    if (!drawerTask) return;
    if (!mountPanel(drawerTask)) {
      drawerTask = null;
      showDrawer(false);
    }
  }

  // ── 初始化：静态文案 + 一次性事件 ────────────────────────────────────

  function bindGroupHead(headId, kind) {
    const head = $(headId);
    head.addEventListener('click', () => globalThis.TaskLauncherTaskCard.toggleGroup(kind));
    head.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        globalThis.TaskLauncherTaskCard.toggleGroup(kind);
      }
    });
    $(`${headId}Label`).textContent = kind === 'trigger' ? t('triggerTask') : t('oneTimeTask');
  }

  function bindConnect(buttonId) {
    $(buttonId).addEventListener('click', () => {
      $(buttonId).disabled = true;
      post({ type: 'connectGame' });
    });
  }

  function bindDisconnect(buttonId) {
    $(buttonId).addEventListener('click', () => post({ type: 'disconnectGame' }));
  }

  function init() {
    document.title = t('consoleTitle');

    // 侧栏导航（主从双栏）：文案 + 点击/键盘切换
    const sideTabs = [
      ['segTasks', 'consoleTabTasks'],
      ['segGame', 'consoleTabGame'],
      ['segConfig', 'consoleTabConfig'],
      ['segAccounts', 'consoleTabAccounts'],
    ];
    for (const [id, key] of sideTabs) {
      const item = $(id);
      item.querySelector('.lay-side__label').textContent = t(key);
      item.addEventListener('click', () => switchSeg(item.dataset.seg));
      item.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          switchSeg(item.dataset.seg);
        }
      });
    }
    $('sideFoot').textContent = t('consoleTitle');

    // 任务分段
    const search = $('taskSearch');
    search.placeholder = t('searchTasks');
    search.addEventListener('input', () => globalThis.TaskLauncherTaskCard.setSearch(search.value));
    const refresh = $('refresh');
    refresh.textContent = '↻';
    refresh.title = t('refresh');
    refresh.setAttribute('aria-label', t('refresh'));
    $('consoleHint').textContent = t('consoleHint');
    $('takeoverBanner').textContent = t('takeoverBanner');
    bindGroupHead('triggerHead', 'trigger');
    bindGroupHead('onetimeHead', 'onetime');

    // 状态条游戏行：点击行主体切到游戏分段（行内按钮的点击不冒泡切换）
    const gameRow = $('gameRow');
    gameRow.title = t('toolboxGameSection');
    gameRow.addEventListener('click', (event) => {
      if (event.target.closest('button')) return;
      switchSeg('game');
    });
    gameRow.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        switchSeg('game');
      }
    });

    // 游戏连接（状态条行内按钮 + 游戏分段卡片按钮，同一组动作）
    bindConnect('connectGame');
    bindDisconnect('disconnectGame');
    bindConnect('gameCardConnect');
    bindDisconnect('gameCardDisconnect');
    $('connectGame').textContent = t('toolboxConnectGame');
    $('disconnectGame').textContent = t('toolboxDisconnect');
    $('gameCardConnect').textContent = t('toolboxConnectGame');
    $('gameCardDisconnect').textContent = t('toolboxDisconnect');
    $('overlayLabel').textContent = t('debugOverlay');
    $('overlayHint').textContent = t('debugOverlayHint');
    $('overlayToggle').addEventListener('change', () => {
      post({ type: 'setOverlay', enabled: $('overlayToggle').checked });
    });
    const characterButton = $('openCharacterManager');
    characterButton.textContent = t('toolboxOpenCharacterManager');
    characterButton.addEventListener('click', () => post({ type: 'openCharacterManager' }));

    // 抽屉
    $('drawerClose').addEventListener('click', closeDrawer);
    $('drawerBackdrop').addEventListener('click', closeDrawer);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') closeDrawer();
    });
  }

  /** 每账号的地图 content（滑索/地图数据文本）：独立编辑卡 */
  function buildMapCard(info, store) {
    const configSource = state.configSource;
    const card = document.createElement('section');
    card.className = 'gconfig-card';
    const head = document.createElement('header');
    head.className = 'gconfig-card__head';
    const title = document.createElement('div');
    title.className = 'gconfig-card__name';
    title.textContent = t('mapContentTitle');
    head.appendChild(title);
    const actions = document.createElement('div');
    actions.className = 'gconfig-card__actions';
    const save = document.createElement('button');
    save.className = 'btn-mini';
    save.textContent = t('saveBtn');
    actions.appendChild(save);
    head.appendChild(actions);

    const body = document.createElement('div');
    body.className = 'gconfig-card__body';
    const accounts = (store.accountListText || '').split('\n').map(line => line.trim()).filter(Boolean);
    if (!accounts.length) {
      const empty = document.createElement('div');
      empty.className = 'config-empty';
      empty.textContent = t('accountNotAvailable');
      body.appendChild(empty);
      card.append(head, body);
      return card;
    }
    const accountSelect = document.createElement('select');
    for (const name of accounts) {
      const opt = document.createElement('option');
      opt.value = name;
      opt.textContent = name;
      accountSelect.appendChild(opt);
    }
    const textarea = document.createElement('textarea');
    textarea.dataset.accountMapEditor = '';
    textarea.rows = 6;
    accountSelect.dataset.accountMapSelect = '';
    if (accounts.includes(selectedMapAccount)) accountSelect.value = selectedMapAccount;
    let displayedAccount = '';
    const loadContent = () => {
      if (configSource !== state.configSource) return;
      if (displayedAccount) recordMapDraft(store, displayedAccount, textarea.value);
      displayedAccount = accountSelect.value;
      selectedMapAccount = displayedAccount;
      textarea.value = mapTextFor(store, displayedAccount);
    };
    loadContent();
    accountSelect.addEventListener('change', loadContent);
    save.addEventListener('click', () => {
      post({ type: 'saveAccountMap', account: accountSelect.value, content: textarea.value, configSource });
      textarea.disabled = true;
      setTimeout(() => { textarea.disabled = false; }, 600);
    });
    const selectRow = document.createElement('div');
    selectRow.className = 'row';
    const selectLabel = document.createElement('label');
    selectLabel.className = 'label';
    selectLabel.htmlFor = 'account-map-account-select';
    const selectLabelText = document.createElement('span');
    selectLabelText.className = 'k';
    selectLabelText.textContent = t('accountLabel');
    selectLabel.appendChild(selectLabelText);
    accountSelect.id = 'account-map-account-select';
    const selectWrap = document.createElement('div');
    selectWrap.className = 'config-field';
    selectWrap.appendChild(accountSelect);
    selectRow.append(selectLabel, selectWrap);
    body.appendChild(selectRow);
    const wrap = document.createElement('div');
    wrap.className = 'config-field';
    textarea.style.minHeight = '0';
    wrap.appendChild(textarea);
    body.appendChild(wrap);
    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = t('mapContentHint');
    body.appendChild(hint);
    card.append(head, body);
    return card;
  }

  globalThis.TaskLauncherConsole = {
    init,
    switchSeg,
    renderGame,
    onConnectDone,
    openDrawer,
    closeDrawer,
    refreshDrawer,
    renderConfig,
    renderHealth,
    renderMultiAccount,
  };
})();
