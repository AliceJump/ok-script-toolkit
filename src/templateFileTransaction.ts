import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { tr } from './localization';
import { readTemplateFileRevision, sameTemplateFileRevision, TemplateFileRevision } from './templateFileRevision';

export interface TemplateFileMove {
  destination: string;
  staged?: string;
  backup: string;
  expected: TemplateFileRevision;
  changed: () => Error;
  hadOriginal?: boolean;
  installed?: TemplateFileRevision;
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

function installExclusive(source: string, target: string, changed: () => Error): void {
  try { fs.linkSync(source, target); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw changed(); else throw error; }
}

export function commitTemplateFile(move: TemplateFileMove, workspace: string): void {
  const current = readTemplateFileRevision(move.destination);
  if (!sameTemplateFileRevision(current, move.expected)) throw move.changed();
  if (current.exists) {
    fs.mkdirSync(path.dirname(move.backup), { recursive: true });
    fs.renameSync(move.destination, move.backup);
    move.hadOriginal = true;
    // A different version may have arrived after the last check, before rename captured it.
    if (!sameTemplateFileRevision(readTemplateFileRevision(move.backup), move.expected)) throw move.changed();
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
