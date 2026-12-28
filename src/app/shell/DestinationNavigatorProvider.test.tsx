// @vitest-environment jsdom
import { useLayoutEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { atom, createStore, Provider, useAtomValue } from 'jotai';
import {
  ClientEvent,
  KnownMembership,
  MatrixClient,
  MatrixEvent,
  MemoryStore,
  Room,
  SyncState,
  type Capabilities,
} from 'matrix-js-sdk';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientConfigProvider } from '../config/useClientConfig';
import type { CaptureView } from '../calls/transcription/meetingCaptureState';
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
import {
  createUnsavedAnswers,
  UnsavedAnswersContext,
  useReportUnsavedAnswer,
} from '../navigation/unsavedMessageAnswers';
import { PaneCollapsedContext, PassivePeekContext } from '../lib/hooks/usePaneCollapsed';
import { useHistoryStackRecorder } from '../routes/historyStack';
import { getHomeRoomPath, withSearchParam } from '../routes/pathUtils';
import { DestinationNavigatorProvider } from './DestinationNavigatorProvider';

const meetingSnapshot = atom<CaptureView | undefined>(undefined);
const edit = atom<'none' | 'folded' | 'passive'>('none');
vi.mock(import('../calls/transcription/meetingCaptureState'), async (original) => ({
  ...(await original()),
  useMeetingCapture: () => ({ state: useAtomValue(meetingSnapshot), controller: undefined }),
}));
vi.mock('../settings/railButtons', () => ({
  useRailButtons: () => ({ help: true }),
  useOfferedRailButtons: () => ({}),
}));
vi.mock('../plugins/pluginConfig', async (original) => ({
  ...(await original<typeof import('../plugins/pluginConfig')>()),
  usePluginClientConfig: () => ({}),
}));
const roomId = '!first:example.org';
const other = '!other:example.org';
const threadId = '$thread';
const viewer = '@test:example.org';
const alias = '#other:example.org';
const sourceAlias = '#first:example.org';
const serverAccounts = '/ui/settings/server-accounts';
const start = `/home/${encodeURIComponent(roomId)}/?threadId=${encodeURIComponent(threadId)}`;
const otherRoom = getHomeRoomPath(alias);
const otherThread = withSearchParam(getHomeRoomPath(alias), { threadId });
const roomDestination = `room/panel/members?room=${encodeURIComponent(alias)}&thread=${encodeURIComponent(threadId)}`;
const workflowIngress = `/ui/room/panel/workflow?room=${encodeURIComponent(sourceAlias)}&thread=${encodeURIComponent(threadId)}`;
const openInRoom = vi.fn();
let visit = 0;

afterEach(() => {
  cleanup();
  openInRoom.mockClear();
  vi.unstubAllGlobals();
});

function EditReporter({ dirty }: { dirty: boolean }) {
  useReportUnsavedAnswer(dirty);
  return null;
}

function RoutedEdit() {
  const state = useAtomValue(edit);
  return (
    <PassivePeekContext value={state === 'passive'}>
      <PaneCollapsedContext value={state === 'folded'}>
        <EditReporter dirty={state !== 'none'} />
      </PaneCollapsedContext>
    </PassivePeekContext>
  );
}

function Journey({ controlling, roomHosted }: { controlling: boolean; roomHosted: boolean }) {
  const location = useLocation();
  const navigate = useNavigate();
  const openRoomSettings = useOpenRoomSettings();
  const { registerRoom, open } = useDestinationNavigator();
  useHistoryStackRecorder(undefined);
  useLayoutEffect(
    () => setNativeAppPathNavigator((path, options) => void navigate(path, options)),
    [navigate]
  );
  useLayoutEffect(() => {
    if (!roomHosted) return undefined;
    return registerRoom({
      roomId,
      threadId,
      controlling,
      evaluate: () => undefined,
      open: openInRoom,
    });
  }, [controlling, registerRoom, roomHosted]);
  return (
    <>
      <output aria-label="App route">
        {location.pathname}
        {location.search}
      </output>
      <output aria-label="Router state">{JSON.stringify(location.state)}</output>
      <button type="button" onClick={() => void navigate(otherRoom)}>
        Visit aliased room
      </button>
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
      <button
        type="button"
        onClick={() =>
          open({
            initiator: 'agent',
            senderAgentUserId: '@agent:example.org',
            destination: 'room/panel/members',
            params: { room: roomId },
            source: { roomId, threadId },
          })
        }
      >
        Agent timeline request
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
        {[roomId, sourceAlias].map((room) => (
          <CheckedMessageLink
            key={room}
            href={`mindroom://ui/room/panel/members?room=${encodeURIComponent(room)}`}
          >
            {`Open timeline members via ${room}`}
          </CheckedMessageLink>
        ))}
        <CheckedMessageLink href="mindroom://ui/settings/appearance">Appearance</CheckedMessageLink>
        <CheckedMessageLink href="mindroom://ui/page/usage">Usage</CheckedMessageLink>
      </MessageDestinationSourceContext>
    </>
  );
}

