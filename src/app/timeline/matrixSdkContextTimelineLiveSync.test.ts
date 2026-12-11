import {
  createClient,
  Direction,
  DuplicateStrategy,
  EventTimelineSet,
  EventType,
  MatrixEvent,
  RoomEvent,
  ThreadFilterType,
  type IEvent,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { SyncApi, type ISyncStateData } from 'matrix-js-sdk/lib/sync';
import { expect, it, vi } from 'vitest';
import { paginateRoomHistory } from '../event-store/sdk/roomHistoryPageSdk';
import { getLinkedTimelines } from '../event-store/timeline/linkedTimelines';

const roomId = '!room:example.org';
const userId = '@alice:example.org';
const event = (id: string, ts: number) =>
  new MatrixEvent({
    event_id: id,
    room_id: roomId,
    sender: userId,
    origin_server_ts: ts,
    type: EventType.RoomMessage,
    content: { msgtype: 'm.text', body: id },
  });
const ids = (timeline: { getEvents(): MatrixEvent[] }) =>
  timeline.getEvents().map((e) => e.getId());
const old1 = () => event('$old1', 1);
const old2 = () => event('$old2', 2);
const msg1 = () => event('$msg1', 4);
const msg2 = () => event('$msg2', 5);
const reply = (id: string, ts: number) =>
  new MatrixEvent({
    ...event(id, ts).event,
    content: {
      msgtype: 'm.text',
      body: id,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$old1' },
    },
  });

const setup = async () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId, timelineSupport: true });
  // Feed saved and live responses to the SDK's sync processor without starting its poll loop.
  const api = new SyncApi(mx, undefined, { logger }) as unknown as {
    processSyncResponse(state: ISyncStateData, data: object): Promise<void>;
  };
  const sync = (events: MatrixEvent[], { limited = false, fromCache = false } = {}) =>
    api.processSyncResponse(
      { oldSyncToken: fromCache ? undefined : 'since', fromCache },
      {
        rooms: {
          join: {
            [roomId]: {
              timeline: { events: events.map((e) => e.event), limited, prev_batch: 'prev' },
            },
          },
        },
      }
    );
  await sync([old1(), old2()], { fromCache: true });
  const room = mx.getRoom(roomId)!;
  const set = room.getUnfilteredTimelineSet();
  const mockContext = (
    target: MatrixEvent,
    before: MatrixEvent[] = [],
    after: MatrixEvent[] = []
  ) =>
    vi.spyOn(mx, 'getEventContext').mockResolvedValue({
      event: target.event as IEvent,
      events_before: before.map((e) => e.event as IEvent),
      events_after: after.map((e) => e.event as IEvent),
      state: [],
      start: 'back',
      end: 'forward',
    });
  const open = (target: MatrixEvent, before?: MatrixEvent[], after?: MatrixEvent[]) => {
    mockContext(target, before, after);
    return mx.getEventTimeline(set, target.getId()!);
  };
  return { mx, room, set, sync, open, mockContext };
};

it.each([true, false])(
  'promotes a push-open context after pagination (forward first: %s)',
  async (forwardFirst) => {
    const { mx, room, set, sync, open } = await setup();
    const live = set.getLiveTimeline();
    const ctx = (await open(msg1()))!;
    expect(ctx).not.toBe(live);
    vi.spyOn(mx, 'createMessagesRequest').mockImplementation(async (_room, from, _limit, dir) => ({
      start: from!,
      end: 'more',
      chunk: (dir === Direction.Forward ? [msg2()] : [old2()]).map((e) => e.event as IEvent),
    }));
    for (const backwards of [!forwardFirst, forwardFirst]) {
      await mx.paginateEventTimeline(ctx, { backwards });
    }
    expect(ids(ctx)).toEqual(['$msg1', '$msg2']);
    const onTimeline = vi.fn<RoomEventHandlerMap[RoomEvent.Timeline]>();
    room.on(RoomEvent.Timeline, onTimeline);
    await sync([msg1(), msg2()]);
    await sync([event('$msg3', 6)]);

    expect(ids(live)).toEqual(['$old1', '$old2', '$msg1', '$msg2', '$msg3']);
    expect(set.getTimelines()).toEqual([live]);
    expect(ids(ctx)).toEqual([]);
    expect(
      onTimeline.mock.calls.map(([e, , , removed, data]) => [e.getId(), removed, data])
    ).toEqual(
      ['$msg1', '$msg2', '$msg3'].map((id) => [id, false, { liveEvent: true, timeline: live }])
    );
  }
);

