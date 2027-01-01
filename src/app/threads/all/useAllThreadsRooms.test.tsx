// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { createStore, Provider } from 'jotai';
import {
  ClientEvent,
  createClient,
  EventType,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  RoomStateEvent,
  SyncState,
  type MatrixClient,
} from 'matrix-js-sdk';
import { Activity, StrictMode, Suspense, useLayoutEffect, useMemo, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { ClientConfigProvider } from '../../config/useClientConfig';
import {
  captureAllThreadsWriteLease,
  isAllThreadsWriteLeaseCurrent,
} from '../../event-store/cache/eventRepository';
import { SyncEngineProvider } from '../../event-store/engine/engineContext';
import { createSyncEngine } from '../../event-store/engine/syncEngine';
import { RESOLVED_TAG } from '../../event-store/threads/threadTags';
import { getRenderableEvents } from '../../event-store/timeline/roomTimelineEvents';
import { getTimelineMessageKind } from '../../event-store/timeline/timelineRowTypes';
import { closeClient, onClientClose } from '../../matrix/client/closeClient';
import { relistThreadsAfterGaps } from '../../matrix/client/threadListGaps';
import { observeActiveRunsSync } from '../../matrix/protocol/activeRunsContract';
import { keepUnthreadedReceiptEvents } from '../../matrix/receiptReadTs';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { registerTrustClient, setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import slot from '../../matrix/protocol/__fixtures__/schedule-slot.json';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
} from '../../matrix/protocol/routerBinding';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../../matrix/protocol/silentScheduleRun';
import {
  getMemberAvatarMxc,
  getMemberDisplayName,
  getRoomStatePermissions,
} from '../../matrix/room';
import { archivedRoomsAtom } from '../../matrix/state/archivedRooms';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { RoomType, StateEvent } from '../../matrix/types/room';
import { planSilentRunFolds } from '../../timeline/membershipFolds';
import {
  clearPendingThreadTag,
  resetPendingThreadTagsForTests,
  setPendingThreadTag,
} from '../tags/threadTagPending';
import { getThreadSignalChangeReader } from '../cross-room/threadSignalsReader';
import { stubCompactLayout } from '../overview/compactBlocks.test.shared';
import { AllThreadsView } from './AllThreadsView';
import * as roomCatalog from './roomCatalog';
import { ALL_THREADS_SCOPE } from './roomCatalog';
import { peekStandaloneRoom } from './standaloneThreadEntries';
import { joinedSdkRoomFactory } from '../../../test/utils/joinedSdkRoom';
import { useAllThreadsRooms } from './useAllThreadsRooms';

afterEach(() => {
  cleanup();
  resetPendingThreadTagsForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const USER_ID = '@tester:example.org';
const roomsWrapper =
  (store: ReturnType<typeof createStore>, mx: MatrixClient) =>
  ({ children }: { children: ReactNode }) => (
    <Provider store={store}>
      <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>
    </Provider>
  );

const addLiveMessage = (room: Room, id: string, body: string) =>
  room.addLiveEvents(
    [
      new MatrixEvent({
        type: EventType.RoomMessage,
        room_id: room.roomId,
        event_id: id,
        sender: USER_ID,
        origin_server_ts: 100,
        content: { msgtype: 'm.text', body },
      }),
    ],
    { addToState: false }
  );
const continuityClient = () => {
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: USER_ID,
    timelineSupport: true,
  });
  onTestFinished(() => closeClient(mx));
  onClientClose(mx, relistThreadsAfterGaps(mx));
  registerTrustClient(mx);
  keepUnthreadedReceiptEvents(mx);
  observeActiveRunsSync(mx);
  getThreadSignalChangeReader(mx);
  const makeRoom = joinedSdkRoomFactory(mx);
  return { mx, makeRoom };
};

it.each(['unmount', 'Activity'] as const)(
  'keeps a complete unchanged warm input after %s',
  async (departure) => {
    const { mx, makeRoom } = continuityClient();
    const room = makeRoom('!warm:example.org');
    await addLiveMessage(room, '$warm', 'Warm standalone');
    const visits = vi.spyOn(room.getLiveTimeline().getEvents(), 'forEach');
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
    const frames: (string[] | undefined)[] = [];
    const List = () => {
      const { standalone } = useAllThreadsRooms(ALL_THREADS_SCOPE);
      useLayoutEffect(() => {
        frames.push(standalone.get(room.roomId)?.entries.map(({ threadRootId }) => threadRootId));
      });
      return null;
    };
    const Wrapper = roomsWrapper(store, mx);
    const page = (show: boolean) => (
      <Wrapper>
        {departure === 'Activity' ? (
          <Activity mode={show ? 'visible' : 'hidden'}>
            <List />
          </Activity>
        ) : (
          show && <List />
        )}
      </Wrapper>
    );
    const view = render(page(true));
    expect(frames.at(-1)).toEqual(['$warm']);
    view.rerender(page(false));
    frames.length = 0;
    visits.mockClear();
    view.rerender(page(true));
    expect.soft(visits).not.toHaveBeenCalled();
    expect(frames).not.toContain(undefined);
    expect(frames[0]).toEqual(['$warm']);
  }
);

it('refreshes memoized permissions on Activity reveal without changing activation', () => {
  const { mx, makeRoom } = continuityClient();
  const room = makeRoom('!warm:example.org');
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
  const frames: (readonly [number, boolean])[] = [];
  const List = () => {
    const { roomsById, metaVersion } = useAllThreadsRooms(ALL_THREADS_SCOPE);
    const canPin = useMemo(() => {
      void metaVersion;
      const current = roomsById.get(room.roomId)?.room;
      return (
        !!current &&
        getRoomStatePermissions(current).stateEvent(StateEvent.RoomPinnedEvents, USER_ID)
      );
    }, [metaVersion, roomsById]);
    useLayoutEffect(() => {
      frames.push([metaVersion, canPin]);
    });
    return null;
  };
  const Wrapper = roomsWrapper(store, mx);
  const page = (show: boolean) => (
    <Wrapper>
      <Activity mode={show ? 'visible' : 'hidden'}>
        <List />
      </Activity>
    </Wrapper>
  );
  const view = render(page(true));
  const [before, couldPin] = frames.at(-1)!;
  view.rerender(page(false));
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: EventType.RoomPowerLevels,
      state_key: '',
      room_id: room.roomId,
      sender: USER_ID,
      content: { state_default: 50, users: { [USER_ID]: 0 } },
    }),
  ]);
  expect(getRoomStatePermissions(room).stateEvent(StateEvent.RoomPinnedEvents, USER_ID)).toBe(
    false
  );
  view.rerender(page(true));
  expect(couldPin).toBe(true);
  expect(frames.at(-1)).toEqual([before + 1, false]);
});

