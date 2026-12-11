// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { ClientEvent, SyncState } from 'matrix-js-sdk';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useClientConfig, type ClientConfig } from '../config/useClientConfig';
import { copyToClipboard } from '../lib/dom';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../matrix/state/roomList';
import { welcomeSetupDismissedStorageKey } from '../preferences/accountStorageKeys';
import { getLocalMindroomConnections, type LocalMindroomConnectionsResponse } from './api';
import { LocalMindroomSetup } from './LocalMindroomSetup';
import { notifyLocalMindroomConnectionsChanged } from './provisioning';

vi.mock('../config/useClientConfig', () => ({ useClientConfig: vi.fn() }));
vi.mock('../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: vi.fn() }));
vi.mock('./api', () => ({ getLocalMindroomConnections: vi.fn() }));
vi.mock('../lib/dom', () => ({ copyToClipboard: vi.fn() }));

const USER_ID = '@ada:example.test';
const ORIGIN = 'https://example.test';
const TITLE = 'Connect a local MindRoom';
const getOpenIdToken = vi.fn(async () => ({ access_token: 'openid-token' }));
const connections = vi.mocked(getLocalMindroomConnections);

function CurrentPath() {
  const { pathname, search } = useLocation();
  return <div data-testid="path">{pathname + search}</div>;
}

const showWelcome = async ({
  hasAgents = false,
  joinedRooms = [],
}: { hasAgents?: boolean; joinedRooms?: string[] } = {}) => {
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: joinedRooms });
  const view = render(
    <Provider store={store}>
      <MemoryRouter initialEntries={['/home/']}>
        <LocalMindroomSetup hasAgents={hasAgents} />
        <CurrentPath />
      </MemoryRouter>
    </Provider>
  );
  await act(async () => undefined);
  return { ...view, store };
};

const region = () => screen.queryByRole('region', { name: TITLE });
const assertHidden = () => {
  expect(region()).toBeNull();
  expect(screen.queryByRole('link', { name: 'Create a room' })).toBeNull();
};

const mockAccount = (userId: string) => {
  const mx = Object.assign(new EventEmitter(), {
    getSafeUserId: () => userId,
    getHomeserverUrl: () => ORIGIN,
    getAccessToken: () => 'matrix-token',
    getOpenIdToken,
    getSyncState: () => SyncState.Prepared,
    getSyncStateData: vi.fn(() => ({ fromCache: false })),
  });
  vi.mocked(useMatrixClient).mockReturnValue(mx as unknown as ReturnType<typeof useMatrixClient>);
  return mx;
};