it.each([
  { provider: 'SDK', keepContext: false },
  { provider: 'SDK', keepContext: true },
  { provider: 'app', keepContext: false },
  { provider: 'app', keepContext: true },
])(
  '$provider discards a forward page from the cursor invalidated by promotion (remainder: $keepContext)',
  async ({ provider, keepContext }) => {
    const { mx, room, set, sync, open } = await setup();
    const ctx = (await open(msg1(), keepContext ? [event('$m0', 3)] : []))!;
    type Page = Awaited<ReturnType<typeof mx.createMessagesRequest>>;
    let resolvePage!: (response: Page) => void;
    const response = new Promise<Page>((resolve) => {
      resolvePage = resolve;
    });
    const request = vi.spyOn(mx, 'createMessagesRequest').mockReturnValue(response);
    const page =
      provider === 'SDK'
        ? mx.paginateEventTimeline(ctx, { backwards: false })
        : paginateRoomHistory(mx, room, ctx, false, 50, false);
    expect(request).toHaveBeenCalledOnce();
    await sync([msg1()]);
    expect(set.getTimelines().includes(ctx)).toBe(keepContext);
    resolvePage({ start: 'forward', end: 'more', chunk: [msg2().event as IEvent] });
    await expect(page).resolves.toBe(false);
    expect(ids(ctx)).toEqual(keepContext ? ['$m0'] : []);
    expect(ctx.getPaginationToken(Direction.Forward)).toBeNull();
    expect(set.getTimelineForEvent('$msg2')).toBeNull();
    const onTimeline = vi.fn<RoomEventHandlerMap[RoomEvent.Timeline]>();
    room.on(RoomEvent.Timeline, onTimeline);
    await sync([msg2(), event('$msg3', 6)]);
    const live = set.getLiveTimeline();
    expect(ids(live)).toEqual(['$old1', '$old2', '$msg1', '$msg2', '$msg3']);
    expect(onTimeline.mock.calls.map(([e, , , , data]) => [e.getId(), data])).toEqual([
      ['$msg2', { liveEvent: true, timeline: live }],
      ['$msg3', { liveEvent: true, timeline: live }],
    ]);
  }
);

it.each(['live', 'unsynced', 'threaded'] as const)(
  'opens a room event through newer live overlap (%s at the head of the page)',
  async (head) => {
    const { mx, set, sync, open } = await setup();
    await sync([event('$live', 6)], { limited: true });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const live = set.getLiveTimeline();
    const after = [event('$unseen', 5), event('$live', 6)];
    if (head === 'unsynced') after.push(event('$newerUnsynced', 7));
    if (head === 'threaded') after.push(reply('$newerReply', 7));

    expect(await open(event('$target', 4), [], after)).toBe(live);
    expect(set.getTimelineForEvent('$target')).toBe(live);
    expect(ids(live)).toEqual(['$target', '$unseen', '$live']);
    expect(live.getPaginationToken(Direction.Forward)).toBeNull();
    expect(live.getPaginationToken(Direction.Backward)).toBe('back');
  }
);

it('keeps a sparse room live timeline intact when context overlaps its interior', async () => {
  const { set, sync, open } = await setup();
  await sync([event('$first', 1), event('$last', 5)], { limited: true });
  const live = set.getLiveTimeline();
  live.setPaginationToken('live_back', Direction.Backward);

  const ctx = (await open(
    event('$target', 3),
    [event('$older', 2)],
    [event('$newer', 4), event('$last', 5)]
  ))!;

  expect(ids(live)).toEqual(['$first', '$last']);
  expect(live.getPaginationToken(Direction.Backward)).toBe('live_back');
  expect(set.isDetachedContextTimeline(ctx)).toBe(true);
  expect(ids(ctx)).toEqual(['$older', '$target', '$newer']);
  expect(set.getTimelineForEvent('$target')).toBe(ctx);
  expect(ctx.getPaginationToken(Direction.Forward)).toBeNull();
  expect(ctx.getPaginationToken(Direction.Backward)).toBe('back');
});

