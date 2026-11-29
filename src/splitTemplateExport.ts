import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { CocoData } from './cocoAnnotationData';
import { decodeRgba, encodePngRgb } from './pngCrop';
import { tr } from './localization';
import { parseSplitTemplateFilename, roundTemplateCoordinate, splitTemplateFilenameKey } from './splitTemplateFormat';

export class SplitTemplateExportCancelledError extends Error {}

interface SplitTemplateExportOptions {
  data: CocoData;
  sourceDirectory: string;
  targetDirectory: string;
  enumFile?: string;
  writeEnum?: (stagedFile: string, labels: string[]) => void;
  onProgress?: (done: number, total: number) => void;
  isCancelled?: () => boolean;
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

function fileStamp(file: string, includeChangeTime = true): string | undefined {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) {
    throw new Error(tr('Split template folder contains an unsupported file: {file}', { file: path.basename(file) }));
  }
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}${includeChangeTime ? `:${stat.ctimeMs}` : ''}`;
}

type ExportMove = {
  destination: string; staged?: string; backup: string; originalStamp: string | undefined;
  hadOriginal: boolean; installedStamp?: string;
};

function outputChanged(): Error {
  return new Error(tr('The Split output changed during export. Retry after the other operation finishes.'));
}

/** Stage every crop and the optional enum before replacing any existing published file. */
export async function exportSplitTemplates(options: SplitTemplateExportOptions): Promise<void> {
  const { data, sourceDirectory, targetDirectory, enumFile, writeEnum, onProgress, isCancelled } = options;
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
  const oldStamps = new Map(oldFiles.map(filename => [filename, fileStamp(path.join(targetDirectory, filename))]));
  const originalEnumStamp = enumFile && writeEnum ? fileStamp(enumFile) : undefined;
  const images = new Map(data.images.map(image => [image.id, image]));
  const categories = new Map(data.categories.map(category => [category.id, category.name]));
  // Group by source so multiple annotations decode the same full-size screenshot only once.
  const groups = new Map<string, typeof data.annotations>();
  for (const annotation of data.annotations) {
    const image = images.get(annotation.image_id);
    if (!image || !categories.has(annotation.category_id)) {
      throw new Error(tr('The annotation source is invalid. Fix the source file before saving or exporting.'));
    }
    const source = path.resolve(sourceDirectory, image.file_name);
    if (!within(sourceDirectory, source) || !fs.existsSync(source)) {
      throw new Error(tr('Could not read template source image: {file}', { file: image.file_name }));
    }
    const annotations = groups.get(source) ?? [];
    annotations.push(annotation);
    groups.set(source, annotations);
  }

  fs.mkdirSync(targetDirectory, { recursive: true });
  const stagingRoot = fs.mkdtempSync(path.join(targetDirectory, '.ok-toolkit-split-'));
  const stagedDirectory = path.join(stagingRoot, 'new');
  let enumStagingRoot: string | undefined;
  let preserveStaging = false;
  try {
    fs.mkdirSync(stagedDirectory);
    const seen = new Map<string, { filename: string; width: number; height: number }>();
    const filenames = new Set<string>();
    let completed = 0;
    for (const [source, annotations] of groups) {
      await yieldToLoop();
      let decoded: ReturnType<typeof decodeRgba>;
      try {
        const bytes = fs.readFileSync(source);
        // The shared screenshot decoder supports non-interlaced PNG, JPEG, and BMP.
        if (bytes.length > 28 && bytes.readUInt32BE(0) === 0x89504e47 && bytes[28] !== 0) throw new Error('interlaced PNG');
        decoded = decodeRgba(bytes);
      } catch {
        throw new Error(tr('Could not read template source image: {file}', { file: path.basename(source) }));
      }
      for (const annotation of annotations) {
        await yieldToLoop();
        const name = categories.get(annotation.category_id)!;
        const [x, y, w, h] = annotation.bbox;
        const [x1, y1, x2, y2] = [x, y, x + w, y + h].map(roundTemplateCoordinate);
        if (!name || ![x, y, w, h, x1, y1, x2, y2].every(Number.isFinite)
          || x1 < 0 || y1 < 0 || x2 > decoded.width || y2 > decoded.height || x2 <= x1 || y2 <= y1) {
          throw new Error(tr('Invalid split template geometry: {name}', { name }));
        }
        const filename = `${name}_${decoded.width}x${decoded.height}_${x1}_${y1}.png`;
        if (!parseSplitTemplateFilename(filename)) {
          throw new Error(tr('Invalid split template filename: {file}', { file: filename }));
        }
        const width = x2 - x1;
        const height = y2 - y1;
        const pixels = Buffer.alloc(width * height * 4, 255);
        if (!name.startsWith('box_')) {
          for (let row = 0; row < height; row++) {
            const offset = ((y1 + row) * decoded.width + x1) * 4;
            decoded.rgba.copy(pixels, row * width * 4, offset, offset + width * 4);
          }
        }
        // ok-script reads RGB, so alpha differences do not make distinct templates.
        for (let alpha = 3; alpha < pixels.length; alpha += 4) pixels[alpha] = 255;
        const previous = seen.get(name);
        if (previous) {
          if (previous.filename !== filename || previous.width !== width || previous.height !== height
            || !decodeRgba(fs.readFileSync(path.join(stagedDirectory, filename))).rgba.equals(pixels)) {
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
          seen.set(name, { filename, width, height });
          fs.writeFileSync(path.join(stagedDirectory, filename), encodePngRgb(width, height, pixels));
        }
        onProgress?.(++completed, data.annotations.length);
      }
    }

    let stagedEnum: string | undefined;
    if (enumFile && writeEnum) {
      fs.mkdirSync(path.dirname(enumFile), { recursive: true });
      enumStagingRoot = fs.mkdtempSync(path.join(path.dirname(enumFile), '.ok-toolkit-enum-'));
      stagedEnum = path.join(enumStagingRoot, 'new', path.basename(enumFile));
      writeEnum(stagedEnum, [...seen.keys()].sort());
    }
    cancelled();
    // Rendering yields to the IDE, so another editor may have changed the output since validation.
    const currentFiles = existingCrops(targetDirectory);
    if (currentFiles.length !== oldFiles.length || currentFiles.some((filename, index) =>
      filename !== oldFiles[index] || fileStamp(path.join(targetDirectory, filename)) !== oldStamps.get(filename))
      || (enumFile && stagedEnum && fileStamp(enumFile) !== originalEnumStamp)) {
      throw outputChanged();
    }
    // New files inherit the destination folder's permissions. Renaming a private
    // staging file directly into it would carry that staging ACL on Windows.
    const newFiles = new Set([...seen.values()].map(entry => entry.filename));
    const moves: ExportMove[] = [...new Set([...oldFiles, ...newFiles])].map(filename => ({
      destination: path.join(targetDirectory, filename),
      staged: newFiles.has(filename) ? path.join(stagedDirectory, filename) : undefined,
      backup: path.join(stagingRoot, 'old', filename),
      originalStamp: oldStamps.get(filename),
      hadOriginal: false,
    }));
    if (enumFile && stagedEnum) moves.push({
      destination: enumFile, staged: stagedEnum, backup: path.join(enumStagingRoot!, 'old', path.basename(enumFile)),
      originalStamp: originalEnumStamp, hadOriginal: false,
    });
    const pendingPublishPaths = new Set<string>();
    try {
      for (const move of moves) {
        const currentStamp = fileStamp(move.destination);
        if (currentStamp !== move.originalStamp) throw outputChanged();
        if (currentStamp !== undefined) {
          fs.mkdirSync(path.dirname(move.backup), { recursive: true });
          fs.renameSync(move.destination, move.backup);
          move.hadOriginal = true;
        }
        if (!move.staged) continue;
        const publishPath = path.join(path.dirname(move.destination), `.ok-template-${randomUUID()}.tmp`);
        const descriptor = fs.openSync(publishPath, 'wx');
        pendingPublishPaths.add(publishPath);
        try { fs.writeFileSync(descriptor, fs.readFileSync(move.staged)); }
        finally { fs.closeSync(descriptor); }
        // A hard link installs the completed file without ever replacing a competing entry.
        // Capture identity before linking; link/unlink change ctime but not the file contents.
        const installedStamp = fileStamp(publishPath, false)!;
        try { fs.linkSync(publishPath, move.destination); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw outputChanged(); else throw error; }
        move.installedStamp = installedStamp;
        fs.unlinkSync(publishPath);
        pendingPublishPaths.delete(publishPath);
      }
    } catch (error) {
      const rollbackErrors: string[] = [];
      for (const move of [...moves].reverse()) {
        try {
          if (move.installedStamp !== undefined) {
            const currentStamp = fileStamp(move.destination, false);
            if (currentStamp !== undefined) {
              if (currentStamp !== move.installedStamp
                || !fs.readFileSync(move.destination).equals(fs.readFileSync(move.staged!))) throw outputChanged();
              fs.unlinkSync(move.destination);
            }
          }
          if (move.hadOriginal) {
            // An external writer may have filled this path after the failed installation.
            fs.linkSync(move.backup, move.destination);
            fs.unlinkSync(move.backup);
          }
        } catch (rollbackError) { rollbackErrors.push(String(rollbackError)); }
      }
      for (const file of pendingPublishPaths) {
        try { fs.unlinkSync(file); pendingPublishPaths.delete(file); }
        catch (cleanupError) { rollbackErrors.push(String(cleanupError)); }
      }
      if (rollbackErrors.length) {
        preserveStaging = true;
        throw new Error(tr('Split export rollback failed; backups remain at {paths}: {error}', {
          paths: [stagingRoot, enumStagingRoot, ...pendingPublishPaths].filter(Boolean).join(', '), error: rollbackErrors.join('; '),
        }));
      }
      throw error;
    }
  } finally {
    if (!preserveStaging) {
      try { fs.rmSync(stagingRoot, { recursive: true, force: true }); } catch { /* Keep the export result. */ }
      if (enumStagingRoot) {
        try { fs.rmSync(enumStagingRoot, { recursive: true, force: true }); } catch { /* Keep the export result. */ }
      }
    }
  }
}
