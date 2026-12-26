import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTHENTICATION_RECOVERY_NAVIGATION_PARAM,
  NAVIGATION_FALLBACK_EXCLUDE_PARAM,
  NETWORK_NAVIGATION_TIMEOUT_MS,
  NEW_VERSION_NAVIGATION_PARAM,
  RUNTIME_NAVIGATION_PATHS,
  fetchNavigationWithShellFallback,
  isAuthenticationRecoveryNavigation,
  navigationFallbackExcludePathPattern,
  normalizeNavigationFallbackExcludePaths,
  readNavigationFallbackExcludePaths,
} from './serviceWorkerNavigation';

describe('service worker navigation fallback exclusions', () => {
  it('normalizes safe root-relative path prefixes', () => {
    expect(
      normalizeNavigationFallbackExcludePaths([
        ' /other-app/ ',
        '/other-app',
        '/control.panel',
        '/',
        'relative',
        '//another-origin/path',
        '/with?query',
        '/with#fragment',
        '/another\\origin',
        '/nested/..',
        '/\u0000',
        42,
      ])
    ).toEqual(['/other-app', '/control.panel']);
  });

  it('canonicalizes paths the same way as browser navigation URLs', () => {
    expect(normalizeNavigationFallbackExcludePaths(['/café', '/nested/../other-app'])).toEqual([
      '/caf%C3%A9',
      '/other-app',
    ]);
  });

  it('reads repeated exclusions from the registered worker URL', () => {
    const url = new URL('https://chat.example.com/sw.js?version=abc123');
    url.searchParams.append(NAVIGATION_FALLBACK_EXCLUDE_PARAM, '/other-app');
    url.searchParams.append(NAVIGATION_FALLBACK_EXCLUDE_PARAM, '/control.panel/');

    expect(readNavigationFallbackExcludePaths(url.href)).toEqual(['/other-app', '/control.panel']);
    expect(readNavigationFallbackExcludePaths('not a URL')).toEqual([]);
  });

  it('matches exact prefixes without swallowing similarly named client routes', () => {
    const otherApp = navigationFallbackExcludePathPattern('/other-app');
    const controlPanel = navigationFallbackExcludePathPattern('/control.panel');

    expect(otherApp.test('/other-app')).toBe(true);
    expect(otherApp.test('/other-app/settings')).toBe(true);
    expect(otherApp.test('/other-app?tab=users')).toBe(true);
    expect(otherApp.test('/other-application')).toBe(false);
    expect(controlPanel.test('/control.panel/users')).toBe(true);
    expect(controlPanel.test('/controlXpanel/users')).toBe(false);
    expect(otherApp.test('/home/some-room')).toBe(false);
  });
});

describe('MindRoom runtime pages on a shared origin', () => {
  const runtimePatterns = RUNTIME_NAVIGATION_PATHS.map(navigationFallbackExcludePathPattern);
  const excluded = (pathAndSearch: string): boolean =>
    runtimePatterns.some((pattern) => pattern.test(pathAndSearch));

  it.each([
    // Chat opens the Connections portal on its backend's origin.
    '/connections',
    '/connections/',
    '/connections/?view=models',
    '/connections/egress',
    '/connections/mcp/authorize?state=abc',
    // MCP clients send the user's browser to the gateway's OAuth endpoint.
    '/mcp/oauth/authorize?client_id=abc&state=xyz',
    // Agents share published reports, and private run reports open from links.
    '/reports/public/weekly-summary/',
    '/reports/public/weekly-summary/assets/app.js',
    '/reports/private/run-id',
  ])('leaves %s to the network', (pathAndSearch) => {
    expect(excluded(pathAndSearch)).toBe(true);
  });

  it.each([
    '/',
    '/home/',
    '/connect',
    '/connect?code=abc',
    '/manage-connections/',
    '/manage-connections/?view=models',
    '/manage-connections/?intent=signin',
    '/connectionsfoo',
    '/mcpx',
    '/reportsfoo',
    `/${encodeURIComponent('#reports:example.org')}/`,
    `/${encodeURIComponent('!space:example.org')}/${encodeURIComponent('!room:example.org')}/`,
  ])('keeps the app shell for Chat route %s', (pathAndSearch) => {
    expect(excluded(pathAndSearch)).toBe(false);
  });
});

type LoadShell = Parameters<typeof fetchNavigationWithShellFallback>[1]['load'];
const freshShell = (load: LoadShell) => ({
  load,
  isStale: vi.fn(async () => false),
  setStale: vi.fn(async () => undefined),
});