it('extends the oldest segment of a linked live chain at its backward edge', async () => {
  const { room, set, sync, open } = await setup();
  await sync([event('$first', 1)], { limited: true });
  const older = set.getLiveTimeline();
  room.resetLiveTimeline('live_back', 'gap');
  await sync([event('$last', 2)]);
  const live = set.getLiveTimeline();
  older.setNeighbouringTimeline(live, Direction.Forward);
  live.setNeighbouringTimeline(older, Direction.Backward);

  expect(await open(event('$target', 0), [], [event('$first', 1), event('$last', 2)])).toBe(older);
  expect(set.getTimelineForEvent('$target')).toBe(older);
  expect(getLinkedTimelines(live)).toEqual([older, live]);
  expect(ids(older)).toEqual(['$target', '$first']);
  expect(ids(live)).toEqual(['$last']);
  expect(older.getPaginationToken(Direction.Backward)).toBe('back');
  expect(live.getPaginationToken(Direction.Forward)).toBeNull();
});

it.each(['anchored', 'stopped at old live'] as const)(
  'links the retained context prefix to a limited sync starting in context (%s)',
  async (backEdge) => {
    const { mx, set, sync, open } = await setup();
    const previous = set.getLiveTimeline();
    const target = event('$target', 3);
    const first = event('$B', 4);
    const last = event('$C', 5);
    const ctx = (await open(first, [target]))!;
    if (backEdge === 'stopped at old live') {
      set.addEventsToTimeline([old2()], true, false, ctx, 'more');
      expect(ctx.getPaginationToken(Direction.Backward)).toBeNull();
    }

    await sync([first, last], { limited: true });
    const live = set.getLiveTimeline();
    expect(getLinkedTimelines(live)).toEqual([ctx, live]);
    expect(getLinkedTimelines(live).flatMap(ids)).toEqual(['$target', '$B', '$C']);
    expect(set.isDetachedContextTimeline(ctx)).toBe(false);
    expect(ctx.getPaginationToken(Direction.Forward)).toBeNull();
    expect(live.getPaginationToken(Direction.Backward)).toBeNull();
    if (backEdge === 'anchored') {
      expect(ctx.getPaginationToken(Direction.Backward)).toBe('back');
      expect(ctx.getBackwardPaginationTokenForCache()).toBe('back');
    } else {
      expect(ctx.getPaginationToken(Direction.Backward)).toBe('prev');
      expect(ctx.getBackwardPaginationTokenForCache()).toBeUndefined();
      vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({
        start: 'prev',
        end: 'more',
        chunk: [target, old2()].map((e) => e.event as IEvent),
      });
      await mx.paginateEventTimeline(ctx, { backwards: true });
      expect(getLinkedTimelines(live)).toEqual([previous, ctx, live]);
      expect(getLinkedTimelines(live).flatMap(ids)).toEqual([
        '$old1',
        '$old2',
        '$target',
        '$B',
        '$C',
      ]);
    }
  }
);

it('drops the speculative suffix when promoting an event from the middle of context', async () => {
  const { set, sync, open } = await setup();
  const target = event('$target', 3);
  const first = event('$B', 4);
  const speculative = event('$C', 5);
  const ctx = (await open(first, [target], [speculative]))!;
  expect(ids(ctx)).toEqual(['$target', '$B', '$C']);

  await sync([first], { limited: true });
  const live = set.getLiveTimeline();
  expect(ids(ctx)).toEqual(['$target']);
  expect(ids(live)).toEqual(['$B']);
  expect(set.getTimelineForEvent('$C')).toBeNull();

  await sync([speculative]);
  expect(set.getTimelineForEvent('$C')).toBe(live);
  expect(getLinkedTimelines(live).flatMap(ids)).toEqual(['$target', '$B', '$C']);
});

