import { isMindroomRead } from '../lib/mindroomHttp';
import { isRecord } from '../lib/isRecord';
import { isHttpMethod } from './isMatrixHttpRoute';
import {
  parseRequestHeaders,
  parseResponseHeaders,
  validHttpPath,
  validQuery,
} from './matrixHttpFields';
import {
  decodeBase64,
  envelopeBytes,
  intIn,
  onlyKeys,
  parseEncryptedHttpBody,
  type EncryptedHttpBody,
} from './matrixHttpEncoding';

const HTTP_PROTOCOL_VERSION = 1;
export const HTTP_HELLO_REQUEST_TYPE = 'io.mindroom.http.hello.request';
export const HTTP_HELLO_RESPONSE_TYPE = 'io.mindroom.http.hello.response';
export const HTTP_REQUEST_TYPE = 'io.mindroom.http.request';
export const HTTP_CANCEL_TYPE = 'io.mindroom.http.cancel';
export const HTTP_RESPONSE_TYPE = 'io.mindroom.http.response';
const MAX_INLINE_BODY_BYTES = 24_576;
const MAX_ENVELOPE_JSON_BYTES = 40_960;
const MAX_MXC_BODY_BYTES = 8 * 1024 * 1024;
export const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 75_000;
export const HELLO_TIMEOUT_MS = 15_000;
export const MXC_IO_MAX_TIMEOUT_MS = 30_000;

export { isHttpMethod };

export const ERROR_CODES = {
  unsupported_version: [0, false],
  invalid_request: [400, false],
  epoch_mismatch: [409, true],
  request_expired: [0, false],
  unavailable: [503, true],
  rate_limited: [429, true],
  overloaded: [503, true],
  timeout: [0, false],
  body_too_large: [413, false],
  mxc_download_failed: [502, true],
  mxc_decrypt_failed: [400, false],
  mxc_upload_failed: [502, true],
  internal_error: [500, true],
} as const;
type ErrorCode = keyof typeof ERROR_CODES;
/** A remote 413 can describe the response, after the handler already ran. */
export const handlerMayHaveRun = (code: ErrorCode) =>
  ['timeout', 'body_too_large', 'mxc_upload_failed', 'internal_error'].includes(code);
type HttpError = { code: ErrorCode; message: string; retryable: boolean; retry_after_ms?: number };
type Correlation = { v: 1; request_id: string };
type HttpCapabilities = {
  http: true;
  mxc: boolean;
  max_inline_bytes: number;
  max_envelope_json_bytes: number;
  max_mxc_bytes: number;
  max_timeout_ms: number;
};
export type HelloResponse = Correlation & {
  epoch: string;
  server_time_ms: number;
  capabilities: HttpCapabilities;
};
type Body = { body_b64?: string; body_mxc?: EncryptedHttpBody };
export type HttpRequest = Correlation &
  Body & {
    method: string;
    path: string;
    query?: string;
    headers?: Record<string, string>;
    epoch?: string;
    expires_at_ms?: number;
    timeout_ms?: number;
  };

const correlated = (value: Record<string, unknown>) =>
  value.v === HTTP_PROTOCOL_VERSION &&
  typeof value.request_id === 'string' &&
  /^[A-Za-z0-9._-]{1,128}$/.test(value.request_id);
const epochString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 64;
export const correlation = (requestId = crypto.randomUUID()): Correlation => ({
  v: HTTP_PROTOCOL_VERSION,
  request_id: requestId,
});
export const parseHelloRequest = (value: unknown) => {
  if (
    !isRecord(value) ||
    !correlated(value) ||
    !onlyKeys(value, ['v', 'request_id', 'scope', 'room_id']) ||
    (value.scope !== 'room' && value.scope !== 'agent') ||
    typeof value.room_id !== 'string' ||
    !value.room_id.startsWith('!') ||
    value.room_id.length > 1024
  )
    return undefined;
  return value;
};

