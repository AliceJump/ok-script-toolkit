import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { spawn } from 'child_process';
import * as vscode from 'vscode';
import type { CocoData } from './cocoAnnotationData';
import type { TemplateExportFormat } from './splitTemplateFormat';
import { parseSplitTemplateFilename } from './splitTemplateFormat';
import { ideSetting } from './projectConfig';
import { tr } from './localization';

export interface FrameworkTemplateExportRequest {
  format: TemplateExportFormat;
  sourceDirectory: string;
  outputDirectory: string;
  data: CocoData;
  previousCoco?: string | null;
  sourceHashes?: Record<string, string>;
}

export interface FrameworkTemplateExportContext {
  projectRoot: string;
  pythonPath?: string;
  isCancelled?: () => boolean;
  timeoutMs?: number;
}

/** Only staging generation is injectable; publication and rollback remain in the host. */
export type FrameworkTemplateRenderer = (
  request: FrameworkTemplateExportRequest, context: FrameworkTemplateExportContext,
) => Promise<void>;

export class FrameworkTemplateExportCancelledError extends Error {}

/** Keep a bounded diagnostic tail without retaining a partial UTF-8 character. */
function diagnosticTail(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  const limit = 1024 * 1024;
  if (bytes.length <= limit) return text;
  let start = bytes.length - limit;
  while ((bytes[start] & 0xc0) === 0x80) start++;
  return bytes.toString('utf8', start);
}

function validOutput(request: FrameworkTemplateExportRequest, files: unknown): boolean {
  if (!Array.isArray(files) || files.some(file => typeof file !== 'string') || new Set(files).size !== files.length) return false;
  const root = fs.lstatSync(request.outputDirectory);
  if (!root.isDirectory() || root.isSymbolicLink()) return false;
  const actual: string[] = [];
  for (const entry of fs.readdirSync(request.outputDirectory, { withFileTypes: true })) {
    const file = path.join(request.outputDirectory, entry.name);
    if (request.format === 'packed' && entry.name === 'images' && entry.isDirectory() && !entry.isSymbolicLink()) {
      for (const image of fs.readdirSync(file, { withFileTypes: true })) {
        if (!image.isFile() || image.isSymbolicLink() || !/^[0-9]+\.png$/.test(image.name)) return false;
        actual.push(`images/${image.name}`);
      }
    } else {
      if (!entry.isFile() || entry.isSymbolicLink()) return false;
      if (request.format === 'split' ? !parseSplitTemplateFilename(entry.name) : entry.name !== 'coco_annotations.json') return false;
      actual.push(entry.name);
    }
  }
  if (request.format === 'packed' && !actual.includes('coco_annotations.json')) return false;
  actual.sort();
  const reported = [...files].sort();
  return actual.length === reported.length && actual.every((file, index) => file === reported[index]);
}

/** Resolve against the frozen source project, never the currently selected project. */
export function frameworkTemplatePython(projectRoot: string): string {
  const configured = ideSetting<string>('okScriptPython', vscode.Uri.file(projectRoot));
  if (configured) return configured;
  for (const segments of [['.venv', 'Scripts', 'python.exe'], ['.venv', 'bin', 'python']]) {
    const candidate = path.join(projectRoot, ...segments);
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'python';
}

/** Run the project's native exporter in a private staging directory, with no codec fallback. */
export const renderFrameworkTemplates: FrameworkTemplateRenderer = async (request, context) => {
  if (context.isCancelled?.()) throw new FrameworkTemplateExportCancelledError();
  const interpreter = context.pythonPath ?? frameworkTemplatePython(context.projectRoot);
  const script = path.join(__dirname, '..', 'python', 'export_templates.py');
  const requestFile = path.join(path.dirname(request.outputDirectory), `.ok-template-request-${randomUUID()}.json`);
  fs.writeFileSync(requestFile, JSON.stringify(request), { encoding: 'utf8', flag: 'wx' });
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(interpreter, [script, '--request', requestFile], {
        cwd: context.projectRoot,
        windowsHide: true,
        shell: false,
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let failure: Error | undefined;
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      // stdout is the complete manifest protocol; large Split exports can exceed 1 MiB.
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr = diagnosticTail(stderr + chunk); });
      const stop = (error: Error) => {
        if (failure) return;
        failure = error;
        // Wait for close before rejecting, so cleanup never races a still-writing exporter.
        child.kill('SIGKILL');
      };
      const timer = setTimeout(() => stop(new Error(tr('Framework template export timed out. Existing output was kept.'))), context.timeoutMs ?? 300_000);
      const cancellation = setInterval(() => {
        if (context.isCancelled?.()) stop(new FrameworkTemplateExportCancelledError());
      }, 100);
      child.on('error', error => { failure ??= error; });
      child.on('close', code => {
        clearTimeout(timer);
        clearInterval(cancellation);
        if (failure) { reject(failure); return; }
        let result: { success?: boolean; format?: string; files?: unknown; error?: string } | undefined;
        try { result = JSON.parse(stdout.trim()); } catch { /* The helper reserves stdout for exactly one JSON reply. */ }
        try {
          if (code === 0 && result?.success === true && result.format === request.format && validOutput(request, result.files)) { resolve(); return; }
        } catch { /* Missing or unreadable staging output is a failed export. */ }
        reject(new Error(tr('Framework template export failed: {error}', {
          error: result?.error || stderr.trim() || stdout.trim() || `exit ${code}`,
        })));
      });
    });
    if (context.isCancelled?.()) throw new FrameworkTemplateExportCancelledError();
  } finally {
    fs.rmSync(requestFile, { force: true });
  }
};
