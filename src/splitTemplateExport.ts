import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import type { CocoData } from './cocoAnnotationData';
import { decodeRgba } from './pngCrop';
import { tr } from './localization';
import { parseSplitTemplateFilename, roundTemplateCoordinate, splitTemplateFilenameKey } from './splitTemplateFormat';
import { enumRevisionChanged, readTemplateFileRevision, requireEnumRevision, requireTemplateFileMetadata, requireTemplateFileRevision, TemplateFileRevision, TEMPLATE_FILE_READ_FLAGS } from './templateFileRevision';
import { hasPngSignature, requireUnorientedSplitImage } from './imageDecode';
import { cachedTemplateImageSize, validatedTemplateImageSize } from './templateImageValidation';
import { FrameworkTemplateRenderer, renderFrameworkTemplates } from './frameworkTemplateExport';
import { commitTemplateFile, discardPreparedTemplateFile, prepareTemplateFileMove, prepareTemplateFileWorkspace, probeTemplateFileRestoration, rollbackTemplateFile, TemplateExportRolledBackError, TemplateFileMove, TemplateRollbackCapture, verifyTemplateBackups } from './templateFileTransaction';

export class SplitTemplateExportCancelledError extends Error {}

/** Duplicate names compare RGB samples, without encoding a second set of PNGs. */
function cropRgbHash(image: ReturnType<typeof decodeRgba>, x: number, y: number, width: number, height: number): string {
  const hash = createHash('sha256');
  const row = Buffer.allocUnsafe(width * 3);
  for (let dy = 0; dy < height; dy++) {
    let source = ((y + dy) * image.width + x) * 4;
    for (let offset = 0; offset < row.length; offset += 3, source += 4) {
      row[offset] = image.rgba[source];
      row[offset + 1] = image.rgba[source + 1];
      row[offset + 2] = image.rgba[source + 2];
    }
    hash.update(row);
  }
  return hash.digest('hex');
}

interface SplitTemplateExportOptions {
  data: CocoData;
  sourceDirectory: string;
  projectRoot: string;
  renderTemplates?: FrameworkTemplateRenderer;
  targetDirectory: string;
  enumFile?: string;
  expectedEnumRevision?: TemplateFileRevision;
  writeEnum?: (stagedFile: string, labels: string[]) => void;
  onProgress?: (done: number, total: number) => void;
  isCancelled?: () => boolean;
  beforeCommit?: () => Promise<void>;
  validateSource?: () => void;
}

/** Resolve existing ancestors as well as the missing suffix, so symlink aliases cannot overlap sources. */
function physicalPath(file: string): string {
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

function within(directory: string, file: string): boolean {
  const relative = path.relative(physicalPath(directory), physicalPath(file));
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function existingCrops(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    if (entry.isDirectory()) return [];
    if (!entry.isFile() || !parseSplitTemplateFilename(entry.name)) {
      throw new Error(tr('Split template folder contains an unsupported file: {file}', { file: entry.name }));
    }
    return [entry.name];
  }).sort();
}

function outputChanged(): Error {
  return new Error(tr('The Split output changed during export. Retry after the other operation finishes.'));
}

function sourceVersion(stat: fs.BigIntStats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

/** Read the validated inode, rejecting path redirects before touching its bytes. */
export function readTemplateSourceImage(source: string, resolved: string, expected: fs.BigIntStats, requestedRoot: string, sourceRoot: string): Buffer {
  if (physicalPath(requestedRoot) !== sourceRoot || physicalPath(source) !== resolved) throw outputChanged();
  const descriptor = fs.openSync(resolved, TEMPLATE_FILE_READ_FLAGS);
  try {
    const opened = fs.fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || sourceVersion(opened) !== sourceVersion(expected)
      || physicalPath(source) !== resolved || physicalPath(requestedRoot) !== sourceRoot) throw outputChanged();
    const bytes = fs.readFileSync(descriptor);
    const after = fs.fstatSync(descriptor, { bigint: true });
    const current = fs.lstatSync(resolved, { bigint: true, throwIfNoEntry: false });
    if (!current?.isFile() || sourceVersion(after) !== sourceVersion(expected) || sourceVersion(current) !== sourceVersion(expected)
      || physicalPath(source) !== resolved || physicalPath(requestedRoot) !== sourceRoot) throw outputChanged();
    return bytes;
  } finally { fs.closeSync(descriptor); }
}