it('stops backward pagination at the live barrier without leaving a retry cursor', async () => {
  const { set, open } = await setup();
  const ctx = (await open(msg1()))!;
  set.addEventsToTimeline([old2(), event('$older0', 0)], true, false, ctx, 'older');
  expect(ids(ctx)).toEqual(['$msg1']);
  expect(ctx.getNeighbouringTimeline(Direction.Backward)).toBeNull();
  expect(ctx.getPaginationToken(Direction.Backward)).toBeNull();
  expect(ctx.getBackwardPaginationTokenForCache()).toBeUndefined();
  expect(set.getTimelineForEvent('$older0')).toBeNull();
});

it('does not cross the live end of a forward page', async () => {
  const { set, open } = await setup();
  const older = (await open(event('$older0', 0)))!;
  const live = set.getLiveTimeline();
  set.addEventsToTimeline([old1(), msg1()], false, false, older, 'past-live');
  expect(older.getNeighbouringTimeline(Direction.Forward)).toBe(live);
  expect(live.getPaginationToken(Direction.Forward)).toBeNull();
  expect(ids(live)).toEqual(['$old1', '$old2']);
});

it.each([
  { provider: 'SDK', remainder: 2 },
  { provider: 'SDK', remainder: 3 },
  { provider: 'SDK', remainder: 4 },
  { provider: 'app', remainder: 3 },
])(
  '$provider keeps the limited batch and pages through a stopped context remainder ($remainder events)',
  async ({ provider, remainder }) => {
    const { mx, room, set, sync, open } = await setup();
    const reset = vi.spyOn(room, 'resetLiveTimeline');
    const previous = set.getLiveTimeline();
    const retained = Array.from({ length: remainder }, (_, i) => event(`$m${i}`, 100 + i));
    const newestFirst = [...retained].reverse();
    const first = event('$msg1', 199);
    const last = event('$msg2', 200);
    const ctx = (await open(last, [first, ...newestFirst]))!;
    const request = vi.spyOn(mx, 'createMessagesRequest');
    const paginate = (edge: typeof ctx) =>
      provider === 'SDK'
        ? mx.paginateEventTimeline(edge, { backwards: true, limit: 2 })
        : paginateRoomHistory(mx, room, edge, true, 2, false);
    request.mockResolvedValueOnce({
      start: 'back',
      end: 'old-live',
      chunk: [old2().event as IEvent],
    });
    await paginate(ctx);
    expect(ctx.getPaginationToken(Direction.Backward)).toBeNull();
    await sync([event('$earlier', 198), first, last], { limited: true });

    const live = set.getLiveTimeline();
    expect(reset).toHaveBeenCalledExactlyOnceWith('prev', 'since');
    expect(live).not.toBe(previous);
    expect(ids(live)).toEqual(['$earlier', '$msg1', '$msg2']);
    expect(ids(ctx)).toEqual(retained.map((event) => event.getId()));
    expect(ctx.getPaginationToken(Direction.Forward)).toBeNull();
    expect(ctx.getBaseIndex()).toBe(remainder);

    const history = [...newestFirst, old2(), old1()];
    let token = 'prev';
    for (let start = 0; start < remainder + 1; start += 2) {
      const nextToken = `older-${start + 2}`;
      request.mockResolvedValueOnce({
        start: token,
        end: nextToken,
        chunk: history.slice(start, start + 2).map((event) => event.event as IEvent),
      });
      await paginate(start === 0 ? live : ctx);
      expect(request).toHaveBeenLastCalledWith(roomId, token, 2, Direction.Backward, undefined);
      token = nextToken;
      if (start + 2 <= remainder) {
        expect(ctx.getPaginationToken(Direction.Backward)).toBe(token);
        expect(ctx.getBackwardPaginationTokenForCache()).toBe(
          start + 2 === remainder ? token : undefined
        );
      }
    }
    expect(previous.getNeighbouringTimeline(Direction.Forward)).toBe(ctx);
    expect(ctx.getNeighbouringTimeline(Direction.Backward)).toBe(previous);
    expect(ctx.getNeighbouringTimeline(Direction.Forward)).toBe(live);
    expect(live.getNeighbouringTimeline(Direction.Backward)).toBe(ctx);
    expect(live.getNeighbouringTimeline(Direction.Forward)).toBeNull();
    expect(set.compareEventOrdering('$m0', '$msg1')).toBe(-1);
    expect([...ids(previous), ...ids(ctx), ...ids(live)]).toEqual([
      '$old1',
      '$old2',
      ...retained.map((event) => event.getId()),
      '$earlier',
      '$msg1',
      '$msg2',
    ]);
  }
);

