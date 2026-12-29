// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ConnectionsIdentity, ConnectionsWorkspaceProps } from '@mindroom/connections-ui';
import { SyncState, type MatrixClient } from 'matrix-js-sdk';
import { useLayoutEffect, useState, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { createStore, Provider } from 'jotai';
import { DestinationNavigatorProvider } from '../shell/DestinationNavigatorProvider';
import { ClientConfigProvider } from '../config/useClientConfig';
import { useDestinationNavigator } from '../destinations/destinationNavigator';
import { useOpenConnections } from '../destinations/useOpenConnections';
import { openUniversalLinkPath, setNativeAppPathNavigator } from '../native/nativeUniversalLinks';
import { destinationNoticeAtom } from '../navigation/destinationContext';
import { settingsModalAtom } from '../navigation/settingsModal';
import { createUnsavedAnswers } from '../navigation/unsavedMessageAnswers';
import { HistoryStackProvider } from '../routes/historyStack';
import { getConnectionsPath } from '../routes/pathUtils';
import { DEFAULT_TIMEOUT_MS } from '../lib/mindroomHttp';
import { MindroomServerError } from '../lib/mindroomRequestError';
import { deferred } from '../threads/open/test-utils/deferred';
import { ConnectionsPage } from './ConnectionsPage';
import { ConnectionsShortcutTile } from './ConnectionsShortcutTile';
import { createConnectionsTransport, type ConnectionsTransport } from './connectionsTransport';

const first = 'https://first.example.org';
const second = 'https://second.example.org';
const subject = '@owner:example.org';
const me = {
  matrix_user_id: subject,
  display_name: 'Example Owner',
  email: null,
  egress_enabled: true,
  contacts_enabled: false,
  is_administrator: true,
  dashboard_url: `${first}/dashboard`,
} satisfies ConnectionsIdentity;
const { browser, popup } = vi.hoisted(() => ({
  browser: vi.fn(async () => undefined),
  popup: vi.fn(() => 'opened'),
}));
let native = false;
let portalOnly: string[] = [];
let pending = false;
let origins: string[];
let transports: Record<string, ConnectionsTransport>;

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => native, getPlatform: () => (native ? 'ios' : 'web') },
}));
vi.mock('@capacitor/browser', () => ({ Browser: { open: browser } }));
vi.mock('../matrix/hooks/useMatrixClient', () => {
  const client = { getCrypto: () => undefined, getSyncState: () => SyncState.Syncing };
  return { useMatrixClient: () => client };
});
vi.mock('../settings/useSettingsContext', () => ({ useSettingsContext: () => ({}) }));
vi.mock('../settings/railButtons', () => ({ useRailButtons: () => ({}) }));
vi.mock('../plugins/pluginConfig', () => ({ usePluginClientConfig: () => ({}) }));
vi.mock('../theme/useTheme', () => ({ useTheme: () => ({ kind: 'light' }) }));
vi.mock(import('react-i18next'), async (original) => ({
  ...(await original()),
  useTranslation: (() => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  })) as typeof import('react-i18next').useTranslation,
}));
vi.mock('./useConnectionsHandoffServers', () => ({
  useConnectionsHandoffServers: (enabled = true) => ({
    urls: enabled ? [...origins, ...portalOnly] : [],
    pending,
  }),
}));
vi.mock('./useOpenConnectionsPortal', () => ({
  useOpenConnectionsPortal: () => popup,
  useConnectionsHandoff: () => {
    throw new Error('An in-app visit must not start browser handoff');
  },
}));
vi.mock('./useConnectionsTransport', () => ({
  useConnectionsServerOrigins: () => origins,
  useConnectionsTransport: (origin?: string) => (origin ? transports[origin] : undefined),
}));

function WorkspaceEditor({ view }: { view: 'contacts' | 'keys' }) {
  const [editing, setEditing] = useState(false);
  const cancel = (
    <button type="button" onClick={() => setEditing(false)}>
      Cancel editing
    </button>
  );
  return (
    <div className="mr-connections-root">
      <button type="button" onClick={() => setEditing(true)}>
        Edit…
      </button>
      {view === 'keys' && editing && (
        <form aria-label="Edit service">
          <input aria-label="Service name" />
          {cancel}
        </form>
      )}
      <div data-connections-overlays="">
        {view === 'contacts' && editing && (
          <div role="dialog" data-state="open" aria-label="Change your rules and tools">
            <textarea aria-label="Rules" />
            {cancel}
          </div>
        )}
      </div>
    </div>
  );
}

