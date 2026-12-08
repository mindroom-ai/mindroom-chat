import { requestHeaders } from './matrixHttpFields';
import { MatrixEvent } from 'matrix-js-sdk';
import { expect, it } from 'vitest';
import { MINDROOM_SERVER_EVENT, parseAgentServer } from '../computer/agentServer';
import {
  P1_DIRECT,
  P1_MATRIX,
  P2_REQUEST,
  P2_RESPONSE,
  P3_REQUEST,
  P4_REQUEST,
  P4_RESPONSE,
  P5_REQUEST,
  P6_MXC,
  P7_LOCATION,
  P7_NULL,
} from './matrixHttp.testFixtures';
import { normalizeRequestBody } from './matrixHttpMedia';
import { envelopeBytes, encodeBase64 } from './matrixHttpEncoding';
import {
  parseHelloRequest,
  parseHelloResponse,
  parseHttpResponse,
  requestError,
} from './matrixHttpProtocol';

const { capabilities: caps, server_time_ms: now, epoch } = P2_RESPONSE;
const parse = (value: unknown, method = 'GET') => parseHttpResponse(value, caps, method);
const check = (value: unknown, time = now) => requestError(value, caps, time, epoch);

it('P1: accepts the new hints and retains legacy direct semantics in both directions', () => {
  const state = (content: Record<string, unknown>) =>
    new MatrixEvent({
      type: MINDROOM_SERVER_EVENT,
      sender: '@mindroom_code:example.org',
      state_key: '@mindroom_code:example.org',
      content,
    });
  const legacy = { api_origin: P1_DIRECT.api_origin, computer: true, role: 'Helper' };
  // The old reader only read api_origin and computer. The room role remains unchanged as well.
  const oldProjection = ({ api_origin, computer, role }: typeof legacy) => ({
    api_origin,
    computer,
    role,
  });
  expect(oldProjection(P1_DIRECT)).toEqual(legacy);
  expect(parseAgentServer(state(legacy))).toMatchObject({
    apiUrl: legacy.api_origin,
    computer: true,
  });
  expect(parseAgentServer(state(P1_DIRECT))).toMatchObject({
    apiUrl: legacy.api_origin,
    computer: true,
    matrixHttp: { v: 1, deviceId: 'DEV1234567' },
  });
  expect(parseAgentServer(state(P1_MATRIX))).toMatchObject({
    apiUrl: undefined,
    matrixHttp: { v: 1, deviceId: 'DEV1234567' },
  });
});

it('P2 and P3: accepts both hello scopes and authenticated limits', () => {
  expect(parseHelloRequest(P2_REQUEST)).toEqual(P2_REQUEST);
  expect(parseHelloResponse(P2_RESPONSE)).toEqual(P2_RESPONSE);
  expect(parseHelloRequest(P3_REQUEST)).toEqual(P3_REQUEST);
});

it('P4 and P5: preserves encoded IDs, query, and fresh composer mutation', () => {
  expect(check(P4_REQUEST)).toBeUndefined();
  expect(check(P5_REQUEST)).toBeUndefined();
  expect(parse(P4_RESPONSE)).toMatchObject({
    status: 200,
    bytes: new TextEncoder().encode('{"name":"code"}'),
  });
});

it('P7: enforces null bodies and preserves a safe relative Location', () => {
  for (const [method, status] of [
    ['DELETE', 204],
    ['GET', 205],
    ['GET', 304],
    ['HEAD', 200],
  ] as const) {
    expect(parse({ ...P7_NULL, status }, method)).toEqual({
      requestId: P7_NULL.request_id,
      epoch,
      status,
      headers: P7_NULL.headers,
    });
    expect(parse({ ...P7_NULL, status, body_b64: 'YQ==' }, method)).toBeUndefined();
  }
  expect(parse(P7_LOCATION)?.headers?.location).toBe(P7_LOCATION.headers.location);
});

it('P8: enforces the exact encoded response ceiling, not the decoded-body cap alone', () => {
  const body_b64 = encodeBase64(new Uint8Array(24576));
  const base = {
    ...P4_RESPONSE,
    body_b64,
    headers: { 'content-type': '', 'content-disposition': '' },
  };
  const below = {
    ...base,
    headers: {
      'content-type': 'a'.repeat(4096),
      'content-disposition': 'x'.repeat(40960 - envelopeBytes(base) - 4096),
    },
  };
  expect(envelopeBytes(below)).toBe(40960);
  expect(parse(below)?.bytes?.byteLength).toBe(24576);
  expect(
    parse({
      ...below,
      headers: {
        ...below.headers,
        'content-disposition': `${below.headers['content-disposition']}x`,
      },
    })
  ).toBeUndefined();
  expect(parse({ ...P4_RESPONSE, body_b64: undefined })).toBeUndefined();
});

it.each([2, true, '1'])('N1: rejects non-v1 version %s', (v) => {
  expect(parseHelloRequest({ ...P2_REQUEST, v })).toBeUndefined();
  expect(parseHelloResponse({ ...P2_RESPONSE, v })).toBeUndefined();
  expect(parse({ ...P4_RESPONSE, v })).toBeUndefined();
  expect(check({ ...P4_REQUEST, v })).toBe('unsupported_version');
});

