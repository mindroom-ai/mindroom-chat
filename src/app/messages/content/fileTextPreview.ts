import type { StructuredTextKind } from '../../navigation/attachmentTabs';

import { FALLBACK_MIMETYPE, getFileNameExt, getMimeTypeBase } from '../../lib/mimeTypes';

// Match the grammars bundled in ReactPrism.tsx, plus common files best shown as plain text.
const LANGUAGE_BY_EXTENSION = new Map(
  Object.entries({
    html: 'html htm xhtml',
    xml: 'xml svg xsl xslt xsd rss atom mathml ssml',
    css: 'css',
    javascript: 'js mjs cjs',
    jsx: 'jsx',
    typescript: 'ts mts cts',
    tsx: 'tsx',
    json: 'json jsonc jsonl ndjson',
    yaml: 'yaml yml',
    toml: 'toml',
    ini: 'ini',
    bash: 'sh bash zsh ksh',
    'shell-session': 'shell-session sh-session shellsession console',
    powershell: 'ps1 psm1 psd1',
    python: 'py pyi pyw',
    markdown: 'md markdown',
    diff: 'diff patch',
    docker: 'dockerfile containerfile',
    makefile: 'mk mak make makefile',
    nix: 'nix',
    sql: 'sql',
    graphql: 'graphql gql graphqls',
    scss: 'scss',
    c: 'c h',
    cpp: 'cpp cc cxx c++ hpp hh hxx h++',
    csharp: 'cs csx',
    java: 'java',
    kotlin: 'kt kts',
    swift: 'swift',
    go: 'go',
    rust: 'rs',
    ruby: 'rb rake gemspec',
    php: 'php phtml',
    lua: 'lua',
    r: 'r',
    haskell: 'hs lhs',
    elixir: 'ex exs',
    plaintext: 'txt text log csv tsv env gitignore dockerignore rst cfg conf properties',
  }).flatMap(([language, extensions]) =>
    extensions.split(' ').map((extension) => [extension, language] as const)
  )
);

const LANGUAGE_BY_FILENAME = new Map([
  ['makefile', 'makefile'],
  ['gnumakefile', 'makefile'],
  ['bsdmakefile', 'makefile'],
  ['makefile.am', 'makefile'],
  ['makefile.in', 'makefile'],
  ['dockerfile', 'docker'],
  ['containerfile', 'docker'],
  ['gemfile', 'ruby'],
  ['rakefile', 'ruby'],
  ['.bashrc', 'bash'],
  ['.bash_profile', 'bash'],
  ['.profile', 'bash'],
  ['.zshrc', 'bash'],
  ['.zprofile', 'bash'],
  ['.editorconfig', 'ini'],
  ['.gitconfig', 'ini'],
  ['.gitmodules', 'ini'],
  ['.npmrc', 'ini'],
  ['.env', 'plaintext'],
  ['.gitignore', 'plaintext'],
  ['.dockerignore', 'plaintext'],
  ['.gitattributes', 'plaintext'],
  ['readme', 'plaintext'],
  ['license', 'plaintext'],
  ['changelog', 'plaintext'],
]);

const LANGUAGE_BY_TEXT_MIME_TYPE = new Map([
  ['application/json', 'json'],
  ['application/x-ndjson', 'json'],
  ['application/jsonl', 'json'],
  ['application/csv', 'plaintext'],
  ['application/ld+json', 'json'],
  ['application/xml', 'xml'],
  ['application/x-yaml', 'yaml'],
  ['application/yaml', 'yaml'],
  ['application/javascript', 'javascript'],
  ['application/x-javascript', 'javascript'],
  ['application/typescript', 'typescript'],
  // These types were already previewable without a MIME-only highlighting language.
  ['application/x-sh', 'plaintext'],
  ['application/toml', 'plaintext'],
  ['application/sql', 'sql'],
  ['application/x-diff', 'diff'],
  ['application/x-patch', 'diff'],
  ['application/graphql', 'graphql'],
  // SVG is eligible only for the escaped source viewer, never for media rendering.
  ['image/svg+xml', 'xml'],
  ['text/css', 'css'],
  ['text/html', 'html'],
  ['text/markdown', 'markdown'],
  ['text/x-markdown', 'markdown'],
  ['text/diff', 'diff'],
  ['text/x-diff', 'diff'],
  ['text/patch', 'diff'],
  ['text/x-patch', 'diff'],
  ['text/graphql', 'graphql'],
]);

const FILENAME_FALLBACK_MIME_TYPES = new Set([
  '',
  FALLBACK_MIMETYPE,
  'application/unknown',
  // Some systems use this MIME type for Rust's .rs extension.
  'application/rls-services+xml',
]);

const MIME_LANGUAGE_SUFFIXES = ['json', 'xml', 'yaml', 'javascript', 'typescript', 'sql', 'python'];

const getBaseMimeType = (mimeType: unknown): string =>
  typeof mimeType === 'string' ? getMimeTypeBase(mimeType) : '';

const getExtension = (fileName: unknown): string =>
  typeof fileName === 'string' ? getFileNameExt(fileName.toLowerCase()) : '';

const isGenericTextMime = (mime: string): boolean =>
  mime === 'text/plain' || FILENAME_FALLBACK_MIME_TYPES.has(mime);

export type { StructuredTextKind } from '../../navigation/attachmentTabs';
export const MAX_XLSX_PREVIEW_BYTES = 25 * 1024 * 1024;
export const MAX_HTML_PREVIEW_BYTES = 25 * 1024 * 1024;
// All source previews, including HTML Raw and Copy All, enforce this limit before decoding.
export const MAX_TEXT_PREVIEW_BYTES = 10 * 1024 * 1024;