const makeRoom = (id: string) => continuityClient().makeRoom(id);
const addRoot = (room: Room, id: string) => {
  const event = room.client.getEventMapper()({
    type: EventType.RoomMessage,
    room_id: room.roomId,
    event_id: id,
    sender: USER_ID,
    origin_server_ts: Date.now(),
    content: { msgtype: 'm.text', body: id },
  });
  room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
  return event;
};

it.each(['initial catalogue', 'empty catalogue'] as const)(
  'defers the first room scan to a passive effect from an %s, but rechecks a warm return in layout',
  (catalogue) => {
    const { mx, makeRoom } = continuityClient();
    const room = makeRoom('!first:example.org');
    addRoot(room, '$first');
    const visits = vi.spyOn(room.getLiveTimeline().getEvents(), 'forEach');
    const store = createStore();
    const setRooms = (rooms: string[]) => store.set(allRoomsAtom, { type: 'INITIALIZE', rooms });
    setRooms(catalogue === 'initial catalogue' ? [room.roomId] : []);
    const frames: { scans: number; parked: boolean; roots: string[] | undefined }[] = [];
    const List = () => {
      const { roomById, standalone, listActivationPending } = useAllThreadsRooms(ALL_THREADS_SCOPE);
      useLayoutEffect(() => {
        if (!roomById.has(room.roomId)) return;
        frames.push({
          scans: visits.mock.calls.length,
          parked: listActivationPending,
          roots: standalone.get(room.roomId)?.entries.map(({ threadRootId }) => threadRootId),
        });
      });
      return null;
    };
    const wrapper = roomsWrapper(store, mx);
    const view = render(<List />, { wrapper });
    if (catalogue === 'empty catalogue') act(() => setRooms([room.roomId]));
    expect(frames[0]).toMatchObject({ scans: 0, parked: false });
    expect(frames.at(-1)?.roots).toEqual(['$first']);
    expect(visits).toHaveBeenCalledOnce();

    view.unmount();
    addRoot(room, '$new');
    frames.length = 0;
    visits.mockClear();
    render(<List />, { wrapper });
    expect(frames[0]?.scans).toBe(1);
    expect(frames.at(-1)?.roots).toEqual(['$first', '$new']);
    expect(visits).toHaveBeenCalledOnce();
  }
);

it.each(['before debounce', 'before subscribe', 'several batches'] as const)(
  'reconciles only changed rooms on Activity reveal (%s)',
  (change) => {
    vi.useFakeTimers();
    const { mx, makeRoom } = continuityClient();
    const rooms = ['!one:example.org', '!two:example.org', '!quiet:example.org'].map(makeRoom);
    const [first, second] = rooms as [Room, Room, Room];
    addRoot(first, '$old');
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: rooms.map(({ roomId }) => roomId) });
    const visits = rooms.map((room) => vi.spyOn(room.getLiveTimeline().getEvents(), 'forEach'));
    const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded');
    const actionable: string[][] = [];
    let race = false;
    const List = () => {
      useLayoutEffect(() => {
        if (race) {
          race = false;
          addRoot(first, '$new');
        }
      }, []);
      const { standalone, isDiscoveryCurrent } = useAllThreadsRooms(ALL_THREADS_SCOPE);
      useLayoutEffect(() => {
        if (isDiscoveryCurrent())
          actionable.push(
            [...standalone.values()].flatMap(({ entries }) =>
              entries.map(({ threadRootId }) => threadRootId)
            )
          );
      });
      return null;
    };
    const Wrapper = roomsWrapper(store, mx);
    const page = (show: boolean) => (
      <Wrapper>
        <Activity mode={show ? 'visible' : 'hidden'}>
          <List />
        </Activity>
      </Wrapper>
    );
    const view = render(page(true));
    expect(actionable.at(-1)).toEqual(['$old']);
    visits.forEach((visit) => visit.mockClear());
    actionable.length = 0;
    if (change === 'before debounce')
      act(() => {
        addRoot(first, '$new');
      });
    view.rerender(page(false));
    if (change === 'several batches') {
      act(() => {
        addRoot(first, '$new');
        vi.advanceTimersByTime(150);
        addRoot(second, '$other');
        vi.advanceTimersByTime(150);
        addRoot(first, '$newest');
      });
    }
    expect(visits.every((visit) => visit.mock.calls.length === 0)).toBe(true);
    expect(decrypt).not.toHaveBeenCalled();
    expect(actionable).toEqual([]);
    if (change === 'before subscribe') race = true;
    view.rerender(page(true));
    expect(actionable[0]).toEqual(
      change === 'several batches' ? ['$old', '$new', '$newest', '$other'] : ['$old', '$new']
    );
    expect(visits.map((visit) => visit.mock.calls.length)).toEqual(
      change === 'several batches' ? [1, 1, 0] : [1, 0, 0]
    );
    visits.forEach((visit) => visit.mockClear());
    for (let i = 0; i < 2; i++) {
      view.rerender(page(false));
      view.rerender(page(true));
    }
    expect(visits.every((visit) => visit.mock.calls.length === 0)).toBe(true);
  }
);

