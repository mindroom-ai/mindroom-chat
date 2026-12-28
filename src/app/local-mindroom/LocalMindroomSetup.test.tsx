// @vitest-environment jsdom
import { DestinationTestProvider } from '../navigation/test-utils/DestinationTestProvider';
import { EventEmitter } from 'node:events';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { ClientEvent, SyncState } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useClientConfig, type ClientConfig } from '../config/useClientConfig';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { allInvitesAtom } from '../matrix/state/inviteList';
import { allRoomsAtom } from '../matrix/state/roomList';
import { settingsModalAtom } from '../navigation/settingsModal';
import { getLocalMindroomConnections, type LocalMindroomConnectionsResponse } from './api';
import { LocalMindroomSetup } from './LocalMindroomSetup';
import { notifyLocalMindroomConnectionsChanged } from './provisioning';
import { LOCAL_MINDROOM_SETTINGS_PAGE } from './settingsPage';

vi.mock('../config/useClientConfig', () => ({ useClientConfig: vi.fn() }));
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: vi.fn() }));
vi.mock('./api', () => ({ getLocalMindroomConnections: vi.fn() }));

const USER_ID = '@ada:example.test';
const OTHER_USER_ID = '@another:example.test';
const ORIGIN = 'https://example.test';
const ACTION = 'Connect a local MindRoom';
const TEXT = 'Run AI agents on your computer and chat with them here.';
const active = { id: 'active' };
const revoked = { id: 'revoked', revoked_at: '2026-02-28T12:00:00Z' };
const getOpenIdToken = vi.fn(async () => ({ access_token: 'openid-token' }));
const connections = vi.mocked(getLocalMindroomConnections);
const notice = () => screen.queryByRole('button', { name: ACTION });

const mockAccount = (userId = USER_ID, { fromCache = false, hasToken = true } = {}) => {
  const mx = Object.assign(new EventEmitter(), {
    getSafeUserId: () => userId,
    getHomeserverUrl: () => ORIGIN,
    getAccessToken: () => (hasToken ? 'matrix-token' : null),
    getOpenIdToken,
    getSyncState: () => SyncState.Prepared,
    getSyncStateData: vi.fn(() => ({ fromCache })),
  });
  vi.mocked(useMatrixClient).mockReturnValue(mx as unknown as ReturnType<typeof useMatrixClient>);
  return mx;
};

const showWelcome = async ({
  rooms = [],
  invites = [],
}: { rooms?: string[]; invites?: string[] } = {}) => {
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms });
  store.set(allInvitesAtom, { type: 'INITIALIZE', rooms: invites });
  const view = render(<LocalMindroomSetup />, {
    wrapper: ({ children }) => (
      <Provider store={store}>
        <DestinationTestProvider>{children}</DestinationTestProvider>
      </Provider>
    ),
  });
  await act(async () => undefined);
  return { ...view, store };
};

beforeEach(() => {
  vi.mocked(useClientConfig).mockReturnValue({ sidebar: { mindRoomProvisioningUrl: ORIGIN } });
  mockAccount();
  connections.mockResolvedValue({ connections: [] });
});

afterEach(() => {
  cleanup();
  getOpenIdToken.mockReset();
  connections.mockReset();
});

it.each([
  { state: 'no connections', response: { connections: [] } },
  { state: 'only revoked connections', response: { connections: [revoked] } },
  {
    state: 'a desktop pairing share but no connections',
    response: {
      connections: [],
      desktop_pairing_shares: [
        { user_id: '@mindroom_lark:example.test', agent_name: 'lark', namespace: '' },
      ],
    },
  },
])('offers Local MindRoom settings to a synced empty account with $state', async ({ response }) => {
  connections.mockResolvedValue(response);
  const { store } = await showWelcome();
  expect(screen.getByText(TEXT)).toBeTruthy();
  expect(connections).toHaveBeenCalledExactlyOnceWith(
    'openid-token',
    ORIGIN,
    undefined,
    expect.any(AbortSignal)
  );
  fireEvent.click(screen.getByRole('button', { name: ACTION }));
  expect(store.get(settingsModalAtom)).toEqual({
    initialPage: LOCAL_MINDROOM_SETTINGS_PAGE,
    initialSetting: undefined,
    requestId: expect.any(String),
  });
});

