import { describe, expect, it } from 'vitest';
import {
  decodeInlinePreviewText,
  getFileLanguageName,
  getStructuredTextKind,
  isXlsxFile,
  isHtmlFile,
  isMarkdownFile,
  isTextPreviewableFile,
} from './fileTextPreview';

const OCTET_STREAM = 'application/octet-stream';

const bundledLanguages = [
  ['sample.HTM', 'html'],
  ['sample.svg', 'xml'],
  ['sample.css', 'css'],
  ['sample.cjs', 'javascript'],
  ['sample.jsx', 'jsx'],
  ['sample.mts', 'typescript'],
  ['sample.tsx', 'tsx'],
  ['sample.json', 'json'],
  ['sample.yml', 'yaml'],
  ['sample.toml', 'toml'],
  ['sample.ini', 'ini'],
  ['sample.sh', 'bash'],
  ['sample.sh-session', 'shell-session'],
  ['sample.ps1', 'powershell'],
  ['sample.py', 'python'],
  ['sample.md', 'markdown'],
  ['sample.diff', 'diff'],
  ['sample.patch', 'diff'],
  ['sample.dockerfile', 'docker'],
  ['sample.mk', 'makefile'],
  ['sample.nix', 'nix'],
  ['sample.sql', 'sql'],
  ['sample.gql', 'graphql'],
  ['sample.scss', 'scss'],
  ['sample.c', 'c'],
  ['sample.hpp', 'cpp'],
  ['sample.cs', 'csharp'],
  ['sample.java', 'java'],
  ['sample.kts', 'kotlin'],
  ['sample.swift', 'swift'],
  ['sample.go', 'go'],
  ['sample.rs', 'rust'],
  ['sample.rb', 'ruby'],
  ['sample.php', 'php'],
  ['sample.lua', 'lua'],
  ['sample.R', 'r'],
  ['sample.hs', 'haskell'],
  ['sample.exs', 'elixir'],
  ['Makefile', 'makefile'],
  ['GNUmakefile', 'makefile'],
  ['Dockerfile', 'docker'],
  ['Containerfile.preview', 'docker'],
  ['.bashrc', 'bash'],
  ['.editorconfig', 'ini'],
] as const;

describe('getFileLanguageName', () => {
  it.each(bundledLanguages)('recognizes %s as %s with generic MIME', (name, language) => {
    expect(getFileLanguageName(name, OCTET_STREAM)).toBe(language);
    expect(isTextPreviewableFile(name, OCTET_STREAM)).toBe(true);
  });

  it.each(['constructor', '__proto__', 'toString', 'hasOwnProperty'])(
    'ignores prototype names such as %s',
    (key) => {
      expect(getFileLanguageName(`sample.${key}`, 'text/plain')).toBe('plaintext');
      expect(getFileLanguageName(`sample.${key}`, 'application/json')).toBe('json');
      expect(isTextPreviewableFile(`sample.${key}`, OCTET_STREAM)).toBe(false);
      expect(isTextPreviewableFile('sample', key)).toBe(false);
    }
  );

  it.each([
    ['application/javascript', 'javascript'],
    ['application/x-javascript', 'javascript'],
    ['text/javascript; charset=utf-8', 'javascript'],
    ['application/typescript', 'typescript'],
    ['application/sql', 'sql'],
    ['text/x-sql', 'sql'],
    ['text/x-python', 'python'],
    ['text/css', 'css'],
    ['TEXT/HTML', 'html'],
    ['text/markdown', 'markdown'],
    ['text/x-markdown', 'markdown'],
    ['application/vnd.example+json', 'json'],
    ['application/vnd.example+xml', 'xml'],
    ['application/vnd.example+yaml', 'yaml'],
    ['text/plain', 'plaintext'],
    [OCTET_STREAM, 'plaintext'],
  ])('falls back from an unknown extension to %s', (mimeType, language) => {
    expect(getFileLanguageName('sample.unlisted', mimeType)).toBe(language);
  });

  it.each(['text/css', 'text/html', 'text/markdown', 'text/x-markdown', 'application/json'])(
    'keeps .txt source plain with MIME %s',
    (mimeType) => {
      expect(getFileLanguageName('notes.txt', mimeType)).toBe('plaintext');
    }
  );

  it('prefers a known extension and tolerates missing or malformed metadata', () => {
    expect(getFileLanguageName('sample.py', 'application/javascript')).toBe('python');
    expect(getFileLanguageName(null, 'application/yaml')).toBe('yaml');
    expect(getFileLanguageName('sample.py', {})).toBe('python');
    expect(getFileLanguageName(null, {})).toBe('plaintext');
  });
});

