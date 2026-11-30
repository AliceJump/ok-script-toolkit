'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const repo = path.resolve(__dirname, '..');
const disposable = { dispose() {} };
const messages = [];
let receive;
let releaseThumbnail;
let blockThumbnail = true;
const thumbnail = new Promise(resolve => { releaseThumbnail = resolve; });
const assets = { root: '/alpha', templatesDir: '/alpha/templates', load() {}, listImages: () => [] };
const features = { root: '/alpha' };
const metadata = { name: 'button', kind: 'template', imagePath: '/runtime/button.png', bbox: [0, 0, 10, 10] };
const dependencies = {
  vscode: { Uri: { file: file => ({ fsPath: file }), joinPath: (uri, ...parts) => ({ fsPath: path.join(uri.fsPath, ...parts) }) } },
  '../templatePanel': {
    onResourcePreviewChanged: () => disposable, templateMetas: () => [metadata], rectMetas: () => [], pointMetas: () => [],
  },
  '../cocoAnnotationData': { onAnnotationDataChanged: () => disposable },
  '../pngCrop': { THUMB_HEIGHT: 80, cropTemplateThumbFileAsync: async () => {
    if (blockThumbnail) { blockThumbnail = false; await thumbnail; }
    return undefined;
  } },
  '../localization': { tr: value => value },
  './publishDiff': require('../out/run/publishDiff'),
};
const exported = {};
const filename = path.join(repo, 'out/run/resourcesView.js');
vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
  exports: exported, setImmediate,
  require: name => dependencies[name] ?? (name.startsWith('.') ? {} : require(name)),
}, { filename });
const provider = new exported.ResourcesViewProvider({ fsPath: repo }, assets, features,
  { directory: '/inbox', onChange: () => disposable, list: () => [] }, '/thumbs');
provider.buildHtml = () => '';
const view = {
  visible: true, onDidChangeVisibility: () => disposable, onDidDispose: () => disposable,
  webview: {
    asWebviewUri: uri => ({ toString: () => uri.fsPath }),
    onDidReceiveMessage: callback => { receive = callback; return disposable; },
    postMessage: async message => { messages.push(message); return true; },
  },
};
(async () => {
  provider.reveal('button');
  provider.resolveWebviewView(view);
  await Promise.resolve();
  assert.strictEqual(messages.length, 0, 'first-open navigation waits for the actual webview ready message');
  const ready = receive({ type: 'ready' });
  await new Promise(resolve => setImmediate(resolve));
  const library = messages.find(message => message.type === 'library');
  assert.strictEqual(library.mode, 'published');
  assert.strictEqual(library.reveal, 'button', 'selection accompanies the correct library before thumbnail rendering completes');
  assert.strictEqual(messages.filter(message => message.type === 'thumbs').length, 0);
  releaseThumbnail();
  await ready;
  messages.length = 0;
  await provider.refresh();
  assert.strictEqual(messages.find(message => message.type === 'library').reveal, undefined, 'completed navigation is not replayed on every refresh');

  view.visible = false;
  provider.reveal('old-project-name');
  assets.root = features.root = '/beta';
  assets.templatesDir = '/beta/templates';
  await provider.refresh();
  view.visible = true;
  messages.length = 0;
  await provider.refresh();
  assert.strictEqual(messages.find(message => message.type === 'library').reveal, undefined, 'pending navigation cannot cross projects');
  provider.dispose();
  console.log('ok  resource reveal host: first-open ready, immediate identity, refresh and project boundary');
})().catch(error => { releaseThumbnail(); console.error(error); process.exitCode = 1; });
