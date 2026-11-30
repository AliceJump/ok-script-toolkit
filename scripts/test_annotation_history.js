const fs = require('fs');
const os = require('os');
const path = require('path');
let jsdom;
try {
  jsdom = require('jsdom');
} catch {
  const jsdomRoot = process.env.OK_LANG_HINTS_JSDOM_ROOT || path.join(os.tmpdir(), 'ok-script-toolkit-jsdom');
  jsdom = require(path.join(jsdomRoot, 'node_modules', 'jsdom'));
}
const { JSDOM, VirtualConsole } = jsdom;

const root = path.resolve(__dirname, '..');
const componentRoot = path.join(root, 'media', 'annotationPanel');
const dictionary = new Proxy({}, { get: (_, key) => String(key) });
let html = fs.readFileSync(path.join(componentRoot, 'index.html'), 'utf8');
html = html.replace('<script src="__SHARED_ICONS_URI__"></script>', () => `<script>${fs.readFileSync(path.join(componentRoot, '..', 'shared', 'icons.js'), 'utf8')}</script>`);
html = html
  .replaceAll('__CSP_NONCE__', 'test')
  .replaceAll('__CSP_SOURCE__', "'self'")
  .replaceAll('__I18N_JSON__', JSON.stringify(dictionary))
  .replace('<link rel="stylesheet" href="__SHARED_TOKENS_URI__">', '')
  .replace('<link rel="stylesheet" href="__SHARED_CONTROLS_URI__">', '')
  .replace('<link rel="stylesheet" href="__STYLE_URI__">', '')
  .replace('<script src="__APP_SCRIPT_URI__"></script>', `<script>${fs.readFileSync(path.join(componentRoot, 'app.js'), 'utf8')}</script>`)
  .replace('<script src="__EXTERNAL_SYNC_SCRIPT_URI__"></script>', `<script>${fs.readFileSync(path.join(componentRoot, 'externalSync.js'), 'utf8')}</script>`);

const sent = [];
let webviewState = {};
const virtualConsole = new VirtualConsole();
virtualConsole.on('jsdomError', error => { throw error; });

const drawn = [];
function makeContext() {
  const noop = () => {};
  return {
    clearRect: noop, fillRect: noop, strokeRect: (...args) => drawn.push(args), beginPath: noop, closePath: noop,
    arc: (...args) => drawn.push(args), fill: noop, fillText: noop, drawImage: noop, setLineDash: noop,
    moveTo: noop, lineTo: noop, stroke: noop, save: noop, restore: noop,
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    measureText: () => ({ width: 0 }),
    fillStyle: '', strokeStyle: '', lineWidth: 1, font: '',
  };
}

const dom = new JSDOM(html, {
  runScripts: 'dangerously',
  pretendToBeVisual: true,
  virtualConsole,
  beforeParse(window) {
    window.acquireVsCodeApi = () => ({
      postMessage: message => sent.push(message),
      getState: () => webviewState,
      setState: state => { webviewState = state || {}; },
    });
    window.HTMLCanvasElement.prototype.getContext = function () { return makeContext(); };
    Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return 800; } });
    Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return 600; } });
    const srcDesc = Object.getOwnPropertyDescriptor(window.HTMLImageElement.prototype, 'src');
    Object.defineProperty(window.HTMLImageElement.prototype, 'src', {
      configurable: true,
      get() { return srcDesc.get.call(this); },
      set(value) {
        srcDesc.set.call(this, value);
        window.setTimeout(() => { if (typeof this.onload === 'function') this.onload(new window.Event('load')); }, 0);
      },
    });
    for (const prop of ['width', 'height']) {
      Object.defineProperty(window.HTMLImageElement.prototype, prop, {
        configurable: true,
        get() {
          const match = /(\d+)x(\d+)/.exec(this.getAttribute('src') || '');
          return match ? Number(prop === 'width' ? match[1] : match[2]) : 0;
        },
      });
    }
    Object.defineProperty(window.HTMLImageElement.prototype, 'complete', { configurable: true, get() { return true; } });
  },
});

const { window } = dom;
const document = window.document;
const canvas = document.getElementById('canvas');
canvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 });
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const flush = () => new Promise(resolve => window.setTimeout(resolve, 0));
const posts = type => sent.filter(item => item?.type === type);
const last = type => posts(type).at(-1);
const writes = () => sent.filter(item => item?.type === 'save' || item?.type === 'saveMode');
function message(data) { window.dispatchEvent(new window.MessageEvent('message', { data })); }
function key(keyValue, init = {}) {
  document.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: keyValue, ...init }));
}
function mouse(type, x, y, init = {}) {
  canvas.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ...init }));
}
function load(mode, annotations, imagePath = 'x/a.png', extra = {}) {
  message({
    type: 'load', annotationMode: mode, imagePath, imageBase64: 'data:image/png;base64,FAKE-1000x1000',
    filename: path.basename(imagePath), currentIndex: 0, totalImages: 1, allCategories: {}, annotations, ...extra,
  });
}

