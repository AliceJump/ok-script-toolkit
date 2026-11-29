import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { tr } from './localization';
import { readTemplateFileRevision, requireTemplateFileRevision, sameTemplateFileRevision, TemplateFileRevision } from './templateFileRevision';

export interface TemplateFileMove {
  destination: string;
  staged?: string;
  backup: string;
  expected: TemplateFileRevision;
  changed: () => Error;
  hadOriginal?: boolean;
  installed?: TemplateFileRevision;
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

export function commitTemplateFile(move: TemplateFileMove, workspace: string): void {
  const current = requireTemplateFileRevision(move.destination, move.expected, move.changed);
  if (current.exists) {
    fs.mkdirSync(path.dirname(move.backup), { recursive: true });
    fs.renameSync(move.destination, move.backup);
    move.hadOriginal = true;
    // A different version may have arrived after the last check, before rename captured it.
    requireTemplateFileRevision(move.backup, move.expected, move.changed);
  }
  if (!move.staged) return;
  const temporary = path.join(workspace, `.ok-template-${randomUUID()}.tmp`);
  let created = false;
  try {
    const descriptor = fs.openSync(temporary, 'wx');
    created = true;
    try { fs.writeFileSync(descriptor, fs.readFileSync(move.staged)); }
    finally { fs.closeSync(descriptor); }
    const installed = readTemplateFileRevision(temporary);
    installExclusive(temporary, move.destination, move.changed);
    move.installed = installed;
  } finally { if (created) fs.unlinkSync(temporary); }
}

/** Check a privately captured entry, never check a public name and then unlink whatever it became. */
export function rollbackTemplateFile(move: TemplateFileMove, workspace: string): void {
  if (move.installed) {
    const quarantine = path.join(workspace, `rollback-${randomUUID()}`);
    let captured = false;
    try { fs.renameSync(move.destination, quarantine); captured = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (captured) {
      const current = readTemplateFileRevision(quarantine);
      if (!sameTemplateFileRevision(current, move.installed)) {
        // Restore this external version only while its original pathname is still free.
        installExclusive(quarantine, move.destination, move.changed);
        fs.unlinkSync(quarantine);
        throw move.changed();
      }
      fs.unlinkSync(quarantine);
    }
  }
  if (move.hadOriginal) {
    installExclusive(move.backup, move.destination, move.changed);
    fs.unlinkSync(move.backup);
  }
}