it('does no discovery for an abandoned render and shares accepted work in Strict Mode', () => {
  const { mx, makeRoom } = continuityClient();
  const room = makeRoom('!test:example.org');
  const space = makeRoom('!space:example.org');
  space.currentState.setStateEvents([
    new MatrixEvent({
      type: EventType.RoomCreate,
      state_key: '',
      content: { type: RoomType.Space },
    }),
  ]);
  addRoot(room, '$note');
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId, space.roomId] });
  store.set(roomToParentsAtom, {
    type: 'PUT',
    parent: space.roomId,
    children: [room.roomId],
    chatRoom: false,
  });
  const visits = vi.spyOn(room.getLiveTimeline().getEvents(), 'forEach');
  const blocked = new Promise(() => {});
  const List = ({ suspend, scoped }: { suspend: boolean; scoped?: boolean }) => {
    useAllThreadsRooms(scoped ? { kind: 'space', space } : ALL_THREADS_SCOPE);
    if (suspend) throw blocked;
    return null;
  };
  const Wrapper = roomsWrapper(store, mx);
  const page = (suspend: boolean) => (
    <Wrapper>
      <StrictMode>
        <Suspense fallback={null}>
          <List suspend={suspend} />
          <List suspend={suspend} scoped />
        </Suspense>
      </StrictMode>
    </Wrapper>
  );
  const view = render(page(true));
  expect(visits).not.toHaveBeenCalled();
  view.rerender(page(false));
  expect(visits).toHaveBeenCalledOnce();
});

it('offers an unattempted silent audit once after Strict Mode effect replay', () => {
  const { mx, makeRoom } = continuityClient();
  const room = makeRoom('!audit:example.org');
  const event = new MatrixEvent({
    type: EventType.RoomMessageEncrypted,
    event_id: '$audit',
    room_id: room.roomId,
    sender: '@agent:example.org',
    origin_server_ts: Date.now(),
    content: { ciphertext: 'sample', 'io.mindroom.silent_scheduled': true },
  });
  room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
  const scan = vi.spyOn(room.getLiveTimeline().getEvents(), 'forEach');
  vi.spyOn(mx, 'getCrypto').mockReturnValue({} as never);
  const attempted = vi.spyOn(mx, 'decryptEventIfNeeded').mockResolvedValue(undefined);
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
  renderHook(() => useAllThreadsRooms(ALL_THREADS_SCOPE), {
    reactStrictMode: true,
    wrapper: roomsWrapper(store, mx),
  });
  expect(peekStandaloneRoom(room, USER_ID, Date.now())).toBeDefined();
  expect(scan).toHaveBeenCalledOnce();
  expect(attempted).toHaveBeenCalledExactlyOnceWith(event);
});

it('publishes an uncertifiable room once per demand without polling or a render loop', () => {
  vi.useFakeTimers();
  const { mx, makeRoom } = continuityClient();
  const room = makeRoom('!one:example.org');
  addRoot(room, '$one');
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
  const wrapper = roomsWrapper(store, mx);
  const visits = vi.spyOn(room.getLiveTimeline().getEvents(), 'forEach');
  const view = renderHook(({ paused }) => useAllThreadsRooms(ALL_THREADS_SCOPE, paused), {
    wrapper,
    initialProps: { paused: false },
  });
  view.rerender({ paused: true });
  mx.emit(ClientEvent.Sync, SyncState.Catchup, null);
  visits.mockClear();
  view.rerender({ paused: false });
  expect(view.result.current.standalone.get(room.roomId)?.entries[0]?.threadRootId).toBe('$one');
  expect(view.result.current.discoveryPending).toBe(false);
  view.rerender({ paused: false });
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(visits).toHaveBeenCalledOnce();
});

it.each(['leave', 'forget', 'leave then forget'] as const)(
  'keeps the other cards and scroll mounted during a room departure (%s)',
  async (departure) => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const { mx, makeRoom } = continuityClient();
    const rooms = ['!kept-one:example.org', '!kept-two:example.org', '!left:example.org'].map(
      (id) => makeRoom(id)
    );
    const leaving = rooms[2]!;
    rooms.forEach((room, i) => {
      room.currentState.setStateEvents([
        new MatrixEvent({
          type: EventType.RoomPowerLevels,
          room_id: room.roomId,
          state_key: '',
          sender: '@owner:example.org',
          content: { events_default: 50 },
        }),
      ]);
      addRoot(room, `$card-${i}`);
    });
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: rooms.map(({ roomId }) => roomId) });
    const engine = createSyncEngine({ mx });
    engine.start();
    onTestFinished(engine.stop);
    const lease = captureAllThreadsWriteLease(engine.sessionId, leaving.roomId);
    const Wrapper = roomsWrapper(store, mx);
    const queryClient = new QueryClient();
    const listAttr = 'data-space-threads-list';
    stubCompactLayout({ viewAttr: listAttr });
    const { container } = render(
      <Wrapper>
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <ClientConfigProvider value={{}}>
              <SyncEngineProvider engine={engine}>
                <AllThreadsView scope={ALL_THREADS_SCOPE} />
              </SyncEngineProvider>
            </ClientConfigProvider>
          </QueryClientProvider>
        </MemoryRouter>
      </Wrapper>
    );
    const viewport = () => container.querySelector<HTMLElement>(`[${listAttr}]`);
    const card = (i: number) => container.querySelector(`[data-scroll-anchor="$card-${i}"]`);
    await waitFor(() => expect([card(0), card(1), card(2)]).not.toContain(null));
    const before = [card(0), card(1)];
    const list = viewport()!;
    list.scrollTop = 35;
    expect(isAllThreadsWriteLeaseCurrent(lease)).toBe(true);

    // Let the engine invalidate discovery while React still has the previous room set.
    await act(async () => {
      if (departure !== 'forget') leaving.updateMyMembership('leave');
      if (departure !== 'leave') {
        mx.store.removeRoom(leaving.roomId);
        mx.emit(ClientEvent.DeleteRoom, leaving.roomId);
      }
      await Promise.resolve();
    });
    expect(isAllThreadsWriteLeaseCurrent(lease)).toBe(false);
    expect(leaving.getMyMembership()).toBe(departure === 'forget' ? 'join' : 'leave');
    expect(mx.getRoom(leaving.roomId)).toBe(departure === 'leave' ? leaving : null);
    expect(store.get(allRoomsAtom)).toContain(leaving.roomId);
    expect.soft(card(2)).toBeNull();
    before.forEach((node, i) => expect.soft(card(i)).toBe(node));

    act(() => store.set(allRoomsAtom, { type: 'DELETE', roomId: leaving.roomId }));
    await waitFor(() => expect([card(0), card(1)]).not.toContain(null));
    expect(viewport()).toBe(list);
    expect(viewport()?.scrollTop).toBe(35);
    before.forEach((node, i) => expect(card(i)).toBe(node));
    expect(card(2)).toBeNull();
  }
);