describe('isTextPreviewableFile', () => {
  it.each([
    'sample.txt',
    'sample.log',
    'sample.csv',
    'sample.tsv',
    'sample.rst',
    'sample.env',
    '.env',
    '.env.preview',
    '.gitignore',
  ])('recognizes %s as plain text', (name) => {
    expect(isTextPreviewableFile(name, OCTET_STREAM)).toBe(true);
    expect(getFileLanguageName(name, OCTET_STREAM)).toBe('plaintext');
  });

  it.each([
    [' TEXT/PLAIN ; Charset=UTF-8 ', 'plaintext'],
    ['application/ld+json', 'json'],
    ['application/x-sh', 'plaintext'],
    ['application/toml', 'plaintext'],
    ['application/x-diff', 'diff'],
    ['Application/X-Patch; charset=utf-8', 'diff'],
    ['application/graphql', 'graphql'],
    ['IMAGE/SVG+XML; charset=utf-8', 'xml'],
  ])('allows %s by MIME alone as source', (mimeType, language) => {
    expect(isTextPreviewableFile(undefined, mimeType)).toBe(true);
    expect(getFileLanguageName(undefined, mimeType)).toBe(language);
  });

  it.each([
    '',
    undefined,
    {},
    ' APPLICATION/UNKNOWN; charset=utf-8 ',
    'application/rls-services+xml',
  ])('uses the filename only as a fallback for %s', (mimeType) => {
    expect(isTextPreviewableFile('sample.rs', mimeType)).toBe(true);
    expect(isTextPreviewableFile('sample.unlisted', mimeType)).toBe(false);
    expect(isTextPreviewableFile(null, mimeType)).toBe(false);
  });

  it.each(['application/pdf', 'image/bmp', 'application/zip', 'application/vnd.example+json'])(
    'does not override an explicit unlisted type %s',
    (mimeType) => {
      expect(isTextPreviewableFile('sample.txt', mimeType)).toBe(false);
    }
  );
});

describe('isMarkdownFile', () => {
  it.each([
    ['release-notes.md', OCTET_STREAM, true],
    ['guide.MARKDOWN', 'text/plain', true],
    ['guide.markdown', undefined, true],
    ['README', 'text/markdown', true],
    ['guide.md', 'TEXT/X-MARKDOWN; charset=utf-8', true],
    ['notes.txt', 'text/markdown', true],
    ['notes.txt', 'text/x-markdown', true],
    ['notes.txt', 'application/json', false],
    ['script.py', 'text/markdown', false],
    ['config.json', 'text/markdown', false],
    ['guide.md', 'text/html', false],
    ['guide.md', 'application/pdf', false],
    ['notes.txt', 'text/plain', false],
    [null, {}, false],
  ] as const)('checks %s with MIME %s', (name, mime, markdown) => {
    expect(isMarkdownFile(name, mime)).toBe(markdown);
  });
});

describe('isHtmlFile', () => {
  it.each([
    ['quarterly-report.html', OCTET_STREAM, true],
    ['quarterly-report.HTM', 'text/plain', true],
    ['quarterly-report.htm', ' TEXT/HTML; charset=UTF-8 ', true],
    ['quarterly-report.html', undefined, true],
    ['quarterly-report', 'text/html', true],
    ['quarterly-report.txt', 'text/html', true],
    ['guide.md', 'text/html', false],
    ['script.py', 'text/html', false],
    ['diagram.svg', 'text/html', false],
    ['page.xhtml', 'text/html', false],
    ['page.xhtml', OCTET_STREAM, false],
    ['quarterly-report.html', 'text/markdown', false],
    ['quarterly-report.html', 'application/pdf', false],
    ['quarterly-report.html', 'image/png', false],
    ['quarterly-report.txt', 'text/plain', false],
    [null, {}, false],
  ] as const)('checks %s with MIME %s', (name, mime, html) => {
    expect(isHtmlFile(name, mime)).toBe(html);
    if (html) expect(isTextPreviewableFile(name, mime)).toBe(true);
  });
});

