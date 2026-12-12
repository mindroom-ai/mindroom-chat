import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MindroomRequestInit } from '../../lib/mindroomHttp';
import { MindroomServerError } from '../../lib/mindroomRequestError';
import { buildRawUrl, decodeInlineContent, DOWNLOAD_TYPE, roomFilesApi } from './api';
import { ORIGIN, status } from './fixtures.test.shared';

const ROOM = '!room/files:example.test';
const ID = 'file / #%';
const ETAG = 'e? /=';
const SIGNAL = new AbortController().signal;
const setup = () => {
  const request = vi.fn((_path: string, _init?: MindroomRequestInit): Promise<never> =>
    Promise.resolve(undefined as never)
  );
  return { request, api: roomFilesApi({ request, directOrigin: ORIGIN }, ROOM) };
};

afterEach(() => vi.unstubAllGlobals());

describe('direct room-files wire contract', () => {
  it('keeps path segments and opaque cursors distinct, with deadline and abort signal', async () => {
    const { request, api } = setup();
    request.mockResolvedValueOnce(status as never);
    await expect(api.status(SIGNAL)).resolves.toEqual(status);
    await api.versions(ID, '+a/=b&c', SIGNAL);
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      '/api/rooms/!room%2Ffiles%3Aexample.test/files/status',
      '/api/rooms/!room%2Ffiles%3Aexample.test/files/entries/file%20%2F%20%23%25/versions?cursor=%2Ba%2F%3Db%26c',
    ]);
    for (const [, init] of request.mock.calls) {
      expect(init).toMatchObject({
        carrier: 'direct',
        signal: SIGNAL,
        timeoutMs: expect.any(Number),
      });
      expect(Number.isFinite(init?.timeoutMs)).toBe(true);
    }
  });

  it('sends only set fields, preserving explicit root on move and restore', async () => {
    const { api, request } = setup();
    await api.createFolder('Docs', null, SIGNAL);
    await api.changeEntry(ID, ETAG, { name: 'new' }, SIGNAL);
    await api.changeEntry(ID, ETAG, { parent_id: null }, SIGNAL);
    await api.restoreTrash(ID, ETAG, {}, SIGNAL);
    await api.restoreTrash(ID, ETAG, { parent_id: null, on_conflict: 'rename' }, SIGNAL);
    await api.restoreVersion(ID, 3, ETAG, SIGNAL);
    expect(
      request.mock.calls.map(([, init]) => [
        init?.method,
        JSON.parse(String(init?.body)) as unknown,
      ])
    ).toEqual([
      ['POST', { name: 'Docs' }],
      ['PATCH', { expected_etag: ETAG, name: 'new' }],
      ['PATCH', { expected_etag: ETAG, parent_id: null }],
      ['POST', { expected_etag: ETAG }],
      ['POST', { expected_etag: ETAG, parent_id: null, on_conflict: 'rename' }],
      ['POST', { expected_etag: ETAG }],
    ]);
  });

  it('uses etag query parameters for both DELETEs and binary replacement; accepts empty purge responses', async () => {
    const { request, api } = setup();
    const file = new File(['hi'], 'notes.txt');
    await api.trashEntry(ID, ETAG, SIGNAL);
    await expect(api.purge(ID, ETAG, SIGNAL)).resolves.toBeUndefined();
    await api.uploadVersion(ID, ETAG, file, SIGNAL);
    expect(
      request.mock.calls.map(([path, init]) => [
        new URL(path, ORIGIN).searchParams.get('expected_etag'),
        init?.method,
        init?.body,
      ])
    ).toEqual([
      [ETAG, 'DELETE', undefined],
      [ETAG, 'DELETE', undefined],
      [ETAG, 'PUT', file],
    ]);
    expect(request.mock.calls[2]?.[0]).not.toContain('mime_type');
    expect(request.mock.calls[2]?.[1]?.timeoutMs).toBeGreaterThan(
      request.mock.calls[0]?.[1]?.timeoutMs ?? 0
    );
  });

  it.each(['', 'invalid', 'text/plain; malformed', 'text/plain; charset=utf-8'])(
    'sends only a valid File.type (%j) and the raw body',
    async (type) => {
      const { request, api } = setup();
      const file = new File(['hello'], 'file.txt', { type });
      await api.upload(file, 'a+b .txt', null, SIGNAL);
      const [path, init] = request.mock.calls[0] ?? [];
      const query = new URL(path ?? '', ORIGIN).searchParams;
      expect(query.get('mime_type')).toBe(type.includes('charset=') ? type : null);
      expect(query.get('name')).toBe('a+b .txt');
      expect(query.has('parent_id')).toBe(false);
      expect(init).toMatchObject({ body: file, carrier: 'direct', method: 'POST' });
    }
  );

  it('preserves structured conflicts and does not replay an unknown outcome', async () => {
    const { request, api } = setup();
    request.mockRejectedValueOnce(
      new MindroomServerError('refused', 409, {
        code: 'name_conflict',
        detail: 'Name exists',
        suggested_name: 'notes (1).txt',
      })
    );
    request.mockRejectedValueOnce(
      new MindroomServerError('timed out', 0, undefined, { outcomeUnknown: true })
    );
    await expect(api.restoreTrash(ID, ETAG, {}, SIGNAL)).rejects.toMatchObject({
      name: 'RoomFilesError',
      status: 409,
      detail: 'Name exists',
      code: 'name_conflict',
      extra: { suggested_name: 'notes (1).txt' },
      outcomeUnknown: false,
    });
    await expect(api.purge(ID, ETAG, SIGNAL)).rejects.toMatchObject({
      status: 0,
      outcomeUnknown: true,
    });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('fetches raw bytes only on a fresh explicit version ticket, without credentials or redirects', async () => {
    const { request, api } = setup();
    const raw = vi.fn().mockImplementation(() => new Response('hello'));
    vi.stubGlobal('fetch', raw);
    request.mockResolvedValue({ ticket: 'ticket?&', expires_at: 0 } as never);
    await expect(api.fetchBytes(ID, 5, 5, SIGNAL)).resolves.toMatchObject({
      size: 5,
      type: DOWNLOAD_TYPE,
    });
    expect(request).toHaveBeenCalledWith(
      expect.stringMatching(/\/raw-ticket$/),
      expect.objectContaining({ body: '{"version_number":5}', carrier: 'direct' })
    );
    expect(raw).toHaveBeenCalledWith(
      buildRawUrl(ORIGIN, ROOM, ID, 'ticket?&'),
      expect.objectContaining({ credentials: 'omit', redirect: 'error', cache: 'no-store' })
    );
    await expect(api.fetchBytes(ID, 5, 4, SIGNAL)).rejects.toMatchObject({ status: 0 });
    expect(request).toHaveBeenCalledTimes(2);
  });
});

it.each([
  ['utf-8', 'Hello, 世界', 'Hello, 世界'],
  ['base64', '4pyT', '✓'],
  ['base64', '/w==', undefined],
  ['base64', 'AA==', undefined],
  ['base64', '$$$', undefined],
  ['utf-8', 'a\0b', undefined],
] as const)(
  'decodes %s inline content without displaying binary',
  (encoding, content, expected) => {
    expect(decodeInlineContent({ encoding, content })).toBe(expected);
  }
);