function mount(
  path = start,
  startup: 'live' | 'empty' | 'cached' = 'live',
  loadCapabilities?: () => Promise<Capabilities>,
  controlling = true
) {
  const mx = new MatrixClient({
    baseUrl: 'https://example.org',
    userId: viewer,
    store: new MemoryStore(),
  });
  const { pathname, search } = new URL(path, 'https://example.org');
  const addRoom = (id: string) => {
    const room = new Room(id, mx, viewer);
    room.updateMyMembership(KnownMembership.Join);
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: 'm.room.canonical_alias',
        state_key: '',
        room_id: id,
        content: { alias: id === other ? alias : sourceAlias },
      }),
    ]);
    mx.store.storeRoom(room);
  };
  if (startup === 'live') [roomId, other].forEach(addRoom);
  else if (startup === 'cached') addRoom(roomId);
  const syncState = vi
    .spyOn(mx, 'getSyncState')
    .mockReturnValue(
      startup === 'cached' ? SyncState.Prepared : startup === 'live' ? SyncState.Syncing : null
    );
  const syncData = vi
    .spyOn(mx, 'getSyncStateData')
    .mockReturnValue({ fromCache: startup === 'cached' });
  const store = createStore();
  const unsavedAnswers = createUnsavedAnswers();
  function Startup() {
    const [phase, setPhase] = useState<'empty' | 'cached' | 'catchup' | 'live'>(startup);
    const advance = (next: 'catchup' | 'live') => {
      if (next === 'live') [roomId, other].forEach(addRoom);
      const previous = mx.getSyncState();
      const state = next === 'live' ? SyncState.Prepared : SyncState.Catchup;
      const data = { fromCache: false };
      syncState.mockReturnValue(state);
      syncData.mockReturnValue(data);
      mx.emit(ClientEvent.Sync, state, previous, data);
      setPhase(next);
    };
    return (
      <ClientStartupProvider hasCompletedInitialSync={phase !== 'empty'}>
        {phase === 'cached' && (
          <button type="button" onClick={() => advance('catchup')}>
            Begin catchup
          </button>
        )}
        {phase !== 'live' && (
          <button type="button" onClick={() => advance('live')}>
            Finish sync
          </button>
        )}
        <DestinationNavigatorProvider unsavedAnswers={unsavedAnswers}>
          <UnsavedAnswersContext value={unsavedAnswers}>
            <RoutedEdit />
            <Journey controlling={controlling} roomHosted={pathname !== '/threads/'} />
          </UnsavedAnswersContext>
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

const link = (name: string) => fireEvent.click(screen.getByRole('link', { name }));
const button = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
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

it.each([roomId, sourceAlias])(
  'keeps an explicit same-room timeline link on the timeline: %s',
  (address) => {
    const store = mount();
    link(`Open timeline members via ${address}`);
    expect(path()).toBe(getHomeRoomPath(sourceAlias));
    expect(openInRoom).not.toHaveBeenCalled();
    expect(store.get(pendingRoomDestinationAtom)).toMatchObject({ roomId, threadId: undefined });
  }
);

it('does not redirect an agent from its thread to an explicit room timeline', () => {
  const store = mount(start, 'live', undefined, false);
  button('Agent timeline request');
  expect(path()).toBe(start);
  expect(openInRoom).not.toHaveBeenCalled();
  expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBe('agentScope');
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
  expect(routeState()).toMatchObject({
    destinationVisit: { kind: 'page', entry: 'cold' },
    openedFromOutside: true,
    phoneNavDrawerClosed: true,
  });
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
      destinationVisit: { kind: 'room', entry: entry === 'cold' ? 'cold' : 'return' },
      ...(entry === 'cold' && { openedFromOutside: true }),
    });
    expect(store.get(pendingRoomDestinationAtom)).toMatchObject({ roomId: other, threadId });
    if (entry === 'cold') return;

    button('Back');
    expect(path()).toBe(start);
    expect(routeState()).toBeNull();
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
    button('Forward');
    expect(path()).toBe(otherThread);
    expect(routeState()).toMatchObject({ destinationVisit: { kind: 'room' } });
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
  }
);