it('keeps discovery pending while a joined replacement is ahead of the room catalogue', async () => {
  const { mx, makeRoom } = continuityClient();
  const room = makeRoom('!replaced:example.org');
  addRoot(room, '$old');
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
  const engine = createSyncEngine({ mx });
  engine.start();
  onTestFinished(engine.stop);
  const { result } = renderHook(() => useAllThreadsRooms(ALL_THREADS_SCOPE), {
    wrapper: roomsWrapper(store, mx),
  });
  expect(result.current.standalone.get(room.roomId)?.room).toBe(room);

  const replacement = new Room(room.roomId, mx, USER_ID);
  replacement.updateMyMembership('join');
  addRoot(replacement, '$replacement');
  await act(async () => {
    room.updateMyMembership('leave');
    mx.store.storeRoom(replacement);
  });
  expect(result.current.roomById.get(room.roomId)).toBe(room);
  expect(result.current.discoveryPending).toBe(true);
  expect(result.current.isDiscoveryCurrent()).toBe(false);

  await act(async () => {
    mx.emit(ClientEvent.Room, replacement);
  });
  expect(result.current.discoveryPending).toBe(false);
  expect(result.current.standalone.get(room.roomId)?.room).toBe(replacement);
});

function harness({
  firstExpiry,
  direct,
  parentSpace,
  standaloneRoom,
  indexOnly = false,
}: {
  firstExpiry?: number;
  direct?: { partner: string; room: Room };
  parentSpace?: Room;
  standaloneRoom?: Room;
  indexOnly?: boolean;
} = {}) {
  const existing = direct?.room ?? parentSpace ?? standaloneRoom;
  const fixture = existing ? undefined : continuityClient();
  const mx = (existing?.client ?? fixture?.mx)!;
  const addRoom =
    fixture?.makeRoom ??
    ((id: string) => {
      const room = new Room(id, mx, USER_ID);
      room.updateMyMembership('join');
      mx.store.storeRoom(room);
      mx.emit(ClientEvent.Room, room);
      return room;
    });
  const rooms = ['!first', '!second', '!hidden'].map(addRoom);
  for (const room of rooms) addRoot(room, '$root');
  const allRooms = existing ? [...rooms, existing] : rooms;
  if (direct)
    vi.spyOn(mx, 'getAccountData').mockReturnValue(
      new MatrixEvent({ content: { [direct.partner]: [direct.room.roomId] } })
    );
  if (firstExpiry !== undefined) {
    const room = rooms[0]!;
    const sender = '@scheduler:example.org';
    setKnownMindroomAgents(USER_ID, new Set([sender]));
    onTestFinished(() => setKnownMindroomAgents(USER_ID, new Set()));
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...slot,
        room_id: room.roomId,
        sender,
        content: {
          ...slot.content,
          status: 'pending',
          workflow: JSON.stringify({
            ...(JSON.parse(slot.content.workflow) as object),
            room_id: room.roomId,
            thread_id: '$root',
            execute_at: new Date(firstExpiry).toISOString(),
          }),
        },
      }),
    ]);
  }
  const roomListeners = rooms.map((room) => vi.spyOn(room, 'on'));
  const scanned: string[] = [];
  for (const room of allRooms) {
    const events = room.getLiveTimeline().getEvents();
    const iterate = events.forEach.bind(events);
    vi.spyOn(events, 'forEach').mockImplementation((...args) => {
      scanned.push(room.roomId);
      iterate(...args);
    });
  }
  const events = [
    RoomEvent.Timeline,
    RoomEvent.Receipt,
    RoomStateEvent.Events,
    RoomEvent.Name,
    RoomStateEvent.Members,
  ] as const;
  const before = new Map(events.map((event) => [event, mx.listenerCount(event)]));
  const listenerCount = (event: (typeof events)[number]) =>
    mx.listenerCount(event) - (before.get(event) ?? 0);
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: allRooms.map(({ roomId }) => roomId) });
  store.set(archivedRoomsAtom, new Set(['!hidden']));
  if (direct) store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set([direct.room.roomId]) });
  if (parentSpace) {
    store.set(roomToParentsAtom, {
      type: 'PUT',
      parent: parentSpace.roomId,
      children: ['!first'],
      chatRoom: false,
    });
  }
  const wrapper = roomsWrapper(store, mx);
  const hook = renderHook(
    ({ passive, indexOnly }) => useAllThreadsRooms(ALL_THREADS_SCOPE, passive, { indexOnly }),
    { wrapper, initialProps: { passive: false, indexOnly } }
  );
  return { ...hook, emitter: mx, listenerCount, rooms, scanned, roomListeners };
}

