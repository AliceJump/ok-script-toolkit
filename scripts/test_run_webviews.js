'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const root = path.resolve(__dirname, '..');
const strings = JSON.parse(fs.readFileSync(path.join(root, 'l10n/webview.en.json'), 'utf8'));

function loadView(folder, scripts) {
  const html = fs.readFileSync(path.join(root, 'media', folder, 'index.html'), 'utf8')
    .replace('__I18N_JSON__', JSON.stringify(strings).replace(/</g, '\\u003c'));
  const dom = new JSDOM(html, { runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  const messages = [];
  let acquired = false;
  window.acquireVsCodeApi = () => {
    assert(!acquired, 'VS Code API can only be acquired once per webview');
    acquired = true;
    return { postMessage: message => messages.push(JSON.parse(JSON.stringify(message))), getState: () => ({}), setState() {} };
  };
  for (const script of window.document.querySelectorAll('script[src]')) {
    const file = scripts[script.getAttribute('src')];
    assert(file, 'All real HTML entrypoint scripts must be exercised');
    window.eval(fs.readFileSync(path.join(root, 'media', file), 'utf8'));
  }
  return { dom, window, document: window.document, messages,
    send: data => window.dispatchEvent(new window.MessageEvent('message', { data })),
    change: element => element.dispatchEvent(new window.Event('change', { bubbles: true })),
    key: (element, key) => element.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true })),
  };
}

const params = loadView('params', {
  __SHARED_ICONS_URI__: 'shared/icons.js', __CORE_SCRIPT_URI__: 'params/core.js',
  __FIELDS_SCRIPT_URI__: 'console/fields.js', __CONFIG_PANEL_SCRIPT_URI__: 'console/configPanel.js',
  __APP_SCRIPT_URI__: 'params/app.js',
});
try {
  const schema = {
    fields: [
      { key: 'enabled', default: true }, { key: 'count', default: 3 },
      { key: 'choices', default: ['a'], type: { type: 'multi_selection', options: ['a', 'b', 'c'] } },
      { key: 'steps', default: [{ action: 'wait', seconds: 1 }] },
    ],
    configGroups: { options: ['enabled', 'count'] }, groupLabels: { options: 'Typed options' },
  };
  params.send({ type: 'params', target: 'task', key: 'tasks.once::Once', context: '/project',
    title: 'Once', schema, values: { enabled: true, count: 4, choices: ['a'], steps: [{ action: 'wait', seconds: 1 }] } });
  assert(params.document.querySelector('.config-group__title').textContent.includes('Typed options'), 'the full grouped schema reaches the shared renderer');
  const bool = params.document.querySelector('[data-key="enabled"] input');
  assert.strictEqual(bool.type, 'checkbox');
  bool.checked = false; params.change(bool);
  const count = params.document.querySelector('[data-key="count"] input');
  assert.strictEqual(count.type, 'number');
  count.value = '9'; params.change(count);
  const choice = params.document.querySelectorAll('[data-key="choices"] input')[2];
  choice.checked = true; params.change(choice);
  const structured = params.document.querySelector('[data-key="steps"] textarea');
  structured.value = '[{"action":"click","x":10}]'; params.change(structured);
  assert.deepStrictEqual(params.messages.at(-1), { type: 'save', target: 'task', key: 'tasks.once::Once', context: '/project',
    values: { enabled: false, count: 9, choices: ['a', 'c'], steps: [{ action: 'click', x: 10 }] } },
  'sequential edits retain earlier edits and all JSON value types');
  params.document.querySelector('.config-actions button').click();
  assert.strictEqual(params.messages.at(-1).values.count, 3, 'reset persists factory defaults');
  assert.strictEqual(params.document.querySelector('[data-key="count"] input').value, '3', 'reset rerenders the typed value');
  params.send({ type: 'params', target: 'global', key: 'game', context: '/project', title: 'Game',
    schema: { fields: [{ key: 'speed', default: 1.5 }] }, values: { speed: 2.5 } });
  const speed = params.document.querySelector('[data-key="speed"] input');
  speed.value = '4.5'; params.change(speed);
  assert.deepStrictEqual(params.messages.at(-1), { type: 'save', target: 'global', key: 'game', context: '/project', values: { speed: 4.5 } });
  params.send({ type: 'clear' });
  assert.strictEqual(params.document.getElementById('body').hidden, true);
  assert.strictEqual(params.document.getElementById('formHost').childElementCount, 0);
} finally { params.dom.window.close(); }