beforeEach(() => {
  vi.mocked(useClientConfig).mockReturnValue({ sidebar: { mindRoomProvisioningUrl: ORIGIN } });
  mockAccount(USER_ID);
  connections.mockResolvedValue({ connections: [] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
});

describe('Local MindRoom welcome card', () => {
  it('appears on the first visit to an empty account, using the same-origin service', async () => {
    expect(localStorage.length).toBe(0);
    await showWelcome();
    expect(region()).not.toBeNull();
    expect(getOpenIdToken).toHaveBeenCalledOnce();
    expect(connections).toHaveBeenCalledWith(
      'openid-token',
      ORIGIN,
      undefined,
      expect.any(AbortSignal)
    );
  });

  it.each([true, false])('waits for live sync before probing (joined: %s)', async (joined) => {
    const mx = mockAccount(USER_ID);
    mx.getSyncStateData.mockReturnValue({ fromCache: true });
    const { store } = await showWelcome();
    assertHidden();
    expect(getOpenIdToken).not.toHaveBeenCalled();
    expect(connections).not.toHaveBeenCalled();

    await act(async () => {
      // Room updates from the response are applied before the SDK reports live Prepared.
      if (joined) store.set(allRoomsAtom, { type: 'PUT', roomId: '!joined:example.test' });
      mx.getSyncStateData.mockReturnValue({ fromCache: false });
      mx.emit(ClientEvent.Sync, SyncState.Prepared, SyncState.Prepared, mx.getSyncStateData());
    });

    if (joined) assertHidden();
    else expect(region()).not.toBeNull();
    expect(getOpenIdToken).toHaveBeenCalledTimes(joined ? 0 : 1);
    expect(connections).toHaveBeenCalledTimes(joined ? 0 : 1);
  });

  it('appears when all connections were revoked', async () => {
    connections.mockResolvedValue({ connections: [{ revoked_at: '2026-02-28T12:00:00Z' }] });
    await showWelcome();
    expect(region()).not.toBeNull();
  });

  it.each<{
    reason: string;
    joinedRooms?: string[];
    hasAgents?: boolean;
    sidebar?: ClientConfig['sidebar'];
  }>([
    { reason: 'a joined room', joinedRooms: ['!joined:example.test'] },
    { reason: 'an agent', hasAgents: true },
    { reason: 'a deployment opt-out', sidebar: { showMindRoom: false } },
    {
      reason: 'a cross-origin account',
      sidebar: { mindRoomProvisioningUrl: 'https://other.test' },
    },
  ])('does not query OpenID or provisioning with $reason', async ({ sidebar, ...options }) => {
    if (sidebar) vi.mocked(useClientConfig).mockReturnValue({ sidebar });
    await showWelcome(options);
    assertHidden();
    expect(getOpenIdToken).not.toHaveBeenCalled();
    expect(connections).not.toHaveBeenCalled();
  });

  it('hides when there is an active connection', async () => {
    connections.mockResolvedValue({ connections: [{ id: 'active' }] });
    await showWelcome();
    expect(connections).toHaveBeenCalledOnce();
    assertHidden();
  });

  it.each(['OpenID', 'provisioning'])('hides without an error when %s fails', async (source) => {
    if (source === 'OpenID') getOpenIdToken.mockRejectedValueOnce(new Error('OpenID unavailable'));
    else connections.mockRejectedValueOnce(new Error('Not found (404)'));
    await showWelcome();
    assertHidden();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(getOpenIdToken).toHaveBeenCalledOnce();
    expect(connections).toHaveBeenCalledTimes(source === 'OpenID' ? 0 : 1);
  });

  it.each([
    [true, 'Copied'],
    [false, 'Copy failed'],
  ] as const)('copies the command and announces the result (%s)', async (outcome, status) => {
    vi.mocked(copyToClipboard).mockResolvedValueOnce(outcome);
    const view = await showWelcome();
    expect(screen.getByText('uvx mindroom run').tagName).toBe('CODE');
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(copyToClipboard).toHaveBeenCalledWith('uvx mindroom run');
    expect(await screen.findByText(status)).toBe(
      view.container.querySelector('[aria-live="polite"]')
    );
  });

  it('validates the pairing code and navigates with the normalized code', async () => {
    await showWelcome();
    const input = screen.getByRole('textbox', { name: '2. Enter pairing code' });
    const submit = screen.getByRole('button', { name: 'Continue' });
    fireEvent.change(input, { target: { value: 'ABC' } });
    fireEvent.click(submit);
    expect(screen.getByRole('alert').textContent).toContain('Enter the 8-character code');
    expect(screen.getByTestId('path').textContent).toBe('/home/');
    fireEvent.change(input, { target: { value: 'abcd-efgh' } });
    fireEvent.click(submit);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('path').textContent).toBe('/connect?code=ABCD-EFGH');
  });

  it.each([
    ['Create a room', '/home/create/'],
    ['Join a room', '/home/join/'],
  ])('follows the %s fallback link', async (name, path) => {
    await showWelcome();
    fireEvent.click(screen.getByRole('link', { name }));
    expect(screen.getByTestId('path').textContent).toBe(path);
  });

  it('immediately dismisses the card and remembers it for this account on remount', async () => {
    const { unmount } = await showWelcome();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss Local MindRoom setup' }));
    assertHidden();
    expect(localStorage.getItem(welcomeSetupDismissedStorageKey(USER_ID))).toBe('1');
    unmount();

    await showWelcome();
    assertHidden();
    expect(getOpenIdToken).toHaveBeenCalledOnce();

    mockAccount('@another:example.test');
    await showWelcome();
    expect(region()).not.toBeNull();
  });

  it('can dismiss for this login when storage is unavailable', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('Storage unavailable');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('Storage unavailable');
    });
    const { unmount } = await showWelcome();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss Local MindRoom setup' }));
    assertHidden();
    unmount();
    await showWelcome();
    assertHidden();
    expect(connections).toHaveBeenCalledOnce();
  });

  it('refreshes for this account or for a broadcast, but not for other accounts', async () => {
    await showWelcome();
    expect(region()).not.toBeNull();
    connections.mockResolvedValue({ connections: [{ id: 'active' }] });
    await act(async () => notifyLocalMindroomConnectionsChanged('@another:example.test'));
    expect(connections).toHaveBeenCalledOnce();
    await act(async () => notifyLocalMindroomConnectionsChanged(USER_ID));
    assertHidden();
    connections.mockResolvedValue({
      connections: [{ id: 'active', revoked_at: '2026-02-28T12:00:00Z' }],
    });
    await act(async () => notifyLocalMindroomConnectionsChanged());
    expect(region()).not.toBeNull();
  });

  it('ignores an older response that arrives after a connection becomes active', async () => {
    let resolveStale!: (result: LocalMindroomConnectionsResponse) => void;
    const stale = new Promise<LocalMindroomConnectionsResponse>((resolve) => {
      resolveStale = resolve;
    });
    connections
      .mockReturnValueOnce(stale)
      .mockResolvedValueOnce({ connections: [{ id: 'active' }] });
    await showWelcome();
    await act(async () => notifyLocalMindroomConnectionsChanged(USER_ID));
    await act(async () => resolveStale({ connections: [] }));
    assertHidden();
  });
});
