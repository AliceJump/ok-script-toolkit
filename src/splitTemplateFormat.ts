/** Runtime format shared with ok-script's FeatureSet._parse_crop_filename. */
export type TemplateExportFormat = 'packed' | 'split';

export interface SplitTemplateFilename {
  name: string;
  referenceWidth: number;
  referenceHeight: number;
  x: number;
  y: number;
}

/** Geometry is parsed from the right; the original feature name is never rewritten. */
export function parseSplitTemplateFilename(filename: string): SplitTemplateFilename | undefined {
  const match = /^([^\n]+)_([0-9]+)x([0-9]+)_([0-9]+)_([0-9]+)\.png$/.exec(filename);
  if (!match || /[<>:"/\\|?*\x00-\x1f]/.test(filename)
    || Array.from(filename).some(character => character.length === 1 && /[\uD800-\uDFFF]/.test(character))
    || /^(CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])$/i.test(filename.split('.')[0])) return undefined;
  const [referenceWidth, referenceHeight, x, y] = match.slice(2).map(Number);
  if (![referenceWidth, referenceHeight, x, y].every(Number.isSafeInteger)
    || referenceWidth <= 0 || referenceHeight <= 0 || x >= referenceWidth || y >= referenceHeight) return undefined;
  return { name: match[1], referenceWidth, referenceHeight, x, y };
}

/** Python round() rounds ties to even; round(x + width) defines the far edge. */
export function roundTemplateCoordinate(value: number): number {
  const lower = Math.floor(value);
  return value - lower === 0.5 ? (lower % 2 === 0 ? lower : lower + 1) : Math.round(value);
}

/** Unicode default case folding, including expansions that lowercasing alone misses. */
export function splitTemplateFilenameKey(filename: string): string {
  return Array.from(filename, character => {
    const code = character.codePointAt(0)!;
    if (code === 0x131) return character; // Dotless i remains distinct in default folding.
    if (code === 0x1e9e) return 'ss';
    if ((code >= 0x13a0 && code <= 0x13ff) || (code >= 0xab70 && code <= 0xabbf)) {
      return character.toUpperCase(); // Cherokee folds to its uppercase form.
    }
    return character.toUpperCase().toLowerCase();
  }).join('');
}