const resources = loadView('resources', {
  __SHARED_ICONS_URI__: 'shared/icons.js', __SHARED_THUMBNAIL_ACTIONS_URI__: 'shared/thumbnailActions.js',
  __APP_SCRIPT_URI__: 'resources/app.js',
});
try {
  resources.send({ type: 'library', mode: 'draft', generation: 7, statuses: { button: 'unverified' }, items: [
    { id: 'first', name: 'button', kind: 'template', expression: 'fL.button' },
    { id: 'second', name: 'button', kind: 'template', expression: 'fL.button' },
    { id: 'rect:screen.panel', name: 'screen.panel', kind: 'rect', expression: 'self.pos.screen.panel.to_box()' },
    { id: 'point:screen.panel', name: 'screen.panel', kind: 'point', expression: 'self.pos.screen.panel' },
  ] });
  const cards = [...resources.document.querySelectorAll('#grid .card')];
  assert.strictEqual(cards.length, 2, 'Template filter excludes Rect/Point even when all resources are present');
  cards[0].click();
  assert.strictEqual(resources.messages.at(-1).type, 'ready', 'single click only selects');
  resources.key(cards[0], 'ArrowRight');
  assert(cards[1].classList.contains('is-selected'));
  resources.key(cards[1], 'Enter');
  assert.deepStrictEqual(resources.messages.at(-1), { type: 'openAnnotation', id: 'second', generation: 7 });
  resources.key(cards[1], 'e');
  assert.strictEqual(resources.messages.at(-1).type, 'openAnnotation');
  resources.send({ type: 'thumbs', generation: 6, items: [{ id: 'second', url: 'https://stale/image.png' }] });
  assert.strictEqual(cards[1].querySelector('img'), null, 'stale thumbnail batches are ignored');
  resources.send({ type: 'thumbs', generation: 7, items: [{ id: 'second', url: 'https://current/image.png' }] });
  assert.strictEqual(resources.document.querySelectorAll('#grid .card')[1], cards[1], 'thumbnail completion preserves the focused DOM card');
  assert(cards[1].classList.contains('is-selected'));
  assert(cards[1].querySelector('img').src.includes('/current/'));
  assert.strictEqual(cards[0].querySelector('img'), null, 'duplicate names retain distinct image identities');
  resources.document.getElementById('kindRect').click();
  assert.strictEqual(resources.document.querySelectorAll('#grid .card').length, 1);
  assert.strictEqual(resources.document.querySelector('#grid .card').dataset.id, 'rect:screen.panel');
  assert(resources.document.getElementById('modeTabs').hidden, 'authoring-only position previews do not claim published-state parity');
  resources.document.getElementById('kindPoint').click();
  assert.strictEqual(resources.document.querySelector('#grid .card').dataset.id, 'point:screen.panel');
  resources.document.getElementById('manageBtn').click();
  assert.strictEqual(resources.messages.at(-1).type, 'openManagement');
  resources.send({ type: 'library', mode: 'published', generation: 8, reveal: 'button', items: [
    { id: 'similar', name: 'button_secondary', kind: 'template', expression: 'fL.button_secondary' },
    { id: 'exact', name: 'button', kind: 'template', expression: 'fL.button' },
  ] });
  assert.strictEqual(resources.document.getElementById('search').value, 'button');
  assert.strictEqual(resources.document.getElementById('modeTabs').hidden, false, 'hover reveal switches away from the prior position kind');
  assert.strictEqual(resources.document.querySelector('#grid .card.is-selected').dataset.id, 'exact', 'reveal selects the exact name, not the first substring');
} finally { resources.dom.window.close(); }
console.log('Run webviews: typed Params, group schema, reset, Resources keyboard actions, source identities and stale thumbnail batches passed');