vi.mock('@mindroom/connections-ui/style.css', () => ({}));
vi.mock('@mindroom/connections-ui', () => ({
  ConnectionsWorkspace: ({
    identity,
    backendOrigin,
    agentName,
    view,
    navigate,
    onBack,
    serverPicker,
    onExternalLink,
    browserAction,
    agentDevice,
    matrixAccount,
  }: ConnectionsWorkspaceProps) => (
    <section aria-label="Workspace">
      <p>
        {identity.display_name} {backendOrigin} {view} {agentName}
      </p>
      {identity.is_administrator && <a href={identity.dashboard_url}>Dashboard</a>}
      {serverPicker}
      {browserAction}
      {agentDevice && <p>Encrypted room controls available</p>}
      {(view === 'contacts' || view === 'keys') && <WorkspaceEditor view={view} />}
      <p>{matrixAccount?.text?.accountTitle}</p>
      <button type="button" onClick={() => navigate('models')}>
        Models
      </button>
      <button type="button" onClick={() => navigate('keys')}>
        Keys
      </button>
      {view !== 'overview' && (
        <button type="button" onClick={() => navigate('overview')}>
          Back to Connections
        </button>
      )}
      <button type="button" onClick={onBack}>
        Return to chat
      </button>
      {['https://provider.example.org/start', 'http://provider.example.org/start'].map((url) => (
        <a
          href={url}
          key={url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(event) => onExternalLink?.(event, url)}
        >
          {url}
        </a>
      ))}
    </section>
  ),
}));

function fixture(origin: string, readIdentity: () => Promise<unknown>, scopeKey = 1) {
  const readMe = vi.fn(readIdentity);
  const transport: ConnectionsTransport = {
    origin,
    userId: subject,
    scopeKey,
    async request(path, init, read) {
      expect(path).toBe('/api/connections/me');
      expect(init.signal).toBeDefined();
      return read(Response.json(await readMe()));
    },
    dispose: vi.fn(),
  };
  transports[origin] = transport;
  return readMe;
}

function App(props: { connectionsPage?: ReactNode }) {
  const [unsavedAnswers] = useState(createUnsavedAnswers);
  return (
    <ClientConfigProvider value={{}}>
      <DestinationNavigatorProvider unsavedAnswers={unsavedAnswers}>
        <TestRoutes {...props} />
      </DestinationNavigatorProvider>
    </ClientConfigProvider>
  );
}

function TestRoutes({ connectionsPage = <ConnectionsPage /> }: { connectionsPage?: ReactNode }) {
  const navigate = useNavigate();
  const openConnections = useOpenConnections();
  const { openHref } = useDestinationNavigator();
  useLayoutEffect(
    () => setNativeAppPathNavigator((path, options) => void navigate(path, options)),
    [navigate]
  );
  return (
    <>
      <button type="button" onClick={() => void navigate(-1)}>
        Device back
      </button>
      <Routes>
        <Route path="/connections/" element={connectionsPage} />
        <Route
          path="/manage-connections/"
          element={
            <>
              <button type="button" onClick={() => openHref('mindroom://ui/connections/models')}>
                Open Models link
              </button>
              {connectionsPage}
            </>
          }
        />
        <Route
          path="/room/example"
          element={
            <>
              <button type="button" onClick={() => openConnections('agents', { agent: 'demo' })}>
                Open Connections
              </button>
              <button type="button" onClick={() => openConnections()}>
                Open overview
              </button>
            </>
          }
        />
        <Route
          path="/settings/agents"
          element={<ConnectionsShortcutTile onOpen={() => undefined} />}
        />
        <Route
          path="/home/"
          element={
            <>
              <p>Chat home</p>
              <button type="button" onClick={() => openConnections()}>
                Open overview
              </button>
            </>
          }
        />
        <Route path="/usage/" element={<h1>Usage</h1>} />
      </Routes>
    </>
  );
}
let visitKey = 0;
const visit = (
  entry: string,
  connectionsPage?: ReactNode,
  store?: ReturnType<typeof createStore>
) => {
  const [pathname, search] = entry.split('?', 2);
  const app = (
    <MemoryRouter initialEntries={[{ pathname, search, key: `visit-${++visitKey}` }]}>
      <HistoryStackProvider sessionId="fixture-session">
        <App connectionsPage={connectionsPage} />
      </HistoryStackProvider>
    </MemoryRouter>
  );
  return render(store ? <Provider store={store}>{app}</Provider> : app);
};
const picker = () => screen.getByRole('combobox', { name: 'sharedUi.serverPicker.server' });
const backToChat = () =>
  screen.getByRole('button', { name: 'mindroomUi.local-mindroom.connect.backToChat' });