it.each([true, false])(
  'recognizes limited sync overlap only on the live chain (linked: %s)',
  async (linked) => {
    const { room, set, sync } = await setup();
    const previous = set.getLiveTimeline();
    room.resetLiveTimeline('back', 'forward');
    const live = set.getLiveTimeline();
    if (linked) set.addEventsToTimeline([old2()], true, false, live, null);
    const reset = vi.spyOn(room, 'resetLiveTimeline');
    await sync([event('$earlier', 0), old2(), msg1()], { limited: true });

    expect(set.getTimelineForEvent('$old2')).toBe(previous);
    expect(reset).toHaveBeenCalledTimes(linked ? 0 : 1);
    expect(set.getLiveTimeline() === live).toBe(linked);
    expect(ids(set.getLiveTimeline())).toEqual(linked ? ['$msg1'] : ['$earlier', '$msg1']);
  }
);

it('unlinks both neighbours of a drained context and does not leave dangling indexes', async () => {
  const { set, sync, open } = await setup();
  const before = (await open(event('$before', 3)))!;
  const ctx = (await open(msg1()))!;
  const after = (await open(msg2()))!;
  set.addEventsToTimeline([msg1(), msg2()], false, false, before, null);
  expect(before.getNeighbouringTimeline(Direction.Forward)).toBe(ctx);
  expect(ctx.getNeighbouringTimeline(Direction.Forward)).toBe(after);

  await sync([msg1()]);
  expect(before.getNeighbouringTimeline(Direction.Forward)).toBeNull();
  expect(after.getNeighbouringTimeline(Direction.Backward)).toBeNull();
  expect(ctx.getNeighbouringTimeline(Direction.Forward)).toBeNull();
  expect(ctx.getNeighbouringTimeline(Direction.Backward)).toBeNull();
  expect(set.getTimelines()).not.toContain(ctx);
  expect(set.getTimelineForEvent('$msg1')).toBe(set.getLiveTimeline());
});

it('applies the promoted state event to the live RoomState, not through context removal', async () => {
  const { room, sync, open } = await setup();
  const topic = new MatrixEvent({
    ...msg1().event,
    type: EventType.RoomTopic,
    state_key: '',
    content: { topic: 'Example' },
  });
  const ctx = (await open(topic))!;
  const state = room.currentState;
  expect(state.getStateEvents(EventType.RoomTopic, '')).toBeNull();
  expect(ctx.getBaseIndex()).toBe(1);

  await sync([topic]);
  expect(ctx.getBaseIndex()).toBe(0);
  expect(room.currentState).toBe(state);
  const added = room.getLiveTimeline().getEvents().at(-1);
  expect(added?.getId()).toBe('$msg1');
  expect(state.getStateEvents(EventType.RoomTopic, '')).toBe(added);
});

