'use strict';
/** Exercise the real AST subprocess, index, gallery host, cropper and webview with a fake VS Code transport. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { JSDOM } = require('jsdom');
const repo = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-preview-'));
const thumbDir = path.join(temp, 'thumbs');
const commands = [];
const uri = fsPath => ({ fsPath, toString: () => fsPath });
const vscode = {
  Uri: { file: uri, joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)) },
  CompletionItem: class {}, EventEmitter: class {},
  env: { language: 'zh-cn' }, l10n: { t: value => value },
  window: { onDidChangeActiveTextEditor() {}, showWarningMessage() {} },
  commands: { executeCommand: (...args) => commands.push(args) },
  workspace: { getConfiguration: () => ({
    get: key => key === 'okScriptPython' ? 'python' : undefined, inspect: () => undefined,
  }) },
};
const originalLoad = Module._load;
Module._load = function (name, ...args) {
  return name === 'vscode' ? vscode : originalLoad.call(this, name, ...args);
};
const { refreshCocoFeaturePath } = require('../out/cocoFeaturePath');
const { FeatureData } = require('../out/featureData');
const { TemplateGalleryViewProvider } = require('../out/templatePanel');
const { initCropWorkerPool, disposeCropWorkerPool } = require('../out/pngCrop');

async function gallery(project, verify) {
  vscode.workspace.workspaceFolders = [{ uri: uri(project) }];
  await refreshCocoFeaturePath(project, true);
  const features = new FeatureData(project);
  let receive, dispose, win, resources, done;
  const finished = new Promise(resolve => { done = resolve; });
  const webview = {
    cspSource: 'vscode-resource:', asWebviewUri: value => value,
    onDidReceiveMessage(fn) { receive = fn; return { dispose() {} }; },
    async postMessage(data) {
      win.dispatchEvent(new win.MessageEvent('message', { data }));
      if (data.type === 'resources') resources = data;
      if (data.type === 'thumbDone') done();
      return true;
    },
  };
  const provider = new TemplateGalleryViewProvider(uri(repo), features, thumbDir);
  provider.resolveWebviewView({ visible: true, webview, onDidChangeVisibility() {}, onDidDispose(fn) { dispose = fn; } });
  win = new JSDOM(webview.html, { runScripts: 'outside-only' }).window;
  win.acquireVsCodeApi = () => ({ postMessage: receive });
  const timer = setTimeout(() => { throw new Error('gallery did not finish: ' + project); }, 30000);
  try {
    for (const script of ['shared/thumbnailActions.js', 'templatePanel/app.js']) {
      win.eval(fs.readFileSync(path.join(repo, 'media', script), 'utf8'));
    }
    await finished;
    const doc = win.document;
    assert.strictEqual(doc.querySelectorAll('.card').length, resources.resources.length);
    await verify(doc, resources, receive);
  } finally { clearTimeout(timer); dispose(); win.close(); }
}

(async () => {
  initCropWorkerPool(repo);
  const project = path.join(temp, 'project');
  const write = (file, contents) => {
    fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    fs.writeFileSync(path.join(project, file), contents);
  };
  const text = doc => doc.querySelector('#diagnostics').textContent;
  await gallery(project, doc => {
    assert(text(doc).includes(project) && text(doc).includes('请检查项目目录'));
    doc.querySelector('#settings').click();
    assert.deepStrictEqual(commands.pop(), ['workbench.action.openSettings', 'okScriptToolkit.okScriptProjectPath']);
  });
  write('config.py', "config = {'template_matching': {'template_folder': 'crops', 'coco_feature_json': 'packed/new.json'}}");
  write('main.py', "if __name__ == '__main__':\n    from config import config\n    from ok import OK\n    config = config\n    ok = OK(config)");
  await gallery(project, doc => {
    const details = text(doc);
    assert(details.includes('指定的 Split 目录不存在'));
    assert(details.includes('备用路径') && details.includes(path.join('packed', 'new.json')) && details.includes('crops'));
    doc.querySelector('#assets').click();
    assert.deepStrictEqual(commands.pop(), ['okScriptToolkit.openTemplateAssets']);
  });
  fs.mkdirSync(path.join(project, 'crops'));
  write('packed/new.json', '{"images":[],"annotations":[],"categories":[]}');
  await gallery(project, doc => {
    assert(text(doc).includes('没有可用模板'));
    assert(!text(doc).includes('备用路径'));
  });
  write('packed/new.json', '{bad');
  await gallery(project, doc => assert(text(doc).includes('读取失败')));
  write('config.py', 'config = {}');
  await gallery(project, doc => assert(text(doc).includes('未找到模板文件或目录')));
  write('main.py', 'from config import config\nmutate(config)');
  write('ok_tasks/assets/coco_annotations.json', JSON.stringify({
    images: [{ id: 1, file_name: 'button.png' }], categories: [{ id: 1, name: 'button' }],
    annotations: [{ category_id: 1, image_id: 1, bbox: [0, 0, 12, 12] }],
  }));
  write('ok_tasks/assets/button.png', fs.readFileSync(path.join(repo, 'icon.png')));
  await gallery(project, (doc, msg, receive) => {
    assert(text(doc).includes('配置探测失败'));
    assert.strictEqual(doc.querySelectorAll('.card img').length, 1);
    assert.strictEqual(doc.querySelector('#diagnostics').open, false);
    receive({ type: 'references', generation: msg.generation - 1, mode: 'template', name: 'stale' });
    assert.strictEqual(commands.length, 0);
    doc.querySelector('button[aria-label="查找引用"]').click();
    assert.deepStrictEqual(commands.pop(), ['okScriptToolkit.findTemplateReferences', 'button']);
  });
  console.log('Resource preview: project, checked paths, missing/empty/invalid, partial fallback and actions passed');
})().finally(() => {
  Module._load = originalLoad;
  disposeCropWorkerPool();
  fs.rmSync(temp, { recursive: true, force: true });
}).catch(error => { console.error(error); process.exitCode = 1; });