describe('service worker navigation responses', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the precached shell while the network navigation remains held', async () => {
    const request = new Request('https://chat.example.com/home/room');
    const cachedResponse = new Response('cached shell');
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>(() => {
          // Held network navigation.
        })
    );
    const loadCachedShell = vi.fn().mockResolvedValue(cachedResponse);
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchNavigationWithShellFallback(request, freshShell(loadCachedShell), vi.fn())
    ).resolves.toBe(cachedResponse);
    expect(loadCachedShell).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['missing', () => Promise.reject(new Error('missing shell'))],
    ['unusable', () => Promise.resolve(new Response('missing', { status: 404 }))],
  ])('uses the network when the precached shell is %s', async (_label, loadCachedShell) => {
    const request = new Request('https://chat.example.com/home');
    const redirectResponse = { ok: false, type: 'opaqueredirect' } as Response;
    const fetchMock = vi.fn().mockResolvedValue(redirectResponse);
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchNavigationWithShellFallback(request, freshShell(loadCachedShell), vi.fn())
    ).resolves.toBe(redirectResponse);
    expect(fetchMock).toHaveBeenCalledWith(request, { cache: 'no-store' });
  });

  it('uses the network for a marked authentication recovery navigation', async () => {
    const request = new Request(
      `https://chat.example.com/home/room?tab=members&${AUTHENTICATION_RECOVERY_NAVIGATION_PARAM}=1`
    );
    const redirectResponse = { ok: false, type: 'opaqueredirect' } as Response;
    const loadCachedShell = vi.fn().mockResolvedValue(new Response('cached shell'));
    const fetchMock = vi.fn().mockResolvedValue(redirectResponse);
    const shell = freshShell(loadCachedShell);
    shell.isStale.mockResolvedValue(true);
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchNavigationWithShellFallback(request, shell, vi.fn())).resolves.toBe(
      redirectResponse
    );
    expect(isAuthenticationRecoveryNavigation(request.url)).toBe(true);
    expect(shell.load).not.toHaveBeenCalled();
    expect(shell.isStale).not.toHaveBeenCalled();
    expect(shell.setStale).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledWith(request, {
      cache: 'no-store',
      signal: expect.any(AbortSignal),
    });
  });

  it('ignores absent, malformed, and unrelated authentication recovery markers', () => {
    expect(isAuthenticationRecoveryNavigation('https://chat.example.com/home')).toBe(false);
    expect(
      isAuthenticationRecoveryNavigation(
        `https://chat.example.com/home?${AUTHENTICATION_RECOVERY_NAVIGATION_PARAM}=0`
      )
    ).toBe(false);
    expect(isAuthenticationRecoveryNavigation('not a URL')).toBe(false);
  });

  it('keeps a cached shell available when the marked navigation loses connectivity', async () => {
    const request = new Request(
      'https://chat.example.com/home?authentication-recovery-navigation=1'
    );
    const cachedShell = new Response('cached shell');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(
      fetchNavigationWithShellFallback(
        request,
        freshShell(async () => cachedShell),
        vi.fn()
      )
    ).resolves.toBe(cachedShell);
  });

  it('keeps a cached shell available when the marked navigation stalls', async () => {
    vi.useFakeTimers();
    try {
      const request = new Request(
        'https://chat.example.com/home?authentication-recovery-navigation=1'
      );
      const cachedShell = new Response('cached shell');
      vi.stubGlobal(
        'fetch',
        vi.fn(
          (_request, options) =>
            new Promise((_resolve, reject) => {
              options?.signal?.addEventListener('abort', () =>
                reject(new DOMException('Aborted', 'AbortError'))
              );
            })
        )
      );
      const result = fetchNavigationWithShellFallback(
        request,
        freshShell(async () => cachedShell),
        vi.fn()
      );
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(result).resolves.toBe(cachedShell);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves authentication denial instead of replacing it with a cached shell', async () => {
    const request = new Request(
      'https://chat.example.com/home?authentication-recovery-navigation=1'
    );
    const denied = new Response('Sign in required', { status: 403 });
    const loadCachedShell = vi.fn().mockResolvedValue(new Response('cached shell'));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(denied));
    await expect(
      fetchNavigationWithShellFallback(request, freshShell(loadCachedShell), vi.fn())
    ).resolves.toBe(denied);
    expect(loadCachedShell).not.toHaveBeenCalled();
  });
});