const expectLoading = () => {
  expect(screen.getByRole('status').textContent).toBe('mindroomUi.connectionsHost.loading');
  expect(screen.queryByRole('heading')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Workspace' })).toBeNull();
  expect(backToChat().hasAttribute('data-page-back-owner')).toBe(true);
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  native = false;
  portalOnly = [];
  pending = false;
  browser.mockClear();
  popup.mockClear();
});

it('gives the scoped workspace the agent device host and localized Matrix account copy', async () => {
  origins = [first];
  transports = {};
  fixture(first, async () => me);
  visit('/manage-connections/');
  expect(await screen.findByText('Encrypted room controls available')).toBeTruthy();
  expect(screen.getByText('mindroomUi.matrixAccount.accountTitle')).toBeTruthy();
});

it.each([
  { owner: 'dialog', view: 'contacts' },
  { owner: 'form', view: 'keys' },
] as const)(
  'blocks a warm external Usage link during an embedded Connections $owner and permits a retry',
  async ({ owner, view }) => {
    origins = [first];
    transports = {};
    fixture(first, async () => me);
    const store = createStore();
    const { container } = visit(getConnectionsPath(view), undefined, store);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit…' }));
    const editor = screen.getByRole(owner);
    if (owner === 'form') {
      // The navigation drawer makes the current phone page inert without unmounting it.
      container.setAttribute('data-phone-page', '');
      container.setAttribute('inert', '');
    }

    act(() => openUniversalLinkPath('/ui/page/usage'));
    expect(store.get(destinationNoticeAtom)).toBe('unfinishedWork');
    container.removeAttribute('inert');
    expect(screen.getByRole(owner)).toBe(editor);

    fireEvent.click(screen.getByRole('button', { name: 'Cancel editing' }));
    expect(screen.queryByRole(owner)).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Usage' })).toBeNull();
    act(() => openUniversalLinkPath('/ui/page/usage'));
    expect(screen.getByRole('heading', { name: 'Usage' })).toBeTruthy();
    expect(store.get(destinationNoticeAtom)).toBeUndefined();
  }
);

it('starts loading the workspace stylesheet alongside identity and keeps Back and Retry on failure', async () => {
  origins = [first];
  transports = {};
  const identity = deferred<unknown>();
  const stylesheet = deferred<Record<string, never>>();
  const readMe = fixture(first, () => identity.promise);
  const loadStylesheet = vi.fn(() => stylesheet.promise);
  vi.resetModules(); // The shared lazy component may already have loaded in another test.
  vi.doMock('@mindroom/connections-ui/style.css', loadStylesheet);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const { ConnectionsHost } = await import('./ConnectionsHost');
    expect(loadStylesheet).not.toHaveBeenCalled();
    visit('/manage-connections/', <ConnectionsHost />);
    expect(readMe).toHaveBeenCalledOnce();
    await waitFor(() => expect(loadStylesheet).toHaveBeenCalledOnce());
    expectLoading();
    await act(async () => identity.resolve(me));
    expectLoading();
    await act(async () => stylesheet.reject(new Error('Workspace stylesheet failed to load')));
    expect(await screen.findByText('sharedUi.partUnavailable.failed')).toBeTruthy();
    expect(backToChat().hasAttribute('data-page-back-owner')).toBe(true);
    vi.doMock('@mindroom/connections-ui/style.css', () => ({}));
    fireEvent.click(screen.getByRole('button', { name: 'sharedUi.partUnavailable.retry' }));
    expect(await screen.findByRole('region', { name: 'Workspace' })).toBeTruthy();
    expect(readMe).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
    vi.doMock('@mindroom/connections-ui/style.css', () => ({}));
  }
});

