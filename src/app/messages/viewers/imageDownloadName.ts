import { getBlobSafeMimeType, getFileNameExt } from '../../lib/mimeTypes';

// Keep these if already named, but do not infer them from an unrecognized or active type.
const OTHER_IMAGE_EXTENSIONS = /^(?:heics|heifs|ico|jfif|jpe|jpg|svg|svgz|tif|tiff)$/;

/** Suggests a filename for an inline image whose alt text may be a description. */
export const getImageDownloadName = (fileName: string, mimeType: string): string => {
  const safeType = getBlobSafeMimeType(mimeType);
  if (!safeType.startsWith('image/')) return fileName;

  const label = fileName.trim();
  const existing = getFileNameExt(label).toLowerCase();
  const existingType = `image/${existing}`;
  const hasImageExtension =
    OTHER_IMAGE_EXTENSIONS.test(existing) || getBlobSafeMimeType(existingType) === existingType;

  const subtype = safeType.slice('image/'.length);
  const extension = subtype === 'jpeg' ? 'jpg' : subtype.replace(/-sequence$/, 's');
  const candidate = hasImageExtension ? label : `${label}.${extension}`;
  // Android strips leading dots and stages a single component of at most 255 bytes.
  if (
    /^[.\s]*\.[^.]+$|[/\\\p{Cc}]/u.test(candidate) ||
    new TextEncoder().encode(candidate).length > 255
  ) {
    return `image.${extension}`;
  }
  return candidate;
};
