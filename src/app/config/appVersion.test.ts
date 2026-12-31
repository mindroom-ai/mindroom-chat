import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_VERSION_FETCH_TIMEOUT_MS, fetchPublishedAppVersion } from './appVersion';

describe('published app version', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('window', { location: { origin: 'https://chat.example.com' } });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('returns no version when the opportunistic request fails or is malformed', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({
        ok: true,
        json: vi.fn().mockResolvedValue({ version: '../../not-safe' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: vi.fn().mockResolvedValue({ version: '1.0.0+build.123' }),
      });
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchPublishedAppVersion()).resolves.toBeUndefined();
    await expect(fetchPublishedAppVersion()).resolves.toBeUndefined();
    await expect(fetchPublishedAppVersion()).resolves.toBe('1.0.0+build.123');
  });

  it('abandons a stalled version request so degraded startup can continue', async () => {
    const fetchMock = vi.fn((_url: URL, init: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError'))
        );
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const request = fetchPublishedAppVersion();
    await vi.advanceTimersByTimeAsync(APP_VERSION_FETCH_TIMEOUT_MS);

    await expect(request).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fetches the version manifest without using the HTTP cache', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ version: 'current' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(fetchPublishedAppVersion()).resolves.toBe('current');

    const [input, init] = fetchMock.mock.calls[0]!;
    expect(input).toBeInstanceOf(URL);
    const url = input as URL;
    expect(url.pathname).toBe('/version.json');
    expect(url.searchParams.get('cache-bust')).toBeTruthy();
    expect(init?.cache).toBe('no-store');
  });
});
