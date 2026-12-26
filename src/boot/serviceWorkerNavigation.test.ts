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

    await expect(fetchNavigationWithShellFallback(request, loadCachedShell)).resolves.toBe(
      cachedResponse
    );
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

    await expect(fetchNavigationWithShellFallback(request, loadCachedShell)).resolves.toBe(
      redirectResponse
    );
    expect(fetchMock).toHaveBeenCalledWith(request, { cache: 'no-store' });
  });

  it('uses the network for a marked authentication recovery navigation', async () => {
    const request = new Request(
      `https://chat.example.com/home/room?tab=members&${AUTHENTICATION_RECOVERY_NAVIGATION_PARAM}=1`
    );
    const redirectResponse = { ok: false, type: 'opaqueredirect' } as Response;
    const loadCachedShell = vi.fn().mockResolvedValue(new Response('cached shell'));
    const fetchMock = vi.fn().mockResolvedValue(redirectResponse);
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchNavigationWithShellFallback(request, loadCachedShell)).resolves.toBe(
      redirectResponse
    );
    expect(isAuthenticationRecoveryNavigation(request.url)).toBe(true);
    expect(loadCachedShell).not.toHaveBeenCalled();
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
    await expect(fetchNavigationWithShellFallback(request, async () => cachedShell)).resolves.toBe(
      cachedShell
    );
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
      const result = fetchNavigationWithShellFallback(request, async () => cachedShell);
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
    await expect(fetchNavigationWithShellFallback(request, loadCachedShell)).resolves.toBe(denied);
    expect(loadCachedShell).not.toHaveBeenCalled();
  });
});

describe('new-version navigations', () => {
  const url = 'https://chat.example.com/home/room';
  const markedRequest = new Request(`${url}?${NEW_VERSION_NAVIGATION_PARAM}=1`);
  const oldEntry = '<script type="module" crossorigin src="/assets/index-old.js"></script>';
  const newEntry = `<script src='/assets/index-new.js' type="module" crossorigin></script>`;
  const html = (body: string) =>
    new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  let shell: Response | undefined;
  const loadCachedShell = async () => shell;
  const forgetCachedShell = vi.fn(async () => {
    shell = undefined;
  });

  beforeEach(() => {
    shell = html(oldEntry);
    forgetCachedShell.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('returns the new module entry and evicts the stale shell before a later plain navigation', async () => {
    const updated = html(newEntry);
    const fetchMock = vi.fn().mockResolvedValue(updated);
    vi.stubGlobal('fetch', fetchMock);

    const result = await fetchNavigationWithShellFallback(
      markedRequest,
      loadCachedShell,
      forgetCachedShell
    );
    expect(result).toBe(updated);
    expect(await result.text()).toBe(newEntry);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(markedRequest, {
      cache: 'no-store',
      signal: expect.any(AbortSignal),
    });
    expect(forgetCachedShell).toHaveBeenCalledOnce();
    await fetchNavigationWithShellFallback(new Request(url), loadCachedShell, forgetCachedShell);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the old module entry in changed HTML', () => html(`<title>New title</title>${oldEntry}`)],
    [
      'no module entry',
      () =>
        html(`<!--${newEntry}--><script data-note=" type='module' " src="/signin.js"></script>`),
    ],
    ['JSON', () => Response.json({ html: newEntry })],
  ])('keeps the offline shell when the server sends %s', async (_label, respond) => {
    const response = respond();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    await expect(
      fetchNavigationWithShellFallback(markedRequest, loadCachedShell, forgetCachedShell)
    ).resolves.toBe(response);
    expect(forgetCachedShell).not.toHaveBeenCalled();
  });

  it('does not turn a successful response into an error when cache storage refuses deletion', async () => {
    const updated = html(newEntry);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(updated));
    forgetCachedShell.mockRejectedValueOnce(new Error('Cache storage unavailable'));
    await expect(
      fetchNavigationWithShellFallback(markedRequest, loadCachedShell, forgetCachedShell)
    ).resolves.toBe(updated);
    expect(forgetCachedShell).toHaveBeenCalledOnce();
  });

  it('keeps the shell on a 502 or a transport failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(new Response('Bad gateway', { status: 502 }))
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    );
    await expect(
      fetchNavigationWithShellFallback(markedRequest, loadCachedShell, forgetCachedShell)
    ).resolves.toBe(shell);
    await expect(
      fetchNavigationWithShellFallback(markedRequest, loadCachedShell, forgetCachedShell)
    ).resolves.toBe(shell);
    expect(forgetCachedShell).not.toHaveBeenCalled();
  });

  it.each([
    new Response('Sign in required', { status: 403 }),
    { ok: false, status: 0, type: 'opaqueredirect', body: null } as Response,
  ])('passes through a denial or redirect without evicting the shell', async (response) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
    await expect(
      fetchNavigationWithShellFallback(markedRequest, loadCachedShell, forgetCachedShell)
    ).resolves.toBe(response);
    expect(forgetCachedShell).not.toHaveBeenCalled();
  });

  it.each(['headers', 'body'])('falls back when the network %s stall', async (stall) => {
    vi.useFakeTimers();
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
    const result = fetchNavigationWithShellFallback(
      markedRequest,
      loadCachedShell,
      forgetCachedShell
    );
    await vi.advanceTimersByTimeAsync(NETWORK_NAVIGATION_TIMEOUT_MS);
    await expect(result).resolves.toBe(shell);
    expect(forgetCachedShell).not.toHaveBeenCalled();
  });

  it('passes through the result or failure when there is no shell', async () => {
    shell = undefined;
    const ok = html(newEntry);
    const unavailable = new Response('Bad gateway', { status: 502 });
    const offline = new TypeError('Failed to fetch');
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(ok)
        .mockResolvedValueOnce(unavailable)
        .mockRejectedValueOnce(offline)
    );
    const navigate = () =>
      fetchNavigationWithShellFallback(markedRequest, loadCachedShell, forgetCachedShell);
    await expect(navigate()).resolves.toBe(ok);
    await expect(navigate()).resolves.toBe(unavailable);
    await expect(navigate()).rejects.toBe(offline);
    expect(forgetCachedShell).not.toHaveBeenCalled();
  });
});