it('loads recovered workspace assets on return after leaving before identity', async () => {
  origins = [first];
  transports = {};
  const identity = deferred<unknown>();
  const stylesheet = deferred<Record<string, never>>();
  const readMe = fixture(first, async () => me).mockReturnValueOnce(identity.promise);
  const loadStylesheet = vi.fn(() => stylesheet.promise);
  vi.resetModules();
  vi.doMock('@mindroom/connections-ui/style.css', loadStylesheet);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    const { ConnectionsHost } = await import('./ConnectionsHost');
    visit('/manage-connections/', <ConnectionsHost />);
    await waitFor(() => expect(loadStylesheet).toHaveBeenCalledOnce());
    await act(async () => stylesheet.reject(new Error('Workspace stylesheet failed to load')));
    expectLoading();
    fireEvent.click(backToChat());
    expect(screen.getByText('Chat home')).toBeTruthy();

    vi.doMock('@mindroom/connections-ui/style.css', () => ({}));
    fireEvent.click(screen.getByRole('button', { name: 'Open overview' }));
    expect(readMe).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole('region', { name: 'Workspace' })).toBeTruthy();
    expect(screen.queryByText('sharedUi.partUnavailable.failed')).toBeNull();
    await act(async () => identity.resolve(me));
  } finally {
    warn.mockRestore();
    vi.doMock('@mindroom/connections-ui/style.css', () => ({}));
  }
});

it.each(['https://discovered.example.org', 'http://192.168.1.50:8765'])(
  'offers the named browser-only server %s after opening Connected accounts',
  (server) => {
    origins = [];
    transports = {};
    portalOnly = [server];
    visit('/settings/agents');
    fireEvent.click(screen.getByRole('button', { name: 'settings.general.connections.open' }));
    expect(screen.getByText(server)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Workspace' })).toBeNull();
    expect(popup).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'sharedUi.userChips.openInBrowser' }));
    expect(popup).toHaveBeenCalledExactlyOnceWith(server, {
      portalPath: '/connections/',
    });
  }
);

it('uses the same picker for a browser-only server without offering fallback for a denied server', async () => {
  origins = [first];
  transports = {};
  const lan = 'http://192.168.1.50:8765';
  portalOnly = [lan];
  fixture(first, async () => {
    throw new MindroomServerError('Denied', 403);
  });
  visit('/manage-connections/?view=keys&agent=example');
  expect(await screen.findByText('mindroomUi.connectionsHost.denied')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'sharedUi.userChips.openInBrowser' })).toBeNull();
  fireEvent.change(picker(), { target: { value: lan } });
  expect(popup).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'sharedUi.userChips.openInBrowser' }));
  expect(popup).toHaveBeenCalledExactlyOnceWith(lan, { portalPath: '/connections/egress' });
});

it('opens a scoped agent view from a conversation, changes section, and returns to that conversation', async () => {
  origins = [first];
  transports = {};
  const readMe = fixture(first, async () => me);
  visit('/room/example');
  fireEvent.click(screen.getByRole('button', { name: 'Open Connections' }));
  expect(await screen.findByText(`Example Owner ${first} agents demo`)).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Dashboard' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Models' }));
  expect(screen.getByText(`Example Owner ${first} models`)).toBeTruthy();
  expect(readMe).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'sharedUi.userChips.openInBrowser' }));
  expect(popup).toHaveBeenCalledExactlyOnceWith(first, {
    portalPath: '/connections/#model-accounts',
  });
  fireEvent.click(screen.getByRole('button', { name: 'Return to chat' }));
  expect(screen.getByRole('button', { name: 'Open Connections' })).toBeTruthy();
});

it('lets Back return to the conversation without waiting for a single server identity', async () => {
  origins = [first];
  transports = {};
  const identity = deferred<unknown>();
  const readMe = fixture(first, () => identity.promise);
  visit('/room/example');
  fireEvent.click(screen.getByRole('button', { name: 'Open Connections' }));
  expect(readMe).toHaveBeenCalledOnce();
  expectLoading();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByText(first)).toBeNull();
  fireEvent.click(backToChat());
  await act(async () => identity.resolve(me));
  expect(screen.getByRole('button', { name: 'Open Connections' })).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Workspace' })).toBeNull();
});

