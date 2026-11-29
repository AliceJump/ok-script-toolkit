import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { tr } from './localization';
import { readTemplateFileRevision, requireTemplateFileMetadata, requireTemplateFileRevision, sameTemplateFileRevision, TemplateFileRevision } from './templateFileRevision';

export function resolveTemplatePhysicalPath(file: string): string {
  let ancestor = path.resolve(file);
  const suffix: string[] = [];
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    suffix.unshift(path.basename(ancestor));
    ancestor = parent;
  }
  return path.join(fs.realpathSync(ancestor), ...suffix);
}

export interface TemplateFileMove {
  destination: string;
  staged?: string;
  backup: string;
  expected: TemplateFileRevision;
  changed: () => Error;
  hadOriginal?: boolean;
  installed?: TemplateFileRevision;
  preflighted?: boolean;
  prepared?: { file: string; revision: TemplateFileRevision };
}

export class PublishedTemplateBackupsChangedError extends Error {
  constructor(readonly paths: string[], readonly details: string[]) {
    super(tr('Templates were published, but a backup changed or could not be verified. Backups were kept at {paths}: {error}', {
      paths: paths.join(', '), error: details.join('; '),
    }));
  }
}

export function verifyTemplateBackups(backups: Array<{ file: string; expected: TemplateFileRevision }>, paths: string[]): void {
  const changed: string[] = [];
  for (const backup of backups) {
    try {
      if (!sameTemplateFileRevision(readTemplateFileRevision(backup.file), backup.expected)) changed.push(backup.file);
    } catch (error) { changed.push(`${backup.file}: ${String(error)}`); }
  }
  if (changed.length) throw new PublishedTemplateBackupsChangedError(paths, changed);
}

/** A normal child directory inherits destination permissions and is ignored by the native loader. */
export function prepareTemplateFileWorkspace(directory: string): string {
  fs.mkdirSync(directory, { recursive: true });
  const workspace = path.join(directory, `.ok-toolkit-publish-${randomUUID()}`);
  fs.mkdirSync(workspace);
  const probe = path.join(workspace, 'link-source');
  const linked = path.join(workspace, 'link-target');
  try {
    fs.writeFileSync(probe, '', { flag: 'wx' });
    fs.linkSync(probe, linked);
    fs.unlinkSync(linked);
    fs.unlinkSync(probe);
    return workspace;
  } catch (error) {
    try { fs.rmSync(workspace, { recursive: true, force: true }); } catch { /* Preserve the primary error. */ }
    throw new Error(tr('Cannot safely publish templates to {path}: hard-link creation failed. Existing files were kept.', { path: directory }), { cause: error });
  }
}

/** An owned probe cannot establish that another owner's existing file can be restored by link. */
export function probeTemplateFileRestoration(file: string, workspace: string): void {
  const probe = path.join(workspace, `restore-probe-${randomUUID()}`);
  let linked = false;
  try {
    fs.linkSync(file, probe);
    linked = true;
  } catch (error) {
    throw new Error(tr('Cannot safely publish templates to {path}: hard-link creation failed. Existing files were kept.', { path: file }), { cause: error });
  } finally { if (linked) fs.unlinkSync(probe); }
}

function installExclusive(source: string, target: string, changed: () => Error): void {
  try { fs.linkSync(source, target); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw changed(); else throw error; }
}

/** Finish hashing and copying before the UI's last configuration check. */
export function prepareTemplateFileMove(move: TemplateFileMove, workspace: string): void {
  requireTemplateFileRevision(move.destination, move.expected, move.changed);
  fs.mkdirSync(path.dirname(move.backup), { recursive: true });
  if (!move.staged) { move.preflighted = true; return; }
  const temporary = path.join(workspace, `.ok-template-${randomUUID()}.tmp`);
  let created = false;
  try {
    const descriptor = fs.openSync(temporary, 'wx');
    created = true;
    try { fs.writeFileSync(descriptor, fs.readFileSync(move.staged)); }
    finally { fs.closeSync(descriptor); }
    move.prepared = { file: temporary, revision: readTemplateFileRevision(temporary) };
    move.preflighted = true;
  } catch (error) { if (created) fs.unlinkSync(temporary); throw error; }
}

export function discardPreparedTemplateFile(move: TemplateFileMove): void {
  if (move.prepared) {
    try { fs.unlinkSync(move.prepared.file); } catch { /* Cleanup must not hide the transaction result. */ }
    move.prepared = undefined;
  }
}

export function commitTemplateFile(move: TemplateFileMove, workspace: string): void {
  if (!move.preflighted) prepareTemplateFileMove(move, workspace);
  try {
    requireTemplateFileMetadata(move.destination, move.expected, move.changed);
    if (move.expected.exists) {
      try { fs.renameSync(move.destination, move.backup); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') requireTemplateFileMetadata(move.destination, move.expected, move.changed);
        throw error;
      }
      move.hadOriginal = true;
      // A different version may have arrived before rename captured it; hash the captured file.
      requireTemplateFileRevision(move.backup, move.expected, move.changed);
    }
    if (move.prepared) {
      installExclusive(move.prepared.file, move.destination, move.changed);
      move.installed = move.prepared.revision;
    }
  } finally { discardPreparedTemplateFile(move); }
}

function capturedEntryKept(move: TemplateFileMove, quarantine: string, error: unknown): Error {
  return new Error(tr('Could not safely restore {file}. The captured entry was kept at {path}: {error}', {
    file: move.destination, path: quarantine, error: String(error),
  }), { cause: error });
}

function restoreCapturedEntry(move: TemplateFileMove, quarantine: string, error: unknown): void {
  try {
    // Portable no-replace hard links restore ordinary files. A captured directory cannot be
    // returned atomically with Node's rename API, so retain it at its exact recovery location.
    if (!fs.lstatSync(quarantine).isFile()) throw error;
    installExclusive(quarantine, move.destination, move.changed);
    fs.unlinkSync(quarantine);
  } catch (restoreError) { throw capturedEntryKept(move, quarantine, restoreError); }
}

/** Check a privately captured entry, never check a public name and then unlink whatever it became. */
export function rollbackTemplateFile(move: TemplateFileMove, workspace: string): void {
  if (move.installed) {
    const publicEntry = fs.lstatSync(move.destination, { throwIfNoEntry: false });
    if (publicEntry && !publicEntry.isFile()) throw move.changed();
    const quarantine = path.join(workspace, `rollback-${randomUUID()}`);
    let captured = false;
    try { fs.renameSync(move.destination, quarantine); captured = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (captured) {
      let current: TemplateFileRevision;
      try { current = readTemplateFileRevision(quarantine); }
      catch (error) { restoreCapturedEntry(move, quarantine, error); throw error; }
      if (!sameTemplateFileRevision(current, move.installed)) {
        // Restore this external version only while its original pathname is still free.
        const error = move.changed();
        restoreCapturedEntry(move, quarantine, error);
        throw error;
      }
      fs.unlinkSync(quarantine);
    }
  }
  if (move.hadOriginal) {
    installExclusive(move.backup, move.destination, move.changed);
    fs.unlinkSync(move.backup);
  }
}
