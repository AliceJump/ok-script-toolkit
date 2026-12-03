import { createHash } from 'crypto';
import { decodeRgba } from './imageDecode';

type ImageSize = Readonly<{ width: number; height: number }>;

// Retain only successful validation results, never full screenshot pixels. Keys
// cover every encoded byte so rewritten files cannot reuse stale dimensions.
const validatedSizes = new Map<string, ImageSize>();
const MAX_VALIDATED_IMAGES = 1024;

/** A caller that just hashed complete source bytes may reuse verified dimensions. */
export function cachedTemplateImageSize(sha256: string): ImageSize | undefined {
  const cached = validatedSizes.get(sha256);
  if (cached) {
    validatedSizes.delete(sha256);
    validatedSizes.set(sha256, cached);
  }
  return cached;
}

/** Fully decode new content; identical bytes need only a fresh content hash. */
export function validatedTemplateImageSize(bytes: Buffer): ImageSize {
  const digest = createHash('sha256').update(bytes).digest('hex');
  const cached = cachedTemplateImageSize(digest);
  if (cached) {
    return cached;
  }
  const { width, height } = decodeRgba(bytes);
  const size = Object.freeze({ width, height });
  validatedSizes.set(digest, size);
  if (validatedSizes.size > MAX_VALIDATED_IMAGES) {
    validatedSizes.delete(validatedSizes.keys().next().value!);
  }
  return size;
}