it('returns to the scoped Agents entry after following a Models link', async () => {
  origins = [first];
  transports = {};
  fixture(first, async () => me);
  visit('/room/example');
  fireEvent.click(screen.getByRole('button', { name: 'Open Connections' }));
  expect(await screen.findByText(`Example Owner ${first} agents demo`)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Open Models link' }));
  expect(screen.getByText(`Example Owner ${first} models`)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Return to chat' }));
  expect(screen.getByText(`Example Owner ${first} agents demo`)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Return to chat' }));
  expect(screen.getByRole('button', { name: 'Open Connections' })).toBeTruthy();
});

it.each(['Open overview', 'Open Connections'])(
  'returns to the overview without reopening a detail on device Back after %s',
  async (entry) => {
    origins = [first];
    transports = {};
    fixture(first, async () => me);
    visit('/room/example');
    fireEvent.click(screen.getByRole('button', { name: entry }));
    if (entry === 'Open overview') {
      fireEvent.click(await screen.findByRole('button', { name: 'Models' }));
    }
    fireEvent.click(await screen.findByRole('button', { name: 'Keys' }));
    expect(screen.getByText(`Example Owner ${first} keys`)).toBeTruthy();
    if (entry === 'Open overview') {
      fireEvent.click(screen.getByRole('button', { name: 'Device back' }));
      expect(screen.getByText(`Example Owner ${first} models`)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Keys' }));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Back to Connections' }));
    expect(screen.getByText(`Example Owner ${first} overview`)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Device back' }));
    expect(screen.getByRole('button', { name: entry })).toBeTruthy();
  }
);

it('keeps the selected server when its detail has an overview for another server behind it', async () => {
  origins = [first, second];
  transports = {};
  fixture(first, async () => me);
  fixture(second, async () => me, 2);
  visit(`/manage-connections/?view=overview&server=${encodeURIComponent(first)}`);
  fireEvent.click(await screen.findByRole('button', { name: 'Models' }));
  fireEvent.change(picker(), { target: { value: second } });
  fireEvent.click(await screen.findByRole('button', { name: 'Back to Connections' }));
  expect(screen.getByText(`Example Owner ${second} overview`)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Device back' }));
  expect(await screen.findByText(`Example Owner ${first} overview`)).toBeTruthy();
});

it('does not latch a workspace default from the partial list', async () => {
  pending = true;
  origins = [first];
  transports = {};
  const readFirst = fixture(first, async () => me);
  fixture(second, async () => me, 2);
  const { rerender } = visit('/manage-connections/');
  expectLoading();
  expect(readFirst).not.toHaveBeenCalled();

  pending = false;
  origins = [first, second];
  rerender(
    <MemoryRouter>
      <App />
    </MemoryRouter>
  );
  expect(readFirst).not.toHaveBeenCalled();
  fireEvent.change(picker(), { target: { value: second } });
  expect(await screen.findByText(`Example Owner ${second} overview`)).toBeTruthy();
});

it('keeps the server picker usable before a transport and while its identity is pending', async () => {
  origins = [first, second];
  transports = {};
  const entry = `/manage-connections/?view=agents&agent=demo&server=${encodeURIComponent(first)}`;
  const page = () => (
    <MemoryRouter initialEntries={[entry]}>
      <App />
    </MemoryRouter>
  );
  const { rerender } = render(page());
  expectLoading();
  expect(picker()).toHaveProperty('value', first);

  const identity = deferred<unknown>();
  const readFirst = fixture(first, () => identity.promise);
  const readSecond = fixture(second, async () => me, 2);
  rerender(page());
  expectLoading();
  expect(readFirst).toHaveBeenCalledOnce();
  expect(readSecond).not.toHaveBeenCalled();
  fireEvent.change(picker(), { target: { value: second } });
  expect(await screen.findByText(`Example Owner ${second} agents`)).toBeTruthy();
  await act(async () => identity.resolve(me));
  expect(picker()).toHaveProperty('value', second);
  expect(screen.queryByText(`Example Owner ${first} agents demo`)).toBeNull();
});

it('requires a trusted choice for an unmatched hint, and does not substitute a removed server', async () => {
  origins = [first, second];
  transports = {};
  const readFirst = fixture(first, async () => me);
  const readSecond = fixture(second, async () => me, 2);
  const { rerender } = visit(
    '/manage-connections/?view=keys&server=https%3A%2F%2Funtrusted.example.org'
  );
  expect(screen.getByText('mindroomUi.connectionsHost.untrustedServer')).toBeTruthy();
  expect(readFirst).not.toHaveBeenCalled();
  expect(readSecond).not.toHaveBeenCalled();
  fireEvent.change(picker(), { target: { value: second } });
  expect(await screen.findByText(`Example Owner ${second} keys`)).toBeTruthy();
  origins = [first];
  rerender(
    <MemoryRouter>
      <App />
    </MemoryRouter>
  );
  expect(screen.getByText('mindroomUi.connectionsHost.untrustedServer')).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Workspace' })).toBeNull();
  expect(readFirst).not.toHaveBeenCalled();
});

it('drops a late identity on server switch and refuses to mount for another Matrix user', async () => {
  origins = [first, second];
  transports = {};
  const late = deferred<unknown>();
  fixture(first, () => late.promise);
  fixture(second, async () => ({ ...me, matrix_user_id: '@other:example.org' }), 2);
  visit(`/manage-connections/?view=overview&server=${encodeURIComponent(first)}`);
  fireEvent.change(picker(), { target: { value: second } });
  await act(async () => late.resolve(me));
  expect(await screen.findByText('mindroomUi.connectionsHost.denied')).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Workspace' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'sharedUi.userChips.openInBrowser' })).toBeNull();
});

it.each([
  ['an unsupported endpoint', new MindroomServerError('Not found', 404), 'unsupported'],
  ['a network failure', new TypeError('Failed to fetch'), 'unavailable'],
  ['a null identity', null, 'unavailable'],
  ['a missing Matrix ID', {}, 'unavailable'],
  ['a nonstring Matrix ID', { ...me, matrix_user_id: 42 }, 'unavailable'],
  ['a blank Matrix ID', { ...me, matrix_user_id: '  ' }, 'unavailable'],
])(
  'offers explicit browser fallback for %s and lets a retry succeed',
  async (_label, failure, message) => {
    origins = [first];
    transports = {};
    const readMe = fixture(first, async () => me);
    if (failure instanceof Error) readMe.mockRejectedValueOnce(failure);
    else readMe.mockResolvedValueOnce(failure);
    visit('/manage-connections/?view=overview');
    expect(await screen.findByText(`mindroomUi.connectionsHost.${message}`)).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Workspace' })).toBeNull();
    expect(popup).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'sharedUi.userChips.openInBrowser' }));
    expect(popup).toHaveBeenCalledExactlyOnceWith(first, { portalPath: '/connections/' });
    fireEvent.click(screen.getByRole('button', { name: 'mindroomUi.usage.retry' }));
    expect(await screen.findByText(`Example Owner ${first} overview`)).toBeTruthy();
  }
);

it.each(['proof', '/api/connections/session/token', '/api/connections/me'])(
  'offers Retry when the initial %s stalls',
  async (stalledAt) => {
    vi.useFakeTimers();
    origins = [first];
    const proof = {
      access_token: 'proof',
      token_type: 'Bearer',
      matrix_server_name: 'example.org',
      expires_in: 30,
    };
    const mint = vi.fn(async () => proof);
    if (stalledAt === 'proof') mint.mockReturnValueOnce(deferred<never>().promise);
    const mx = {
      getHomeserverUrl: () => 'https://matrix.example.org',
      getSafeUserId: () => subject,
      http: { authedRequest: mint },
    } as unknown as MatrixClient;
    transports = { [first]: createConnectionsTransport(mx, first, subject, () => true) };
    let stalledBody = false;
    const fetch = vi.fn(async (url: string) => {
      const { pathname } = new URL(url);
      if (pathname === '/_matrix/client/versions') {
        return Response.json({
          versions: ['v1.1'],
          unstable_features: { 'io.mindroom.openid_audience': true },
        });
      }
      if (pathname === stalledAt && !stalledBody) {
        stalledBody = true;
        return new Response(new ReadableStream());
      }
      return Response.json(
        pathname === '/api/connections/me'
          ? me
          : { matrix_user_id: subject, token: 'fixture-connections-token', expires_in: 60 }
      );
    });
    vi.stubGlobal('fetch', fetch);
    visit('/manage-connections/?view=overview');
    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(stalledAt === 'proof' ? mint.mock.calls.length === 1 : stalledBody).toBe(true);
    expect(screen.getByRole('status')).toBeTruthy();
    await act(async () => vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT_MS));
    expect(screen.getByText('mindroomUi.connectionsHost.unavailable')).toBeTruthy();

    vi.useRealTimers();
    fireEvent.click(screen.getByRole('button', { name: 'mindroomUi.usage.retry' }));
    expect(await screen.findByText(`Example Owner ${first} overview`)).toBeTruthy();
    expect(mint).toHaveBeenCalledTimes(stalledAt === '/api/connections/me' ? 1 : 2);
  }
);