it('waits for room membership to load on cold URL entry before leaving ingress', () => {
  const ingress = `/ui/room/panel/members?room=${encodeURIComponent(other)}`;
  const store = mount(ingress, 'empty');
  expect(path()).toBe(ingress);
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
  button('Finish sync');
  expect(path()).toBe(otherRoom);
  expect(store.get(pendingRoomDestinationAtom)?.roomId).toBe(other);
});

it.each([other, alias])('waits past cached Prepared and catchup for a cold room: %s', (address) => {
  const ingress = `/ui/room/panel/members?room=${encodeURIComponent(address)}`;
  const store = mount(ingress, 'cached');
  expect(path()).toBe(ingress);
  button('Begin catchup');
  expect(path()).toBe(ingress);
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
  expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
  button('Finish sync');
  expect(path()).toBe(otherRoom);
  expect(store.get(pendingRoomDestinationAtom)).toMatchObject({ roomId: other });
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
  button('Back');
  expect(path()).toBe(otherRoom);
});

it('opens an aliased cached joined room before any server sync', () => {
  const store = mount(`/ui/room/panel/members?room=${encodeURIComponent(sourceAlias)}`, 'cached');
  expect(path()).toBe(getHomeRoomPath(sourceAlias));
  expect(store.get(pendingRoomDestinationAtom)).toMatchObject({ roomId });
  expect(screen.queryByRole('button', { name: 'Back to chat' })).toBeNull();
});

it('waits for server sync before handing off a cold workflow link to a cached room thread', () => {
  const store = mount(workflowIngress, 'cached');
  expect(path()).toBe(workflowIngress);
  expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
  button('Begin catchup');
  expect(path()).toBe(workflowIngress);
  expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
  button('Finish sync');
  expect(path()).toBe(withSearchParam(getHomeRoomPath(sourceAlias), { threadId }));
  expect(store.get(pendingRoomDestinationAtom)).toMatchObject({
    roomId,
    threadId,
    destination: { id: 'room/panel/workflow' },
  });
});

it.each(['/ui/room/panel/members?room=%21unknown%3Aexample.org', workflowIngress])(
  'offers a way back to Chat without replaying a cold room link waiting on cached sign-in: %s',
  (ingress) => {
    const store = mount(ingress, 'cached');
    expect(path()).toBe(ingress);
    expect(within(screen.getByRole('main')).getByRole('status').textContent).toBe('Loading...');
    button('Begin catchup');
    expect(path()).toBe(ingress);

    button('Back to chat');
    expect(path()).toBe('/home/');
    button('Back');
    expect(path()).toBe('/home/');
    button('Finish sync');
    expect(path()).toBe('/home/');
    expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
    expect(store.get(destinationNoticeAtom)).toBeUndefined();
  }
);

it('replaces a canceled warm ingress without losing its preceding page or replaying on Forward', () => {
  const store = mount(start, 'cached');
  button('Enter room Share URL');
  expect(path()).toBe(`/ui/${roomDestination}`);
  button('Back to chat');
  expect(path()).toBe('/home/');
  button('Back');
  expect(path()).toBe(start);
  button('Finish sync');
  button('Forward');
  expect(path()).toBe('/home/');
  expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
});

it('keeps an unconsumed side panel handoff when navigation enters an encoded room alias', () => {
  const store = mount();
  const pending = { roomId: other, threadId, id: 'example/notes' };
  act(() => store.set(pendingRoomDestinationAtom, pending));
  button('Visit aliased room');
  expect(path()).toBe(otherRoom);
  expect(store.get(pendingRoomDestinationAtom)).toBe(pending);
});