it('N2: rejects extra hello fields and instance scope', () => {
  expect(parseHelloRequest({ ...P2_REQUEST, extra: 1 })).toBeUndefined();
  expect(parseHelloRequest({ ...P2_REQUEST, scope: 'instance' })).toBeUndefined();
  expect(parseHelloResponse({ ...P2_RESPONSE, direct_session: {} })).toBeUndefined();
  expect(
    parseHelloResponse({ ...P2_RESPONSE, capabilities: { ...caps, mxc: false } })
  ).toBeUndefined();
});

it.each([
  '/etc/passwd',
  'https://evil.example/api/plugins',
  '/api/rooms/../config/raw',
  '/api/rooms/%2e%2e/config/raw',
  '/api/rooms/a%2fb/triggers',
  '/api/rooms/a\\b/triggers',
  '/api/rooms/%ZZ/triggers',
  '/api/rooms/%2',
  '/api/rooms/a\r\nb',
])('N3/N4: rejects path %j without normalizing it', (path) => {
  expect(check({ ...P4_REQUEST, path })).toBe('invalid_request');
});

it('N4/N5: rejects controls and strips forbidden headers at the request boundary', () => {
  expect(requestHeaders({ accept: 'foo\r\nbar' })).toBeUndefined();
  expect(check({ ...P4_REQUEST, headers: { accept: 'foo\r\nbar' } })).toBe('invalid_request');
  const headers = Object.fromEntries(
    ['authorization', 'cookie', 'host', 'origin', 'x-forwarded-for', 'idempotency-key'].map(
      (name) => [name, 'x']
    )
  );
  expect(check({ ...P4_REQUEST, headers })).toBe('invalid_request');
  expect(requestHeaders({ ...headers, Accept: 'application/json' })).toEqual({
    accept: 'application/json',
  });
});

it('N6: rejects malformed encodings, dual bodies, and bodies on reads', () => {
  for (const body_b64 of ['YWJ', 'ab-c', 'YWJj\n']) {
    expect(check({ ...P5_REQUEST, body_b64 })).toBe('invalid_request');
  }
  expect(check({ ...P5_REQUEST, body_mxc: P6_MXC })).toBe('invalid_request');
  for (const method of ['GET', 'HEAD'])
    expect(check({ ...P5_REQUEST, method })).toBe('invalid_request');
});

it('N7/N8: evaluates write freshness again after waits and rejects stale epochs', () => {
  const { epoch: _epoch, expires_at_ms, ...base } = P5_REQUEST;
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    expect(check({ ...base, method, expires_at_ms })).toBe('invalid_request');
    expect(check({ ...base, method, epoch })).toBe('invalid_request');
  }
  expect(check({ ...P5_REQUEST, expires_at_ms: now + 85001 })).toBe('invalid_request');
  expect(check(P5_REQUEST, expires_at_ms + 5000)).toBeUndefined();
  expect(check(P5_REQUEST, expires_at_ms + 5001)).toBe('request_expired');
  expect(check({ ...P5_REQUEST, epoch: 'ep_00000000000000000000000000000000' })).toBe(
    'epoch_mismatch'
  );
});

it('N10: rejects mixed or incomplete responses, 1xx, and bodies on 204', () => {
  const { status: _status, ...neither } = P7_NULL;
  for (const value of [
    neither,
    { ...P7_NULL, error: { code: 'timeout', message: 'Timed out', retryable: false } },
    { ...P7_NULL, status: 100 },
    { ...P7_NULL, body_b64: 'YQ==' },
  ])
    expect(parse(value)).toBeUndefined();
});

it('N11: strips unsafe Location and non-allowlisted response headers', () => {
  for (const location of [
    '//evil.example/x',
    '/\\evil.example',
    'https://evil.example/',
    '/x\r\n',
  ]) {
    expect(parse({ ...P7_LOCATION, headers: { location, 'set-cookie': 'x' } })?.headers).toEqual({
      'cache-control': 'no-store',
    });
  }
  expect(parse({ ...P7_LOCATION, status: 200 })?.headers?.location).toBeUndefined();
});

it('rejects stream input; a generated multipart boundary belongs to the encoded bytes', async () => {
  const signal = new AbortController().signal;
  await expect(normalizeRequestBody(new ReadableStream(), 1000, signal)).rejects.toThrow(TypeError);
  await expect(normalizeRequestBody(new Blob(['abc']), 2, signal)).rejects.toMatchObject({
    status: 413,
  });
  const form = new FormData();
  form.append('audio', new Blob(['wav']), 'speech.wav');
  const { bytes, contentType } = await normalizeRequestBody(form, 1000, signal);
  const decoded = await new Response(bytes, {
    headers: { 'content-type': contentType! },
  }).formData();
  expect(await (decoded.get('audio') as File).text()).toBe('wav');
});