(async () => {
  await flush();
  message({
    type: 'config', annotationMode: 'rect', boxPathRule: { segment: '^[A-Za-z_][A-Za-z0-9_]*$' },
    keybindings: {
      copy: 'ctrl+c', paste: 'ctrl+v', modeTemplate: '1', modeRect: '2', modePoint: '3',
      undo: 'ctrl+z', redo: 'ctrl+y', drawBbox: 'r', copyCoords: 'c', deleteMode: 'd',
      deleteSelected: 'Delete', prevImage: 'ArrowLeft', nextImage: 'ArrowRight',
    },
  });

  load('rect', []);
  await flush(); await flush();
  message({ type: 'clipboardText', text: '{"name":"screen.rect_one","bbox":[0.1,0.1,0.2,0.2]}' });
  await flush();
  const rectSave = last('save');
  const rectOne = rectSave.annotations;
  assert(rectOne.length === 1 && rectOne[0].category === 'screen.rect_one', 'rect paste creates a real editor transaction');
  assert(rectSave.imagePath === 'x/a.png' && rectSave.editorVersion === 1,
    'save messages bind the edit to its image and editor version before leaving the webview');

  load('point', []);
  await flush();
  message({ type: 'clipboardText', text: '{"name":"screen.point_one","bbox":[0.5,0.5,0,0]}' });
  await flush();
  const pointOne = last('save').annotations;
  assert(pointOne.length === 1 && pointOne[0].w === 0 && pointOne[0].h === 0, 'point paste creates a real editor transaction');

  key('z', { ctrlKey: true });
  await flush();
  let saveMode = last('saveMode');
  assert(saveMode.mode === 'point' && saveMode.annotations.length === 0, 'shared undo removes the latest point transaction first');
  key('z', { ctrlKey: true });
  await flush();
  saveMode = last('saveMode');
  assert(saveMode.mode === 'rect' && saveMode.annotations.length === 0, 'shared undo then crosses modes to the rect transaction');

  key('y', { ctrlKey: true });
  await flush();
  saveMode = last('saveMode');
  assert(saveMode.mode === 'rect' && saveMode.annotations.length === 1, 'shared redo restores rect in reverse-undo order');
  key('y', { ctrlKey: true });
  await flush();
  saveMode = last('saveMode');
  assert(saveMode.mode === 'point' && saveMode.annotations.length === 1, 'shared redo restores point without applying any transaction twice');

  const shared = document.getElementById('sharedHistoryChk');
  shared.checked = false;
  shared.dispatchEvent(new window.Event('change', { bubbles: true }));

  load('rect', rectOne);
  await flush();
  message({ type: 'clipboardText', text: '{"name":"screen.rect_two","bbox":[0.4,0.4,0.1,0.1]}' });
  await flush();
  const rectTwo = last('save').annotations;
  assert(rectTwo.length === 2, 'second rect transaction created');

  load('point', pointOne);
  await flush();
  message({ type: 'clipboardText', text: '{"name":"screen.point_two","bbox":[0.7,0.7,0,0]}' });
  await flush();
  key('z', { ctrlKey: true });
  await flush();
  saveMode = last('saveMode');
  assert(saveMode.mode === 'point' && saveMode.annotations.length === 1, 'independent undo stays inside Point');

  load('rect', rectTwo);
  await flush();
  key('z', { ctrlKey: true });
  await flush();
  saveMode = last('saveMode');
  assert(saveMode.mode === 'rect' && saveMode.annotations.length === 1, 'independent undo stays inside Rect');

  load('rect', rectOne);
  await flush();
  const beforeSwitchWrites = writes().length;
  document.getElementById('pointModeBtn').click();
  assert(last('switchAnnotationMode').mode === 'point', 'point mode request is posted to host');
  message({ type: 'clipboardText', text: '{"name":"screen.blocked","bbox":[0.2,0.2,0,0]}' });
  await flush();
  assert(writes().length === beforeSwitchWrites, 'paste is blocked while requested mode is loading');

  load('rect', rectOne);
  await flush();
  message({ type: 'clipboardText', text: '{"name":"screen.still_blocked","bbox":[0.2,0.2,0,0]}' });
  await flush();
  assert(writes().length === beforeSwitchWrites, 'stale load is ignored and does not unlock editing');

  load('point', pointOne);
  await flush();
  message({ type: 'clipboardText', text: '{"name":"screen.after_load","bbox":[0.2,0.2,0,0]}' });
  await flush();
  assert(writes().length === beforeSwitchWrites + 1, 'matching mode load unlocks editing exactly once');
  assert(last('save').annotations.some(item => item.category === 'screen.after_load'), 'post-load point paste is saved in Point mode');

  // External changes can live-reload only when no transient editor interaction is active.
  load('rect', rectOne);
  await flush(); await flush();
  const cleanCount = posts('externalEditorState').length;
  message({ type: 'externalSourceChanged', mode: 'rect' });
  await flush();
  assert(posts('externalEditorState').length === cleanCount + 1, 'clean external change reports editor state immediately');
  assert(last('externalEditorState').transient === false, 'clean editor allows immediate external reload');
  assert(last('externalEditorState').imagePath === 'x/a.png', 'external sync state is bound to the image currently owned by the editor');
  assert(last('externalEditorState').annotations?.[0]?.category === 'screen.rect_one',
    'idle external sync reports the exact editor-owned annotation snapshot');

  document.getElementById('drawBtn').click();
  message({ type: 'externalSourceChanged', mode: 'rect' });
  await flush();
  assert(last('externalEditorState').transient === false,
    'selecting the draw tool alone does not indefinitely defer an external sync');
  document.getElementById('drawBtn').click();

  // The first rect starts at widget x=160,y=60 for a 1000x1000 image fitted into 800x600.
  mouse('mousedown', 170, 70);
  message({ type: 'externalSourceChanged', mode: 'rect' });
  await flush();
  assert(last('externalEditorState').transient === true, 'external reload is blocked during a drag');
  mouse('mousemove', 190, 90);
  const beforeReleaseMessages = sent.length;
  mouse('mouseup', 190, 90);
  await flush(); await flush();
  assert(last('externalEditorState').transient === false, 'drag completion re-opens the safe reload point');
  assert(last('externalEditorState').annotations?.[0]?.x !== rectOne[0].x,
    'safe reload report carries the drag result instead of the stale loaded snapshot');
  const releaseMessages = sent.slice(beforeReleaseMessages);
  const saveIndex = releaseMessages.findIndex(item => item?.type === 'save');
  const readyIndex = releaseMessages.findIndex(item => item?.type === 'externalEditorState' && item.transient === false);
  assert(saveIndex >= 0 && readyIndex > saveIndex, 'current drag is saved before host is told it may reload external data');

  // A load sampled before an outstanding save must be rejected until that exact image/version is processed.
  load('rect', [], 'x/guard.png');
  await flush(); await flush();
  message({ type: 'clipboardText', text: '{"name":"screen.guard_one","bbox":[0.1,0.1,0.2,0.2]}' });
  await flush();
  const guardSave = last('save');
  assert(guardSave.imagePath === 'x/guard.png' && guardSave.editorVersion === 1,
    'guarded save starts versioning independently for the new image');
  load('rect', [], 'x/guard.png', { loadRequestId: 9001, expectedEditorVersion: 0 });
  await flush();
  assert(last('loadRejected')?.loadRequestId === 9001 && last('loadRejected')?.pendingSaves === 1,
    'stale host load is rejected while the image has a pending save');

  const retryBeforeFailedAck = posts('retryLoad').length;
  message({ type: 'annotationSaveProcessed', imagePath: 'x/guard.png', mode: 'rect', editorVersion: 1, saved: false });
  await flush();
  assert(posts('retryLoad').length === retryBeforeFailedAck,
    'failed save acknowledgement preserves the editor state instead of retrying a destructive load');

  message({ type: 'clipboardText', text: '{"name":"screen.guard_two","bbox":[0.4,0.4,0.1,0.1]}' });
  await flush();
  const guardSaveTwo = last('save');
  assert(guardSaveTwo.imagePath === 'x/guard.png' && guardSaveTwo.editorVersion === 2,
    'later save advances the same image version');
  message({ type: 'annotationSaveProcessed', imagePath: 'x/guard.png', mode: 'rect', editorVersion: 2, saved: true });
  await flush();
  assert(posts('retryLoad').length === retryBeforeFailedAck + 1,
    'successful save acknowledgement retries the previously rejected load');
  assert(last('retryLoad').imagePath === 'x/guard.png' && last('retryLoad').mode === 'rect',
    'retry remains bound to the image and mode that rejected the load');

  const controllerSource = fs.readFileSync(path.join(root, 'src', 'annotationPanel.ts'), 'utf8');
  const reloadStart = controllerSource.indexOf('  reloadIfShowing(imagePaths: readonly string[]): void {');
  const attachStart = controllerSource.indexOf('\n  attachHtml(): void {', reloadStart);
  assert(reloadStart >= 0 && attachStart > reloadStart, 'reloadIfShowing remains covered by the sync regression test');
  const reloadBlock = controllerSource.slice(reloadStart, attachStart);
  assert(reloadBlock.includes('this.pendingExternal.add(this.mode);'),
    'cross-panel reload marks the active mode as externally changed');
  assert(reloadBlock.includes("this.webview.postMessage({ type: 'externalSourceChanged', mode: this.mode });"),
    'cross-panel reload enters the editor-state coordination flow');
  assert(!reloadBlock.includes('this.loadImage('),
    'cross-panel reload must not bypass pending-save coordination with a direct load');
  assert(controllerSource.includes('msg.imagePath === this._currentImage'),
    'host accepts external editor state only for the image it currently owns');
  assert(controllerSource.includes("type: 'annotationSaveProcessed'"),
    'host acknowledges every image-bound save so pending-save load guards can drain');
  assert(controllerSource.includes("case 'loadAccepted'") && controllerSource.includes("case 'loadRejected'")
    && controllerSource.includes("case 'retryLoad'"),
  'host completes the webview load version handshake instead of leaving it one-sided');
  assert(controllerSource.includes('loadRequestId: requestId') && controllerSource.includes('expectedEditorVersion'),
    'host versions every load request against the editor state it has already observed');

  // Resource jumps select matching shapes after decoding and reveal hidden targets.
  const target = { id: 42, category: 'screen.focus', x: 850, y: 550, w: 80, h: 400 };
  load('rect', [target], 'x/focus.png', { focusName: target.category });
  await flush(); await flush();
  assert(document.querySelector('.annotation-row.is-selected'), 'new-image jump selects the resource after image decoding');
  document.getElementById('hideAllBtn').click();
  for (let i = 0; i < 12; i++) canvas.dispatchEvent(new window.WheelEvent('wheel', { deltaY: -1, clientX: 0, clientY: 0, bubbles: true, cancelable: true }));
  const writesBeforeFocus = writes().length;
  drawn.length = 0;
  load('rect', [target], 'x/focus.png', { focusName: target.category });
  await flush();
  assert(document.querySelector('.annotation-row.is-selected input[type="checkbox"]').checked, 'same-image jump unhides the selected resource');
  assert(drawn.some(([x,y,w,h]) => w > 30 && h > 30 && x >= 0 && y >= 0 && x + w <= 800 && y + h <= 600),
    'zoomed viewport pans until the current box is visible');
  assert(writes().length === writesBeforeFocus, 'selection and panning never save annotations');
  const pointTarget = { ...target, category: 'screen.focus_point', w: 0, h: 0 };
  load('point', [pointTarget], 'x/focus.png', { focusName: pointTarget.category });
  await flush();
  assert(document.getElementById('pointModeBtn').classList.contains('active'), 'point jump switches editor mode');
  assert(document.querySelector('.annotation-row.is-selected').textContent.includes(pointTarget.category), 'point jump selects the point by name');

  const sameName = [
    { id: 11, category: 'button', x: 1, y: 2, w: 3, h: 4 },
    { id: 73, category: 'button', x: 20.5, y: 30.5, w: 39.5, h: 49.5 },
  ];
  const beforeExactFocus = writes().length;
  load('template', sameName, 'x/focus.png', { focusName: 'button', focusAnnotationId: 73 });
  await flush();
  const rows = [...document.querySelectorAll('.annotation-row')];
  assert(!rows[0].classList.contains('is-selected') && rows[1].classList.contains('is-selected'),
    'Split jump selects the exact second same-name fractional annotation by ID');
  load('template', [...sameName, { ...sameName[1], x: 120.5 }], 'x/focus.png', { focusName: 'button', focusAnnotationId: 73 });
  await flush();
  assert(!document.querySelector('.annotation-row.is-selected'), 'duplicate exact IDs never select an arbitrary same-name box');
  load('template', [sameName[0]], 'x/focus.png', { focusName: 'button', focusAnnotationId: 73 });
  await flush();
  assert(!document.querySelector('.annotation-row.is-selected'), 'a removed exact ID never falls back to the first same-name box');
  load('template', sameName, 'x/focus.png', { focusName: 'button' });
  await flush();
  assert(document.querySelectorAll('.annotation-row')[0].classList.contains('is-selected'),
    'existing callers without an exact ID retain name-only focus');
  assert(writes().length === beforeExactFocus, 'exact selection and missing targets never rewrite source annotations');

  console.log('annotation history runtime tests passed');
})().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