it('rescans only dirty visible rooms, coalesces bursts, and keeps other cache entries by identity', () => {
  vi.useFakeTimers();
  const { result, listenerCount, rooms, scanned, roomListeners, unmount } = harness();
  expect(scanned).toEqual(['!first', '!second']);
  const second = result.current.standalone.get('!second');
  expect(listenerCount(RoomEvent.Timeline)).toBe(1);
  expect(roomListeners.every(({ mock }) => mock.calls.length === 0)).toBe(true);

  act(() => {
    addRoot(rooms[0]!, '$new');
    addRoot(rooms[0]!, '$newer');
    addRoot(rooms[2]!, '$hidden');
    vi.advanceTimersByTime(149);
  });
  expect(scanned).toHaveLength(2);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(scanned).toHaveLength(3);
  expect(scanned.at(-1)).toBe('!first');
  expect(result.current.standalone.get('!second')).toBe(second);
  unmount();
  expect(listenerCount(RoomEvent.Timeline)).toBe(0);
});

it('skips scan work in index-only mode but refreshes metadata and resumes scans in normal mode', () => {
  vi.useFakeTimers();
  const { result, emitter, listenerCount, rerender, rooms, scanned } = harness({ indexOnly: true });
  expect(listenerCount(RoomEvent.Receipt)).toBe(0);
  expect(listenerCount(RoomStateEvent.Events)).toBe(1);
  const room = rooms[0]!;
  const event = new MatrixEvent({ room_id: room.roomId, type: EventType.RoomMessage });
  const getRelation = vi.spyOn(event, 'getRelation');
  const timers = vi.getTimerCount();
  act(() => {
    emitter.emit(RoomEvent.Timeline, event, room, false, false, {
      liveEvent: true,
      timeline: room.getLiveTimeline(),
    });
    emitter.emit(MatrixEventEvent.Decrypted, event);
    emitter.emit(RoomEvent.LocalEchoUpdated, event, room);
    emitter.emit(RoomEvent.Receipt, new MatrixEvent({ type: EventType.Receipt }), room);
  });
  // The client producer can inspect events without starting list discovery.
  expect(getRelation).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(timers);
  expect(scanned).toEqual([]);

  const metaVersion = result.current.metaVersion;
  act(() => {
    emitter.emit(RoomEvent.TimelineReset, room, room.getUnfilteredTimelineSet(), false);
    vi.advanceTimersByTime(150);
  });
  expect(result.current.metaVersion).toBe(metaVersion + 1);
  expect(scanned).toEqual([]);

  rerender({ passive: true, indexOnly: true });
  expect(listenerCount(RoomEvent.Receipt)).toBe(0);
  expect(listenerCount(RoomStateEvent.Events)).toBe(0);
  rerender({ passive: false, indexOnly: false });
  expect(listenerCount(RoomEvent.Receipt)).toBe(1);
  expect(listenerCount(RoomStateEvent.Events)).toBe(1);
  expect(result.current.standalone.has(room.roomId)).toBe(true);
  scanned.length = 0;
  act(() => {
    addRoot(room, '$visible');
    vi.advanceTimersByTime(150);
  });
  expect(scanned).toEqual([room.roomId]);
});

it('optimistically resolves and rolls back a cached standalone thread without Matrix events', async () => {
  const room = makeRoom('!standalone:example.org');
  const rootId = '$standalone';
  await addLiveMessage(room, rootId, 'A message with no replies');
  const { result, scanned } = harness({ standaloneRoom: room });
  const entry = () => result.current.standalone.get(room.roomId)?.entries[0];
  const unaffected = result.current.standalone.get('!first');
  expect(entry()).toMatchObject({ threadRootId: rootId, isResolved: false });
  scanned.length = 0;

  act(() =>
    setPendingThreadTag(room, rootId, RESOLVED_TAG, {
      set_by: USER_ID,
      set_at: '2026-09-21T00:00:00Z',
    })
  );
  expect(entry()?.isResolved).toBe(true);
  act(() => clearPendingThreadTag(room, rootId, RESOLVED_TAG));
  expect(entry()?.isResolved).toBe(false);
  expect(scanned).toEqual([room.roomId, room.roomId]);
  expect(result.current.standalone.get('!first')).toBe(unaffected);

  const outgoing = new Room(room.roomId, room.client, USER_ID);
  scanned.length = 0;
  act(() => {
    setPendingThreadTag(outgoing, rootId, RESOLVED_TAG, null);
    clearPendingThreadTag(outgoing, rootId, RESOLVED_TAG);
  });
  expect(scanned).toEqual([]);
});

