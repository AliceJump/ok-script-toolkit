'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-framework-export-'));
const oldLoad = Module._load;
const oldSpawn = childProcess.spawn;
let configuredPython;
let observedScope;
Module._load = function (request, parent, main) {
  if (request === 'vscode') return {
    Uri: { file: fsPath => ({ fsPath }) },
    workspace: { getConfiguration: (_section, scope) => {
      observedScope = scope;
      return { inspect: key => key === 'okScriptPython' ? { workspaceFolderValue: configuredPython } : undefined };
    } },
    env: { language: 'en' },
    l10n: { t: (message, values = {}) => message.replace(/\{(\w+)\}/g, (_, key) => String(values[key] ?? key)) },
  };
  return oldLoad.call(this, request, parent, main);
};
let renderFrameworkTemplates, FrameworkTemplateExportCancelledError, frameworkTemplatePython;
try { ({ renderFrameworkTemplates, FrameworkTemplateExportCancelledError, frameworkTemplatePython } = require('../out/frameworkTemplateExport')); }
finally { Module._load = oldLoad; }

const request = { format: 'split', sourceDirectory: path.join(root, 'source'), outputDirectory: path.join(root, 'stage', 'new'),
  data: { images: [], annotations: [], categories: [] }, sourceHashes: {} };
fs.mkdirSync(path.dirname(request.outputDirectory), { recursive: true });

function stubProcess(behavior) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kill = signal => {
    assert.equal(signal, 'SIGKILL');
    child.killed = true;
    setImmediate(() => child.emit('close', null));
    return true;
  };
  setImmediate(() => behavior(child));
  return child;
}

function supportsFileSymlinks() {
  const target = path.join(root, 'symlink-probe-target');
  const link = path.join(root, 'symlink-probe-link');
  fs.writeFileSync(target, 'fixture');
  try {
    fs.symlinkSync(target, link);
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(error.code)) {
      console.log('[SKIP] symlink output validation: file symlinks are unavailable');
      return false;
    }
    throw error;
  } finally {
    fs.rmSync(link, { force: true });
    fs.rmSync(target, { force: true });
  }
}