it('drops an unconsumed side panel handoff when navigation leaves rooms', () => {
  const store = mount();
  act(() =>
    store.set(pendingRoomDestinationAtom, {
      roomId,
      threadId,
      id: 'example/notes',
      request: 'abandoned',
    })
  );
  link('Usage');
  expect(path()).toBe('/usage/');
  expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
  button('Back');
  expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
});

it('does not dispatch a room ingress abandoned before the server response', () => {
  const ingress = `/ui/room/panel/members?room=${encodeURIComponent(other)}`;
  const store = mount(ingress, 'cached');
  expect(path()).toBe(ingress);
  link('Usage');
  button('Finish sync');
  expect(path()).toBe('/usage/');
  expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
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
  const store = mount(serverAccounts, 'empty', () => capabilities.promise);
  expect(path()).toBe(serverAccounts);
  expect(within(screen.getByRole('main')).getByRole('status').textContent).toBe('Loading...');
  expect(screen.getByRole('button', { name: 'Back to chat' })).toBeTruthy();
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
    const store = mount(serverAccounts, 'live', () => capabilities.promise);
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
  const store = mount(`${serverAccounts}?setting=messageSpacing`, 'live', never);
  expect(path()).toBe('/home/');
  expect(store.get(settingsModalAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBe('invalid');
  cleanup();

  mount('/ui/page/usage', 'live', never);
  expect(path()).toBe('/usage/');
});

it('does not open abandoned Server Accounts ingress when capabilities arrive', async () => {
  const capabilities = deferredCapabilities();
  const store = mount(serverAccounts, 'live', () => capabilities.promise);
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
  expect(routeState()).toMatchObject({ destinationVisit: { entry: 'return' } });
  expect(store.get(settingsModalAtom)).toBeUndefined();
  button('Back');
  expect(path()).toBe(start);
  button('Forward');
  expect(path()).toBe('/usage/');
});

it('blocks warm native page and cross-room links until transient work is cleared', () => {
  const store = mount();
  act(() => store.set(edit, 'folded'));
  act(() => openUniversalLinkPath('/ui/page/usage'));
  expect(path()).toBe(start);
  expect(store.get(destinationNoticeAtom)).toBe('unfinishedWork');

  link('Other members');
  expect(path()).toBe(start);
  expect(store.get(destinationNoticeAtom)).toBe('unfinishedWork');
  expect(store.get(pendingRoomDestinationAtom)).toBeUndefined();
  act(() => store.set(edit, 'none'));
  expect(path()).toBe(start);
  link('Other members');
  expect(path()).toBe(otherRoom);
  expect(store.get(pendingRoomDestinationAtom)).toMatchObject({ roomId: other });
});

it('protects folded routed work without a room host but ignores work in a passive peek', () => {
  const store = mount('/threads/');
  act(() => store.set(edit, 'folded'));
  link('Usage');
  expect(path()).toBe('/threads/');
  expect(store.get(destinationNoticeAtom)).toBe('unfinishedWork');

  act(() => store.set(edit, 'passive'));
  expect(path()).toBe('/threads/');
  link('Usage');
  expect(path()).toBe('/usage/');
  expect(store.get(destinationNoticeAtom)).toBeUndefined();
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
  const store = mount(start, 'live', () => capabilities.promise);
  act(() => openUniversalLinkPath(serverAccounts));
  expect(path()).toBe(start);
  expect(store.get(settingsModalAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBe('permission');

  await act(async () => capabilities.resolve(adminCapabilities));
  expect(path()).toBe(start);
  expect(store.get(settingsModalAtom)).toBeUndefined();
});

const meetingIngress = '/ui/settings/thisMac?setting=meetingDetection';
const captureView = (supported?: boolean): CaptureView => ({
  pending: false,
  finishing: false,
  gap: false,
  issue: supported === undefined ? 'hostFailed' : undefined,
  status:
    supported === undefined
      ? undefined
      : {
          supported,
          watcherEnabled: false,
          permissions: { microphone: 'granted', systemAudio: 'granted' },
        },
});

it('waits on cold Meeting Detection ingress even when Computer Access already offers This Mac', () => {
  vi.stubGlobal('mindroomDesktop', { meetingCapture: {}, desktopAccess: {} });
  const store = mount(meetingIngress, 'empty');
  expect(path()).toBe(meetingIngress);
  expect(store.get(settingsModalAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBeUndefined();

  act(() => store.set(meetingSnapshot, { pending: false, finishing: false, gap: false }));
  expect(path()).toBe(meetingIngress);
  expect(store.get(settingsModalAtom)).toBeUndefined();
  act(() => store.set(meetingSnapshot, captureView(true)));
  expect(path()).toBe('/home/');
  expect(store.get(settingsModalAtom)).toMatchObject({
    initialPage: 'thisMac',
    initialSetting: 'meetingDetection',
  });
  act(() => store.set(settingsModalAtom, undefined));
  button('Finish sync');
  expect(store.get(settingsModalAtom)).toBeUndefined();
});

it.each([
  ['unsupported', false],
  ['failed', undefined],
] as const)('denies Meeting Detection ingress after a %s capture status', (_what, supported) => {
  vi.stubGlobal('mindroomDesktop', { meetingCapture: {} });
  const store = mount('/ui/settings?setting=meetingDetection');
  expect(path()).toBe('/ui/settings?setting=meetingDetection');
  expect(store.get(settingsModalAtom)).toBeUndefined();

  act(() => store.set(meetingSnapshot, captureView(supported)));
  expect(path()).toBe('/home/');
  expect(store.get(settingsModalAtom)).toBeUndefined();
  expect(store.get(destinationNoticeAtom)).toBe('unavailable');
});

it('does not re-open abandoned Meeting Detection ingress after support is known', () => {
  vi.stubGlobal('mindroomDesktop', { meetingCapture: {} });
  const store = mount(meetingIngress);
  expect(path()).toBe(meetingIngress);
  link('Usage');
  act(() => store.set(meetingSnapshot, captureView(true)));
  expect(path()).toBe('/usage/');
  expect(store.get(settingsModalAtom)).toBeUndefined();
});

it.each([
  ['/ui/settings/thisMac', { desktopAccess: {}, meetingCapture: {} }, 'thisMac', undefined],
  ['/settings/thisMac?setting=meetingDetection', { meetingCapture: {} }, 'thisMac', undefined],
  [meetingIngress, { desktopAccess: {} }, undefined, 'unavailable'],
  ['/ui/settings/thisMac?setting=thisMacAccess', { meetingCapture: {} }, undefined, 'unavailable'],
  ['/ui/settings/thisMac?setting=messageSpacing', { meetingCapture: {} }, undefined, 'invalid'],
] as const)(
  'handles %s immediately when meeting support cannot change the result',
  (route, bridge, page, notice) => {
    vi.stubGlobal('mindroomDesktop', bridge);
    const store = mount(route);
    expect(path()).toBe('/home/');
    expect(store.get(settingsModalAtom)?.initialPage).toBe(page);
    expect(store.get(settingsModalAtom)?.initialSetting).toBeUndefined();
    expect(store.get(destinationNoticeAtom)).toBe(notice);
  }
);

it('waits for the This Mac page itself on a meeting-capture-only desktop', () => {
  vi.stubGlobal('mindroomDesktop', { meetingCapture: {} });
  const store = mount('/ui/settings/thisMac');
  expect(path()).toBe('/ui/settings/thisMac');
  expect(store.get(settingsModalAtom)).toBeUndefined();
  act(() => store.set(meetingSnapshot, captureView(true)));
  expect(path()).toBe('/home/');
  expect(store.get(settingsModalAtom)?.initialPage).toBe('thisMac');
});

it('does not queue a warm native Meeting Detection request while the capture host starts', () => {
  vi.stubGlobal('mindroomDesktop', { meetingCapture: {} });
  const store = mount();
  act(() => openUniversalLinkPath(meetingIngress));
  expect(path()).toBe(start);
  expect(store.get(destinationNoticeAtom)).toBe('unavailable');
  act(() => store.set(meetingSnapshot, captureView(true)));
  expect(path()).toBe(start);
  expect(store.get(settingsModalAtom)).toBeUndefined();
});
