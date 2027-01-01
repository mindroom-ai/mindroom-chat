// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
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
  type MatrixClient,
} from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { RESOLVED_TAG } from '../../event-store/threads/threadTags';
import { getRenderableEvents } from '../../event-store/timeline/roomTimelineEvents';
import { getTimelineMessageKind } from '../../event-store/timeline/timelineRowTypes';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import slot from '../../matrix/protocol/__fixtures__/schedule-slot.json';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
} from '../../matrix/protocol/routerBinding';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../../matrix/protocol/silentScheduleRun';
import { getMemberAvatarMxc, getMemberDisplayName } from '../../matrix/room';
import { archivedRoomsAtom } from '../../matrix/state/archivedRooms';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { RoomType } from '../../matrix/types/room';
import { planSilentRunFolds } from '../../timeline/membershipFolds';
import type { CrossRoomThreadIndexEntry } from '../cross-room/crossRoomThreadIndex';
import {
  clearPendingThreadTag,
  resetPendingThreadTagsForTests,
  setPendingThreadTag,
} from '../tags/threadTagPending';
import { ALL_THREADS_SCOPE } from './roomCatalog';
import * as standaloneThreadEntries from './standaloneThreadEntries';
import { useAllThreadsRooms } from './useAllThreadsRooms';

const scanStandalone = standaloneThreadEntries.scanUnretainedStandaloneRoom;

afterEach(() => {
  cleanup();
  resetPendingThreadTagsForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const USER_ID = '@tester:example.org';
const makeRoom = (roomId: string) =>
  new Room(roomId, createClient({ baseUrl: 'https://example.org', userId: USER_ID }), USER_ID);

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
  const rooms = ['!first', '!second', '!hidden'].map((roomId) => ({
    roomId,
    myUserId: USER_ID,
    name: roomId,
    on: vi.fn(),
  }));
  const allRooms = [
    ...rooms,
    ...(direct ? [direct.room] : []),
    ...(parentSpace ? [parentSpace] : []),
    ...(standaloneRoom ? [standaloneRoom] : []),
  ];
  const emitter = new EventEmitter();
  const mx = Object.assign(emitter, {
    getSafeUserId: () => USER_ID,
    getAccountData: () =>
      direct && new MatrixEvent({ content: { [direct.partner]: [direct.room.roomId] } }),
    getRoom: (id: string) => allRooms.find((room) => room.roomId === id) ?? null,
  }) as unknown as MatrixClient;
  const scans = vi.spyOn(standaloneThreadEntries, 'scanUnretainedStandaloneRoom');
  scans.mockImplementation((room, userId, onRoot) => {
    if (room === standaloneRoom) return scanStandalone(room, userId, onRoot);
    return {
      room,
      ...(room.roomId === '!first' &&
        firstExpiry !== undefined &&
        firstExpiry > Date.now() && {
          nextScheduleExpiryTs: firstExpiry,
        }),
      entries: [
        { key: `${room.roomId}:$root`, roomId: room.roomId },
      ] as CrossRoomThreadIndexEntry[],
    };
  });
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
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>
      <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>
    </Provider>
  );
  const hook = renderHook(
    ({ passive, indexOnly }) => useAllThreadsRooms(ALL_THREADS_SCOPE, passive, { indexOnly }),
    { wrapper, initialProps: { passive: false, indexOnly } }
  );
  return { ...hook, emitter, rooms, scans };
}

it('rescans only dirty visible rooms, coalesces bursts, and keeps other cache entries by identity', () => {
  vi.useFakeTimers();
  const { result, emitter, rooms, scans, unmount } = harness();
  expect(scans.mock.calls.map(([room]) => room.roomId)).toEqual(['!first', '!second']);
  const event = { getId: () => undefined };
  const second = result.current.standalone.get('!second');
  expect(emitter.listenerCount(RoomEvent.Timeline)).toBe(1);
  expect(rooms.every(({ on }) => on.mock.calls.length === 0)).toBe(true);

  act(() => {
    emitter.emit(RoomEvent.Timeline, event, rooms[0]);
    emitter.emit(RoomEvent.Timeline, event, rooms[0]);
    emitter.emit(RoomEvent.Timeline, event, rooms[2]);
    vi.advanceTimersByTime(149);
  });
  expect(scans).toHaveBeenCalledTimes(2);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(scans).toHaveBeenCalledTimes(3);
  expect(scans.mock.lastCall?.[0].roomId).toBe('!first');
  expect(result.current.standalone.get('!second')).toBe(second);
  unmount();
  expect(emitter.listenerCount(RoomEvent.Timeline)).toBe(0);
});