describe('server-first navigations', () => {
  const url = 'https://chat.example.com/home/room';
  const plain = new Request(url);
  const marked = new Request(`${url}?${NEW_VERSION_NAVIGATION_PARAM}=1`);
  let stale: boolean;
  const shell = {
    load: vi.fn<LoadShell>(),
    isStale: vi.fn(async () => stale),
    setStale: vi.fn(async (next: boolean) => {
      stale = next;
    }),
  };
  /** The answer, once the work the worker stays alive for is done too. */
  const navigate = async (request: Request) => {
    const work: Promise<unknown>[] = [];
    const response = await fetchNavigationWithShellFallback(request, shell, (promise) =>
      work.push(promise)
    );
    await Promise.all(work);
    return response;
  };

  beforeEach(() => {
    stale = false;
    vi.clearAllMocks();
    shell.load.mockImplementation(async () => new Response('old shell'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('tries the server on later plain navigations, but keeps the old shell available offline', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('new shell'))
      .mockResolvedValueOnce(new Response('new shell'))
      .mockRejectedValueOnce(new TypeError('Offline'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await (await navigate(marked)).text()).toBe('new shell');
    expect(stale).toBe(true);
    expect(await (await navigate(plain)).text()).toBe('new shell');
    expect(fetchMock).toHaveBeenNthCalledWith(2, plain, {
      cache: 'no-store',
      signal: expect.any(AbortSignal),
    });
    expect(await (await navigate(plain)).text()).toBe('old shell');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(stale).toBe(true);
  });

  it('returns to cache-first when the server sends the cached shell again', async () => {
    stale = true;
    const response = new Response('old shell');
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetchMock);

    await expect(navigate(plain)).resolves.toBe(response);
    expect(stale).toBe(false);
    expect(await (await navigate(plain)).text()).toBe('old shell');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('serves the stale shell on a 502 without clearing the mark', async () => {
    stale = true;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('Bad gateway', { status: 502 })));

    expect(await (await navigate(plain)).text()).toBe('old shell');
    expect(shell.setStale).not.toHaveBeenCalled();
  });

  it('still serves the cached shell if the staleness record cannot be read', async () => {
    shell.isStale.mockRejectedValueOnce(new Error('Cache storage unavailable'));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    expect(await (await navigate(plain)).text()).toBe('old shell');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns successful responses even when cache storage cannot read the shell or write the mark', async () => {
    shell.load.mockRejectedValueOnce(new Error('Cache storage unavailable'));
    shell.setStale.mockRejectedValueOnce(new Error('Cache storage unavailable'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('new shell'))
    );

    expect(await (await navigate(marked)).text()).toBe('new shell');
    expect(shell.setStale).not.toHaveBeenCalled();
    expect(await (await navigate(marked)).text()).toBe('new shell');
    expect(shell.setStale).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('answers without waiting for cache storage that hangs', async () => {
    const hang = new Promise<never>(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('new shell'))
    );
    const answer = () => fetchNavigationWithShellFallback(marked, shell, () => undefined);

    shell.setStale.mockReturnValueOnce(hang);
    expect(await (await answer()).text()).toBe('new shell');
    shell.load.mockReturnValueOnce(hang);
    expect(await (await answer()).text()).toBe('new shell');
  });

  it.each([
    new Response('Sign in required', { status: 403 }),
    { ok: false, status: 0, type: 'opaqueredirect', body: null } as Response,
  ])('passes through a denial or redirect without changing the mark', async (response) => {
    stale = true;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    await expect(navigate(plain)).resolves.toBe(response);
    expect(shell.setStale).not.toHaveBeenCalled();
  });

  it.each(['headers', 'body'])('falls back when the network %s stall', async (stall) => {
    vi.useFakeTimers();
    stale = true;
    vi.stubGlobal(
      'fetch',
      vi.fn((_request: Request, { signal }: RequestInit) => {
        const error = new DOMException('Aborted', 'AbortError');
        if (stall === 'headers') {
          return new Promise((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(error));
          });
        }
        return Promise.resolve(
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('partial shell'));
                signal?.addEventListener('abort', () => controller.error(error));
              },
            })
          )
        );
      })
    );
    const result = navigate(plain);
    await vi.advanceTimersByTimeAsync(NETWORK_NAVIGATION_TIMEOUT_MS);
    expect(await (await result).text()).toBe('old shell');
    expect(shell.setStale).not.toHaveBeenCalled();
  });

  it('passes through a server error or transport failure when there is no shell', async () => {
    shell.load.mockResolvedValue(undefined);
    const unavailable = new Response('Bad gateway', { status: 502 });
    const offline = new TypeError('Failed to fetch');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(unavailable).mockRejectedValueOnce(offline)
    );

    await expect(navigate(marked)).resolves.toBe(unavailable);
    await expect(navigate(marked)).rejects.toBe(offline);
    expect(shell.setStale).not.toHaveBeenCalled();
  });
});