it.each([false, true])(
  'promotes thread replies without double counting (ordered insertion: %s)',
  async (ordered) => {
    const { mx, room } = await setup();
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const thread = room.createThread(
      '$old1',
      room.findEventById('$old1'),
      [reply('$existing', ordered ? 6 : 3)],
      false
    );
    const set = thread.getUnfilteredTimelineSet();
    const ctx = set.addTimeline();
    set.addEventsToTimeline([reply('$msg1', 4)], true, false, ctx, null);
    set.addEventsToTimeline([reply('$msg2', 5)], false, false, ctx, 'forward');
    expect(thread.length).toBe(1); // The detached forward page does not count as live delivery.
    const onTimeline = vi.fn<RoomEventHandlerMap[RoomEvent.Timeline]>();
    thread.on(RoomEvent.Timeline, onTimeline);

    for (const [id, ts] of [
      ['$msg1', 4],
      ['$msg2', 5],
    ] as const) {
      if (ordered) thread.insertEventIntoTimeline(reply(id, ts), true);
      else thread.addEvent(reply(id, ts), false);
    }
    expect(ids(thread.liveTimeline)).toEqual(
      ordered ? ['$msg1', '$msg2', '$existing'] : ['$existing', '$msg1', '$msg2']
    );
    expect(thread.lastReply()?.getId()).toBe(ordered ? '$existing' : '$msg2');
    expect(thread.length).toBe(3);
    expect(set.getTimelines()).toEqual([thread.liveTimeline]);
    expect(onTimeline.mock.calls.map(([, , , removed, data]) => [removed, data.liveEvent])).toEqual(
      [
        [false, true],
        [false, true],
      ]
    );
  }
);

it.each([false, true])(
  'only promotes a cached thread duplicate on live delivery through the room (ordered: %s)',
  async (ordered) => {
    const { mx, room } = await setup();
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const thread = room.createThread(
      '$old1',
      room.findEventById('$old1'),
      [reply('$existing', ordered ? 6 : 3)],
      false
    );
    const set = thread.getUnfilteredTimelineSet();
    const ctx = set.addTimeline();
    set.addEventsToTimeline([reply('$msg1', 4)], false, false, ctx, 'forward');
    expect(thread.length).toBe(1);
    const onTimeline = vi.fn<RoomEventHandlerMap[RoomEvent.Timeline]>();
    room.on(RoomEvent.Timeline, onTimeline);
    const insert = vi.spyOn(thread, 'insertEventIntoTimeline');
    const previousSupport = Thread.hasServerSideSupport;
    if (ordered) Thread.hasServerSideSupport = FeatureSupport.Stable;
    try {
      await room.addLiveEvents([reply('$msg1', 4)], { addToState: false, fromCache: true });
      expect(set.getTimelineForEvent('$msg1')).toBe(ctx);
      expect(ids(thread.liveTimeline)).toEqual(['$existing']);
      expect(onTimeline).not.toHaveBeenCalled();
      expect(thread.length).toBe(1);

      const liveReply = reply('$msg1', 4);
      await room.addLiveEvents([liveReply], { addToState: false, fromCache: false });
      expect(set.getTimelineForEvent('$msg1')).toBe(thread.liveTimeline);
      expect(set.getTimelines()).not.toContain(ctx);
      expect(ids(thread.liveTimeline)).toEqual(
        ordered ? ['$msg1', '$existing'] : ['$existing', '$msg1']
      );
      expect(thread.length).toBe(2);
      expect(onTimeline.mock.calls.map(([e, , , removed, data]) => [e, removed, data])).toEqual([
        [liveReply, false, { liveEvent: true, timeline: thread.liveTimeline }],
      ]);
      expect(insert).toHaveBeenCalledTimes(ordered ? 2 : 0);
    } finally {
      Thread.hasServerSideSupport = previousSupport;
    }
  }
);