it('skips scan work in index-only mode but refreshes metadata and resumes scans in normal mode', () => {
  vi.useFakeTimers();
  const { result, emitter, rerender, rooms, scans } = harness({ indexOnly: true });
  expect(emitter.listenerCount(RoomEvent.Receipt)).toBe(0);
  expect(emitter.listenerCount(RoomStateEvent.Events)).toBe(1);
  const room = rooms[0]!;
  const event = new MatrixEvent({ room_id: room.roomId, type: EventType.RoomMessage });
  const getRelation = vi.spyOn(event, 'getRelation');
  const timers = vi.getTimerCount();
  act(() => {
    emitter.emit(RoomEvent.Timeline, event, room);
    emitter.emit(MatrixEventEvent.Decrypted, event);
    emitter.emit(RoomEvent.LocalEchoUpdated, event, room);
    emitter.emit(RoomEvent.Receipt, new MatrixEvent({ type: EventType.Receipt }), room);
  });
  expect(getRelation).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(timers);
  expect(scans).not.toHaveBeenCalled();

  const metaVersion = result.current.metaVersion;
  act(() => {
    emitter.emit(RoomEvent.TimelineReset, room);
    vi.advanceTimersByTime(150);
  });
  expect(result.current.metaVersion).toBe(metaVersion + 1);
  expect(scans).not.toHaveBeenCalled();

  rerender({ passive: true, indexOnly: true });
  expect(emitter.listenerCount(RoomEvent.Receipt)).toBe(0);
  expect(emitter.listenerCount(RoomStateEvent.Events)).toBe(0);
  rerender({ passive: false, indexOnly: false });
  expect(emitter.listenerCount(RoomEvent.Receipt)).toBe(1);
  expect(emitter.listenerCount(RoomStateEvent.Events)).toBe(1);
  expect(result.current.standalone.has(room.roomId)).toBe(true);
  scans.mockClear();
  act(() => {
    emitter.emit(RoomEvent.Timeline, event, room);
    vi.advanceTimersByTime(150);
  });
  expect(scans.mock.calls.map(([scanned]) => scanned.roomId)).toEqual([room.roomId]);
});

it('optimistically resolves and rolls back a cached standalone thread without Matrix events', async () => {
  const room = makeRoom('!standalone:example.org');
  const rootId = '$standalone';
  await room.addLiveEvents(
    [
      new MatrixEvent({
        type: EventType.RoomMessage,
        room_id: room.roomId,
        event_id: rootId,
        sender: USER_ID,
        origin_server_ts: 100,
        content: { msgtype: 'm.text', body: 'A message with no replies' },
      }),
    ],
    { addToState: false }
  );
  const { result, scans } = harness({ standaloneRoom: room });
  const entry = () => result.current.standalone.get(room.roomId)?.entries[0];
  const unaffected = result.current.standalone.get('!first');
  expect(entry()).toMatchObject({ threadRootId: rootId, isResolved: false });
  scans.mockClear();

  act(() =>
    setPendingThreadTag(room, rootId, RESOLVED_TAG, {
      set_by: USER_ID,
      set_at: '2026-09-21T00:00:00Z',
    })
  );
  expect(entry()?.isResolved).toBe(true);
  act(() => clearPendingThreadTag(room, rootId, RESOLVED_TAG));
  expect(entry()?.isResolved).toBe(false);
  expect(scans.mock.calls.map(([room]) => room.roomId)).toEqual([room.roomId, room.roomId]);
  expect(result.current.standalone.get('!first')).toBe(unaffected);

  const outgoing = makeRoom(room.roomId);
  scans.mockClear();
  act(() => {
    setPendingThreadTag(outgoing, rootId, RESOLVED_TAG, null);
    clearPendingThreadTag(outgoing, rootId, RESOLVED_TAG);
  });
  expect(scans).not.toHaveBeenCalled();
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
  const { result, emitter } = harness({ standaloneRoom: room });
  for (const event of [audit, message, unmarked]) {
    event.on(MatrixEventEvent.Decrypted, (item) => emitter.emit(MatrixEventEvent.Decrypted, item));
  }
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
  await room.addLiveEvents(
    [
      new MatrixEvent({
        type: EventType.RoomMessage,
        room_id: room.roomId,
        event_id: root,
        sender: USER_ID,
        origin_server_ts: 100,
        content: { msgtype: 'm.text', body: 'A message with no replies' },
      }),
    ],
    { addToState: false }
  );
  const { result, emitter } = harness({ standaloneRoom: room });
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
    expect(standalone()?.nextScheduleExpiryTs).toBe(expiry);
    publish([]);
    expect(status()?.scheduledTaskCount).toBe(0);
    publish([sender]);
    const completed = schedule('completed');
    act(() => {
      room.currentState.setStateEvents([completed]);
      emitter.emit(RoomStateEvent.Events, completed, room.currentState, null);
      vi.advanceTimersByTime(150);
    });
    expect(status()?.scheduledTaskCount).toBe(0);
    expect(standalone()?.nextScheduleExpiryTs).toBeUndefined();
  } finally {
    act(() => setKnownMindroomAgents(USER_ID, new Set()));
  }
});