/** Publishing must still match the image bytes accepted by the native renderer. */
export function requireTemplateSourceHashes(data: CocoData, directory: string, hashes: Record<string, string>): void {
  try {
    const root = physicalPath(directory);
    const used = new Set(data.annotations.map(annotation => annotation.image_id));
    const checked = new Map<string, string>();
    for (const image of data.images) {
      if (!used.has(image.id)) continue;
      const source = path.resolve(directory, image.file_name.replace(/\\/g, '/'));
      let digest = checked.get(source);
      if (digest === undefined) {
        const resolved = physicalPath(source);
        const version = fs.lstatSync(resolved, { bigint: true });
        if (!within(directory, source) || !version.isFile()) throw new Error();
        digest = createHash('sha256').update(readTemplateSourceImage(source, resolved, version, directory, root)).digest('hex');
        checked.set(source, digest);
      }
      if (digest !== hashes[String(image.id)]) throw new Error();
    }
  } catch {
    throw new Error(tr('The annotation source changed during export. Reload it and try again.'));
  }
}

/** Stage every crop and the optional enum before replacing any existing published file. */
export async function exportSplitTemplates(options: SplitTemplateExportOptions): Promise<void> {
  const { data, sourceDirectory, projectRoot, renderTemplates = renderFrameworkTemplates, targetDirectory: requestedDirectory, enumFile: requestedEnum, expectedEnumRevision, writeEnum, onProgress, isCancelled, beforeCommit, validateSource } = options;
  // Keep staging and cleanup anchored even if a requested alias is redirected while rendering.
  const targetDirectory = physicalPath(requestedDirectory);
  const enumFile = requestedEnum ? physicalPath(requestedEnum) : undefined;
  const cancelled = () => {
    if (isCancelled?.()) throw new SplitTemplateExportCancelledError();
  };
  const yieldToLoop = async () => { await new Promise<void>(resolve => setImmediate(resolve)); cancelled(); };
  cancelled();
  if (within(sourceDirectory, targetDirectory) || within(targetDirectory, sourceDirectory)) {
    throw new Error(tr('Split template output must not overlap the annotation source folder.'));
  }
  if (enumFile && (within(targetDirectory, enumFile) || within(sourceDirectory, enumFile))) {
    throw new Error(tr('Enum file must be outside the split template and annotation source folders.'));
  }
  const oldFiles = existingCrops(targetDirectory);
  const oldRevisions = new Map(oldFiles.map(filename => [filename, readTemplateFileRevision(path.join(targetDirectory, filename))]));
  const originalEnumRevision = requestedEnum && writeEnum ? expectedEnumRevision ?? readTemplateFileRevision(requestedEnum) : undefined;
  if (requestedEnum && originalEnumRevision) requireEnumRevision(requestedEnum, originalEnumRevision);
  const images = new Map(data.images.map(image => [image.id, image]));
  const categories = new Map(data.categories.map(category => [category.id, category.name]));
  const sourceRoot = physicalPath(sourceDirectory);
  const nameCounts = new Map<string, number>();
  // Group by source so multiple annotations decode the same full-size screenshot only once.
  const groups = new Map<string, { resolved: string; version: fs.BigIntStats; annotations: typeof data.annotations }>();
  for (const annotation of data.annotations) {
    const image = images.get(annotation.image_id);
    if (!image || !categories.has(annotation.category_id)) {
      throw new Error(tr('The annotation source is invalid. Fix the source file before saving or exporting.'));
    }
    const name = categories.get(annotation.category_id)!;
    // Native rendering will overlap image validation. Reject unsafe label paths
    // before invoking any installed or locally edited framework implementation.
    if (!parseSplitTemplateFilename(`${name}_1x1_0_0.png`)) {
      throw new Error(tr('Invalid split template filename: {file}', { file: name }));
    }
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    const source = path.resolve(sourceDirectory, image.file_name);
    if (!within(sourceDirectory, source) || !fs.existsSync(source)) {
      throw new Error(tr('Could not read template source image: {file}', { file: image.file_name }));
    }
    let group = groups.get(source);
    if (!group) {
      const resolved = physicalPath(source);
      const version = fs.lstatSync(resolved, { bigint: true });
      if (!version.isFile()) throw new Error(tr('Could not read template source image: {file}', { file: image.file_name }));
      group = { resolved, version, annotations: [] };
      groups.set(source, group);
    }
    group.annotations.push(annotation);
  }

  fs.mkdirSync(targetDirectory, { recursive: true });
  const stagingRoot = fs.mkdtempSync(path.join(targetDirectory, '.ok-toolkit-split-'));
  const stagedDirectory = path.join(stagingRoot, 'new');
  let enumStagingRoot: string | undefined;
  let preserveStaging = false;
  const workspaces = new Map<string, string>();
  const moves: TemplateFileMove[] = [];
  let abortRendering = false;
  let renderingFinished = false;
  let rendering: Promise<{ success: true } | { success: false; error: unknown }> | undefined;
  try {
    fs.mkdirSync(stagedDirectory);
    const sourceHashes: Record<string, string> = {};
    const sourceInfo = new Map<string, { digest: string; dimensions?: { width: number; height: number } }>();
    // Hash every guarded source first, without retaining all encoded screenshots.
    // Warm dimensions need no second read; cold images and duplicate RGB checks
    // are read again against this exact version while Python renders its snapshot.
    for (const [source, { resolved, version, annotations }] of groups) {
      await yieldToLoop();
      let bytes: Buffer;
      try { bytes = readTemplateSourceImage(source, resolved, version, sourceDirectory, sourceRoot); }
      catch { throw new Error(tr('Could not read template source image: {file}', { file: path.basename(source) })); }
      const digest = createHash('sha256').update(bytes).digest('hex');
      for (const annotation of annotations) sourceHashes[String(annotation.image_id)] = digest;
      requireUnorientedSplitImage(bytes);
      sourceInfo.set(source, { digest, dimensions: cachedTemplateImageSize(digest) });
    }
    // Attach rejection handling immediately, including synchronous custom-renderer
    // failures. Host validation retains priority over a concurrent native failure.
    rendering = Promise.resolve().then(() => renderTemplates({
      format: 'split', sourceDirectory, outputDirectory: stagedDirectory, data, sourceHashes,
    }, { projectRoot, isCancelled: () => abortRendering || (isCancelled?.() ?? false) })).then(
      () => { renderingFinished = true; return { success: true as const }; },
      error => { renderingFinished = true; return { success: false as const, error }; },
    );
    const unchangedFiles = new Map<string, TemplateFileRevision>();
    const requireUnchangedFiles = () => {
      for (const [filename, revision] of unchangedFiles) {
        requireTemplateFileRevision(path.join(targetDirectory, filename), revision, outputChanged);
      }
    };
    const seen = new Map<string, { filename: string; width: number; height: number; rgbHash?: string }>();
    const filenames = new Set<string>();
    let completed = 0;
    for (const [source, { resolved, version, annotations }] of groups) {
      await yieldToLoop();
      const initial = sourceInfo.get(source)!;
      let dimensions = initial.dimensions;
      let decoded: ReturnType<typeof decodeRgba> | undefined;
      const needsPixels = annotations.some(annotation => {
        const name = categories.get(annotation.category_id)!;
        return nameCounts.get(name)! > 1 && !name.startsWith('box_');
      });
      if (needsPixels || !dimensions) {
        let bytes: Buffer;
        try { bytes = readTemplateSourceImage(source, resolved, version, sourceDirectory, sourceRoot); }
        catch { throw new Error(tr('Could not read template source image: {file}', { file: path.basename(source) })); }
        if (createHash('sha256').update(bytes).digest('hex') !== initial.digest) {
          throw new Error(tr('The annotation source changed during export. Reload it and try again.'));
        }
        try {
          if (needsPixels) decoded = decodeRgba(bytes);
          dimensions = decoded ?? validatedTemplateImageSize(bytes);
        }
        catch { throw new Error(tr('Could not read template source image: {file}', { file: path.basename(source) })); }
      }
      for (const annotation of annotations) {
        await yieldToLoop();
        const name = categories.get(annotation.category_id)!;
        const [x, y, w, h] = annotation.bbox;
        const [x1, y1, x2, y2] = [x, y, x + w, y + h].map(roundTemplateCoordinate);
        if (!name || ![x, y, w, h, x1, y1, x2, y2].every(Number.isFinite)
          || x1 < 0 || y1 < 0 || x2 > dimensions.width || y2 > dimensions.height || x2 <= x1 || y2 <= y1) {
          throw new Error(tr('Invalid split template geometry: {name}', { name }));
        }
        const filename = `${name}_${dimensions.width}x${dimensions.height}_${x1}_${y1}.png`;
        if (!parseSplitTemplateFilename(filename)) {
          throw new Error(tr('Invalid split template filename: {file}', { file: filename }));
        }
        const width = x2 - x1;
        const height = y2 - y1;
        // Unique names need only geometry checks. box_ templates are uniformly white;
        // other repeated names compare RGB, because the framework ignores alpha.
        const rgbHash = nameCounts.get(name)! > 1 && !name.startsWith('box_')
          ? cropRgbHash(decoded!, x1, y1, width, height) : undefined;
        const previous = seen.get(name);
        if (previous) {
          if (previous.filename !== filename || previous.width !== width || previous.height !== height
            || previous.rgbHash !== rgbHash) {
            throw new Error(tr('Multiple different split templates use the same name: {name}', { name }));
          }
        } else {
          const folded = splitTemplateFilenameKey(filename);
          if (filenames.has(folded)) {
            throw new Error(tr('Split template filename collision: {name}', { name }));
          }
          const destination = path.join(targetDirectory, filename);
          if (fs.existsSync(destination) && !fs.lstatSync(destination).isFile()) {
            throw new Error(tr('Split template folder contains an unsupported file: {file}', { file: filename }));
          }
          filenames.add(folded);
          seen.set(name, { filename, width, height, rgbHash });
        }
        onProgress?.(++completed, data.annotations.length);
      }
    }

    // Both sides must finish before inspecting or publishing any native output.
    const rendered = await rendering;
    if (!rendered.success) throw rendered.error;
    cancelled();
    const expectedFiles = [...seen.values()].map(entry => entry.filename).sort();
    const generatedFiles = fs.readdirSync(stagedDirectory).sort();
    if (generatedFiles.length !== expectedFiles.length || generatedFiles.some((file, index) => file !== expectedFiles[index])) {
      throw new Error(tr('The annotation source is invalid. Fix the source file before saving or exporting.'));
    }
    for (const expected of seen.values()) {
      const file = path.join(stagedDirectory, expected.filename);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw outputChanged();
      const bytes = fs.readFileSync(file);
      if (!hasPngSignature(bytes)) {
        throw new Error(tr('Split template folder contains an unsupported file: {file}', { file: expected.filename }));
      }
      const generated = validatedTemplateImageSize(bytes);
      if (generated.width !== expected.width || generated.height !== expected.height) {
        throw new Error(tr('Invalid split template geometry: {name}', { name: expected.filename }));
      }
      const previous = oldRevisions.get(expected.filename);
      if (previous?.exists && previous.size === bytes.length
        && previous.sha256 === createHash('sha256').update(bytes).digest('hex')) {
        unchangedFiles.set(expected.filename, previous);
      }
    }

    let stagedEnum: string | undefined;
    if (enumFile && writeEnum) {
      fs.mkdirSync(path.dirname(enumFile), { recursive: true });
      enumStagingRoot = fs.mkdtempSync(path.join(path.dirname(enumFile), '.ok-toolkit-enum-'));
      stagedEnum = path.join(enumStagingRoot, 'new', path.basename(enumFile));
      writeEnum(stagedEnum, [...seen.keys()].sort());
    }
    // Rendering yields to the IDE, so another editor may have changed the output since validation.
    const currentFiles = existingCrops(targetDirectory);
    if (currentFiles.length !== oldFiles.length || currentFiles.some((filename, index) =>
      filename !== oldFiles[index])) {
      throw outputChanged();
    }
    const newFiles = new Set([...seen.values()].map(entry => entry.filename));
    const replacements = new Map<string, string>();
    for (const filename of newFiles) {
      if (oldRevisions.has(filename)) { replacements.set(filename, filename); continue; }
      const current = readTemplateFileRevision(path.join(targetDirectory, filename));
      if (!current.exists) continue;
      // On case-insensitive filesystems the new spelling still names the old inode.
      const original = oldFiles.find(old => {
        const previous = oldRevisions.get(old)!;
        return splitTemplateFilenameKey(old) === splitTemplateFilenameKey(filename) && previous.exists && previous.identity === current.identity;
      });
      if (original) replacements.set(original, filename);
    }
    for (const original of oldFiles) {
      const replacement = replacements.get(original);
      // Preserve exact-name, byte-identical files in place. Case-only renames,
      // removals and enums retain the ordinary transaction and rollback path.
      if (replacement === original && unchangedFiles.has(original)) continue;
      moves.push({
        destination: path.join(targetDirectory, replacement ?? original), original: path.join(targetDirectory, original),
        staged: replacement ? path.join(stagedDirectory, replacement) : undefined,
        backup: path.join(stagingRoot, 'old', original), expected: oldRevisions.get(original)!, changed: outputChanged,
      });
    }
    const replaced = new Set(replacements.values());
    for (const filename of newFiles) if (!replaced.has(filename)) moves.push({
      destination: path.join(targetDirectory, filename), staged: path.join(stagedDirectory, filename),
      backup: path.join(stagingRoot, 'old', filename), expected: { exists: false }, changed: outputChanged,
    });
    if (enumFile && stagedEnum) moves.push({
      destination: enumFile, staged: stagedEnum, backup: path.join(enumStagingRoot!, 'old', path.basename(enumFile)),
      expected: originalEnumRevision!, changed: () => enumRevisionChanged(enumFile),
    });
    // Preflight every target filesystem before moving any published file.
    for (const move of moves) {
      const directory = path.dirname(move.destination);
      if (!workspaces.has(directory)) workspaces.set(directory, prepareTemplateFileWorkspace(directory));
    }
    for (const move of moves) prepareTemplateFileMove(move, workspaces.get(path.dirname(move.destination))!);
    for (const move of moves) {
      if (move.expected.exists) probeTemplateFileRestoration(move.original ?? move.destination, workspaces.get(path.dirname(move.destination))!);
    }
    await beforeCommit?.();
    cancelled();
    // An async validation wrapper would leave another microtask gap before capture.
    validateSource?.();
    requireTemplateSourceHashes(data, sourceDirectory, sourceHashes);
    if (physicalPath(requestedDirectory) !== targetDirectory) throw outputChanged();
    if (requestedEnum && physicalPath(requestedEnum) !== enumFile) throw enumRevisionChanged(requestedEnum);
    // Confirm the public name set before the final revision checks and capture.
    const readyFiles = existingCrops(targetDirectory);
    if (readyFiles.length !== oldFiles.length || readyFiles.some((filename, index) => filename !== oldFiles[index])) throw outputChanged();
    // Skipped files are still public and are never captured as backups, so they
    // require a complete content/identity check after the final async callback.
    requireUnchangedFiles();
    for (const move of moves) requireTemplateFileMetadata(move.original ?? move.destination, move.expected, move.changed);
    try {
      for (const move of moves) {
        commitTemplateFile(move, workspaces.get(path.dirname(move.destination))!);
      }
      const publishedFiles = existingCrops(targetDirectory);
      if (publishedFiles.length !== newFiles.size || publishedFiles.some(filename => !newFiles.has(filename))) throw outputChanged();
      // A mixed publication may take long enough for another writer to edit a
      // skipped file. Roll back only our actual moves and leave that edit intact.
      if (moves.length) requireUnchangedFiles();
    } catch (error) {
      const rollbackErrors: string[] = [];
      const retained: TemplateRollbackCapture[] = [];
      for (const move of [...moves].reverse()) {
        try {
          const captured = rollbackTemplateFile(move, workspaces.get(path.dirname(move.destination))!);
          if (captured) retained.push(captured);
        }
        catch (rollbackError) { rollbackErrors.push(String(rollbackError)); }
      }
      if (rollbackErrors.length) {
        preserveStaging = true;
        throw new Error(tr('Split export rollback failed; backups remain at {paths}: {error}', {
          paths: [stagingRoot, enumStagingRoot, ...workspaces.values()].filter(Boolean).join(', '),
          error: [...rollbackErrors, ...retained.map(item => `${item.file} → ${item.captured}`)].join('; '),
        }));
      }
      if (retained.length) {
        preserveStaging = true;
        throw new TemplateExportRolledBackError(retained, error);
      }
      throw error;
    }
    // The new output is already installed. An old open descriptor can still edit a backup;
    // preserve detected changes here instead of rolling published output back over them.
    try {
      verifyTemplateBackups(moves.filter(move => move.hadOriginal).map(move => ({ file: move.backup, expected: move.expected })),
        [stagingRoot, enumStagingRoot, ...workspaces.values()].filter((value): value is string => value !== undefined));
    } catch (error) { preserveStaging = true; throw error; }
  } finally {
    // A host failure or cancellation must stop the renderer and wait for its
    // actual exit before removing the request, snapshots or still-written crops.
    abortRendering = true;
    // A completed publication keeps its existing synchronous backup-check/cleanup
    // boundary instead of yielding again on an already settled native promise.
    if (rendering && !renderingFinished) await rendering;
    for (const move of moves) discardPreparedTemplateFile(move);
    if (!preserveStaging) {
      try { fs.rmSync(stagingRoot, { recursive: true, force: true }); } catch { /* Keep the export result. */ }
      if (enumStagingRoot) {
        try { fs.rmSync(enumStagingRoot, { recursive: true, force: true }); } catch { /* Keep the export result. */ }
      }
      for (const workspace of workspaces.values()) {
        try { fs.rmSync(workspace, { recursive: true, force: true }); } catch { /* Keep the export result. */ }
      }
    }
  }
}