async function main() {
  configuredPython = '/configured/project-python';
  assert.equal(frameworkTemplatePython(root), configuredPython);
  assert.equal(observedScope.fsPath, root, 'interpreter preference is scoped to the bound project');
  configuredPython = undefined;
  fs.mkdirSync(path.join(root, '.venv', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, '.venv', 'bin', 'python'), 'fixture');
  assert.equal(frameworkTemplatePython(root), path.join(root, '.venv', 'bin', 'python'));

  let requestFile;
  childProcess.spawn = (executable, argv, options) => {
    assert.equal(executable, '/explicit/python with spaces');
    assert.deepEqual(argv.slice(0, 2), [path.join(__dirname, '..', 'python', 'export_templates.py'), '--request']);
    requestFile = argv[2];
    assert.deepEqual(JSON.parse(fs.readFileSync(requestFile, 'utf8')), request);
    assert.equal(options.cwd, root);
    assert.equal(options.windowsHide, true);
    assert.equal(options.shell, false);
    assert.equal(options.env.PYTHONUTF8, '1');
    assert.equal(options.env.PYTHONIOENCODING, 'utf-8');
    return stubProcess(child => {
      fs.mkdirSync(request.outputDirectory);
      child.stderr.write('framework diagnostic\n');
      child.stdout.write(JSON.stringify({ success: true, format: 'split', files: [] }) + '\n');
      child.emit('close', 0);
    });
  };
  await renderFrameworkTemplates(request, { projectRoot: root, pythonPath: '/explicit/python with spaces' });
  assert(!fs.existsSync(requestFile), 'successful protocol request is cleaned');

  // Many long labels produce a valid manifest larger than the diagnostics limit.
  const files = Array.from({ length: 12000 }, (_, index) => `${'label'.repeat(16)}_${index}_10x10_1_1.png`);
  const protocol = JSON.stringify({ success: true, format: 'split', files });
  assert(Buffer.byteLength(protocol) > 1024 * 1024);
  for (const file of files) fs.writeFileSync(path.join(request.outputDirectory, file), 'fixture');
  childProcess.spawn = (_executable, argv) => {
    requestFile = argv[2];
    return stubProcess(child => {
      for (let offset = 0; offset < protocol.length; offset += 65536) child.stdout.write(protocol.slice(offset, offset + 65536));
      child.emit('close', 0);
    });
  };
  await renderFrameworkTemplates(request, { projectRoot: root, pythonPath: '/fixture/python' });
  assert(!fs.existsSync(requestFile), 'large successful protocol request is cleaned');
  for (const file of files) fs.unlinkSync(path.join(request.outputDirectory, file));

  const diagnostics = Buffer.from('界🙂x'.repeat(400000) + '!!', 'utf8');
  childProcess.spawn = (_executable, argv) => {
    requestFile = argv[2];
    return stubProcess(child => {
      // Deliberately split multibyte characters between stream chunks.
      for (let offset = 0; offset < diagnostics.length; offset += 65537) child.stderr.write(diagnostics.subarray(offset, offset + 65537));
      child.stdout.write(JSON.stringify({ success: false }));
      child.emit('close', 1);
    });
  };
  await assert.rejects(renderFrameworkTemplates(request, { projectRoot: root, pythonPath: '/fixture/python' }), error => {
    const prefix = 'Framework template export failed: ';
    assert(error.message.startsWith(prefix));
    const tail = error.message.slice(prefix.length);
    assert.equal(Buffer.byteLength(tail, 'utf8'), 1024 * 1024 - 1, 'the byte boundary drops only the incomplete leading character');
    assert(tail.startsWith('🙂x') && tail.endsWith('!!'));
    assert(!tail.includes('\ufffd'), 'UTF-8 stream and tail boundaries preserve complete characters');
    assert.equal(Buffer.from(tail, 'utf8').toString('utf8'), tail, 'no unpaired UTF-16 surrogate survives');
    return true;
  });
  assert(!fs.existsSync(requestFile), 'large diagnostic request is cleaned');

  const symlinksAvailable = supportsFileSymlinks();
  for (const scenario of ['native-error', 'bad-protocol', 'spawn-error', 'wrong-format', 'wrong-files', 'extra-file', 'symlink-output']) {
    if (scenario === 'symlink-output' && !symlinksAvailable) continue;
    childProcess.spawn = (_executable, argv) => {
      requestFile = argv[2];
      return stubProcess(child => {
        if (scenario === 'native-error') {
          child.stderr.write('framework diagnostic\n');
          child.stdout.write(JSON.stringify({ success: false, error: 'native 模板 failure' }));
          child.emit('close', 1);
        } else if (scenario === 'bad-protocol') {
          child.stdout.write('not a protocol reply');
          child.emit('close', 0);
        } else if (scenario === 'spawn-error') {
          child.emit('error', new Error('fixture ENOENT'));
          child.emit('close', -2);
        } else {
          if (scenario === 'extra-file') fs.writeFileSync(path.join(request.outputDirectory, 'extra.txt'), 'external');
          if (scenario === 'symlink-output') fs.symlinkSync(requestFile, path.join(request.outputDirectory, 'name_10x10_1_1.png'));
          child.stdout.write(JSON.stringify({ success: true, format: scenario === 'wrong-format' ? 'packed' : 'split', files: scenario === 'wrong-files' ? ['unknown.png'] : [] }));
          child.emit('close', 0);
        }
      });
    };
    await assert.rejects(renderFrameworkTemplates(request, { projectRoot: root, pythonPath: '/fixture/python' }),
      scenario === 'native-error' ? /native 模板 failure/ : scenario === 'spawn-error' ? /fixture ENOENT/ : scenario === 'bad-protocol' ? /not a protocol reply/ : /Framework template export failed/);
    assert(!fs.existsSync(requestFile), `${scenario}: request is cleaned after process close`);
    for (const file of fs.readdirSync(request.outputDirectory)) fs.unlinkSync(path.join(request.outputDirectory, file));
  }

  let process;
  childProcess.spawn = (_executable, argv) => {
    requestFile = argv[2];
    process = stubProcess(() => {});
    return process;
  };
  await assert.rejects(renderFrameworkTemplates(request, { projectRoot: root, pythonPath: '/fixture/python', timeoutMs: 20 }), /timed out/);
  assert(process.killed, 'timeout stops the native process');
  assert(!fs.existsSync(requestFile));

  let cancelled = false;
  const pending = renderFrameworkTemplates(request, { projectRoot: root, pythonPath: '/fixture/python', isCancelled: () => cancelled });
  cancelled = true;
  await assert.rejects(pending, FrameworkTemplateExportCancelledError);
  assert(process.killed, 'runtime cancellation stops the native process');
  assert(!fs.existsSync(requestFile));

  childProcess.spawn = () => { throw new Error('must not spawn'); };
  await assert.rejects(renderFrameworkTemplates(request, { projectRoot: root, isCancelled: () => true }), FrameworkTemplateExportCancelledError);
  assert.deepEqual(fs.readdirSync(path.dirname(request.outputDirectory)), ['new']);
  console.log('ok framework export bridge: bound interpreter/cwd, argv, protocol, failure, timeout and cancellation');
}

main().finally(() => {
  childProcess.spawn = oldSpawn;
  fs.rmSync(root, { recursive: true, force: true });
}).catch(error => { console.error(error); process.exitCode = 1; });