it.each([
  { unsynced: false, nextBatch: 'older' },
  { unsynced: true, nextBatch: 'older' },
  { unsynced: true, nextBatch: undefined },
])(
  'opens a thread reply through newer live overlap ($unsynced, $nextBatch)',
  async ({ unsynced, nextBatch }) => {
    const { mx, room, mockContext } = await setup();
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const thread = room.createThread(
      '$old1',
      room.findEventById('$old1'),
      [reply('$live', 6)],
      false
    );
    const set = thread.getUnfilteredTimelineSet();
    const live = thread.liveTimeline;
    mockContext(reply('$target', 4));
    const newer = [reply('$unseen', 5), reply('$live', 6)];
    if (unsynced) newer.push(reply('$newerUnsynced', 7));
    vi.spyOn(mx, 'fetchRelations').mockImplementation(async (_room, _root, _rel, _type, opts) =>
      opts?.dir === Direction.Backward
        ? { chunk: [reply('$older', 3).event as IEvent], next_batch: nextBatch }
        : { chunk: newer.map((e) => e.event as IEvent), next_batch: 'more-forward' }
    );
    const rootRequest = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(old1().event);
    const previousSupport = Thread.hasServerSideSupport;
    const previousForward = Thread.hasServerSideFwdPaginationSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    Thread.hasServerSideFwdPaginationSupport = FeatureSupport.Stable;
    try {
      expect(await mx.getThreadTimeline(set, '$target')).toBe(live);
      expect(set.getTimelineForEvent('$target')).toBe(live);
      expect(ids(live)).toEqual([
        ...(nextBatch ? [] : ['$old1']),
        '$older',
        '$target',
        '$unseen',
        '$live',
      ]);
      expect(live.getPaginationToken(Direction.Forward)).toBeNull();
      expect(live.getPaginationToken(Direction.Backward)).toBe(nextBatch ?? null);
      if (nextBatch) expect(rootRequest).not.toHaveBeenCalled();
      else expect(rootRequest).toHaveBeenCalledExactlyOnceWith(roomId, '$old1');
    } finally {
      Thread.hasServerSideSupport = previousSupport;
      Thread.hasServerSideFwdPaginationSupport = previousForward;
    }
  }
);

const setupForwardThreadContext = async () => {
  const { mx, room, mockContext } = await setup();
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const thread = room.createThread(
    '$old1',
    room.findEventById('$old1'),
    [reply('$first', 1), reply('$last', 5)],
    false
  );
  const set = thread.getUnfilteredTimelineSet();
  const live = set.getLiveTimeline();
  live.setPaginationToken('live_back', Direction.Backward);
  mockContext(reply('$target', 3));
  const open = async () => {
    const previousSupport = Thread.hasServerSideSupport;
    const previousForward = Thread.hasServerSideFwdPaginationSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    Thread.hasServerSideFwdPaginationSupport = FeatureSupport.Stable;
    try {
      return await mx.getThreadTimeline(set, '$target');
    } finally {
      Thread.hasServerSideSupport = previousSupport;
      Thread.hasServerSideFwdPaginationSupport = previousForward;
    }
  };
  return { mx, set, live, open };
};

it.each([false, true])(
  'keeps a sparse thread live timeline intact (page crosses the live barrier: %s)',
  async (crossesLive) => {
    const { mx, set, live, open } = await setupForwardThreadContext();
    const older = [reply('$older', 2)];
    if (crossesLive) older.push(reply('$first', 1), reply('$skipped', 0));
    vi.spyOn(mx, 'fetchRelations').mockImplementation(async (_room, _root, _rel, _type, opts) =>
      opts?.dir === Direction.Backward
        ? { chunk: older.map((e) => e.event as IEvent), next_batch: 'older_tok' }
        : {
            chunk: [reply('$newer', 4), reply('$last', 5)].map((e) => e.event as IEvent),
            next_batch: 'more-forward',
          }
    );

    const ctx = (await open())!;

    expect(ids(live)).toEqual(['$first', '$last']);
    expect(live.getPaginationToken(Direction.Backward)).toBe('live_back');
    expect(set.isDetachedContextTimeline(ctx)).toBe(true);
    expect(ids(ctx)).toEqual(['$older', '$target', '$newer']);
    expect(set.getTimelineForEvent('$target')).toBe(ctx);
    expect(ctx.getPaginationToken(Direction.Forward)).toBeNull();
    expect(ctx.getPaginationToken(Direction.Backward)).toBe(crossesLive ? null : 'older_tok');
  }
);