it('refreshes only the standalone room whose schedule expires without a Matrix event', () => {
  vi.useFakeTimers();
  const expiry = Date.now() + 1_000;
  const { scans, result } = harness({ firstExpiry: expiry });
  expect(result.current.standalone.get('!first')?.nextScheduleExpiryTs).toBe(expiry);
  const unaffected = result.current.standalone.get('!second');
  scans.mockClear();
  act(() => {
    vi.advanceTimersByTime(1_000);
  });
  expect(scans.mock.calls.map(([room]) => room.roomId)).toEqual(['!first']);
  expect(result.current.standalone.get('!first')?.nextScheduleExpiryTs).toBeUndefined();
  expect(result.current.standalone.get('!second')).toBe(unaffected);
});

it('pauses subscriptions and refreshes names and cached entries on reveal', () => {
  const { result, emitter, rerender, rooms, scans } = harness();
  rerender({ passive: true, indexOnly: false });
  expect(emitter.listenerCount(RoomEvent.Name)).toBe(0);
  rooms[0]!.name = 'Renamed';
  emitter.emit(RoomEvent.Name, rooms[0]);
  emitter.emit(ClientEvent.Event, {});
  expect(scans).toHaveBeenCalledTimes(2);
  rerender({ passive: false, indexOnly: false });
  expect(scans).toHaveBeenCalledTimes(4);
  expect(result.current.roomsById.get('!first')?.name).toBe('Renamed');
});

it('ignores only unchanged sender state replayed by the SDK while All threads is active', () => {
  vi.useFakeTimers();
  const room = makeRoom('!studio:example.org');
  const sender = '@fern:example.org';
  const peer = '@moss:example.org';
  const { result, emitter, rerender, scans } = harness({ standaloneRoom: room });
  room.on(RoomStateEvent.Members, (...args) => emitter.emit(RoomStateEvent.Members, ...args));
  room.on(RoomEvent.TimelineReset, (...args) => emitter.emit(RoomEvent.TimelineReset, ...args));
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
  scans.mockClear();
  replay();
  replay();
  expect(meta()).toBe(before.metaVersion);
  expect(result.current.checkpointVersion).toBe(before.checkpointVersion);
  expect(scans).not.toHaveBeenCalled();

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
  expect(emitter.listenerCount(RoomStateEvent.Members)).toBe(0);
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
  const { result, emitter } = harness({ direct: { partner, room } });
  expect(result.current.roomsById.get(state.roomId)?.kind).toBe('dm');

  const roster = stateEvent(MINDROOM_ACCOUNTS_STATE_EVENT, router, { accounts: [partner] });
  act(() => {
    state.setStateEvents([roster]);
    emitter.emit(RoomStateEvent.Events, roster, state, null);
    vi.runOnlyPendingTimers();
  });
  expect(result.current.roomsById.get(state.roomId)?.kind).toBe('agent-dm');

  const guest = '@moss:example.org';
  room.on(RoomStateEvent.Members, (...args) => emitter.emit(RoomStateEvent.Members, ...args));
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
  const { result, emitter } = harness({ parentSpace: space });
  expect(result.current.roomsById.get('!first')?.searchNames).toContain(oldAlias);

  act(() => {
    const alias = stateEvent(EventType.RoomCanonicalAlias, { alias: newAlias });
    state.setStateEvents([alias]);
    emitter.emit(RoomStateEvent.Events, alias, state, null);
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