export const parseHelloResponse = (value: unknown): HelloResponse | undefined => {
  if (
    !isRecord(value) ||
    !correlated(value) ||
    !onlyKeys(value, ['v', 'request_id', 'epoch', 'server_time_ms', 'capabilities']) ||
    typeof value.epoch !== 'string' ||
    !/^ep_[a-f0-9]{32}$/.test(value.epoch) ||
    !Number.isSafeInteger(value.server_time_ms)
  )
    return undefined;
  const caps = value.capabilities;
  if (
    !isRecord(caps) ||
    !onlyKeys(caps, [
      'http',
      'mxc',
      'max_inline_bytes',
      'max_envelope_json_bytes',
      'max_mxc_bytes',
      'max_timeout_ms',
    ]) ||
    caps.http !== true ||
    typeof caps.mxc !== 'boolean' ||
    !intIn(caps.max_inline_bytes, 1, MAX_INLINE_BODY_BYTES) ||
    !intIn(caps.max_envelope_json_bytes, 4096, MAX_ENVELOPE_JSON_BYTES) ||
    !intIn(caps.max_mxc_bytes, caps.mxc ? 1 : 0, caps.mxc ? MAX_MXC_BODY_BYTES : 0) ||
    !intIn(caps.max_timeout_ms, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
  )
    return undefined;
  return value as HelloResponse;
};

const nullBody = (status: number, method: string) =>
  method === 'HEAD' || [204, 205, 304].includes(status);

const parseBody = (value: Record<string, unknown>, caps: HttpCapabilities, omitted: boolean) => {
  if ('body_b64' in value) {
    if (omitted || 'body_mxc' in value) return undefined;
    const bytes = decodeBase64(value.body_b64, caps.max_inline_bytes);
    return bytes && { bytes };
  }
  if ('body_mxc' in value) {
    if (omitted || !caps.mxc) return undefined;
    const media = parseEncryptedHttpBody(value.body_mxc, caps.max_mxc_bytes);
    return media && { media };
  }
  return {};
};

export const requestError = (
  value: unknown,
  caps: HttpCapabilities,
  now: number,
  freshEpoch?: string
): ErrorCode | undefined => {
  if (!isRecord(value) || value.v !== HTTP_PROTOCOL_VERSION) return 'unsupported_version';
  if (
    !correlated(value) ||
    !onlyKeys(value, [
      'v',
      'request_id',
      'method',
      'path',
      'query',
      'headers',
      'epoch',
      'expires_at_ms',
      'timeout_ms',
      'body_b64',
      'body_mxc',
    ]) ||
    typeof value.method !== 'string' ||
    !isHttpMethod(value.method) ||
    typeof value.path !== 'string' ||
    !validHttpPath(value.path)
  )
    return 'invalid_request';
  const read = isMindroomRead(value.method);
  if (
    ('query' in value && !validQuery(value.query)) ||
    ('headers' in value && !parseRequestHeaders(value.headers)) ||
    (('epoch' in value || !read) && !epochString(value.epoch)) ||
    ('timeout_ms' in value && !Number.isSafeInteger(value.timeout_ms)) ||
    !parseBody(value, caps, read) ||
    envelopeBytes(value) > caps.max_envelope_json_bytes
  )
    return 'invalid_request';
  const expiry = value.expires_at_ms;
  if (('expires_at_ms' in value || !read) && !intIn(expiry, Number.MIN_SAFE_INTEGER, now + 85_000))
    return 'invalid_request';
  if (freshEpoch && value.epoch !== undefined && value.epoch !== freshEpoch)
    return 'epoch_mismatch';
  return typeof expiry === 'number' && now > expiry + 5000 ? 'request_expired' : undefined;
};

type HttpReply = { requestId: string; epoch: string } & (
  | {
      status: number;
      headers: Record<string, string>;
      bytes?: Uint8Array<ArrayBuffer>;
      media?: EncryptedHttpBody;
      error?: never;
    }
  | { error: HttpError; status?: never; headers?: never; bytes?: never; media?: never }
);

export const parseHttpResponse = (
  value: unknown,
  caps: HttpCapabilities,
  method: string
): HttpReply | undefined => {
  if (
    !isRecord(value) ||
    !correlated(value) ||
    !epochString(value.epoch) ||
    envelopeBytes(value) > caps.max_envelope_json_bytes
  )
    return undefined;
  const common = { requestId: value.request_id as string, epoch: value.epoch };
  if ('error' in value) {
    const error = value.error;
    if (
      !onlyKeys(value, ['v', 'request_id', 'epoch', 'error']) ||
      !isRecord(error) ||
      !onlyKeys(error, ['code', 'message', 'retryable', 'retry_after_ms']) ||
      typeof error.code !== 'string' ||
      !Object.hasOwn(ERROR_CODES, error.code) ||
      typeof error.message !== 'string' ||
      error.retryable !== ERROR_CODES[error.code as ErrorCode][1] ||
      ('retry_after_ms' in error && !intIn(error.retry_after_ms, 1, 300_000))
    )
      return undefined;
    return { ...common, error: error as HttpError };
  }
  if (
    !onlyKeys(value, ['v', 'request_id', 'epoch', 'status', 'headers', 'body_b64', 'body_mxc']) ||
    !intIn(value.status, 200, 599)
  )
    return undefined;
  const status = value.status;
  const headers = parseResponseHeaders(value.headers);
  const body = parseBody(value, caps, nullBody(status, method));
  if (!headers || !body) return undefined;
  const location = headers.location;
  if (location !== undefined && !(status >= 300 && status < 400 && /^\/(?![/\\])/.test(location)))
    delete headers.location;
  headers['cache-control'] = 'no-store';
  return { ...common, status, headers, ...body };
};