it.each([
  ['models', '/connections/#model-accounts', false],
  ['apps', '/connections/apps', false],
  ['agents&agent=mind_bob', '/connections/#agent-mind_bob', false],
  ['agents&agent=demo%2Fother', '/connections/', false],
  ['agents&agent=mind_bob', '/connections/#agent-mind_bob', true],
  ['keys&agent=demo_1', '/connections/egress#egress-agent-demo_1', false],
  ['keys&agent=demo%3Fnext%3Dbad', '/connections/egress', false],
  ['contacts', '/connections/contacts', false],
  ['keys&agent=demo_1', '/connections/egress#egress-agent-demo_1', true],
] as const)(
  'opens legacy %s as %s when asked to open in browser (bundled: %s)',
  async (view, portalPath, bundled) => {
    native = bundled;
    origins = [first, second];
    transports = {};
    fixture(second, async () => {
      throw new MindroomServerError('Not found', 404);
    });
    visit(`/manage-connections/?view=${view}&server=${encodeURIComponent(second)}&next=ignored`);
    expect(await screen.findByText('mindroomUi.connectionsHost.unsupported')).toBeTruthy();
    expect(popup).not.toHaveBeenCalled();
    expect(browser).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'sharedUi.userChips.openInBrowser' }));
    if (bundled) {
      await waitFor(() =>
        expect(browser).toHaveBeenCalledExactlyOnceWith({ url: second + portalPath })
      );
      expect(popup).not.toHaveBeenCalled();
    } else {
      expect(popup).toHaveBeenCalledExactlyOnceWith(second, { portalPath });
      expect(browser).not.toHaveBeenCalled();
    }
  }
);

