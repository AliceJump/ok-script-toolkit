import * as fs from 'fs';
import { createHash } from 'crypto';
import { tr } from './localization';

export type TemplateFileRevision = { exists: false } | {
  exists: true; identity: string; size: number; modified: string; sha256: string;
};

export interface TemplateFileSnapshot { bytes: Buffer; revision: TemplateFileRevision }

// A regular file can be replaced after lstat. Nonblocking open prevents a FIFO
// replacement from hanging the extension host; NOFOLLOW rejects a new final link.
export const TEMPLATE_FILE_READ_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);

export class TemplateFileNotRegularError extends Error {
  constructor(readonly file: string) {
    super(tr('Template output is not a regular file: {file}', { file }));
  }
}

export class TemplateFileChangedDuringReadError extends Error {
  constructor(readonly file: string) {
    super(tr('Template output changed while being read: {file}', { file }));
  }
}

function metadata(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
}

/** Content and identity remain comparable after our own rename/link operations change ctime. */
function readTemplateFile(file: string, includeBytes: boolean): TemplateFileSnapshot {
  const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!before) return { bytes: Buffer.alloc(0), revision: { exists: false } };
  if (!before.isFile()) throw new TemplateFileNotRegularError(file);
  const changed = () => new TemplateFileChangedDuringReadError(file);
  let descriptor: number;
  try { descriptor = fs.openSync(file, TEMPLATE_FILE_READ_FLAGS); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP' && !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw changed();
    throw error;
  }
  try {
    const opened = fs.fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || metadata(opened) !== metadata(before)) throw changed();
    const hash = createHash('sha256');
    const chunks: Buffer[] = [];
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let read: number;
    while ((read = fs.readSync(descriptor, buffer, 0, buffer.length, null)) !== 0) {
      hash.update(buffer.subarray(0, read));
      if (includeBytes) chunks.push(Buffer.from(buffer.subarray(0, read)));
    }
    const after = fs.fstatSync(descriptor, { bigint: true });
    const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!current?.isFile() || metadata(before) !== metadata(after) || metadata(before) !== metadata(current)
      || before.ctimeNs !== after.ctimeNs || before.ctimeNs !== current.ctimeNs) throw changed();
    return { bytes: includeBytes ? Buffer.concat(chunks) : Buffer.alloc(0), revision: {
      exists: true, identity: `${before.dev}:${before.ino}`, size: Number(before.size),
      modified: before.mtimeNs.toString(), sha256: hash.digest('hex'),
    } };
  } finally { fs.closeSync(descriptor); }
}

/** The displayed bytes and their digest come from one stable read. */
export function readTemplateFileSnapshot(file: string): TemplateFileSnapshot {
  return readTemplateFile(file, true);
}

export function readTemplateFileRevision(file: string): TemplateFileRevision {
  return readTemplateFile(file, false).revision;
}

export function sameTemplateFileRevision(left: TemplateFileRevision, right: TemplateFileRevision): boolean {
  return left.exists === right.exists && (!left.exists || (right.exists && left.identity === right.identity
    && left.size === right.size && left.modified === right.modified && left.sha256 === right.sha256));
}

/** A short pre-capture check; the captured backup still receives a full content check. */
export function requireTemplateFileMetadata(file: string, expected: TemplateFileRevision, changed: () => Error): void {
  const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!current) { if (expected.exists) throw changed(); return; }
  if (!current.isFile() || !expected.exists || `${current.dev}:${current.ino}` !== expected.identity
    || Number(current.size) !== expected.size || current.mtimeNs.toString() !== expected.modified) throw changed();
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
    if (error instanceof TemplateFileChangedDuringReadError || error instanceof TemplateFileNotRegularError) throw changed();
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // The file can disappear between lstat and open. Confirm its current state instead
    // of disguising permission or unrelated I/O failures as a changed user selection.
    try { current = readTemplateFileRevision(file); }
    catch (retryError) {
      if (retryError instanceof TemplateFileChangedDuringReadError || retryError instanceof TemplateFileNotRegularError) throw changed();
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
