// @vitest-environment jsdom
// @vitest-environment-options {"url": "https://chat.example.org/connections"}
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  preference: null as string | null,
  binds: false,
  native: false,
  request: vi.fn(),
  submit: vi.fn(),
}));
const client = {
  clientRunning: true,
  getSafeUserId: () => '@owner:example.org',
  getHomeserverUrl: () => 'https://matrix.example.org',
  http: { authedRequest: mocks.request },
};

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => mocks.native } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../config/useClientConfig', () => ({
  useClientConfig: () => ({
    mindroom: { computers: { apiUrl: mocks.urls[0], trustedApiUrls: mocks.urls.slice(1) } },
  }),
}));
vi.mock('../computer/computerServiceSettings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../computer/computerServiceSettings')>()),
  useComputerServicePreference: () => [mocks.preference],
}));
vi.mock('../computer/useAgentServers', () => ({
  useAgentServerDiscovery: (enabled: boolean) => ({ urls: enabled ? mocks.discovery : [] }),
}));
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));
vi.mock('./openConnections', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./openConnections')>()),
  submitConnectionsHandoff: mocks.submit,
}));
vi.mock('./ConnectionsHost', () => ({ ConnectionsHost: () => <section>in-app host</section> }));
vi.mock('./ConnectionsSettings', () => ({
  ConnectionsSettings: () => <section>settings card</section>,
}));
vi.mock('../ui/page/Page', () => ({
  Page: ({ children }: { children?: React.ReactNode }) => <main>{children}</main>,
  PageContent: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
}));

const page = (path: string) => (
  <MemoryRouter basename="/base" initialEntries={[`/base${path}`]}>
    <ConnectionsPage />
  </MemoryRouter>
);

const visit = (path: string) => render(page(path));
const server = (url: string) => `server=${encodeURIComponent(url)}`;
const choose = (url: string) =>
  fireEvent.click(screen.getByRole('button', { name: `settings.general.connections.open ${url}` }));
const submitted = (url: string) =>
  expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(url, token, '/base');

beforeEach(() => {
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
  mocks.urls = [];
  mocks.discovery = [];
  mocks.preference = null;
  mocks.binds = false;
  mocks.native = false;
  mocks.request.mockReset();
  mocks.submit.mockClear();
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

    function SignedInVisit() {
      const session = useActiveSession();
      const { pathname } = useLocation();
      // Like ClientRoot, remount the signed-in tree without changing the router's history entry.
      return (
        <ClientLayout key={session?.sessionId} nav={null}>
          <Routes>
            <Route path="/manage-connections/" element={<ConnectionsPage />} />
            <Route path="/home/:roomId" element={<main>{pathname}</main>} />
          </Routes>
        </ClientLayout>
      );
    }

    render(
      <MemoryRouter initialEntries={[`/manage-connections/?intent=signin&${server(second)}`]}>
        <SignedInVisit />
      </MemoryRouter>
    );
    expect(screen.getByRole('note').textContent).toBe('settings.general.connections.noBackend');
    expect(
      screen.queryByRole('button', { name: `settings.general.connections.open ${first}` })
    ).toBeNull();
    expect(mocks.submit).not.toHaveBeenCalled();

    await act(async () => {
      mocks.preference = second; // Only Bob has saved the report server.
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
    rerender(page(path));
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
