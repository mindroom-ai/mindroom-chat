import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import { createStore, Provider } from 'jotai';
import {
  createClient,
  Direction,
  FeatureSupport,
  MatrixEvent,
  RelationType,
  Room,
  RoomEvent,
  Thread,
  ThreadEvent,
  type IEvent,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { restoreCachedRoomThreads } from '../../event-store/sdk/roomTimelineSdk';
import titleLastSummary from '../../event-store/threads/fixtures/thread-summary-title-last.json';
import { appJotaiStore } from '../../lib/state/jotaiStore';
import { relistThreadsAfterGaps, threadListGapReadyAtom } from '../../matrix/client/threadListGaps';
import {
  keepUnopenedThreadEditsShown,
  peekRetainedThreadSummaryReply,
} from '../../matrix/client/unopenedThreadEdits';
import { getRoomActivityTimestamp } from '../room-nav/roomActivity';
import { useDirectRooms } from './useDirectRooms';
import { useHomePeople } from '../home/useHomePeople';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { mDirectAtom } from '../../matrix/state/mDirectList';

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- the types do not check without it
const { client } = vi.hoisted(() => ({ client: { current: undefined as unknown } }));
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client.current }));
vi.mock('../home/homeAgents', () => ({
  useHomeAgents: () => [],
  agentNameIn: (room: Room) => room.name,
}));

const wireEvent = (
  roomId: string,
  ts: number,
  type = 'm.room.message',
  content: Record<string, unknown> = {},
  stateKey?: string
): IEvent => ({
  room_id: roomId,
  sender: '@ada:example.org',
  event_id: `$${ts}`,
  origin_server_ts: ts,
  type,
  content,
  state_key: stateKey,
  unsigned: {},
});

const event = (...args: Parameters<typeof wireEvent>) => new MatrixEvent(wireEvent(...args));

const fakeRoom = (roomId: string, ts: number) => {
  const main = [event(roomId, ts)];
  const replies: MatrixEvent[] = [];
  return Object.assign(new EventEmitter(), {
    roomId,
    main,
    replies,
    redactedBundledEdits: new Set<string>(),
    getLiveTimeline: () => ({ getEvents: () => main }),
    getThreads: () => [{ events: replies }],
    getLastActiveTimestamp: () => main.at(-1)?.getTs() ?? 0,
  });
};

const related = (rel_type: RelationType, event_id: string) => ({
  'm.relates_to': { rel_type, event_id },
});

const sdkRooms = () => {
  const userId = '@ada:example.org';
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId,
    timelineSupport: true,
    fetchFn: () => Promise.reject(new Error('Unexpected Matrix request')),
  });
  const ada = new Room('!ada:example.org', mx, userId, { timelineSupport: true });
  const bo = new Room('!bo:example.org', mx, userId, { timelineSupport: true });
  for (const room of [ada, bo]) {
    mx.store.storeRoom(room);
    mx.reEmitter.reEmit(room, [RoomEvent.Timeline, RoomEvent.Redaction]);
  }
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  return { mx, ada, bo };
};

const add = (room: Room, next: MatrixEvent) => room.addLiveEvents([next], { addToState: false });

