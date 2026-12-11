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
import { SyncApi, type ISyncStateData } from 'matrix-js-sdk/lib/sync';
import { expect, it, vi } from 'vitest';
import { paginateRoomHistory } from '../event-store/sdk/roomHistoryPageSdk';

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
  const open = (target: MatrixEvent, before: MatrixEvent[] = []) => {
    vi.spyOn(mx, 'getEventContext').mockResolvedValue({
      event: target.event as IEvent,
      events_before: before.map((e) => e.event as IEvent),
      events_after: [],
      state: [],
      start: 'back',
      end: 'forward',
    });
    return mx.getEventTimeline(set, target.getId()!);
  };
  return { mx, room, set, sync, open };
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

it('keeps the whole limited batch despite a detached context hit, and can link back to its remainder', async () => {
  const { room, set, sync, open } = await setup();
  const reset = vi.spyOn(room, 'resetLiveTimeline');
  const previous = set.getLiveTimeline();
  const m0 = event('$m0', 3);
  const ctx = (await open(msg2(), [msg1(), m0]))!;
  const earlier = event('$earlier', 3);
  await sync([earlier, msg1(), msg2()], { limited: true });

  const live = set.getLiveTimeline();
  expect(reset).toHaveBeenCalledExactlyOnceWith('prev', 'since');
  expect(live).not.toBe(previous);
  expect(ids(live)).toEqual(['$earlier', '$msg1', '$msg2']);
  expect(ids(ctx)).toEqual(['$m0']);
  expect(ctx.getPaginationToken(Direction.Forward)).toBeNull();
  expect(ctx.getBaseIndex()).toBe(1);

  set.addEventsToTimeline([m0], true, false, live, null);
  expect(live.getNeighbouringTimeline(Direction.Backward)).toBe(ctx);
  expect(ctx.getNeighbouringTimeline(Direction.Forward)).toBe(live);
  expect(live.getNeighbouringTimeline(Direction.Forward)).toBeNull();
  expect(ctx.getNeighbouringTimeline(Direction.Backward)).toBeNull();
  expect(set.compareEventOrdering('$m0', '$msg1')).toBe(-1);
});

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
    const reply = (id: string, ts: number) =>
      new MatrixEvent({
        ...event(id, ts).event,
        content: {
          msgtype: 'm.text',
          body: id,
          'm.relates_to': { rel_type: 'm.thread', event_id: '$old1' },
        },
      });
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
    expect(thread.length).toBe(2); // The forward page has already counted msg2.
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