describe('decodeInlinePreviewText', () => {
  it('decodes UTF-8, including an empty file', () => {
    expect(decodeInlinePreviewText(new ArrayBuffer(0))).toBe('');
    const bytes = new TextEncoder().encode('\uFEFFcafé 水');
    expect(decodeInlinePreviewText(bytes.buffer)).toBe('café 水');
  });

  it('rejects a BMP header and does not mistake a partial BOM for UTF-16', () => {
    const bmpHeader = new Uint8Array([0x42, 0x4d, 0x36, 0, 0, 0]);
    expect(decodeInlinePreviewText(bmpHeader.buffer)).toBeUndefined();
    expect(decodeInlinePreviewText(new Uint8Array([0xff, 0]).buffer)).toBeUndefined();
    expect(decodeInlinePreviewText(new Uint8Array([0xfe, 0]).buffer)).toBeUndefined();
  });

  it.each([
    ['little endian', [0xff, 0xfe, 0x41, 0x00, 0x34, 0x6c]],
    ['big endian', [0xfe, 0xff, 0x00, 0x41, 0x6c, 0x34]],
  ] as const)('decodes BOM-marked UTF-16 %s despite NUL bytes', (_, bytes) => {
    expect(decodeInlinePreviewText(new Uint8Array(bytes).buffer)).toBe('A水');
  });

  it('checks for NUL only within the first 8192 bytes', () => {
    const bytes = new Uint8Array(8193).fill(0x61);
    bytes[8192] = 0;
    expect(decodeInlinePreviewText(bytes.buffer)).toBe(`${'a'.repeat(8192)}\0`);
    bytes[8191] = 0;
    expect(decodeInlinePreviewText(bytes.buffer)).toBeUndefined();
  });
});

describe('structured attachment kinds', () => {
  it.each([
    ['table.tsv', ' TEXT/CSV ; charset=utf-8 ', 'csv'],
    ['table', 'application/csv', 'csv'],
    ['table', 'text/x-csv', 'csv'],
    ['table.csv', 'application/vnd.ms-excel', 'csv'],
    ['table.csv', OCTET_STREAM, 'csv'],
    ['table.csv', 'text/plain', 'csv'],
    ['table.xls', 'application/vnd.ms-excel', undefined],
    ['table.csv', 'text/tab-separated-values', 'tsv'],
    ['table.TSV', 'text/plain', 'tsv'],
    ['table.tsv', OCTET_STREAM, 'tsv'],
    ['table.tsv', 'image/png', undefined],
    ['report', 'application/json', 'json'],
    ['report.json', 'text/plain', 'json'],
    ['report.jsonc', 'application/json', undefined],
    ['report.json', 'application/vnd.example+json', undefined],
    ['report', 'application/x-ndjson', 'jsonl'],
    ['report', 'application/jsonl', 'jsonl'],
    ['report.ndjson', OCTET_STREAM, 'jsonl'],
    ['report.ndjson', 'application/json', 'jsonl'],
    ['report.jsonl', 'application/json', 'jsonl'],
  ] as const)('classifies %s with %s', (name, mime, kind) => {
    expect(getStructuredTextKind(name, mime)).toBe(kind);
    if (kind) expect(isTextPreviewableFile(name, mime)).toBe(true);
    if (name.endsWith('.csv') || name.toLowerCase().endsWith('.tsv'))
      expect(getFileLanguageName(name, mime)).toBe('plaintext');
    if (kind === 'jsonl') expect(getFileLanguageName(name, mime)).toBe('json');
  });

  it('accepts the Excel workbook MIME without an extension and does not open legacy Excel', () => {
    expect(
      isXlsxFile('report', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    ).toBe(true);
    expect(isXlsxFile('REPORT.XLSX', OCTET_STREAM)).toBe(true);
    expect(isXlsxFile('report.xls', 'application/vnd.ms-excel')).toBe(false);
    expect(isXlsxFile('report.xlsx', 'application/pdf')).toBe(false);
  });
});
