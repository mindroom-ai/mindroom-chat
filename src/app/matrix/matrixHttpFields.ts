import { isRecord } from '../lib/isRecord';
import { hasControls, utf8Bytes } from './matrixHttpEncoding';

const REQUEST_HEADER_ALLOWLIST = [
  'accept',
  'accept-language',
  'content-type',
  'if-match',
  'if-none-match',
  'if-modified-since',
  'if-unmodified-since',
  'range',
  'x-request-id',
];
const RESPONSE_HEADER_ALLOWLIST = [
  'content-type',
  'content-disposition',
  'cache-control',
  'etag',
  'last-modified',
  'retry-after',
  'x-mindroom-config-generation',
  'x-request-id',
  'location',
];
export const validHttpPath = (path: string) =>
  path.startsWith('/api/') &&
  utf8Bytes(path) <= 2048 &&
  !hasControls(path) &&
  !/[?#\\]|%(?![a-f\d]{2})|%(?:2f|5c|[01][a-f\d]|7f)/i.test(path) &&
  !path
    .replace(/%2e/gi, '.')
    .split('/')
    .some((segment) => segment === '.' || segment === '..');
export const validQuery = (query: unknown) =>
  typeof query === 'string' &&
  utf8Bytes(query) <= 4096 &&
  !query.startsWith('?') &&
  !query.includes('#') &&
  !hasControls(query);
// Only audited client routes may put any payload into a durable decrypted to-device store.
export const isMatrixHttpRoute = (path: string) =>
  /^\/api\/(?:plugins|client\/triggers|calls\/v1\/rooms\/[^/]+\/agents|rooms\/[^/]+\/(?:workspaces|terminals|agents\/[^/]+\/(?:profile|terminals(?:\/[^/]+)?|workspace\/(?:entry|file|folder|move))|triggers(?:\/[^/]+)?)|composer\/v1\/(?:status|rewrite)|dictation\/v1\/(?:status|transcribe)|call-transcripts\/v1\/(?:rooms\/[^/]+\/call|calls\/[^/]+\/(?:leave|pause|speech)))$/.test(
    path
  );

const filterHeaders = (value: unknown, allow: readonly string[], strict: boolean) => {
  if (!isRecord(value)) return undefined;
  const headers: Record<string, string> = {};
  let size = 0;
  let count = 0;
  for (const [name, field] of Object.entries(value)) {
    if (!allow.includes(name)) {
      if (strict) return undefined;
      continue;
    }
    if (name === 'location' && typeof field === 'string' && hasControls(field)) continue;
    if (typeof field !== 'string' || hasControls(field)) return undefined;
    const bytes = utf8Bytes(field);
    size += name.length + bytes;
    if (bytes > 4096 || size > 8192 || ++count > 32) return undefined;
    headers[name] = field;
  }
  return headers;
};

export const requestHeaders = (init?: HeadersInit, contentType?: string) => {
  const entries =
    init instanceof Headers ? [...init] : Array.isArray(init) ? init : Object.entries(init ?? {});
  const headers = new Headers();
  for (const [name, value] of entries) {
    if (!REQUEST_HEADER_ALLOWLIST.includes(name.toLowerCase())) continue;
    if (hasControls(value)) return undefined;
    headers.append(name, value);
  }
  if (!headers.has('content-type') && contentType) headers.set('content-type', contentType);
  if (!headers.has('accept')) headers.set('accept', 'application/json');
  return filterHeaders(Object.fromEntries(headers), REQUEST_HEADER_ALLOWLIST, true);
};

export const parseRequestHeaders = (value: unknown) =>
  filterHeaders(value, REQUEST_HEADER_ALLOWLIST, true);
export const parseResponseHeaders = (value: unknown) =>
  filterHeaders(value, RESPONSE_HEADER_ALLOWLIST, false);