describe('useDirectRooms', () => {
  let renderer: ReactTestRenderer | undefined;

  afterEach(() => {
    act(() => renderer?.unmount());
    renderer = undefined;
  });

  const mount = (mx: unknown, joined: string[], direct = joined) => {
    client.current = mx;
    const store = createStore();
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: joined });
    store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set(direct) });

    const snapshots: Room[][] = [];
    function Probe() {
      snapshots.push(useDirectRooms());
      return null;
    }
    const render = () =>
      act(() => {
        const el = (
          <Provider store={store}>
            <Probe />
          </Provider>
        );
        if (renderer) renderer.update(el);
        else renderer = create(el);
      });
    render();
    const order = () => snapshots.at(-1)?.map((room) => room.roomId);
    return { snapshots, order, render };
  };

  const setup = (
    beforeMount?: (rooms: ReadonlyMap<string, ReturnType<typeof fakeRoom>>) => void
  ) => {
    const rooms = new Map(
      [
        fakeRoom('!ada', 3000),
        fakeRoom('!bo', 2000),
        fakeRoom('!cy', 1000),
        fakeRoom('!group', 8000),
      ].map((room) => [room.roomId, room])
    );
    const emitter = new EventEmitter();
    beforeMount?.(rooms);
    const list = mount(
      Object.assign(emitter, { getRoom: (roomId: string) => rooms.get(roomId) }),
      ['!ada', '!bo', '!cy', '!cy', '!group', '!missing'],
      ['!ada', '!bo', '!cy', '!missing']
    );
    const append = (next: MatrixEvent, live = true) =>
      act(() => {
        const room = rooms.get(next.getRoomId()!)!;
        const timeline =
          next.getRelation()?.rel_type === RelationType.Thread ? room.replies : room.main;
        timeline.push(next);
        emitter.emit(RoomEvent.Timeline, next, room, false, false, { liveEvent: live });
      });
    const message = (roomId: string, ts: number, live = true) => append(event(roomId, ts), live);
    return { ...list, message, append };
  };

  it('opens in message activity order, counting thread replies but not newer state events', () => {
    const { order } = setup((rooms) => {
      rooms.get('!cy')!.main.push(event('!cy', 9000, 'm.room.topic', {}, ''));
      const reply = event('!bo', 4000, 'm.room.message', related(RelationType.Thread, '$2000'));
      rooms.get('!bo')!.replies.push(reply);
    });
    expect(order()).toEqual(['!bo', '!ada', '!cy']);
  });

  describe('Home agent DMs use the same activity as Direct', () => {
    const viewer = '@ada:example.org';
    const makeAgentDm = (id: string, ts: number, partner: string, name: string) =>
      Object.assign(fakeRoom(id, ts), {
        myUserId: viewer,
        name,
        getJoinedMemberCount: () => 2,
        getAvatarFallbackMember: () => ({ userId: partner, getMxcAvatarUrl: () => null }),
      });

    const mountBoth = (rooms: readonly ReturnType<typeof makeAgentDm>[]) => {
      setKnownMindroomAgents(
        viewer,
        new Set(rooms.map((room) => room.getAvatarFallbackMember().userId))
      );
      const emitter = new EventEmitter();
      const ids = rooms.map((room) => room.roomId);
      client.current = Object.assign(emitter, {
        getRoom: (id: string) => rooms.find((room) => room.roomId === id),
      });
      const store = createStore();
      store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: ids });
      store.set(mDirectAtom, { type: 'INITIALIZE', rooms: new Set(ids) });
      let direct: string[] = [];
      let agents: string[] = [];
      let otherDms: string[] = [];
      let homeRenders = 0;
      function DirectProbe() {
        direct = useDirectRooms().map((room) => room.roomId);
        return null;
      }
      function HomeProbe() {
        homeRenders += 1;
        const people = useHomePeople();
        agents = people.agentDmRoomIds;
        otherDms = people.humanDms.map((room) => room.roomId);
        return null;
      }
      act(() => {
        renderer = create(
          <Provider store={store}>
            <DirectProbe />
            <HomeProbe />
          </Provider>
        );
      });
      return {
        read: () => ({ direct, agents, otherDms }),
        homeRenders: () => homeRenders,
        reply: (room: ReturnType<typeof makeAgentDm>, next: MatrixEvent) =>
          act(() => {
            room.replies.push(next);
            emitter.emit(RoomEvent.Timeline, next, room, false, false, { liveEvent: true });
          }),
      };
    };

    afterEach(() => {
      act(() => setKnownMindroomAgents(viewer, new Set()));
    });

    it('uses the newest thread reply to pick one agent DM, leaving the other reachable', () => {
      const partner = '@dev:example.org';
      const older = makeAgentDm('!older', 2000, partner, 'Dev');
      const newer = makeAgentDm('!newer', 1000, partner, 'Dev');
      older.main.push(event('!older', 9000, 'm.room.topic', {}, ''));
      newer.replies.push(
        event('!newer', 4000, 'm.room.message', related(RelationType.Thread, '$1000'))
      );

      expect(mountBoth([older, newer]).read()).toEqual({
        direct: ['!newer', '!older'],
        agents: ['!newer'],
        otherDms: ['!older'],
      });
    });

    it('updates agent rank when a live reply breaks a tie without changing Direct order', () => {
      const zebra = makeAgentDm('!zebra', 3000, '@zebra:example.org', 'Zebra');
      const alpha = makeAgentDm('!alpha', 3000, '@alpha:example.org', 'Alpha');
      const { read, reply, homeRenders } = mountBoth([zebra, alpha]);
      expect(read()).toEqual({
        direct: ['!zebra', '!alpha'],
        agents: ['!alpha', '!zebra'],
        otherDms: [],
      });

      reply(zebra, event('!zebra', 4000, 'm.room.message', related(RelationType.Thread, '$3000')));

      expect(read()).toEqual({
        direct: ['!zebra', '!alpha'],
        agents: ['!zebra', '!alpha'],
        otherDms: [],
      });

      const renders = homeRenders();
      reply(zebra, event('!zebra', 5000, 'm.room.message', related(RelationType.Thread, '$3000')));
      expect(homeRenders()).toBe(renders);
    });
  });

  it('does not promote a conversation on live state events, reactions or edits', () => {
    const { order, snapshots, append } = setup();
    const renders = snapshots.length;
    append(event('!cy', 4000, 'm.room.topic', {}, ''));
    append(event('!cy', 5000, 'm.reaction', related(RelationType.Annotation, '$1000')));
    append(event('!cy', 6000, 'm.room.message', related(RelationType.Replace, '$1000')));
    expect(snapshots).toHaveLength(renders);
    expect(order()).toEqual(['!ada', '!bo', '!cy']);
  });

  it('moves a conversation to the top on a live thread reply absent from the main timeline', () => {
    const { order, append } = setup();
    append(event('!cy', 4000, 'm.room.message', related(RelationType.Thread, '$1000')));
    expect(order()).toEqual(['!cy', '!ada', '!bo']);
  });

  it.each([false, true])('reorders after repairing replies (loaded: %s)', async (loaded) => {
    const { mx, ada, bo } = sdkRooms();
    mx.clientRunning = true; // The reset below stands in for a running client's sync.
    vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({
      chunk: [],
      start: 'fwd',
      end: 'back',
    });
    const root = wireEvent(ada.roomId, 50);
    const rootId = root.event_id;
    const reply = (ts: number) =>
      wireEvent(ada.roomId, ts, 'm.room.message', related(RelationType.Thread, rootId));
    const prior = reply(150);
    const missed = reply(300);
    const listed = (latest: IEvent, count: number): IEvent => ({
      ...root,
      unsigned: {
        'm.relations': {
          'm.thread': { latest_event: latest, count, current_user_participated: false },
        },
      },
    });
    const before = listed(prior, 1);
    const after = listed(missed, 2);
    const list = vi.spyOn(mx, 'createThreadListMessagesRequest').mockResolvedValue({
      start: 'before',
      chunk: [before],
    });
    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(before);
    if (loaded)
      vi.spyOn(mx, 'fetchRelations').mockResolvedValueOnce({
        chunk: [missed, prior],
        next_batch: 'older',
      });
    const { hasServerSideListSupport, hasServerSideSupport } = Thread;
    Thread.hasServerSideListSupport = Thread.hasServerSideSupport = FeatureSupport.Stable;
    const stop = relistThreadsAfterGaps(mx);
    try {
      await add(bo, event(bo.roomId, 200));
      await ada.createThreadsTimelineSets();
      await ada.fetchRoomThreads();
      const existing = ada.getThread(rootId);
      if (!existing) throw new Error('Expected the initial thread to be listed');
      expect(existing.replyToEvent?.getId()).toBe(prior.event_id);
      if (loaded) {
        existing.initialEventsFetched = true;
        await add(ada, new MatrixEvent(prior));
      }
      const { snapshots, order } = mount(mx, [ada.roomId, bo.roomId]);
      expect(order()).toEqual([bo.roomId, ada.roomId]);
      const renders = snapshots.length;
      const onTimeline = vi.fn<RoomEventHandlerMap[RoomEvent.Timeline]>();
      mx.on(RoomEvent.Timeline, onTimeline);
      list.mockResolvedValueOnce({ start: 'after', chunk: [after] });
      const ready = threadListGapReadyAtom(ada);
      await act(async () => {
        ada.resetLiveTimeline('sync-back', 'sync-forward');
        await vi.waitFor(() => expect(appJotaiStore.get(ready)).toBe(true));
      });
      if (loaded) {
        expect(existing.findEventById(missed.event_id)).toBeDefined();
      } else {
        expect(ada.getThread(rootId)).toBe(existing);
        expect(existing.replyToEvent?.getId()).toBe(missed.event_id);
        expect(existing.findEventById(missed.event_id)).toBeUndefined();
      }
      const liveReply = onTimeline.mock.calls.some(
        ([event, , toStart, , data]) =>
          event.getId() === missed.event_id && !toStart && data.liveEvent
      );
      expect(liveReply).toBe(false);
      expect(snapshots).toHaveLength(renders + 1);
      expect(order()).toEqual([ada.roomId, bo.roomId]);
      if (!loaded) {
        const redact = (target: IEvent, ts: number) => {
          const raw = wireEvent(ada.roomId, ts, 'm.room.redaction');
          return act(() => add(ada, new MatrixEvent({ ...raw, redacts: target.event_id })));
        };
        const newer = reply(400);
        await act(() => add(ada, new MatrixEvent(newer)));
        expect(getRoomActivityTimestamp(ada)).toBe(400);
        await redact(newer, 500);
        expect(existing.replyToEvent).toBeNull();
        expect(getRoomActivityTimestamp(ada)).toBe(300);
        expect(order()).toEqual([ada.roomId, bo.roomId]);
        await redact(missed, 600);
        expect(order()).toEqual([bo.roomId, ada.roomId]);
      }
    } finally {
      stop();
      Object.assign(Thread, { hasServerSideListSupport, hasServerSideSupport });
    }
  });

  it.each(['standard', 'extended'])('counts only bundled replies (%s)', async (slot) => {
    const { mx, ada, bo } = sdkRooms();
    const root = structuredClone(titleLastSummary);
    const bundle = root.unsigned['m.relations']['m.thread'];
    const { 'io.mindroom.latest_reply': reply, ...standard } = bundle;
    const summary = slot === 'extended' ? bundle : standard;
    const raw = {
      ...root,
      room_id: ada.roomId,
      unsigned: { 'm.relations': { 'm.thread': summary } },
    };
    const title = summary.latest_event;
    const earlier = new MatrixEvent({
      ...raw,
      unsigned: { 'm.relations': { 'm.thread': { ...summary, latest_event: reply } } },
    });
    const { hasServerSideSupport } = Thread;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const thread = ada.createThread(raw.event_id, earlier, [], false);
    const stop = keepUnopenedThreadEditsShown(mx);
    try {
      ada.processListedThreadRoots([new MatrixEvent(raw)], false, [raw]);
      expect(thread.replyToEvent?.getId()).toBe(title.event_id);
      await add(bo, event(bo.roomId, raw.origin_server_ts));
      const subscriptions = ada.listenerCount(ThreadEvent.Update);
      const { order, snapshots } = mount(mx, [bo.roomId, ada.roomId]);
      const renders = snapshots.length;

      const scans = vi.spyOn(ada, 'getThreads');
      // Streamed edits can signal an update without changing the thread's activity evidence.
      await act(async () => {
        thread.emit(ThreadEvent.Update, thread);
      });
      expect(scans).not.toHaveBeenCalled();
      expect(snapshots).toHaveLength(renders);
      const redact = (target: typeof title | typeof reply) => {
        const redaction = wireEvent(ada.roomId, target.origin_server_ts + 10, 'm.room.redaction');
        const next = new MatrixEvent({
          ...redaction,
          redacts: target.event_id,
          sender: target.sender,
        });
        return act(() => add(ada, next));
      };
      expect(peekRetainedThreadSummaryReply(thread)?.getId()).toBe(reply.event_id);
      if (slot === 'extended') {
        expect(getRoomActivityTimestamp(ada)).toBe(reply.origin_server_ts);
        expect(order()).toEqual([ada.roomId, bo.roomId]);
        expect(thread.findEventById(title.event_id)).toBeUndefined();
        await redact(title);
        expect(thread.replyToEvent?.isRedacted()).toBe(true);
        expect(order()).toEqual([ada.roomId, bo.roomId]);
        expect(getRoomActivityTimestamp(ada)).toBe(reply.origin_server_ts);
      }

      await redact(reply);
      expect(order()).toEqual([bo.roomId, ada.roomId]);

      act(() => renderer?.unmount());
      renderer = undefined;
      expect(ada.listenerCount(ThreadEvent.Update)).toBe(subscriptions);
    } finally {
      stop();
      Thread.hasServerSideSupport = hasServerSideSupport;
    }
  });

  it.each(['backfill', 'cached tail', 'cached thread'])('reorders on %s', async (source) => {
    const { mx, ada, bo } = sdkRooms();
    await add(bo, event(bo.roomId, 200));
    const live = ada.getLiveTimeline();
    const cached = source === 'cached tail';
    live.addEvent(
      event(ada.roomId, cached ? 100 : 400, 'm.reaction', related(RelationType.Annotation, '$300')),
      { toStartOfTimeline: false, addToState: false }
    );
    const page = [wireEvent(ada.roomId, 300), wireEvent(ada.roomId, 250)];
    live.setPaginationToken('history', Direction.Backward);
    vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({ start: 'history', chunk: page });
    const { order, snapshots } = mount(mx, [ada.roomId, bo.roomId]);
    expect(order()).toEqual([bo.roomId, ada.roomId]);
    const renders = snapshots.length;
    await act(async () => {
      if (source === 'cached thread') {
        const rootEvent = event(ada.roomId, 100);
        const relation = related(RelationType.Thread, '$100');
        const latestReply = event(ada.roomId, 300, 'm.room.message', relation);
        restoreCachedRoomThreads(ada, [{ rootEvent, latestReply }]);
        expect(live.getEvents().map((event) => event.getId())).not.toContain('$300');
      } else if (cached) {
        await ada.addLiveEvents(
          page.toReversed().map((raw) => new MatrixEvent(raw)),
          {
            addToState: false,
            fromCache: true,
          }
        );
      } else {
        await mx.paginateEventTimeline(live, { backwards: true });
      }
    });
    expect(order()).toEqual([ada.roomId, bo.roomId]);
    expect(snapshots).toHaveLength(renders + 1);
  });

  it('moves a conversation to the top when a new message arrives in it', () => {
    const { order, message } = setup();
    expect(order()).toEqual(['!ada', '!bo', '!cy']);

    message('!cy', 4000);

    expect(order()).toEqual(['!cy', '!ada', '!bo']);
  });

  it('keeps the original membership order when activity timestamps tie after a move', () => {
    const { order, message } = setup();
    message('!cy', 4000);
    message('!ada', 4000);
    expect(order()).toEqual(['!ada', '!cy', '!bo']);
  });

  it('does not re-render for messages that leave the order as it is', () => {
    const { snapshots, message } = setup();
    const renders = snapshots.length;

    message('!ada', 5000);
    message('!ada', 5001);

    expect(snapshots).toHaveLength(renders);
  });

  it('ignores a non-live append outside a backward page', () => {
    const { snapshots, message } = setup();
    const renders = snapshots.length;

    message('!cy', 9000, false);

    expect(snapshots).toHaveLength(renders);
  });

  it('keeps a stable array reference across unrelated parent re-renders when membership and order are unchanged', () => {
    const rooms = new Map(
      [fakeRoom('!ada', 3000), fakeRoom('!bo', 2000)].map((room) => [room.roomId, room])
    );
    const { snapshots, render } = mount(
      Object.assign(new EventEmitter(), { getRoom: (roomId: string) => rooms.get(roomId) }),
      ['!ada', '!bo']
    );
    render();

    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]).toBe(snapshots[0]);
  });
});