it('uses a thread reply indexed while fetching relations without applying the stale page', async () => {
  const { mx, set, live, open } = await setupForwardThreadContext();
  vi.spyOn(mx, 'fetchRelations').mockImplementation(async (_room, _root, _rel, _type, opts) => {
    if (opts?.dir === Direction.Backward) {
      return { chunk: [reply('$older', 2).event as IEvent], next_batch: 'older_tok' };
    }
    set.addLiveEvent(reply('$target', 3), { addToState: false });
    return { chunk: [], next_batch: 'more-forward' };
  });

  expect(await open()).toBe(live);
  expect(set.getTimelines()).toEqual([live]);
  expect(ids(live)).toEqual(['$first', '$last', '$target']);
  expect(live.getPaginationToken(Direction.Backward)).toBe('live_back');
  expect(set.getTimelineForEvent('$older')).toBeNull();
});

it.each(['older', undefined])(
  'keeps the backward barrier on a thread loaded around a reply (next batch: %s)',
  async (nextBatch) => {
    const { mx, room } = await setup();
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const thread = room.createThread(
      '$old1',
      room.findEventById('$old1'),
      [reply('$live', 3)],
      false
    );
    const set = thread.getUnfilteredTimelineSet();
    vi.spyOn(mx, 'getEventContext').mockResolvedValue({
      event: reply('$target', 4).event as IEvent,
      events_before: [],
      events_after: [],
      state: [],
      start: 'back',
      end: 'forward',
    });
    vi.spyOn(mx, 'fetchRelations').mockImplementation(async (_room, _root, _rel, _type, opts) =>
      opts?.dir === Direction.Backward
        ? {
            chunk: [reply('$live', 3).event as IEvent, reply('$skipped', 2).event as IEvent],
            next_batch: nextBatch,
          }
        : { chunk: [], next_batch: 'more-forward' }
    );
    const rootRequest = vi.spyOn(mx, 'fetchRoomEvent');
    const previousSupport = Thread.hasServerSideSupport;
    const previousForward = Thread.hasServerSideFwdPaginationSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    Thread.hasServerSideFwdPaginationSupport = FeatureSupport.Stable;
    try {
      const ctx = (await mx.getThreadTimeline(set, '$target'))!;
      expect(ctx).not.toBe(thread.liveTimeline);
      expect(ids(ctx)).toEqual(['$target']);
      expect(ctx.getNeighbouringTimeline(Direction.Backward)).toBeNull();
      expect(ctx.getPaginationToken(Direction.Backward)).toBeNull();
      expect(ctx.getPaginationToken(Direction.Forward)).toBe('more-forward');
      expect(set.getTimelineForEvent('$skipped')).toBeNull();
      expect(rootRequest).not.toHaveBeenCalled();
    } finally {
      Thread.hasServerSideSupport = previousSupport;
      Thread.hasServerSideFwdPaginationSupport = previousForward;
    }
  }
);

it.each(['former live', 'cached', 'thread list'] as const)(
  'keeps duplicate strategy for %s events',
  async (kind) => {
    const { mx, room, set: roomSet, open } = await setup();
    const set =
      kind === 'thread list'
        ? new EventTimelineSet(room, { timelineSupport: true }, mx, undefined, ThreadFilterType.All)
        : roomSet;
    const original = kind === 'former live' ? old1() : msg1();
    const holder =
      kind === 'former live'
        ? set.getLiveTimeline()
        : kind === 'thread list'
          ? set.addTimeline()
          : (await open(original))!;
    if (kind === 'former live') set.resetLiveTimeline('back', 'forward');
    if (kind === 'thread list') set.addEventsToTimeline([original], true, false, holder, null);
    const id = original.getId()!;
    const firstCopy = set.findEventById(id);
    const replacement = event(id, 8);
    const options = { addToState: false, fromCache: kind === 'cached' };
    set.addLiveEvent(replacement, { ...options, duplicateStrategy: DuplicateStrategy.Ignore });
    expect(set.findEventById(id)).toBe(firstCopy);
    set.addLiveEvent(replacement, { ...options, duplicateStrategy: DuplicateStrategy.Replace });
    expect(set.findEventById(id)).toBe(replacement);
    expect(set.getTimelineForEvent(id)).toBe(holder);
  }
);
