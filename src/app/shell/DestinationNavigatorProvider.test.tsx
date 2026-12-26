// @vitest-environment jsdom
import { useLayoutEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import {
  KnownMembership,
  MatrixClient,
  MatrixEvent,
  MemoryStore,
  Room,
  type Capabilities,
} from 'matrix-js-sdk';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { ServerConfigsLoader } from '../matrix/ServerConfigsLoader';
import { CapabilitiesProvider } from '../matrix/hooks/useCapabilities';
import { ClientStartupProvider } from '../matrix/ClientStartupContext';
import { CheckedMessageLink } from '../rich-text/CheckedMessageLink';
import { MessageDestinationSourceContext } from '../rich-text/messageDestinationLinks';
import { DestinationRoute } from '../navigation/DestinationRoute';
import { openUniversalLinkPath, setNativeAppPathNavigator } from '../native/nativeUniversalLinks';
import {
  destinationNoticeAtom,
  pendingRoomDestinationAtom,
  useDestinationNavigator,
} from '../navigation/destinationContext';
import { settingsModalAtom } from '../navigation/settingsModal';
import { roomSettingsAtom } from '../navigation/roomSettingsState';
import { useOpenRoomSettings } from '../navigation/useRoomSettingsState';
import { useHistoryStackRecorder } from '../routes/historyStack';
import { getHomeRoomPath, withSearchParam } from '../routes/pathUtils';
import { DestinationNavigatorProvider } from './DestinationNavigatorProvider';

vi.mock('../settings/useSettingsContext', async () => {
  const { useCapabilities } = await import('../matrix/hooks/useCapabilities');
  const { isServerAdmin } = await import('../server-admin/accounts');
  return { useSettingsContext: () => ({ serverAdmin: isServerAdmin(useCapabilities()) }) };
});
vi.mock('../settings/railButtons', () => ({ useRailButtons: () => ({ help: true }) }));
vi.mock('../plugins/pluginConfig', () => ({ usePluginClientConfig: () => ({}) }));
const roomId = '!first:example.org';
const other = '!other:example.org';
const threadId = '$thread';
const viewer = '@test:example.org';
const alias = '#other:example.org';
const serverAccounts = '/ui/settings/server-accounts';
const start = `/home/${encodeURIComponent(roomId)}/?threadId=${encodeURIComponent(threadId)}`;
const otherRoom = getHomeRoomPath(alias);
const otherThread = withSearchParam(getHomeRoomPath(alias), { threadId });
const roomDestination = `room/panel/members?room=${encodeURIComponent(alias)}&thread=${encodeURIComponent(threadId)}`;
const openInRoom = vi.fn();
let visit = 0;

afterEach(() => {
  cleanup();
  openInRoom.mockClear();
});

function Journey() {
  const location = useLocation();
  const navigate = useNavigate();
  const openRoomSettings = useOpenRoomSettings();
  const { registerRoom, open } = useDestinationNavigator();
  useHistoryStackRecorder(undefined);
  useLayoutEffect(
    () => setNativeAppPathNavigator((path, options) => void navigate(path, options)),
    [navigate]
  );
  useLayoutEffect(
    () =>
      registerRoom({
        roomId,
        threadId,
        controlling: true,
        evaluate: () => undefined,
        open: openInRoom,
      }),
    [registerRoom]
  );
  return (
    <>
      <output aria-label="App route">
        {location.pathname}
        {location.search}
      </output>
      <output aria-label="Router state">{JSON.stringify(location.state)}</output>
      <button type="button" onClick={() => void navigate(-1)}>
        Back
      </button>
      <button type="button" onClick={() => void navigate(1)}>
        Forward
      </button>
      <button type="button" onClick={() => void navigate(`/ui/${roomDestination}`)}>
        Enter room Share URL
      </button>
      <button
        type="button"
        onClick={() => void navigate('/ui/settings/appearance?setting=messageSpacing')}
      >
        Enter Share URL
      </button>
      <button
        type="button"
        onClick={() =>
          open({
            initiator: 'agent',
            senderAgentUserId: '@agent:example.org',
            destination: 'settings/appearance',
          })
        }
      >
        Agent request while controlling
      </button>
      <button type="button" onClick={() => openRoomSettings(other)}>
        Other room settings
      </button>
      <Routes>
        <Route path="/ui/*" element={<DestinationRoute />} />
        <Route path="/settings/:page?" element={<DestinationRoute />} />
        <Route path="*" element={null} />
      </Routes>
      <MessageDestinationSourceContext value={{ roomId, threadId }}>
        <CheckedMessageLink href="mindroom://ui/room/panel/members">
          Source members
        </CheckedMessageLink>
        <CheckedMessageLink
          href={`mindroom://ui/room/panel/members?room=${encodeURIComponent(other)}`}
        >
          Other members
        </CheckedMessageLink>
        <CheckedMessageLink href={`mindroom://ui/${roomDestination}`}>
          Members in an aliased room thread
        </CheckedMessageLink>
        <CheckedMessageLink href="mindroom://ui/settings/appearance">Appearance</CheckedMessageLink>
        <CheckedMessageLink href="mindroom://ui/page/usage">Usage</CheckedMessageLink>
      </MessageDestinationSourceContext>
    </>
  );
}

function mount(path = start, afterSync = false, loadCapabilities?: () => Promise<Capabilities>) {
  const mx = new MatrixClient({
    baseUrl: 'https://example.org',
    userId: viewer,
    store: new MemoryStore(),
  });
  const { pathname, search } = new URL(path, 'https://example.org');
  const addRoom = (id: string) => {
    const room = new Room(id, mx, viewer);
    room.updateMyMembership(KnownMembership.Join);
    if (id === other) {
      room.currentState.setStateEvents([
        new MatrixEvent({
          type: 'm.room.canonical_alias',
          state_key: '',
          room_id: id,
          content: { alias },
        }),
      ]);
    }
    mx.store.storeRoom(room);
  };
  if (!afterSync) [roomId, other].forEach(addRoom);
  function Startup() {
    const [ready, setReady] = useState(!afterSync);
    return (
      <ClientStartupProvider hasCompletedInitialSync={ready}>
        {!ready && (
          <button
            type="button"
            onClick={() => {
              [roomId, other].forEach(addRoom);
              setReady(true);
            }}
          >
            Finish sync
          </button>
        )}
        <DestinationNavigatorProvider>
          <Journey />
        </DestinationNavigatorProvider>
      </ClientStartupProvider>
    );
  }
  if (loadCapabilities) {
    vi.spyOn(mx, 'getCapabilities').mockImplementation(loadCapabilities);
    // Capabilities can settle while these independent requests are still waiting.
    vi.spyOn(mx, 'getMediaConfig').mockImplementation(() => new Promise(() => {}));
    vi.spyOn(mx.http, 'request').mockRejectedValue(new Error('auth metadata unavailable'));
  }
  const store = createStore();
  render(
    <Provider store={store}>
      <ClientConfigProvider value={{}}>
        <MatrixClientProvider value={mx}>
          <MemoryRouter initialEntries={[{ pathname, search, key: `destination-${++visit}` }]}>
            {loadCapabilities ? (
              <ServerConfigsLoader mx={mx}>
                {({ capabilities }) => (
                  <CapabilitiesProvider value={capabilities}>
                    <Startup />
                  </CapabilitiesProvider>
                )}
              </ServerConfigsLoader>
            ) : (
              <Startup />
            )}
          </MemoryRouter>
        </MatrixClientProvider>
      </ClientConfigProvider>
    </Provider>
  );
  return store;
}

const link = (name: string) => fireEvent.click(screen.getByRole('link', { name, exact: true }));
const button = (name: string) => fireEvent.click(screen.getByRole('button', { name, exact: true }));
const path = () => screen.getByRole('status', { name: 'App route' }).textContent;
const routeState = (): unknown =>
  JSON.parse(screen.getByRole('status', { name: 'Router state' }).textContent ?? 'null');

it('binds ordinary links to their source room and hands an explicit other room to its route', () => {
  const store = mount();
  expect(openInRoom).not.toHaveBeenCalled();
  link('Source members');
  expect(openInRoom).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'room/panel/members' }),
    expect.objectContaining({ source: { roomId, threadId } })
  );
  expect(path()).toBe(start);
  link('Other members');
  expect(path()).toBe(otherRoom);
  expect(store.get(pendingRoomDestinationAtom)).toMatchObject({
    roomId: other,
    destination: { id: 'room/panel/members' },
  });
  button('Back');
  expect(path()).toBe(start);
  expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
});

