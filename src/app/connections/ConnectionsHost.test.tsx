// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ConnectionsIdentity, ConnectionsWorkspaceProps } from '@mindroom/connections-ui';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { createStore, Provider } from 'jotai';
import type { ReactNode } from 'react';
import { settingsModalAtom } from '../navigation/settingsModal';
import { useHistoryStackRecorder } from '../routes/historyStack';
import { MindroomServerError } from '../lib/mindroomRequestError';
import { deferred } from '../threads/open/test-utils/deferred';
import { ConnectionsPage } from './ConnectionsPage';
import type { ConnectionsTransport } from './connectionsTransport';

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
let origins: string[];
let transports: Record<string, ConnectionsTransport>;

vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => native } }));
vi.mock('@capacitor/browser', () => ({ Browser: { open: browser } }));
vi.mock('../computer/useComputerApiUrl', () => ({
  useComputerApiUrls: () => ({ urls: [], discovered: false }),
}));
vi.mock('../theme/useTheme', () => ({ useTheme: () => ({ kind: 'light' }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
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
  }: ConnectionsWorkspaceProps & { browserAction?: ReactNode }) => (
    <section aria-label="Workspace">
      <p>
        {identity.display_name} {backendOrigin} {view} {agentName}
      </p>
      {identity.is_administrator && <a href={identity.dashboard_url}>Dashboard</a>}
      {serverPicker}
      {browserAction}
      <button type="button" onClick={() => navigate('models')}>
        Models
      </button>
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
    revoke: async () => undefined,
  };
  transports[origin] = transport;
  return readMe;
}

function App() {
  useHistoryStackRecorder('fixture-session');
  const navigate = useNavigate();
  return (
    <Routes>
      <Route path="/connections/" element={<ConnectionsPage />} />
      <Route path="/manage-connections/" element={<ConnectionsPage />} />
      <Route
        path="/room/example"
        element={
          <button
            type="button"
            onClick={() => void navigate('/manage-connections/?view=agents&agent=demo')}
          >
            Open Connections
          </button>
        }
      />
      <Route path="/home/" element={<p>Chat home</p>} />
    </Routes>
  );
}
let visitKey = 0;
const visit = (entry: string) => {
  const [pathname, search] = entry.split('?', 2);
  return render(
    <MemoryRouter initialEntries={[{ pathname, search, key: `visit-${++visitKey}` }]}>
      <App />
    </MemoryRouter>
  );
};
const picker = () => screen.getByRole('combobox', { name: 'sharedUi.serverPicker.server' });

afterEach(() => {
  cleanup();
  native = false;
  browser.mockClear();
  popup.mockClear();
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
  expect(popup).toHaveBeenCalledExactlyOnceWith(first);
  fireEvent.click(screen.getByRole('button', { name: 'Return to chat' }));
  expect(screen.getByRole('button', { name: 'Open Connections' })).toBeTruthy();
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
});

it.each([
  [new MindroomServerError('Not found', 404), 'unsupported'],
  [new TypeError('Failed to fetch'), 'unavailable'],
])('offers explicit browser fallback for %s and lets a retry succeed', async (failure, message) => {
  origins = [first];
  transports = {};
  const readMe = fixture(first, async () => me);
  readMe.mockRejectedValueOnce(failure);
  visit('/manage-connections/?view=overview');
  expect(await screen.findByText(`mindroomUi.connectionsHost.${message}`)).toBeTruthy();
  expect(popup).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'sharedUi.userChips.openInBrowser' }));
  expect(popup).toHaveBeenCalledExactlyOnceWith(first);
  fireEvent.click(screen.getByRole('button', { name: 'mindroomUi.usage.retry' }));
  expect(await screen.findByText(`Example Owner ${first} overview`)).toBeTruthy();
});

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