it('returns a native deep link to home and opens only validated external HTTPS in the system browser', async () => {
  native = true;
  origins = [first];
  transports = {};
  fixture(first, async () => me);
  visit('/connections');
  fireEvent.click(await screen.findByRole('link', { name: 'http://provider.example.org/start' }));
  expect(browser).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('link', { name: 'https://provider.example.org/start' }));
  await waitFor(() =>
    expect(browser).toHaveBeenCalledExactlyOnceWith({ url: 'https://provider.example.org/start' })
  );
  fireEvent.click(screen.getByRole('button', { name: 'Return to chat' }));
  expect(screen.getByText('Chat home')).toBeTruthy();
});

it('opens account server settings in place and accepts a single newly saved origin without substituting after removal', async () => {
  const store = createStore();
  origins = [];
  transports = {};
  const readFirst = fixture(first, async () => me);
  const readSecond = fixture(second, async () => me, 2);
  const page = () => (
    <Provider store={store}>
      <MemoryRouter initialEntries={['/manage-connections/']}>
        <App />
      </MemoryRouter>
    </Provider>
  );
  const { rerender } = render(page());
  fireEvent.click(screen.getByRole('button', { name: 'commandPalette.actions.openSettings' }));
  expect(store.get(settingsModalAtom)).toMatchObject({
    initialPage: 'mindroom',
    initialSetting: 'computerServerInUse',
  });
  expect(readFirst).not.toHaveBeenCalled();
  origins = [first];
  rerender(page());
  expect(await screen.findByText(`Example Owner ${first} overview`)).toBeTruthy();
  origins = [second];
  rerender(page());
  expect(screen.getByText('mindroomUi.connectionsHost.untrustedServer')).toBeTruthy();
  expect(readSecond).not.toHaveBeenCalled();
});