it('disallows an agent while controlling without blocking the human or trapping Back on ingress', () => {
  const store = mount();
  button('Agent request while controlling');
  expect(store.get(destinationNoticeAtom)).toBe('locked');
  expect(store.get(settingsModalAtom)).toBeUndefined();
  link('Appearance');
  expect(store.get(settingsModalAtom)?.initialPage).toBe('appearance');
  expect(path()).toBe(start);
  act(() => store.set(settingsModalAtom, undefined));
  button('Enter Share URL');
  expect(path()).toBe(start);
  expect(store.get(settingsModalAtom)?.initialSetting).toBe('messageSpacing');
  link('Usage');
  expect(path()).toBe('/usage/');
  button('Back');
  expect(path()).toBe(start);
});

it('replaces a cold Share URL rather than returning to it', () => {
  mount('/ui/page/usage');
  expect(path()).toBe('/usage/');
  button('Back');
  expect(path()).toBe('/usage/');
});

it.each(['passive', 'warm', 'cold'] as const)(
  'marks a %s room destination visit independently of the pending request',
  (entry) => {
    const store = mount(entry === 'cold' ? `/ui/${roomDestination}` : start);
    if (entry === 'passive') link('Members in an aliased room thread');
    if (entry === 'warm') button('Enter room Share URL');
    expect(path()).toBe(otherThread);
    expect(routeState()).toMatchObject({
      roomDestination: true,
      ...(entry === 'cold' ? { openedFromOutside: true } : { returnToOrigin: true }),
    });
    expect(store.get(pendingRoomDestinationAtom)).toMatchObject({ roomId: other, threadId });
    if (entry === 'cold') return;

    button('Back');
    expect(path()).toBe(start);
    expect(routeState()).toBeNull();
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
    button('Forward');
    expect(path()).toBe(otherThread);
    expect(routeState()).toMatchObject({ roomDestination: true });
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
  }
);

