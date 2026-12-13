import type { LoadedImageOriginal } from '../imageOriginal';

export const loadedImage = (src: string): LoadedImageOriginal => ({
  src,
  downloadBlob: new Blob([src]),
});