it('decrypts a room audit after its sender leaves and drops out of the roster', async () => {
  const room = makeRoom('!standalone:example.org');
  const router = '@router:example.org';
  const agent = '@custom_helper:example.org';
  const state = (type: string, state_key: string, content: object, sender = router) =>
    new MatrixEvent({ type, state_key, sender, room_id: room.roomId, content });
  const member = (membership: string) => state(EventType.RoomMember, agent, { membership }, agent);
  const roster = (accounts: string[]) => state(MINDROOM_ACCOUNTS_STATE_EVENT, router, { accounts });
  room.currentState.setStateEvents([
    state(EventType.RoomCreate, '', { room_version: '11' }),
    state(EventType.RoomPowerLevels, '', { users: { [router]: 100 } }),
    state(MINDROOM_ROUTER_STATE_EVENT, '', { user_id: router }),
    roster([agent]),
    member('join'),
  ]);
  const encrypted = (id: string, sender: string, marked = true) =>
    new MatrixEvent({
      type: EventType.RoomMessageEncrypted,
      event_id: id,
      room_id: room.roomId,
      sender,
      origin_server_ts: Date.now(),
      content: { ciphertext: 'sample', ...(marked && { 'io.mindroom.silent_scheduled': true }) },
    });
  const audit = encrypted('$room-audit', agent);
  const message = encrypted('$marked-message', '@member:example.org');
  const unmarked = encrypted('$unmarked-message', '@member:example.org', false);
  const live = room.getLiveTimeline();
  live.getEvents().push(audit, message, unmarked);
  room.currentState.setStateEvents([member('leave'), roster([])]);

  const clearRun = {
    type: SILENT_SCHEDULE_RUN_EVENT_TYPE,
    content: {
      'io.mindroom.scheduled_run': {
        version: 1,
        task_id: 'sample',
        agent_name: 'helper',
        trigger_event_id: '$check',
        outcome: 'no_report',
        started_at_ms: 1,
        ended_at_ms: 2,
      },
    },
  };
  const clearMessage = {
    type: EventType.RoomMessage,
    content: { msgtype: 'm.text', body: 'Ordinary message' },
  };
  vi.spyOn(room.client, 'getCrypto').mockReturnValue({} as never);
  vi.spyOn(room.client, 'decryptEventIfNeeded').mockImplementation((event) =>
    event.attemptDecryption({
      decryptEvent: async () => ({ clearEvent: event === audit ? clearRun : clearMessage }),
    } as never)
  );
  for (const event of [audit, message, unmarked]) {
    room.client.reEmitter.reEmit(event, [MatrixEventEvent.Decrypted]);
  }
  const { result } = harness({ standaloneRoom: room });
  await waitFor(() =>
    expect(
      result.current.standalone.get(room.roomId)?.entries.map(({ threadRootId }) => threadRootId)
    ).toEqual(['$marked-message', '$unmarked-message'])
  );
  expect(unmarked.getType()).toBe(EventType.RoomMessageEncrypted);

  const classic = getRenderableEvents([live], room, undefined, new Set(), false, false, false);
  expect(classic.filter((event) => getTimelineMessageKind(event))).toEqual([message, unmarked]);
  expect(message.getType()).toBe(EventType.RoomMessage);
  expect(planSilentRunFolds(classic, () => false)).toMatchObject([{ eventIds: ['$room-audit'] }]);
});

it('refreshes a cached zero-reply thread schedule on discovery grants and revocations', async () => {
  vi.useFakeTimers();
  const room = makeRoom('!standalone:example.org');
  const sender = '@custom:example.org';
  const root = '$standalone';
  const expiry = Date.now() + 60_000;
  const workflow = JSON.parse(slot.content.workflow) as Record<string, unknown>;
  const schedule = (status: string) =>
    new MatrixEvent({
      ...slot,
      room_id: room.roomId,
      sender,
      content: {
        ...slot.content,
        status,
        workflow: JSON.stringify({
          ...workflow,
          room_id: room.roomId,
          thread_id: root,
          execute_at: new Date(expiry).toISOString(),
        }),
      },
    });
  room.currentState.setStateEvents([schedule('pending')]);
  await addLiveMessage(room, root, 'A message with no replies');
  const { result } = harness({ standaloneRoom: room });
  const standalone = () => result.current.standalone.get(room.roomId);
  const status = () => standalone()?.entries[0]?.threadRecord.status;
  const publish = (ids: string[]) => {
    act(() => setKnownMindroomAgents(USER_ID, new Set(ids)));
    act(() => {
      vi.advanceTimersByTime(250);
    });
  };
  try {
    expect(status()?.scheduledTaskCount).toBe(0);
    publish([sender]);
    expect(status()?.scheduledTaskCount).toBe(1);
    expect(standalone()?.nextExpiryTs).toBe(expiry);
    publish([]);
    expect(status()?.scheduledTaskCount).toBe(0);
    publish([sender]);
    const completed = schedule('completed');
    act(() => {
      room.currentState.setStateEvents([completed]);
      vi.advanceTimersByTime(150);
    });
    expect(status()?.scheduledTaskCount).toBe(0);
    expect(standalone()?.nextExpiryTs).toBeUndefined();
  } finally {
    act(() => setKnownMindroomAgents(USER_ID, new Set()));
  }
});

it('refreshes only the standalone room whose schedule expires without a Matrix event', () => {
  vi.useFakeTimers();
  const expiry = Date.now() + 1_000;
  const { scanned, result } = harness({ firstExpiry: expiry });
  expect(result.current.standalone.get('!first')?.nextExpiryTs).toBe(expiry);
  const unaffected = result.current.standalone.get('!second');
  scanned.length = 0;
  act(() => {
    vi.advanceTimersByTime(1_000);
  });
  expect(scanned).toEqual(['!first']);
  expect(result.current.standalone.get('!first')?.nextExpiryTs).toBeUndefined();
  expect(result.current.standalone.get('!second')).toBe(unaffected);
});

it.each(['tag', 'expiry'] as const)(
  'does not pull unrelated dirty rooms into an immediate %s update',
  (change) => {
    vi.useFakeTimers();
    const expiry = Date.now() + 1_000;
    const {
      scanned,
      result,
      rooms: [first, second],
    } = harness({
      firstExpiry: change === 'expiry' ? expiry : undefined,
    });
    const target = first!;
    const dirty = second!;
    const immediate = () => result.current.standalone.get(target.roomId);
    expect(immediate()?.entries[0]?.threadRootId).toBe('$root');
    if (change === 'expiry') expect(immediate()?.nextExpiryTs).toBe(expiry);
    scanned.length = 0;
    act(() => {
      vi.advanceTimersByTime(950);
      addRoot(dirty, '$first');
      if (change === 'tag')
        setPendingThreadTag(target, '$root', RESOLVED_TAG, {
          set_by: USER_ID,
          set_at: '2026-09-21T00:00:00Z',
        });
      vi.advanceTimersByTime(50);
    });
    if (change === 'tag') expect(immediate()?.entries[0]?.isResolved).toBe(true);
    else expect(immediate()?.nextExpiryTs).toBeUndefined();
    expect.soft(scanned).toEqual([target.roomId]);
    act(() => {
      addRoot(dirty, '$second');
      vi.advanceTimersByTime(100);
    });
    expect(scanned).toEqual([target.roomId, dirty.roomId]);
    expect(
      result.current.standalone.get(dirty.roomId)?.entries.map(({ threadRootId }) => threadRootId)
    ).toEqual(['$root', '$first', '$second']);
  }
);