it('waits for room membership to load on cold URL entry before leaving ingress', () => {
  const ingress = `/ui/room/panel/members?room=${encodeURIComponent(other)}`;
  const store = mount(ingress, true);
  expect(path()).toBe(ingress);
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
  button('Finish sync');
  expect(path()).toBe(otherRoom);
  expect(store.get(pendingRoomDestinationAtom)?.roomId).toBe(other);
});

it('retains the in-place room settings overlay from the app itself', () => {
  const store = mount();
  button('Other room settings');
  expect(path()).toBe(start);
  expect(store.get(roomSettingsAtom)?.roomId).toBe(other);
});

it('ignores all query parameters on legacy settings routes', () => {
  const store = mount('/settings/appearance?setting=messageSpacing&utm_source=guide');
  expect(path()).toBe('/home/');
  expect(store.get(settingsModalAtom)).toMatchObject({ initialPage: 'appearance' });
  expect(store.get(settingsModalAtom)?.initialSetting).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
});

it('uses the legacy settings page even when the ignored query is invalid destination syntax', () => {
  const store = mount('/settings/appearance?source=%E0%A4');
  expect(path()).toBe('/home/');
  expect(store.get(settingsModalAtom)?.initialPage).toBe('appearance');
});

it('keeps shareable search text subject to URL validation', () => {
  const store = mount('/ui/page/search?term=C%3A%5Cwork');
  expect(path()).toBe('/home/');
  expect(store.get(destinationNoticeAtom)).toBe('invalid');
});

const adminCapabilities: Capabilities = { 'm.account_moderation': { lock: true } };
const deferredCapabilities = () => {
  let resolve!: (value: Capabilities) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<Capabilities>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
};

