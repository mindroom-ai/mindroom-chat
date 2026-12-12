import type { RoomFilesQuota, VersionInfo } from './types';

const TEXT_LANGUAGES: Record<string, string> = {
  txt: 'text',
  log: 'text',
  csv: 'text',
  tsv: 'text',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  js: 'javascript',
  mjs: 'javascript',
  ts: 'typescript',
  tsx: 'tsx',
  jsx: 'jsx',
  css: 'css',
  py: 'python',
  rs: 'rust',
  go: 'go',
  sh: 'bash',
  sql: 'sql',
  xml: 'markup',
  toml: 'toml',
  rb: 'ruby',
  java: 'java',
  c: 'c',
  cpp: 'cpp',
  h: 'c',
  cs: 'csharp',
  diff: 'diff',
};
const RASTER_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'image/tiff',
]);
const RASTER_EXTS: Record<string, string> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
};
const MAX_BLOB_PREVIEW_BYTES = 16 * 1024 * 1024;

export type PreviewKind =
  | { kind: 'binary' | 'pdf' | 'video' | 'audio' }
  | { kind: 'image'; mime: string }
  | { kind: 'text' | 'markdown' | 'html'; lang: string };

export function classifyPreview(
  name: string,
  version: Pick<VersionInfo, 'size_bytes' | 'mime_type'>,
  quota: RoomFilesQuota
): PreviewKind {
  const ext = /\.([^.]+)$/.exec(name.toLowerCase())?.[1] ?? '';
  const mime = version.mime_type.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const generic = mime === '' || mime === 'application/octet-stream';
  const withinBlobLimit =
    version.size_bytes <= Math.min(quota.max_file_bytes, MAX_BLOB_PREVIEW_BYTES);
  const inline = version.size_bytes <= quota.max_inline_bytes;
  // Never render a user-supplied SVG as an image, even if its name ends in a raster extension.
  if (mime === 'image/svg+xml' || ext === 'svg' || ext === 'svgz') return { kind: 'binary' };
  if (ext === 'md' || ext === 'markdown' || mime === 'text/markdown')
    return inline ? { kind: 'markdown', lang: 'markdown' } : { kind: 'binary' };
  if (ext === 'html' || ext === 'htm' || mime === 'text/html')
    return inline ? { kind: 'html', lang: 'markup' } : { kind: 'binary' };
  if (mime === 'application/pdf' || (generic && ext === 'pdf'))
    return { kind: withinBlobLimit ? 'pdf' : 'binary' };
  const raster = RASTER_MIMES.has(mime)
    ? mime
    : generic && Object.hasOwn(RASTER_EXTS, ext)
      ? RASTER_EXTS[ext]
      : undefined;
  if (raster) return withinBlobLimit ? { kind: 'image', mime: raster } : { kind: 'binary' };
  if (mime.startsWith('video/') || (generic && /^(mp4|webm|mov|m4v)$/.test(ext)))
    return { kind: 'video' };
  if (mime.startsWith('audio/') || (generic && /^(mp3|ogg|opus|wav|m4a|flac)$/.test(ext)))
    return { kind: 'audio' };
  const lang = Object.hasOwn(TEXT_LANGUAGES, ext)
    ? TEXT_LANGUAGES[ext]
    : /(?:\/|\+)json$/.test(mime)
      ? 'json'
      : /\/(?:x-)?yaml$/.test(mime)
        ? 'yaml'
        : mime.startsWith('text/')
          ? 'text'
          : undefined;
  return inline && lang ? { kind: 'text', lang } : { kind: 'binary' };
}
