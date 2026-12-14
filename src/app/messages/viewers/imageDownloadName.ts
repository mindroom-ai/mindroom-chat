import { getBlobSafeMimeType, getFileNameExt } from '../../lib/mimeTypes';

// Keep these if already named, but do not infer them from an unrecognized or active type.
const OTHER_IMAGE_EXTENSIONS = new Set(['ico', 'jfif', 'jpe', 'jpg', 'svg', 'svgz', 'tif', 'tiff']);

/** Suggests a filename for an inline image whose alt text may be a description. */
export const getImageDownloadName = (fileName: string, mimeType: string): string => {
  const safeType = getBlobSafeMimeType(mimeType);
  if (!safeType.startsWith('image/')) return fileName;

  const existingExtension = getFileNameExt(fileName).toLowerCase();
  const existingType = `image/${existingExtension}`;
  if (
    OTHER_IMAGE_EXTENSIONS.has(existingExtension) ||
    getBlobSafeMimeType(existingType) === existingType
  ) {
    return fileName;
  }

  const subtype = safeType.slice('image/'.length);
  const extension = subtype === 'jpeg' ? 'jpg' : subtype.replace(/-sequence$/, '');
  const stem = fileName.trim();
  const candidate = `${stem}.${extension}`;
  // Android stages one file before showing the picker; NAME_MAX includes the suffix.
  if (/^[.\s]*$|[/\\\p{Cc}]/u.test(stem) || new TextEncoder().encode(candidate).length > 255) {
    return `image.${extension}`;
  }
  return candidate;
};