it.each<{
  reason: string;
  sidebar?: ClientConfig['sidebar'];
  fromCache?: boolean;
  hasToken?: boolean;
  rooms?: string[];
  invites?: string[];
}>([
  { reason: 'a deployment opt-out', sidebar: { showMindRoom: false } },
  {
    reason: 'a cross-origin homeserver',
    sidebar: { mindRoomProvisioningUrl: 'https://other.test' },
  },
  { reason: 'no access token', hasToken: false },
  { reason: 'only a cached sync', fromCache: true },
  { reason: 'a joined room', rooms: ['!joined:example.test'] },
  { reason: 'a pending invite', invites: ['!invited:example.test'] },
])(
  'does not query OpenID or provisioning with $reason',
  async ({ sidebar, fromCache, hasToken, ...options }) => {
    if (sidebar) vi.mocked(useClientConfig).mockReturnValue({ sidebar });
    mockAccount(USER_ID, { fromCache, hasToken });
    await showWelcome(options);
    expect(notice()).toBeNull();
    expect(getOpenIdToken).not.toHaveBeenCalled();
    expect(connections).not.toHaveBeenCalled();
  }
);

it('checks once the first live sync confirms the account is empty', async () => {
  const mx = mockAccount(USER_ID, { fromCache: true });
  await showWelcome();
  await act(async () => {
    mx.getSyncStateData.mockReturnValue({ fromCache: false });
    mx.emit(ClientEvent.Sync, SyncState.Prepared, SyncState.Prepared, mx.getSyncStateData());
  });
  expect(notice()).toBeTruthy();
  expect(getOpenIdToken).toHaveBeenCalledOnce();
});

it.each([
  { kind: 'joined room', atom: allRoomsAtom },
  { kind: 'pending invite', atom: allInvitesAtom },
])('does not probe when the first live sync delivers a $kind', async ({ atom }) => {
  const mx = mockAccount(USER_ID, { fromCache: true });
  const { store } = await showWelcome();
  await act(async () => {
    // Membership from the sync response arrives before the SDK reports live Prepared.
    store.set(atom, { type: 'PUT', roomId: '!room:example.test' });
    mx.getSyncStateData.mockReturnValue({ fromCache: false });
    mx.emit(ClientEvent.Sync, SyncState.Prepared, SyncState.Prepared, mx.getSyncStateData());
  });
  expect(notice()).toBeNull();
  expect(getOpenIdToken).not.toHaveBeenCalled();
  expect(connections).not.toHaveBeenCalled();
});

it('hides when any connection is active', async () => {
  connections.mockResolvedValue({ connections: [revoked, active] });
  await showWelcome();
  expect(connections).toHaveBeenCalledOnce();
  expect(notice()).toBeNull();
});

it.each(['OpenID', 'provisioning'])('hides silently when %s fails', async (source) => {
  const request = source === 'OpenID' ? getOpenIdToken : connections;
  request.mockRejectedValueOnce(new Error('Not found'));
  await showWelcome();
  expect(notice()).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(getOpenIdToken).toHaveBeenCalledOnce();
  expect(connections).toHaveBeenCalledTimes(source === 'OpenID' ? 0 : 1);
});

it('updates when connections change for this account, but not another one', async () => {
  await showWelcome();
  expect(notice()).toBeTruthy();
  connections.mockResolvedValue({ connections: [active] });
  await act(async () => notifyLocalMindroomConnectionsChanged(OTHER_USER_ID));
  expect(connections).toHaveBeenCalledOnce();
  expect(notice()).toBeTruthy();
  await act(async () => notifyLocalMindroomConnectionsChanged(USER_ID));
  expect(notice()).toBeNull();
  connections.mockResolvedValue({ connections: [revoked] });
  await act(async () => notifyLocalMindroomConnectionsChanged());
  expect(notice()).toBeTruthy();
});

it.each(['unmount', 'account change', 'refresh'])(
  'aborts and ignores the stale request on %s',
  async (reason) => {
    let finish!: (result: LocalMindroomConnectionsResponse) => void;
    connections.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const { unmount, rerender } = await showWelcome();
    const signal = connections.mock.calls[0]?.[3];
    expect(signal?.aborted).toBe(false);

    connections.mockResolvedValue({ connections: [active] });
    if (reason === 'unmount') unmount();
    else if (reason === 'account change') {
      mockAccount(OTHER_USER_ID);
      rerender(<LocalMindroomSetup />);
    } else {
      await act(async () => notifyLocalMindroomConnectionsChanged(USER_ID));
    }
    expect(signal?.aborted).toBe(true);
    await act(async () => finish({ connections: [] }));
    expect(notice()).toBeNull();
    expect(connections).toHaveBeenCalledTimes(reason === 'unmount' ? 1 : 2);
  }
);