it('pauses subscriptions and refreshes names and cached entries on reveal', () => {
  const { result, emitter, listenerCount, rerender, rooms, scanned } = harness();
  rerender({ passive: true, indexOnly: false });
  expect(listenerCount(RoomEvent.Name)).toBe(0);
  rooms[0]!.name = 'Renamed';
  emitter.emit(RoomEvent.Name, rooms[0]!);
  emitter.emit(ClientEvent.Event, new MatrixEvent({ type: EventType.RoomMessage }));
  expect(scanned).toHaveLength(2);
  rerender({ passive: false, indexOnly: false });
  expect(scanned).toEqual(['!first', '!second', '!first']);
  expect(result.current.roomsById.get('!first')?.name).toBe('Renamed');
});

it('ignores only unchanged sender state replayed by the SDK while All threads is active', () => {
  vi.useFakeTimers();
  const room = makeRoom('!studio:example.org');
  const sender = '@fern:example.org';
  const peer = '@moss:example.org';
  const { result, listenerCount, rerender, scanned } = harness({ standaloneRoom: room });
  const membership = (
    userId: string,
    eventId: string | undefined,
    content: Record<string, unknown>,
    prev_content?: Record<string, unknown>
  ) =>
    new MatrixEvent({
      type: EventType.RoomMember,
      room_id: room.roomId,
      sender: userId,
      state_key: userId,
      event_id: eventId,
      content,
      unsigned: { prev_content },
    });
  const apply = (...events: MatrixEvent[]) => {
    act(() => {
      room.currentState.setStateEvents(events);
      vi.advanceTimersByTime(150);
    });
  };
  const meta = () => result.current.metaVersion;
  const expectRefresh = (update: () => void) => {
    const before = meta();
    update();
    expect(meta()).toBe(before + 1);
  };
  const profile = {
    membership: 'join',
    displayname: 'Fern',
    avatar_url: 'mxc://example.org/leaf',
  };
  const replay = () => apply(membership(sender, '$member', { ...profile }));

  expectRefresh(replay);
  const before = result.current;
  scanned.length = 0;
  replay();
  replay();
  expect(meta()).toBe(before.metaVersion);
  expect(result.current.checkpointVersion).toBe(before.checkpointVersion);
  expect(scanned).toEqual([]);

  // A new event still counts even when its visible content matches the old event.
  expectRefresh(() => apply(membership(sender, '$new', { ...profile })));
  expectRefresh(() => apply(membership(sender, undefined, { ...profile })));
  expectRefresh(() => apply(membership(sender, undefined, { ...profile })));
  expectRefresh(replay);
  // A redacted copy can keep the event ID while losing its profile.
  expectRefresh(() => apply(membership(sender, '$member', { membership: 'join' })));
  expect(getMemberAvatarMxc(room, sender)).toBeUndefined();
  expectRefresh(replay);
  expectRefresh(() => apply(membership(peer, '$peer', { ...profile })));
  expect(getMemberDisplayName(room, sender)).toBe(`Fern (\u2066${sender}\u2069)`);

  const renamed = { ...profile, displayname: 'Ivy', avatar_url: 'mxc://example.org/vine' };
  expectRefresh(() => apply(membership(sender, '$renamed', renamed)));
  expect(getMemberDisplayName(room, peer)).toBe('Fern');
  expect(getMemberDisplayName(room, sender)).toBe('Ivy');
  expect(getMemberAvatarMxc(room, sender)).toBe(renamed.avatar_url);
  expectRefresh(() => apply(membership(sender, '$left', { membership: 'leave' }, renamed)));
  expect(getMemberDisplayName(room, sender)).toBe('Ivy');

  expectRefresh(replay);
  expectRefresh(() =>
    apply(
      new MatrixEvent({
        type: EventType.RoomCreate,
        room_id: room.roomId,
        sender: USER_ID,
        state_key: '',
        content: { room_version: '11' },
      }),
      new MatrixEvent({
        type: EventType.RoomPowerLevels,
        room_id: room.roomId,
        sender: USER_ID,
        state_key: '',
        content: { users: { [sender]: 50 } },
      })
    )
  );
  expect(room.getMember(sender)?.powerLevel).toBe(50);
  expectRefresh(replay);
  expectRefresh(() => {
    act(() => {
      room.resetLiveTimeline('older', null);
      vi.advanceTimersByTime(150);
    });
  });
  expectRefresh(replay);
  rerender({ passive: true, indexOnly: false });
  expect(listenerCount(RoomStateEvent.Members)).toBe(0);
  const parked = meta();
  apply(membership(sender, '$renamed-again', { ...renamed }));
  expect(meta()).toBe(parked);
  expectRefresh(() => rerender({ passive: false, indexOnly: false }));
  expect(getMemberDisplayName(room, sender)).toBe('Ivy');
  expectRefresh(() => apply(membership(sender, '$renamed-again', { ...renamed })));
});

it('reclassifies a human DM when the trusted router adds its partner to the live roster', () => {
  vi.useFakeTimers();
  const partner = '@studio_helper:example.org';
  const router = '@mindroom_router:example.org';
  const room = makeRoom('!dm:example.org');
  const state = room.currentState;
  const stateEvent = (type: string, state_key: string, content: Record<string, unknown>) =>
    new MatrixEvent({ type, state_key, content, sender: router, room_id: state.roomId });
  state.setStateEvents([
    stateEvent('m.room.create', '', { room_version: '11' }),
    stateEvent('m.room.power_levels', '', { state_default: 50, users: { [router]: 100 } }),
    stateEvent(MINDROOM_ROUTER_STATE_EVENT, '', { user_id: router }),
  ]);
  const { result } = harness({ direct: { partner, room } });
  expect(result.current.roomsById.get(state.roomId)?.kind).toBe('dm');

  const roster = stateEvent(MINDROOM_ACCOUNTS_STATE_EVENT, router, { accounts: [partner] });
  act(() => {
    state.setStateEvents([roster]);
    vi.runOnlyPendingTimers();
  });
  expect(result.current.roomsById.get(state.roomId)?.kind).toBe('agent-dm');

  const guest = '@moss:example.org';
  const member = (user: string, membership: string) =>
    stateEvent(EventType.RoomMember, user, { membership });
  act(() => {
    state.setStateEvents([member(USER_ID, 'join'), member(partner, 'join'), member(guest, 'join')]);
    vi.advanceTimersByTime(150);
  });
  expect(result.current.roomsById.get(state.roomId)?.kind).toBe('dm');
  act(() => {
    state.setStateEvents([member(guest, 'leave')]);
    vi.advanceTimersByTime(150);
  });
  expect(result.current.roomsById.get(state.roomId)?.kind).toBe('agent-dm');
});

