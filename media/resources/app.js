(function () {
  const vscode = acquireVsCodeApi();
  const I18N = JSON.parse(document.getElementById('resourcesI18n')?.textContent || '{}');
  const t = (k, a = {}) => (I18N[k] || k).replace(/\{(\w+)\}/g, (_, n) => String(a[n] ?? '{' + n + '}'));

  const state = {
    mode: 'draft',
    kind: 'template',
    inbox: [],
    items: [],
    thumbs: {},
    statuses: {},
    unpublished: 0,
    query: '',
    generation: 0,
  };

  const els = {
    inboxTitle: document.getElementById('inboxTitle'),
    inboxMeta: document.getElementById('inboxMeta'),
    inboxStrip: document.getElementById('inboxStrip'),
    inboxEmpty: document.getElementById('inboxEmpty'),
    tabDraft: document.getElementById('tabDraft'),
    tabPublished: document.getElementById('tabPublished'),
    libMeta: document.getElementById('libMeta'),
    search: document.getElementById('search'),
    hint: document.getElementById('hint'),
    grid: document.getElementById('grid'),
    libEmpty: document.getElementById('libEmpty'),
    unpubText: document.getElementById('unpubText'),
    publishBtn: document.getElementById('publishBtn'),
    kindTemplate: document.getElementById('kindTemplate'),
    kindRect: document.getElementById('kindRect'),
    kindPoint: document.getElementById('kindPoint'),
  };

  els.inboxTitle.textContent = t('inboxTitle');
  els.tabDraft.textContent = t('modeDraft');
  els.tabPublished.textContent = t('modePublished');
  els.kindTemplate.textContent = t('kindTemplate');
  els.kindRect.textContent = t('kindRect');
  els.kindPoint.textContent = t('kindPoint');
  els.search.placeholder = t('resourcesSearch');
  els.publishBtn.textContent = t('publishEllipsis');
  els.hint.textContent = t('resourcesHint');
  els.inboxEmpty.textContent = t('inboxEmpty');
  const manageBtn = document.getElementById('manageBtn');
  manageBtn.textContent = t('resourcesManage');
  manageBtn.addEventListener('click', () => vscode.postMessage({ type: 'openManagement' }));
  const openInboxBtn = document.getElementById('openInboxBtn');
  openInboxBtn.textContent = t('resourcesOpenInbox');
  openInboxBtn.addEventListener('click', () => vscode.postMessage({ type: 'openInbox' }));

  function setSeg(container, attr, value) {
    container.querySelectorAll('.seg__btn').forEach((b) => {
      b.classList.toggle('is-active', b.getAttribute(attr) === value);
    });
  }

  function renderInbox() {
    els.inboxMeta.textContent = t('inboxCount', { n: state.inbox.length, max: 10 });
    els.inboxStrip.replaceChildren();
    els.inboxEmpty.hidden = state.inbox.length > 0;
    for (const shot of state.inbox) {
      const card = document.createElement('div');
      card.className = 'res-inbox__card';
      card.role = 'option';
      card.tabIndex = 0;
      card.dataset.id = shot.id;
      const img = document.createElement('img');
      img.alt = '';
      img.src = shot.url || '';
      const cap = document.createElement('span');
      cap.textContent = shot.name || shot.id;
      card.append(img, cap);
      card.addEventListener('dblclick', () => vscode.postMessage({ type: 'annotateInbox', id: shot.id }));
      card.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === 'e' || e.key === 'E') {
          e.preventDefault();
          vscode.postMessage({ type: 'annotateInbox', id: shot.id });
        }
        if (e.key === 'Delete') vscode.postMessage({ type: 'deleteInbox', id: shot.id });
      });
      els.inboxStrip.appendChild(card);
    }
  }

  function filtered() {
    const q = state.query.trim().toLowerCase();
    return state.items.filter((it) => {
      if (it.kind !== state.kind) return false;
      if (!q) return true;
      return (it.name || '').toLowerCase().includes(q) || (it.expression || '').toLowerCase().includes(q);
    });
  }

  function renderGrid() {
    const items = filtered();
    els.libMeta.textContent = t('libCount', { n: items.length });
    els.grid.replaceChildren();
    els.libEmpty.hidden = items.length > 0;
    if (!items.length) {
      els.libEmpty.hidden = false;
      els.libEmpty.textContent = state.mode === 'draft' ? t('draftEmpty') : t('publishedEmpty');
    }
    ThumbnailActions.bindGrid(els.grid, t('resourcesTitle'));
    for (const it of items) {
      const card = document.createElement('div');
      card.className = 'card res-card';
      card.dataset.name = it.name;
      card.dataset.id = it.id;
      const dot = document.createElement('span');
      const st = state.statuses[it.name] || (state.mode === 'published' ? 'published' : 'draft-only');
      dot.className = 'res-dot is-' + st;
      dot.hidden = it.kind !== 'template' || it.unannotated;
      dot.title = st === 'draft-only' ? t('resourceNewDraft')
        : (st === 'orphan-published' ? t('resourceRuntimeOnly') : t('resourceNameMatch'));
      const thumb = document.createElement('div');
      thumb.className = 'res-card__thumb';
      const url = state.thumbs[it.id];
      if (url) {
        const img = document.createElement('img');
        img.alt = '';
        img.src = url;
        thumb.appendChild(img);
      }
      const meta = document.createElement('div');
      meta.className = 'res-card__meta';
      const name = document.createElement('div');
      name.className = 'res-card__name';
      name.textContent = it.name;
      const sub = document.createElement('div');
      sub.className = 'res-card__sub';
      sub.textContent = it.expression || `${it.width || '?'}×${it.height || '?'}`;
      meta.append(name, sub);
      card.append(dot, thumb, meta);
      const send = type => vscode.postMessage({ type, id: it.id, generation: state.generation });
      const actions = document.createElement('div');
      actions.className = 'thumbnail-actions';
      if (it.expression) actions.append(
        ThumbnailActions.button('add', t('insertExpression'), () => send('insert')),
        ThumbnailActions.button('copy', t('copyExpression'), () => send('copy')),
      );
      actions.append(ThumbnailActions.button('edit', t('editAnnotations'), () => send('openAnnotation')));
      thumb.appendChild(actions);
      ThumbnailActions.bindCard(card, {
        onPrimary: () => vscode.postMessage({
          type: state.mode === 'published' && it.kind === 'template' ? 'insert' : 'openAnnotation',
          id: it.id, generation: state.generation,
        }),
        onEdit: () => vscode.postMessage({ type: 'openAnnotation', id: it.id, generation: state.generation }),
        onCopy: () => vscode.postMessage({ type: 'copy', id: it.id, generation: state.generation }),
      });
      els.grid.appendChild(card);
    }
    ThumbnailActions.refreshTabStop(els.grid);
    document.getElementById('modeTabs').hidden = state.kind !== 'template';
    els.unpubText.textContent = state.kind !== 'template' ? t('resourcesPositionDraftHint')
      : (state.unpublished ? t('resourceNewNames', { n: state.unpublished }) : t('resourceNameMatch'));
  }

  document.getElementById('modeTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mode]');
    if (!btn) return;
    state.mode = btn.getAttribute('data-mode');
    setSeg(document.getElementById('modeTabs'), 'data-mode', state.mode);
    vscode.postMessage({ type: 'setMode', mode: state.mode });
  });
  document.getElementById('kindTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-kind]');
    if (!btn) return;
    state.kind = btn.getAttribute('data-kind');
    setSeg(document.getElementById('kindTabs'), 'data-kind', state.kind);
    renderGrid();
  });
  els.search.addEventListener('input', () => { state.query = els.search.value; renderGrid(); });
  els.publishBtn.addEventListener('click', () => vscode.postMessage({ type: 'publish' }));

  window.addEventListener('message', (e) => {
    const msg = e.data;
    if (!msg || !msg.type) return;
    if (msg.type === 'inbox') {
      state.inbox = msg.items || [];
      renderInbox();
    }
    if (msg.type === 'library') {
      state.mode = msg.mode || state.mode;
      state.items = msg.items || [];
      state.statuses = msg.statuses || {};
      state.unpublished = msg.unpublished || 0;
      state.generation = msg.generation;
      state.thumbs = {};
      if (typeof msg.reveal === 'string') {
        state.kind = 'template';
        state.query = msg.reveal;
        els.search.value = state.query;
        setSeg(document.getElementById('kindTabs'), 'data-kind', state.kind);
      }
      setSeg(document.getElementById('modeTabs'), 'data-mode', state.mode);
      renderGrid();
      if (typeof msg.reveal === 'string') {
        const card = Array.from(els.grid.querySelectorAll('.res-card')).find(item => item.dataset.name === msg.reveal);
        if (card) ThumbnailActions.select(card, true);
      }
    }
    if (msg.type === 'thumbs') {
      if (msg.generation !== state.generation) return;
      for (const it of (msg.items || [])) state.thumbs[it.id] = it.url;
      // Thumbnail completion must not replace focused cards or their selection.
      for (const card of els.grid.querySelectorAll('.card')) {
        const url = state.thumbs[card.dataset.id];
        const thumb = card.querySelector('.res-card__thumb');
        if (!url || !thumb) continue;
        let img = thumb.querySelector('img');
        if (!img) { img = document.createElement('img'); img.alt = ''; thumb.appendChild(img); }
        img.src = url;
      }
    }
  });

  vscode.postMessage({ type: 'ready' });
})();
