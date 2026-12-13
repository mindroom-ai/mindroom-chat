import { Direction, RoomEvent, type IEvent, type RoomEventHandlerMap } from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { expect, it, vi } from 'vitest';
import { ids, old1, reply, roomId, setup } from './test-utils/matrixSdkContextTimelineFixture';

it('preserves the thread live timeline when limited sync repeats its latest replies', async () => {
  const { mx, room, sync } = await setup();
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const thread = room.createThread('$old1', room.findEventById('$old1'), [], false);
  const live = thread.liveTimeline;
  const replies = [reply('$reply1', 3), reply('$reply2', 4)];
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({
    chunk: replies.map((event) => event.event as IEvent).reverse(),
    next_batch: 'older',
  });
  await mx.paginateEventTimeline(live, { backwards: true });
  expect(ids(live)).toEqual(['$reply1', '$reply2']);
  expect(room.getTimelineForEvent('$reply2')).toBe(live);
  expect(room.getUnfilteredTimelineSet().getTimelineForEvent('$reply2')).toBeNull();

  vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({ start: 'back', end: 'end', chunk: [] });
  const resetRoom = vi.spyOn(room, 'resetLiveTimeline');
  const deferThreadReset = vi.spyOn(thread, 'deferLiveTimelineReset');
  const resetThread = vi.spyOn(thread.timelineSet, 'resetLiveTimeline');
  await sync(replies, { limited: true });

  expect(resetRoom).not.toHaveBeenCalled();
  expect(deferThreadReset).not.toHaveBeenCalled();
  expect(resetThread).not.toHaveBeenCalled();
  expect(thread.liveTimeline).toBe(live);
  expect(ids(live)).toEqual(['$reply1', '$reply2']);
});

it('resets and promotes a reply on limited sync with only detached thread overlap', async () => {
  const { mx, room, sync } = await setup();
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({ start: 'back', end: 'end', chunk: [] });
  const thread = room.createThread('$old1', room.findEventById('$old1'), [], false);
  const set = thread.getUnfilteredTimelineSet();
  const previousLive = thread.liveTimeline;
  const ctx = set.addTimeline();
  set.addEventsToTimeline([reply('$reply1', 3)], true, false, ctx, 'older');
  expect(set.isDetachedContextTimeline(ctx)).toBe(true);
  expect(room.getTimelineForEvent('$reply1')).toBe(ctx);

  const resetRoom = vi.spyOn(room, 'resetLiveTimeline');
  await sync([reply('$reply1', 3)], { limited: true });

  expect(resetRoom).toHaveBeenCalledOnce();
  expect(thread.liveTimeline).not.toBe(previousLive);
  expect(set.getTimelineForEvent('$reply1')).toBe(thread.liveTimeline);
  expect(ids(thread.liveTimeline)).toEqual(['$reply1']);
  expect(set.getTimelines()).not.toContain(ctx);
});

it('recognizes limited sync overlap with a thread root only on the room live chain', async () => {
  const { mx, room, set, sync } = await setup();
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  room.createThread('$old1', room.findEventById('$old1'), [], false);
  expect(room.getTimelineForEvent('$old1')).toBeNull();
  expect(set.getTimelineForEvent('$old1')).toBe(room.getLiveTimeline());

  const resetRoom = vi.spyOn(room, 'resetLiveTimeline');
  await sync([old1()], { limited: true });

  expect(resetRoom).not.toHaveBeenCalled();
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

it('batches cached arrivals without flagging them as live', async () => {
  const { mx, room } = await setup();
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const thread = room.createThread('$old1', room.findEventById('$old1'), [], false);
  const appendReplay = vi.fn();
  const arrivals: Array<{ id: string | undefined; live: boolean | undefined }> = [];
  thread.on(RoomEvent.Timeline, (event, _room, _toStart, removed, data) => {
    if (removed) return;
    arrivals.push({ id: event.getId(), live: data.liveEvent });
    const batch = thread.timelineReplay;
    if (batch) batch.set(appendReplay, [...(batch.get(appendReplay) ?? []), event]);
  });

  const cached = [reply('$cached1', 3), reply('$cached2', 4)];
  await room.addLiveEvents(cached, { addToState: false, fromCache: true });
  await room.addLiveEvents([reply('$live', 5)], { addToState: false, fromCache: false });

  expect(appendReplay).toHaveBeenCalledExactlyOnceWith(thread.id, cached);
  expect(arrivals).toEqual([
    { id: '$cached1', live: false },
    { id: '$cached2', live: false },
    { id: '$live', live: true },
  ]);
});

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

it('uses the live thread when sync retires the reply context during the root fetch', async () => {
  const { mx, room, mockContext, sync } = await setup();
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const thread = room.createThread('$old1', room.findEventById('$old1'), [], false);
  const set = thread.getUnfilteredTimelineSet();
  mockContext(reply('$target', 3));
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  let resolveRoot!: (event: Partial<IEvent>) => void;
  const rootResponse = new Promise<Partial<IEvent>>((resolve) => {
    resolveRoot = resolve;
  });
  const rootRequest = vi.spyOn(mx, 'fetchRoomEvent').mockReturnValue(rootResponse);
  const previousSupport = Thread.hasServerSideSupport;
  const previousForward = Thread.hasServerSideFwdPaginationSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  Thread.hasServerSideFwdPaginationSupport = FeatureSupport.Stable;
  try {
    const opening = mx.getEventTimeline(set, '$target');
    await vi.waitFor(() => expect(rootRequest).toHaveBeenCalledExactlyOnceWith(roomId, '$old1'));
    const ctx = set.getTimelineForEvent('$target')!;
    expect(set.isDetachedContextTimeline(ctx)).toBe(true);
    await sync([reply('$target', 3)]);
    const live = thread.liveTimeline;
    expect(set.getTimelines()).toEqual([live]);
    expect(ids(live)).toEqual(['$target']);

    resolveRoot(old1().event);
    expect.soft(await opening).toBe(live);
    expect.soft(set.getTimelineForEvent('$old1')).toBeNull();

    await mx.paginateEventTimeline(live, { backwards: true });
    expect(live.getNeighbouringTimeline(Direction.Backward)).toBeNull();
    expect(ids(live)).toEqual(['$old1', '$target']);
  } finally {
    Thread.hasServerSideSupport = previousSupport;
    Thread.hasServerSideFwdPaginationSupport = previousForward;
  }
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