it('refreshes in: search names when a visible parent Space changes its canonical alias', () => {
  vi.useFakeTimers();
  const space = makeRoom('!studio:example.org');
  const state = space.currentState;
  const stateEvent = (type: EventType, content: Record<string, unknown>) =>
    new MatrixEvent({ type, state_key: '', room_id: space.roomId, sender: USER_ID, content });
  const oldAlias = '#studio:example.org';
  const newAlias = '#workshop:example.org';
  state.setStateEvents([
    stateEvent(EventType.RoomCreate, { type: RoomType.Space }),
    stateEvent(EventType.RoomCanonicalAlias, { alias: oldAlias }),
  ]);
  const { result } = harness({ parentSpace: space });
  expect(result.current.roomsById.get('!first')?.searchNames).toContain(oldAlias);

  act(() => {
    const alias = stateEvent(EventType.RoomCanonicalAlias, { alias: newAlias });
    state.setStateEvents([alias]);
    vi.runOnlyPendingTimers();
  });
  expect(result.current.roomsById.get('!first')?.searchNames).toContain(newAlias);
});

it('reclassifies an agent DM as a group DM when only its room summary changes', () => {
  vi.useFakeTimers();
  const partner = '@mindroom_helper:example.org';
  const room = makeRoom('!dm:example.org');
  const summary = { 'm.heroes': [partner], 'm.joined_member_count': 2 };
  room.setSummary(summary);
  const { result } = harness({ direct: { partner, room } });
  expect(result.current.roomsById.get(room.roomId)?.kind).toBe('agent-dm');

  act(() => {
    room.setSummary({ ...summary, 'm.joined_member_count': 3 });
    vi.runOnlyPendingTimers();
  });
  expect(result.current.roomsById.get(room.roomId)?.kind).toBe('dm');
});

it.each(['name', 'parent alias', 'summary', 'quiet'] as const)(
  'checks catalogue facts after subscribing on a true warm remount (%s)',
  (change) => {
    const { mx, makeRoom } = continuityClient();
    const room = makeRoom('!conversation:example.org');
    const parent = makeRoom('!space:example.org');
    const partner = '@mindroom_helper:example.org';
    const summary = { 'm.heroes': [partner], 'm.joined_member_count': 2 };
    const alias = (name: string) =>
      new MatrixEvent({
        type: EventType.RoomCanonicalAlias,
        room_id: parent.roomId,
        sender: USER_ID,
        state_key: '',
        content: { alias: name },
      });
    parent.currentState.setStateEvents([
      new MatrixEvent({
        type: EventType.RoomCreate,
        room_id: parent.roomId,
        sender: USER_ID,
        state_key: '',
        content: { type: RoomType.Space },
      }),
      alias('#old:example.org'),
    ]);
    expect(parent.getCanonicalAlias()).toBe('#old:example.org');
    room.name = 'Before';
    room.setSummary(summary);
    addRoot(room, '$root');
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId, parent.roomId] });
    store.set(roomToParentsAtom, {
      type: 'PUT',
      parent: parent.roomId,
      children: [room.roomId],
      chatRoom: false,
    });
    if (change === 'summary') {
      store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set([room.roomId]) });
      vi.spyOn(mx, 'getAccountData').mockReturnValue(
        new MatrixEvent({ content: { [partner]: [room.roomId] } })
      );
    }
    let catalogue: ReturnType<typeof useAllThreadsRooms>['roomsById'] | undefined;
    const List = ({ race }: { race: boolean }) => {
      useLayoutEffect(() => {
        if (!race) return;
        if (change === 'name') {
          room.name = 'After';
          room.emit(RoomEvent.Name, room);
        }
        if (change === 'parent alias')
          parent.currentState.setStateEvents([alias('#new:example.org')]);
        if (change === 'summary') room.setSummary({ ...summary, 'm.joined_member_count': 3 });
      }, [race]);
      const { roomsById } = useAllThreadsRooms(ALL_THREADS_SCOPE);
      useLayoutEffect(() => {
        catalogue = roomsById;
      }, [roomsById]);
      return null;
    };
    const Wrapper = roomsWrapper(store, mx);
    const page = (race: boolean) => (
      <Wrapper>
        <List race={race} />
      </Wrapper>
    );
    const first = render(page(false));
    expect(catalogue?.get(room.roomId)).toMatchObject({
      name: 'Before',
      searchNames: expect.arrayContaining(['#old:example.org']),
      kind: change === 'summary' ? 'agent-dm' : 'room',
    });
    first.unmount();
    const build = vi.spyOn(roomCatalog, 'buildRoomCatalog');
    const scan = vi.spyOn(room.getLiveTimeline().getEvents(), 'forEach');
    render(page(true));
    const current = catalogue?.get(room.roomId);
    if (change === 'name') expect(current?.name).toBe('After');
    if (change === 'parent alias') expect(current?.searchNames).toContain('#new:example.org');
    if (change === 'summary') expect(current?.kind).toBe('dm');
    if (change === 'quiet') {
      expect(build).toHaveBeenCalledOnce();
      expect(scan).not.toHaveBeenCalled();
    }
  }
);
