import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { P6_CIPHERTEXT, P6_MXC, P6_PLAINTEXT } from './matrixHttp.testFixtures';
import { decodeBase64, parseEncryptedHttpBody } from './matrixHttpEncoding';
import { downloadEncryptedHttpBody, uploadEncryptedHttpBody } from './matrixHttpMedia';

const cap = 8388608;
const ciphertext = () => decodeBase64(P6_CIPHERTEXT, cap)!;
const plaintext = () => decodeBase64(P6_PLAINTEXT, cap)!;
const signal = () => new AbortController().signal;
const authUrl =
  'https://example.org/_matrix/client/v1/media/download/example.org/TestVectorMedia01';
const client = () => ({
  getVersions: vi.fn(async () => ({ versions: ['v1.11'] })),
  mxcUrlToHttp: vi.fn<() => string | null>(() => authUrl),
  getHomeserverUrl: () => 'https://example.org',
  getAccessToken: () => 'test-matrix-access',
  uploadContent: vi.fn<MatrixClient['uploadContent']>(async () => ({ content_uri: P6_MXC.url })),
});

beforeEach(() => vi.stubGlobal('window', globalThis)); // browser-encrypt-attachment uses window.crypto.
afterEach(() => vi.unstubAllGlobals());

it('P6: decrypts the independently verified Matrix v2 vector with authenticated media', async () => {
  const mx = client();
  const download = vi.fn<typeof fetch>(async () => new Response(ciphertext()));
  vi.stubGlobal('fetch', download);
  const caller = new AbortController();
  const fetchBody = () =>
    downloadEncryptedHttpBody(mx as unknown as MatrixClient, P6_MXC, cap, caller.signal);
  expect(await fetchBody()).toEqual(plaintext());
  expect(await fetchBody()).toEqual(plaintext());
  expect(mx.getVersions).toHaveBeenCalledTimes(1);
  expect(mx.mxcUrlToHttp).toHaveBeenCalledWith(
    P6_MXC.url,
    undefined,
    undefined,
    undefined,
    false,
    false,
    true
  );
  expect(download.mock.calls[0]).toEqual([
    authUrl,
    {
      headers: { Authorization: 'Bearer test-matrix-access' },
      signal: expect.any(AbortSignal),
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
    },
  ]);
  caller.abort();
  // The settled response no longer subscribes to the caller.
  expect(download.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
});

it('adds the homeserver’s Cloudflare Access token without losing Matrix authorization', async () => {
  const mx = client() as unknown as MatrixClient;
  const token = `test.${btoa(JSON.stringify({ exp: Date.now() / 1000 + 60 }))}.test`;
  const getItem = vi.fn((key: string) =>
    key === 'mindroom_cloudflare_access:https://example.org' ? JSON.stringify({ token }) : null
  );
  vi.stubGlobal('localStorage', { getItem });
  const download = vi.fn<typeof fetch>(async () => new Response(ciphertext()));
  vi.stubGlobal('fetch', download);

  expect(await downloadEncryptedHttpBody(mx, P6_MXC, cap, signal())).toEqual(plaintext());
  const [url, init] = download.mock.calls[0]!;
  expect(url).toBe(authUrl);
  expect(init).toMatchObject({
    signal: expect.any(AbortSignal),
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
  });
  const headers = new Headers(init?.headers);
  expect(headers.get('authorization')).toBe('Bearer test-matrix-access');
  expect(headers.get('cf-access-token')).toBe(token);
});

it('P6: uploads only the ciphertext and round-trips the generated descriptor', async () => {
  const mx = client();
  const fixture = mx as unknown as MatrixClient;
  const media = await uploadEncryptedHttpBody(fixture, plaintext(), cap, signal());
  const [data, init] = mx.uploadContent.mock.calls[0]!;
  expect(data).not.toEqual(plaintext());
  expect(init).toMatchObject({
    type: 'application/octet-stream',
    name: 'payload.bin.enc',
    includeFilename: false,
  });
  expect(media).toMatchObject({
    v: 'v2',
    url: P6_MXC.url,
    mimetype: 'application/octet-stream',
    size: 48,
  });
  vi.stubGlobal('fetch', async () => new Response(data as Uint8Array<ArrayBuffer>));
  expect(await downloadEncryptedHttpBody(fixture, media, cap, signal())).toEqual(plaintext());
});

it.each([
  { v: 'v1' },
  { url: 'https://example.org/file' },
  { url: 'mxc://example.org/id?foo=1' },
  { mimetype: 'audio/wav' },
  { size: 0 },
  { size: 8388609 },
])('N9: rejects invalid descriptor %j before media I/O', async (patch) => {
  const mx = client();
  const malformed = { ...P6_MXC, ...patch };
  expect(parseEncryptedHttpBody(malformed, cap)).toBeUndefined();
  await expect(
    downloadEncryptedHttpBody(
      mx as unknown as MatrixClient,
      malformed as typeof P6_MXC,
      cap,
      signal()
    )
  ).rejects.toMatchObject({ status: 400 });
  expect(mx.getVersions).not.toHaveBeenCalled();
});

it('N9: rejects a one-bit hash mismatch and the 47-byte declaration for 48 bytes', async () => {
  const mx = client() as unknown as MatrixClient;
  const flipped = ciphertext();
  flipped[0] = flipped[0]! ^ 1;
  vi.stubGlobal('fetch', async () => new Response(flipped));
  await expect(downloadEncryptedHttpBody(mx, P6_MXC, cap, signal())).rejects.toMatchObject({
    body: { code: 'mxc_decrypt_failed' },
  });
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(ciphertext()));
  vi.stubGlobal('fetch', fetch);
  await expect(
    downloadEncryptedHttpBody(mx, { ...P6_MXC, size: 47 }, cap, signal())
  ).rejects.toMatchObject({ body: { code: 'mxc_decrypt_failed' } });
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});

it('rejects null media URL and propagates caller cancellation to the SDK upload controller', async () => {
  const mx = client();
  const fixture = mx as unknown as MatrixClient;
  mx.mxcUrlToHttp.mockReturnValueOnce(null);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await expect(downloadEncryptedHttpBody(fixture, P6_MXC, cap, signal())).rejects.toMatchObject({
    status: 0,
  });
  expect(fetch).not.toHaveBeenCalled();
  let onUpload!: (controller: AbortController) => void;
  const uploading = new Promise<AbortController>((resolve) => {
    onUpload = resolve;
  });
  mx.uploadContent.mockImplementation((_data, opts) => {
    onUpload(opts!.abortController!);
    return new Promise(() => undefined);
  });
  const caller = new AbortController();
  const pending = uploadEncryptedHttpBody(fixture, plaintext(), cap, caller.signal);
  const sdk = await uploading;
  caller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(sdk.signal.aborted).toBe(true);
});
