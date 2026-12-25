import { isRecord } from '../lib/isRecord';

export const utf8Bytes = (value: string) => new TextEncoder().encode(value).byteLength;
export const envelopeBytes = (value: unknown) => utf8Bytes(JSON.stringify(value));

export const encodeBase64 = (bytes: Uint8Array): string => {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
};

export const decodeBase64 = (value: unknown, max: number) => {
  if (
    typeof value !== 'string' ||
    value.length > Math.ceil(max / 3) * 4 ||
    value.length % 4 ||
    /[^A-Za-z0-9+/=]/.test(value)
  )
    return undefined;
  try {
    const binary = atob(value);
    if (binary.length > max || btoa(binary) !== value) return undefined;
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return undefined;
  }
};

export const onlyKeys = (value: Record<string, unknown>, fields: readonly string[]) =>
  Object.keys(value).every((key) => fields.includes(key));
export const intIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
// eslint-disable-next-line no-control-regex
export const hasControls = (value: string) => /[\x00-\x1f\x7f]/.test(value);

export type EncryptedHttpBody = {
  v: 'v2';
  url: string;
  key: JsonWebKey;
  iv: string;
  hashes: { sha256: string };
  mimetype: 'application/octet-stream';
  size: number;
};

export const decodeUnpaddedBase64 = (value: unknown, bytes: number, urlSafe = false) => {
  if (
    typeof value !== 'string' ||
    value.length !== Math.ceil((bytes * 4) / 3) ||
    (urlSafe ? /[^A-Za-z0-9_-]/ : /[^A-Za-z0-9+/]/).test(value)
  )
    return undefined;
  const standard = urlSafe ? value.replace(/-/g, '+').replace(/_/g, '/') : value;
  return decodeBase64(standard.padEnd(Math.ceil(standard.length / 4) * 4, '='), bytes);
};

export const parseEncryptedHttpBody = (
  value: unknown,
  maxBytes: number
): EncryptedHttpBody | undefined => {
  if (!isRecord(value) || !onlyKeys(value, ['v', 'url', 'key', 'iv', 'hashes', 'mimetype', 'size']))
    return undefined;
  const { v, url, key, iv, hashes, mimetype, size } = value;
  if (
    v !== 'v2' ||
    mimetype !== 'application/octet-stream' ||
    !intIn(size, 1, maxBytes) ||
    typeof url !== 'string' ||
    url.length > 1024 ||
    hasControls(url) ||
    !/^mxc:\/\/[^\s/?#@\\]+\/[^\s/?#\\]+$/.test(url) ||
    url
      .slice('mxc://'.length)
      .split('/')
      .some((segment) => /^\.{1,2}$/.test(segment))
  )
    return undefined;
  if (
    !isRecord(key) ||
    !onlyKeys(key, ['kty', 'key_ops', 'alg', 'k', 'ext']) ||
    key.kty !== 'oct' ||
    key.alg !== 'A256CTR' ||
    key.ext !== true ||
    !Array.isArray(key.key_ops) ||
    key.key_ops.some((op) => typeof op !== 'string') ||
    !key.key_ops.includes('encrypt') ||
    !key.key_ops.includes('decrypt') ||
    !decodeUnpaddedBase64(key.k, 32, true)
  )
    return undefined;
  if (
    !isRecord(hashes) ||
    !onlyKeys(hashes, ['sha256']) ||
    !decodeUnpaddedBase64(hashes.sha256, 32)
  )
    return undefined;
  const counter = decodeUnpaddedBase64(iv, 16);
  if (!counter || counter.subarray(8).some(Boolean)) return undefined;
  return value as EncryptedHttpBody;
};
