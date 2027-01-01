import {
  Direction,
  DuplicateStrategy,
  EventTimelineSet,
  EventType,
  MatrixEvent,
  RoomEvent,
  ThreadFilterType,
  type EventTimeline,
  type IEvent,
  type RoomEventHandlerMap,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { paginateRoomHistory } from '../event-store/sdk/roomHistoryPageSdk';
import { getLinkedTimelines } from '../event-store/timeline/linkedTimelines';
import {
  event,
  ids,
  mockMessages,
  old1,
  old2,
  reply,
  roomId,
  setup,
} from './test-utils/matrixSdkContextTimelineFixture';

const msg1 = () => event('$msg1', 4);
const msg2 = () => event('$msg2', 5);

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

it('invalidates redaction lookups when live sync silently drops a redacted context suffix', async () => {
  const { room, set, sync, open } = await setup();
  const first = event('$promoted', 5);
  const speculative = new MatrixEvent({
    ...event('$speculative', 6).event,
    content: {},
    unsigned: {
      redacted_because: {
        event_id: '$redaction',
        room_id: roomId,
        sender: room.myUserId,
        origin_server_ts: 7,
        type: EventType.RoomRedaction,
        redacts: '$speculative',
        content: {},
        unsigned: {},
      },
    },
  });
  const ctx = (await open(first, [event('$prefix', 4)], [speculative]))!;
  expect(set.isDetachedContextTimeline(ctx)).toBe(true);
  expect(room.findEventById('$speculative')?.isRedacted()).toBe(true);
  const revision = room.redactionVersion;

  await sync([event('$ordinary', 3)]);
  expect(room.redactionVersion).toBe(revision);
  expect(room.findEventById('$speculative')?.isRedacted()).toBe(true);

  const onRedaction = vi.fn();
  const onTimeline = vi.fn<RoomEventHandlerMap[RoomEvent.Timeline]>();
  room.on(RoomEvent.Redaction, onRedaction);
  room.on(RoomEvent.Timeline, onTimeline);
  await sync([first]);

  expect(ids(ctx)).toEqual(['$prefix']);
  expect(set.getTimelineForEvent('$promoted')).toBe(set.getLiveTimeline());
  expect(room.findEventById('$speculative')).toBeUndefined();
  expect(onRedaction).not.toHaveBeenCalled();
  expect(onTimeline.mock.calls.map(([e, , , removed]) => [e.getId(), removed])).toEqual([
    ['$promoted', false],
  ]);
  expect(room.redactionVersion).toBeGreaterThan(revision);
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
  { provider: 'SDK', multiSegment: false },
  { provider: 'app', multiSegment: false },
  { provider: 'SDK', multiSegment: true },
  { provider: 'app', multiSegment: true },
])(
  '$provider recovers the oldest backward cursor after a forward join (older context: $multiSegment)',
  async ({ provider, multiSegment }) => {
    const cached = event('$cached', 1);
    const { mx, room, set, sync, open } = await setup([cached]);
    const previous = set.getLiveTimeline();
    const target = event('$target', 3);
    const ctx = (await open(target))!;
    const prefix = multiSegment ? [event('$prefix', 2)] : [];
    const backEdge = prefix[0] ? (await open(prefix[0]))! : ctx;
    if (multiSegment) set.addEventsToTimeline(prefix, true, false, ctx, 'back');
    const contextChain = multiSegment ? [backEdge, ctx] : [ctx];
    expect(getLinkedTimelines(ctx)).toEqual(contextChain);

    const limit = 200;
    const { request, queuePage } = mockMessages(mx);
    const paginate = (
      edge: EventTimeline,
      backwards: boolean,
      end: string,
      page: MatrixEvent[]
    ) => {
      const dir = backwards ? Direction.Backward : Direction.Forward;
      queuePage(edge.getPaginationToken(dir)!, end, page);
      return provider === 'app'
        ? paginateRoomHistory(mx, room, edge, backwards, limit, false)
        : mx.paginateEventTimeline(edge, { backwards, limit });
    };
    await paginate(backEdge, true, 'old_live', [cached]);
    expect(backEdge.getPaginationToken(Direction.Backward)).toBeNull();
    expect(backEdge.hasUnanchoredBackwardPaginationToken()).toBe(true);

    const backlog = Array.from({ length: limit }, (_, i) => event(`$gap${i}`, 4 + i));
    const bridge = event('$bridge', 204);
    const first = event('$live1', 205);
    const last = event('$live2', 206);
    await sync([first, last], { limited: true, prevBatch: 'prev_batch_new' });
    const live = set.getLiveTimeline();
    expect(live).not.toBe(previous);
    expect(getLinkedTimelines(live)).toEqual([live]);
    expect(live.getPaginationToken(Direction.Backward)).toBe('prev_batch_new');

    const forward = (end: string, page: MatrixEvent[]) =>
      provider === 'app'
        ? paginate(ctx, false, end, page)
        : set.addEventsToTimeline(page, false, false, ctx, end);
    expect(await forward('more_forward', backlog)).toBe(true);
    expect(await forward('past_live', [bridge, first, last])).toBe(false);
    expect(getLinkedTimelines(ctx)).toEqual([...contextChain, live]);
    expect(ids(ctx)).toEqual(['$target', ...backlog.map((e) => e.getId()), '$bridge']);
    expect(ids(live)).toEqual(['$live1', '$live2']);
    expect(live.getPaginationToken(Direction.Forward)).toBeNull();
    expect(live.getPaginationToken(Direction.Backward)).toBeNull();
    expect(backEdge.getPaginationToken(Direction.Backward)).toBe('prev_batch_new');
    expect(backEdge.hasUnanchoredBackwardPaginationToken()).toBe(true);
    expect(backEdge.getBackwardPaginationTokenForCache()).toBeUndefined();

    const replay = [bridge, ...backlog.toReversed()];
    expect(await paginate(backEdge, true, 'resume', replay.slice(0, limit))).toBe(true);
    expect(request).toHaveBeenLastCalledWith(
      roomId,
      'prev_batch_new',
      limit,
      Direction.Backward,
      undefined
    );
    expect(backEdge.getPaginationToken(Direction.Backward)).toBe('resume');
    expect(backEdge.hasUnanchoredBackwardPaginationToken()).toBe(true);
    const tail = [...replay.slice(limit), target, ...prefix, cached, event('$older', 0)];
    expect(await paginate(backEdge, true, 'more_older', tail)).toBe(true);
    expect(getLinkedTimelines(live)).toEqual([previous, ...contextChain, live]);
    expect(ids(previous)).toEqual(['$older', '$cached']);
    expect(previous.getPaginationToken(Direction.Backward)).toBe('more_older');
  }
);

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
    const { request, queuePage } = mockMessages(mx);
    const paginate = (edge: typeof ctx) =>
      provider === 'SDK'
        ? mx.paginateEventTimeline(edge, { backwards: true, limit: 2 })
        : paginateRoomHistory(mx, room, edge, true, 2, false);
    queuePage('back', 'old-live', [old2()]);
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
      queuePage(token, nextToken, history.slice(start, start + 2));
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