it('holds cold Server Accounts ingress without permission until capabilities confirm the admin', async () => {
  const capabilities = deferredCapabilities();
  const store = mount(serverAccounts, true, () => capabilities.promise);
  expect(path()).toBe(serverAccounts);
  expect(store.get(settingsModalAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBeUndefined();

  await act(async () => capabilities.resolve(adminCapabilities));
  expect(path()).toBe('/home/');
  expect(store.get(settingsModalAtom)?.initialPage).toBe('server-accounts');
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
  act(() => store.set(settingsModalAtom, undefined));
  button('Finish sync');
  expect(store.get(settingsModalAtom)).toBeUndefined();
});

it.each(['non-admin', 'request failure'])(
  'denies cold Server Accounts ingress when capabilities settle as %s',
  async (settlement) => {
    const capabilities = deferredCapabilities();
    const store = mount(serverAccounts, false, () => capabilities.promise);
    expect(path()).toBe(serverAccounts);
    expect(store.get(settingsModalAtom)).toBeUndefined();
    expect(store.get(destinationNoticeAtom)).toBeUndefined();

    await act(async () => {
      if (settlement === 'non-admin') capabilities.resolve({});
      else capabilities.reject(new Error('capabilities unavailable'));
    });
    expect(path()).toBe('/home/');
    expect(store.get(settingsModalAtom)).toBeUndefined();
    expect(store.get(destinationNoticeAtom)).toBe('permission');
  }
);

it('does not hold other routes or invalid privileged links while capabilities are pending', () => {
  const never = () => new Promise<Capabilities>(() => {});
  const store = mount(`${serverAccounts}?setting=messageSpacing`, false, never);
  expect(path()).toBe('/home/');
  expect(store.get(settingsModalAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBe('invalid');
  cleanup();

  mount('/ui/page/usage', false, never);
  expect(path()).toBe('/usage/');
});

it('does not open abandoned Server Accounts ingress when capabilities arrive', async () => {
  const capabilities = deferredCapabilities();
  const store = mount(serverAccounts, false, () => capabilities.promise);
  expect(path()).toBe(serverAccounts);
  link('Usage');
  await act(async () => capabilities.resolve(adminCapabilities));
  expect(path()).toBe('/usage/');
  expect(store.get(settingsModalAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
});

it('opens warm native Settings in place without disturbing Back or an existing Forward page', () => {
  const store = mount();
  link('Usage');
  button('Back');
  expect(path()).toBe(start);

  act(() => openUniversalLinkPath('/ui/settings/appearance?setting=messageSpacing'));
  expect(path()).toBe(start);
  expect(routeState()).toBeNull();
  expect(store.get(settingsModalAtom)).toMatchObject({
    initialPage: 'appearance',
    initialSetting: 'messageSpacing',
  });

  act(() => store.set(settingsModalAtom, undefined));
  button('Forward');
  expect(path()).toBe('/usage/');
  expect(store.get(settingsModalAtom)).toBeUndefined();
  button('Back');
  expect(path()).toBe(start);
});

it('pushes a real page for a warm native page link and keeps the originating room on Back', () => {
  const store = mount();
  act(() => openUniversalLinkPath('/ui/page/usage'));
  expect(path()).toBe('/usage/');
  expect(routeState()).toMatchObject({ returnToOrigin: true });
  expect(store.get(settingsModalAtom)).toBeUndefined();
  button('Back');
  expect(path()).toBe(start);
  button('Forward');
  expect(path()).toBe('/usage/');
});

it('rejects a warm native destination with invalid parameters without writing history', () => {
  const store = mount();
  act(() => openUniversalLinkPath('/ui/settings/server-accounts?setting=messageSpacing'));
  expect(path()).toBe(start);
  expect(store.get(settingsModalAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBe('invalid');
  button('Forward');
  expect(path()).toBe(start);
  expect(store.get(settingsModalAtom)).toBeUndefined();
});

it('denies a warm native Server Accounts request while capabilities are pending without replay', async () => {
  const capabilities = deferredCapabilities();
  const store = mount(start, false, () => capabilities.promise);
  act(() => openUniversalLinkPath(serverAccounts));
  expect(path()).toBe(start);
  expect(store.get(settingsModalAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBe('permission');

  await act(async () => capabilities.resolve(adminCapabilities));
  expect(path()).toBe(start);
  expect(store.get(settingsModalAtom)).toBeUndefined();
});
