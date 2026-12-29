// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://chat.example.org/connections"}
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import type { MatrixClient } from 'matrix-js-sdk';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientConfigLoader } from '../config/ClientConfigLoader';
import { DEFAULT_TIMEOUT_MS } from '../lib/mindroomHttp';
import { ClientConfigProvider, type ClientConfig } from '../config/useClientConfig';
import { getComputerServicePreferenceAtom } from '../computer/computerServiceSettings';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { SESSION_STORE_KEY, putSession, setActiveSession } from '../matrix/session/sessions';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { ClientLayout } from '../shell/ClientLayout';
import { deferred } from '../threads/open/test-utils/deferred';
import { ConnectionsPage } from './ConnectionsPage';

const first = 'https://first.example.org';
const second = 'https://second.example.org';
const token = {
  access_token: 'fixture-token',
  token_type: 'Bearer',
  matrix_server_name: 'example.org',
  expires_in: 3600,
};
const mocks = vi.hoisted(() => ({
  urls: [] as (string | undefined)[],
  discovery: [] as string[],
  discoveryPending: false,
  preference: null as string | null,
  binds: false,
  native: false,
  request: vi.fn(),
  submit: vi.fn(),
}));
const userId = '@owner:example.org';
const preferenceAtom = getComputerServicePreferenceAtom(userId);
let store: ReturnType<typeof createStore>;
const client = {
  clientRunning: true,
  getUserId: () => userId,
  getSafeUserId: () => userId,
  getHomeserverUrl: () => 'https://matrix.example.org',
  http: { authedRequest: mocks.request },
} as unknown as MatrixClient;

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => mocks.native } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../computer/useAgentServers', () => ({
  useAgentServerDiscovery: (enabled: boolean) => ({
    urls: enabled ? mocks.discovery : [],
    pending: enabled && mocks.discoveryPending,
  }),
  joinedRoomServerUrls: () => mocks.discovery,
}));
vi.mock('./openConnections', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./openConnections')>()),
  submitConnectionsHandoff: mocks.submit,
}));
vi.mock('./ConnectionsHost', () => ({ ConnectionsHost: () => <section>in-app host</section> }));
vi.mock('../ui/page/Page', () => ({
  Page: ({ children }: { children?: React.ReactNode }) => <main>{children}</main>,
  PageContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

const page = (path: string) => (
  <MemoryRouter basename="/base" initialEntries={[`/base${path}`]}>
    <ConnectionsPage />
  </MemoryRouter>
);

const configFor = ([apiUrl, ...trustedApiUrls]: (string | undefined)[]): ClientConfig => ({
  mindroom: {
    computers: { apiUrl, trustedApiUrls: trustedApiUrls.filter((url) => url !== undefined) },
  },
});
const providers = (children: React.ReactNode) => (
  <Provider store={store}>
    <MatrixClientProvider value={client}>{children}</MatrixClientProvider>
  </Provider>
);
const configuredPage = (path: string) => {
  const config = configFor(mocks.urls);
  return providers(
    <ClientConfigProvider value={config} authority={config}>
      {page(path)}
    </ClientConfigProvider>
  );
};
const visit = (path: string) => {
  store.set(preferenceAtom, mocks.preference);
  return render(configuredPage(path));
};
const visitWithRefresh = (path: string, cached: ClientConfig, load?: () => Promise<Response>) => {
  localStorage.setItem('io.mindroom.client-config:/config.json', JSON.stringify(cached));
  const refresh = deferred<Response>();
  const versions = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((input, init) =>
    input === '/config.json' ? (load?.() ?? refresh.promise) : versions(input, init)
  );
  render(providers(<ClientConfigLoader>{() => page(path)}</ClientConfigLoader>));
  return refresh;
};
const server = (url: string) => `server=${encodeURIComponent(url)}`;
const choose = (url: string) =>
  fireEvent.click(screen.getByRole('button', { name: `settings.general.connections.open ${url}` }));
const submitted = (url: string) =>
  expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(url, token, '/base');

beforeEach(() => {
  store = createStore();
  putSession({
    userId,
    baseUrl: client.getHomeserverUrl(),
    deviceId: 'FIXTURE',
    accessToken: 'fixture',
  });
  mocks.request.mockResolvedValue(token);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({
        versions: ['v1.11'],
        unstable_features: { 'io.mindroom.openid_audience': mocks.binds },
      })
    )
  );
});

afterEach(() => {
  cleanup();
  localStorage.removeItem(SESSION_STORE_KEY);
  localStorage.removeItem('io.mindroom.client-config:/config.json');
  store.set(preferenceAtom, null);
  mocks.urls = [];
  mocks.discovery = [];
  mocks.discoveryPending = false;
  client.clientRunning = true;
  mocks.preference = null;
  mocks.binds = false;
  mocks.native = false;
  mocks.request.mockReset();
  mocks.submit.mockClear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ConnectionsPage', () => {
  it.each([
    ['/connections', [first, second], null, first],
    ['/connections/', [first, second], second, second],
    ['/connections?intent=signin', [first], null, first],
    ['/manage-connections/?intent=signin', [first], null, first],
  ])(
    'signs in to the effective server on %s without a referrer or audience binding',
    async (path, urls, preference, expected) => {
      mocks.urls = urls;
      mocks.preference = preference;
      expect(document.referrer).toBe('');
      visit(path);
      await waitFor(() => submitted(expected));
    }
  );

  it.each([
    ['/manage-connections/', false],
    ['/manage-connections/?view=models&intent=signin', false],
    ['/manage-connections/?intent=signin', true],
    ['/connections/?view=keys', false],
    [`/connections?${server(first)}`, false],
    ['/connections/?view=future&intent=signin', false],
    ['/connections', true],
    ['/connections?intent=signin', true],
  ])('does not automatically leave %s (bundled: %s)', (path, native) => {
    mocks.urls = [first];
    mocks.native = native;
    visit(path);
    expect(screen.getByText('in-app host')).toBeTruthy();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it.each([
    ['/connections?intent=signin', [first, second], second],
    ['/connections', [undefined, first, second], second],
    [`/connections?intent=signin&${server(first)}&${server(first)}`, [first], first],
  ])(
    'requires a trusted choice for %s when the destination is ambiguous or URL-supplied',
    async (path, urls, chosen) => {
      mocks.urls = urls;
      mocks.binds = true;
      visit(path);
      expect(mocks.request).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      choose(chosen);
      await waitFor(() => submitted(chosen));
    }
  );

  it.each(['/connections', '/manage-connections/'])(
    'returns the report to trusted B even with A configured (%s)',
    async (path) => {
      mocks.urls = [first, second];
      mocks.binds = true;
      visit(`${path}?intent=signin&${server(second)}`);
      await waitFor(() => submitted(second));
    }
  );

  it('waits for the operator list before auto-selecting a saved server on a marked link', async () => {
    store.set(preferenceAtom, first);
    mocks.binds = true;
    const refresh = visitWithRefresh('/connections?intent=signin', {});
    expect(mocks.request).not.toHaveBeenCalled();

    await act(async () => refresh.resolve(Response.json(configFor([second]))));
    expect(mocks.request).not.toHaveBeenCalled();
    choose(second);
    await waitFor(() => submitted(second));
  });

  it('waits for the exact report hint even if a fresh config keeps the cached router', async () => {
    store.set(preferenceAtom, second);
    mocks.binds = true;
    const refresh = visitWithRefresh(
      `/connections?intent=signin&${server(first)}`,
      configFor([first])
    );
    expect(mocks.request).not.toHaveBeenCalled();

    await act(async () =>
      refresh.resolve(Response.json({ ...configFor([first]), hashRouter: { enabled: true } }))
    );
    await waitFor(() => submitted(first));
  });

  it.each(['headers', 'body'])(
    'times out stalled config %s without later trusting or caching it',
    async (phase) => {
      vi.useFakeTimers();
      const late = deferred<ClientConfig>();
      const json = vi.fn(() => late.promise);
      const read = () =>
        phase === 'headers'
          ? late.promise.then((config) => Response.json(config))
          : Promise.resolve(Object.assign(Response.json({}), { json }));
      const cached = configFor([second]);
      visitWithRefresh(`/manage-connections/?intent=signin&${server(first)}`, cached, read);
      await act(async () => {});
      if (phase === 'body') expect(json).toHaveBeenCalledTimes(1);

      await act(async () => vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS));
      expect(screen.getByRole('button', { name: 'sharedUi.configConfig.retry' })).toBeTruthy();
      expect(screen.queryByRole('note')).toBeNull();

      await act(async () => late.resolve(configFor([first])));
      expect(mocks.request).not.toHaveBeenCalled();
      expect(mocks.submit).not.toHaveBeenCalled();
      expect(localStorage.getItem('io.mindroom.client-config:/config.json')).toBe(
        JSON.stringify(cached)
      );
    }
  );

  it('recovers the exact report in place when Retry loads fresh config after an offline start', async () => {
    store.set(preferenceAtom, second);
    mocks.binds = true;
    const online = deferred<Response>();
    const load = vi
      .fn<() => Promise<Response>>()
      .mockRejectedValueOnce(new TypeError('Offline'))
      .mockReturnValueOnce(online.promise);
    visitWithRefresh(
      `/manage-connections/?intent=signin&${server(first)}`,
      configFor([second]),
      load
    );
    expect(screen.queryByRole('note')).toBeNull();
    const retry = await screen.findByRole('button', { name: 'sharedUi.configConfig.retry' });
    expect(load).toHaveBeenCalledTimes(1);
    const pageBeforeRetry = screen.getByRole('main');
    fireEvent.click(retry);
    expect(screen.getByRole('main')).toBe(pageBeforeRetry);
    expect(screen.queryByRole('note')).toBeNull();
    expect(mocks.request).not.toHaveBeenCalled();

    await act(async () =>
      online.resolve(Response.json({ ...configFor([first]), hashRouter: { enabled: true } }))
    );
    await waitFor(() => submitted(first));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('continues with the saved server but does not offer cached or discovered servers on failure', async () => {
    const refresh = visitWithRefresh('/connections', configFor([second]));
    mocks.discovery = [second];
    await act(async () => refresh.reject(new TypeError('Offline')));
    expect(screen.getByRole('button', { name: 'sharedUi.configConfig.retry' })).toBeTruthy();
    expect(screen.queryByText(second)).toBeNull();
    expect(mocks.request).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);

    await act(async () => {
      store.set(preferenceAtom, first);
    });
    expect(mocks.request).not.toHaveBeenCalled();
    choose(first);
    await waitFor(() => submitted(first));
  });

  it('shows loading rather than setup guidance while a server awaits binding', () => {
    const path = `/manage-connections/?intent=signin&${server(first)}`;
    mocks.discoveryPending = true;
    const { rerender } = visit(path);
    expect(screen.getByRole('status').textContent).toBe('mindroomUi.connectionsHost.loading');
    expect(screen.queryByRole('note')).toBeNull();
    mocks.discoveryPending = false;
    rerender(configuredPage(path));
    expect(screen.getByRole('note')).toBeTruthy();
  });

  it('shows an unavailable alert when a popup retry loses its grant', async () => {
    mocks.discovery = [first];
    mocks.binds = true;
    mocks.request.mockRejectedValueOnce(new Error('Temporary failure'));
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    visit('/connections');
    await screen.findByRole('alert');
    client.clientRunning = false;
    choose(first);
    expect(open).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('mindroomUi.connectionsHost.unavailable');
  });

  it('retries a failed report handoff in the same tab', async () => {
    mocks.urls = [first];
    mocks.request.mockRejectedValueOnce(new Error('Temporary failure'));
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    visit(`/manage-connections/?intent=signin&${server(first)}`);
    await screen.findByRole('alert');

    choose(first);

    expect(open).not.toHaveBeenCalled();
    await waitFor(() => submitted(first));
  });

  it('offers guidance for an unmatched report hint and does not hand it to a new account', async () => {
    const credentials = {
      baseUrl: 'https://matrix.example.org',
      deviceId: 'DEVICE',
      accessToken: 'fake',
    };
    const bobRoom = '/home/!bobs-room%3Aexample.org';
    const bob = putSession({ ...credentials, userId: '@bob:example.org', lastKnownPath: bobRoom });
    putSession({ ...credentials, userId: '@alice:example.org' });
    mocks.urls = [first];

    const queryClient = new QueryClient();
    function SignedInVisit() {
      const session = useActiveSession();
      const { pathname } = useLocation();
      // Like ClientRoot, remount the signed-in tree without changing the router's history entry.
      return (
        <QueryClientProvider client={queryClient}>
          <ClientLayout key={session?.sessionId} nav={null}>
            <Routes>
              <Route path="/manage-connections/" element={<ConnectionsPage />} />
              <Route path="/home/:roomId" element={<main>{pathname}</main>} />
            </Routes>
          </ClientLayout>
        </QueryClientProvider>
      );
    }

    render(
      providers(
        <ClientConfigProvider value={configFor(mocks.urls)} authority={configFor(mocks.urls)}>
          <MemoryRouter initialEntries={[`/manage-connections/?intent=signin&${server(second)}`]}>
            <SignedInVisit />
          </MemoryRouter>
        </ClientConfigProvider>
      )
    );
    expect(screen.getByRole('note').textContent).toBe('settings.general.connections.noBackend');
    expect(
      screen.queryByRole('button', { name: `settings.general.connections.open ${first}` })
    ).toBeNull();
    expect(mocks.submit).not.toHaveBeenCalled();

    await act(async () => {
      store.set(getComputerServicePreferenceAtom(bob.userId), second);
      setActiveSession(bob.sessionId);
    });

    expect(mocks.submit).not.toHaveBeenCalled();
    expect(screen.getByRole('main').textContent).toBe(bobRoom);
  });

  it('aborts a removed destination and never auto-selects the remaining server', async () => {
    mocks.urls = [first, second];
    mocks.binds = true;
    const pending = deferred<typeof token>();
    mocks.request.mockReturnValueOnce(pending.promise);
    const path = `/manage-connections/?intent=signin&${server(second)}`;
    const { rerender } = visit(path);
    await waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(1));
    mocks.urls = [first];
    rerender(configuredPage(path));
    await act(async () => pending.resolve(token));
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(screen.queryByText(second)).toBeNull();
  });

  it('does not discover or sign in when turned off', () => {
    mocks.discovery = [first];
    mocks.preference = '';
    visit('/connections');
    expect(screen.queryByText(first)).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'signs in to one discovered server with binding (report: %s)',
    async (report) => {
      mocks.discovery = [first];
      mocks.binds = true;
      visit(report ? `/connections?intent=signin&${server(first)}` : '/connections');
      if (report) {
        expect(fetch).not.toHaveBeenCalled();
        expect(mocks.request).not.toHaveBeenCalled();
        choose(first);
      }
      await waitFor(() => submitted(first));
      expect(fetch).toHaveBeenCalledTimes(2);
    }
  );

  it.each([
    ['a list-only server', [undefined, second], null, '/connections'],
    [
      'a listed operator server beside a saved server',
      [undefined, second],
      first,
      `/connections?intent=signin&${server(second)}`,
    ],
    [
      'an overridden deployment server',
      [second],
      first,
      `/connections?intent=signin&${server(second)}`,
    ],
  ])('does not sign in to %s without audience binding', async (_, urls, preference, path) => {
    mocks.urls = urls;
    mocks.preference = preference;
    await act(async () => {
      visit(path);
    });
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.submit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toBeTruthy();
  });

  it('allows a legacy sign-in to the saved server but not to the operator server in a popup', async () => {
    const local = 'http://localhost:8765';
    mocks.urls = [undefined, local];
    mocks.preference = first;
    visit('/connections?intent=signin');
    const popup = { closed: false, postMessage: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    choose(local);
    expect(open).toHaveBeenCalledWith(`${local}/connections/`, 'mindroom-connections');
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent('message', {
          origin: local,
          source: popup as unknown as Window,
          data: { type: 'mindroom:connections-ready' },
        })
      );
    });
    popup.closed = true;
    expect(popup.postMessage).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    choose(first);
    await waitFor(() => submitted(first));
  });

  it('offers a popup for an HTTP server in the explicit chooser', () => {
    const local = 'http://localhost:8765';
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    mocks.urls = [first, local];
    visit('/connections?intent=signin');
    choose(local);
    expect(open).toHaveBeenCalledWith(`${local}/connections/`, 'mindroom-connections');
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it('keeps the popup fallback for HTTP behind HTTPS', () => {
    mocks.urls = ['http://localhost:8765'];
    visit('/connections');
    expect(screen.getByRole('button', { name: /http:\/\/localhost:8765/ })).toBeTruthy();
    expect(mocks.request).not.toHaveBeenCalled();
  });
});