export function getStructuredTextKind(
  fileName: unknown,
  mimeType: unknown
): StructuredTextKind | undefined {
  const mime = getBaseMimeType(mimeType);
  if (mime === 'text/csv' || mime === 'application/csv' || mime === 'text/x-csv') return 'csv';
  if (mime === 'text/tab-separated-values') return 'tsv';
  const ext = getExtension(fileName);
  const generic = isGenericTextMime(mime);
  if (
    mime === 'application/x-ndjson' ||
    mime === 'application/jsonl' ||
    ((ext === 'jsonl' || ext === 'ndjson') && (mime === 'application/json' || generic))
  )
    return 'jsonl';
  if (
    ext !== 'jsonc' &&
    (mime === 'application/json' || mime === 'application/ld+json' || (ext === 'json' && generic))
  )
    return 'json';
  if (ext === 'csv' && (mime === 'application/vnd.ms-excel' || generic)) return 'csv';
  if (ext === 'tsv' && generic) return 'tsv';
  return undefined;
}

export const isXlsxFile = (fileName: unknown, mimeType: unknown): boolean => {
  const mime = getBaseMimeType(mimeType);
  return (
    mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
    (getExtension(fileName) === 'xlsx' &&
      (FILENAME_FALLBACK_MIME_TYPES.has(mime) || mime === 'application/zip'))
  );
};

const getFileNameLanguage = (fileName: unknown): string | undefined => {
  if (typeof fileName !== 'string') return undefined;
  const name = fileName.toLowerCase();
  const language =
    LANGUAGE_BY_FILENAME.get(name) ?? LANGUAGE_BY_EXTENSION.get(getFileNameExt(name));
  if (language) return language;
  if (name.startsWith('.env.')) return 'plaintext';
  if (name.startsWith('dockerfile.') || name.startsWith('containerfile.')) return 'docker';
  return undefined;
};

/** Highlighting language for escaped source, preferring a known filename over the MIME type. */
export const getFileLanguageName = (fileName: unknown, mimeType: unknown): string => {
  const base = getBaseMimeType(mimeType);
  return (
    getFileNameLanguage(fileName) ??
    LANGUAGE_BY_TEXT_MIME_TYPE.get(base) ??
    MIME_LANGUAGE_SUFFIXES.find((suffix) => base.endsWith(suffix)) ??
    'plaintext'
  );
};

/** Whether the declared type or a fallback filename makes this eligible for a source preview. */
export const isTextPreviewableFile = (fileName: unknown, mimeType: unknown): boolean => {
  const base = getBaseMimeType(mimeType);
  return (
    base.startsWith('text/') ||
    (base === 'application/vnd.ms-excel' && getExtension(fileName) === 'csv') ||
    LANGUAGE_BY_TEXT_MIME_TYPE.has(base) ||
    (FILENAME_FALLBACK_MIME_TYPES.has(base) && getFileNameLanguage(fileName) !== undefined)
  );
};

/** Whether the attachment can be read as Markdown, not just shown as escaped source. */
export const isMarkdownFile = (fileName: unknown, mimeType: unknown): boolean => {
  if (!isTextPreviewableFile(fileName, mimeType)) return false;
  const base = getBaseMimeType(mimeType);
  const nameLang = getFileNameLanguage(fileName);
  const mimeLang = LANGUAGE_BY_TEXT_MIME_TYPE.get(base);
  return (
    (nameLang === 'markdown' && (mimeLang === 'markdown' || isGenericTextMime(base))) ||
    (mimeLang === 'markdown' && (nameLang === undefined || nameLang === 'plaintext'))
  );
};

/** Whether the attachment can render as HTML, rather than only showing escaped source. */
export const isHtmlFile = (fileName: unknown, mimeType: unknown): boolean => {
  if (!isTextPreviewableFile(fileName, mimeType)) return false;
  const base = getBaseMimeType(mimeType);
  const nameLang = getFileNameLanguage(fileName);
  const extension = getExtension(fileName);
  return (
    ((extension === 'html' || extension === 'htm') &&
      (base === 'text/html' || isGenericTextMime(base))) ||
    (base === 'text/html' && (nameLang === undefined || nameLang === 'plaintext'))
  );
};

const NUL_SNIFF_BYTES = 8192;

const previewEncoding = (prefix: Uint8Array): string | undefined => {
  // UTF-16 text commonly contains zero bytes. Check the BOM before sniffing for binary data.
  if (prefix[0] === 0xff && prefix[1] === 0xfe) return 'utf-16le';
  if (prefix[0] === 0xfe && prefix[1] === 0xff) return 'utf-16be';
  return prefix.includes(0) ? undefined : 'utf-8';
};

/** Decode a source preview, or return undefined if a NUL in the prefix suggests binary data. */
export const decodeInlinePreviewText = (bytes: ArrayBuffer): string | undefined => {
  const encoding = previewEncoding(
    new Uint8Array(bytes, 0, Math.min(bytes.byteLength, NUL_SNIFF_BYTES))
  );
  return encoding && new TextDecoder(encoding).decode(bytes);
};

export async function readPreviewText(blob: Blob): Promise<string> {
  const text = decodeInlinePreviewText(await blob.arrayBuffer());
  if (text === undefined) throw new Error('Not a text attachment');
  return text;
}

/** Admit text attachments without reading or decoding the rest of the HTML in Chat. */
export async function readHtmlPreviewBlob(blob: Blob): Promise<Blob | undefined> {
  const prefix = new Uint8Array(await blob.slice(0, NUL_SNIFF_BYTES).arrayBuffer());
  return previewEncoding(prefix) ? blob : undefined;
}
