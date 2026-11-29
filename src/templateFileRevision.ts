import * as fs from 'fs';
import { createHash } from 'crypto';
import { tr } from './localization';

export type TemplateFileRevision = { exists: false } | {
  exists: true; identity: string; size: number; modified: string; sha256: string;
};

function metadata(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
}

/** Content and identity remain comparable after our own rename/link operations change ctime. */
export function readTemplateFileRevision(file: string): TemplateFileRevision {
  const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!before) return { exists: false };
  if (!before.isFile()) throw new Error(tr('Template output is not a regular file: {file}', { file }));
  const changed = () => new Error(tr('Template output changed while being read: {file}', { file }));
  const descriptor = fs.openSync(file, 'r');
  try {
    const opened = fs.fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || metadata(opened) !== metadata(before)) throw changed();
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let read: number;
    while ((read = fs.readSync(descriptor, buffer, 0, buffer.length, null)) !== 0) hash.update(buffer.subarray(0, read));
    const after = fs.fstatSync(descriptor, { bigint: true });
    const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!current?.isFile() || metadata(before) !== metadata(after) || metadata(before) !== metadata(current)
      || before.ctimeNs !== after.ctimeNs || before.ctimeNs !== current.ctimeNs) throw changed();
    return { exists: true, identity: `${before.dev}:${before.ino}`, size: Number(before.size),
      modified: before.mtimeNs.toString(), sha256: hash.digest('hex') };
  } finally { fs.closeSync(descriptor); }
}

export function sameTemplateFileRevision(left: TemplateFileRevision, right: TemplateFileRevision): boolean {
  return left.exists === right.exists && (!left.exists || (right.exists && left.identity === right.identity
    && left.size === right.size && left.modified === right.modified && left.sha256 === right.sha256));
}

export class EnumRevisionChangedError extends Error {
  constructor(file: string) {
    super(tr('The enum file changed before publishing: {file}. Review the export options and try again.', { file }));
  }
}

export function enumRevisionChanged(file: string): Error {
  return new EnumRevisionChangedError(file);
}

export function requireTemplateFileRevision(file: string, expected: TemplateFileRevision, changed: () => Error): TemplateFileRevision {
  let current: TemplateFileRevision;
  try { current = readTemplateFileRevision(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // The file can disappear between lstat and open. Confirm its current state instead
    // of disguising permission or unrelated I/O failures as a changed user selection.
    try { current = readTemplateFileRevision(file); }
    catch (retryError) {
      if ((retryError as NodeJS.ErrnoException).code === 'ENOENT' && !fs.lstatSync(file, { throwIfNoEntry: false })) {
        throw changed();
      }
      throw retryError;
    }
    if (!current.exists) throw changed();
  }
  if (!sameTemplateFileRevision(current, expected)) throw changed();
  return current;
}

export function requireEnumRevision(file: string, expected: TemplateFileRevision): void {
  requireTemplateFileRevision(file, expected, () => enumRevisionChanged(file));
}
