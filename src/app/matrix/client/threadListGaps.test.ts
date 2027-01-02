import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import {
  ClientEvent,
  ConnectionError,
  createClient,
  Direction,
  EventStatus,
  FeatureSupport,
  MatrixError,
  MatrixEvent,
  Room,
  RoomEvent,
  SyncState,
  Thread,
  ThreadEvent,
  ThreadFilterType,
  type IEvent,
  type MatrixClient,
  type SyncStateData,
} from 'matrix-js-sdk';
import { loadRoomThreads, readOlderThreads } from '../../event-store/threads/roomThreadList';
import { logger } from 'matrix-js-sdk/lib/logger';
import { setReplacementRetentionPolicy } from 'matrix-js-sdk/lib/models/relations';
import { SyncApi } from 'matrix-js-sdk/lib/sync';
import { appJotaiStore } from '../../lib/state/jotaiStore';
import { getSameSenderBundledEdit } from '../editEvent';
import { getFinishingEdit, keepSyncedEdits } from './syncedEdits';
import { getCurrentReplyPhase, getEditedEvent, getReleasableEdits } from '../room';
import { markClientClosed, markClientDeactivated } from './closeClient';
import { relistThreadsAfterGaps, threadListGapReadyAtom } from './threadListGaps';

const ROOM = '!room:example.org';
const READER = '@reader:example.org';

const sdkReply = (threadId: string, id: string, ts: number): IEvent => ({
  event_id: id,
  room_id: ROOM,
  sender: READER,
  type: 'm.room.message',
  origin_server_ts: ts,
  unsigned: {},
  content: {
    msgtype: 'm.text',
    body: 'Recovered reply',
    'm.relates_to': { rel_type: 'm.thread', event_id: threadId },
  },
});

/** A listed root whose thread's newest event is at `latestTs`. */
const listedRoot = (
  id: string,
  latestTs: number,
  fields: Record<string, unknown> = {}
): IEvent => ({
  event_id: id,
  sender: '@reader:example.org',
  type: 'm.room.message',
  origin_server_ts: latestTs - 1000,
  content: { body: id },
  unsigned: {
    'm.relations': {
      'm.thread': {
        latest_event: { event_id: `${id}-reply`, origin_server_ts: latestTs },
        count: 1,
        ...fields,
      },
    },
  },
});

const mapped = (raw: Partial<IEvent>) => {
  const relation = (raw.unsigned as { 'm.relations': { 'm.thread': unknown } })['m.relations'][
    'm.thread'
  ];
  return {
    getId: () => raw.event_id,
    getTs: () => raw.origin_server_ts,
    getServerAggregatedRelation: () => relation,
  } as unknown as MatrixEvent;
};

type Page = { chunk: Partial<IEvent>[]; end?: string };

const setup = (pages: (Page | Promise<Page>)[], knownTs: number) => {
  const unfiltered = {};
  const room = Object.assign(new EventEmitter(), {
    roomId: ROOM,
    threadsTimelineSets: [{}, {}],
    getUnfilteredTimelineSet: () => unfiltered,
    getThreads: vi
      .fn<() => object[]>()
      .mockReturnValue([{ replyToEvent: { getTs: () => knownTs } }]),
    getThread: vi.fn<(id: string) => unknown>(),
    findEventById: vi.fn<(id: string) => MatrixEvent | undefined>(),
    processListedThreadRoots:
      vi.fn<(events: MatrixEvent[], toStart: boolean, wire: Partial<IEvent>[]) => void>(),
  });
  const requests: (string | null)[] = [];
  const mx = Object.assign(new EventEmitter(), {
    getRooms: () => [room],
    getRoom: () => room,
    getEventMapper: () => mapped,
    paginateEventTimeline: vi.fn<() => Promise<boolean>>(),
    createThreadListMessagesRequest: vi.fn(async (_roomId: string, from: string | null) => {
      requests.push(from);
      return pages[requests.length - 1] ?? { chunk: [] };
    }),
  });
  const stop = relistThreadsAfterGaps(mx as unknown as MatrixClient);
  const gap = (timelineSet: unknown = unfiltered) =>
    room.emit(RoomEvent.TimelineReset, room, timelineSet, false);
  const listedIds = () =>
    room.processListedThreadRoots.mock.calls.flatMap(([events]) => events.map((e) => e.getId()));
  const ready = threadListGapReadyAtom(room as unknown as Room);
  const sync = (data?: SyncStateData) => mx.emit(ClientEvent.Sync, SyncState.Syncing, null, data);
  return {
    room,
    mx: mx as unknown as MatrixClient,
    requests,
    gap,
    listedIds,
    ready,
    sync,
    stop,
    paginate: mx.paginateEventTimeline,
  };
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const wireBundle = (root?: Partial<IEvent>) => root?.unsigned?.['m.relations']?.['m.thread'];

const fixtureThread = (
  held = new MatrixEvent({ event_id: '$loaded-prior', origin_server_ts: 500 })
) => {
  const target = { getEvents: () => [held], getPaginationToken: () => 'older' };
  return {
    initialEventsFetched: true,
    pendingTimelineReset: false,
    length: 1,
    replyToEvent: held,
    findEventById: (id: string) => (id === held.getId() ? held : undefined),
    getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => target }),
    serverThreadSummary: wireBundle(
      listedRoot('$loaded', held.getTs(), { latest_event: held.event })
    ),
    resetLiveTimeline: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    emit: vi.fn(),
  };
};

describe('relistThreadsAfterGaps', () => {
  it('loads a skipped root with its surviving reply without extending the gap read', async () => {
    const { hasServerSideListSupport, hasServerSideSupport } = Thread;
    Thread.hasServerSideListSupport = Thread.hasServerSideSupport = FeatureSupport.Stable;
    const mx = createClient({ baseUrl: 'https://example.org', userId: READER });
    const room = new Room(ROOM, mx, READER, { timelineSupport: true });
    mx.store.storeRoom(room);
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const head = listedRoot('$recent', 6000, {
      latest_event: sdkReply('$recent', '$recent-reply', 6000),
    });
    const skipped = listedRoot('$skipped', 5000, {
      latest_event: sdkReply('$skipped', '$removed', 5000),
      count: 2,
    });
    const surviving = listedRoot('$skipped', 5000, {
      latest_event: sdkReply('$skipped', '$surviving', 4500),
    });
    const list = vi
      .spyOn(mx, 'createThreadListMessagesRequest')
      .mockImplementation(async (_id, from, _limit, _dir, filter) => {
        if (filter === ThreadFilterType.My) return { chunk: [] };
        return from ? { chunk: [skipped] } : { chunk: [head], end: 'older' };
      });
    const signal = new AbortController().signal;
    const stop = relistThreadsAfterGaps(mx);
    try {
      await loadRoomThreads(room, undefined, signal, { resume: true, cutoff: Infinity });
      await readOlderThreads(room, { hasRow: () => true, signal, isSaved: () => true });
      expect(room.getThread('$skipped')).toBeNull();
      list.mockClear().mockResolvedValue({ chunk: [surviving], end: 'not-needed' });
      room.emit(RoomEvent.TimelineReset, room, room.getUnfilteredTimelineSet(), false);
      await settle();
      expect(list.mock.calls.map(([, from]) => from)).toEqual([null]);
      expect(room.getThread('$skipped')?.serverThreadSummary).toMatchObject({
        count: 1,
        latest_event: { event_id: '$surviving' },
      });
    } finally {
      stop();
      Object.assign(Thread, { hasServerSideListSupport, hasServerSideSupport });
    }
  });

  it('reads the list after a gap down to the activity the room knew before it', async () => {
    const { requests, gap, listedIds } = setup(
      [
        { chunk: [listedRoot('$a', 900), listedRoot('$b', 800)], end: 'p2' },
        { chunk: [listedRoot('$c', 700), listedRoot('$old', 500)], end: 'p3' },
        { chunk: [listedRoot('$older', 400)] },
      ],
      600
    );
    gap();
    await settle();
    expect(requests).toEqual([null, 'p2']);
    expect(listedIds()).toEqual(['$a', '$b', '$c']);
  });

  it.each([
    { older: 500, newer: 800, stale: '$newer', requests: [null] },
    { older: 500, newer: 800, stale: '$older', requests: [null, 'p2'] },
    { older: 500, newer: 600, stale: '$older', requests: [null, 'p2'] },
    { older: 500, newer: 600, stale: undefined, requests: [null, 'p2'] },
  ])(
    'checks the stale boundary in an oldest-first SDK page ($stale, $older/$newer)',
    async ({ older, newer, stale, requests }) => {
      const f = setup(
        [
          { chunk: [listedRoot('$older', older), listedRoot('$newer', newer)], end: 'p2' },
          { chunk: [listedRoot('$oldest', 400)] },
        ],
        600
      );
      f.room.getThread.mockImplementation((id) =>
        id === stale || (id === '$newer' && newer === 600)
          ? {
              serverThreadSummary: wireBundle(
                listedRoot(id, id === '$older' ? older : newer, { count: id === stale ? 2 : 1 })
              ),
              emit: vi.fn(),
            }
          : undefined
      );
      try {
        f.gap();
        await settle();
        expect(f.requests).toEqual(requests);
      } finally {
        f.stop();
      }
    }
  );

  it('follows a cursor through an empty page rather than treating it as an old page', async () => {
    const f = setup([{ chunk: [], end: 'p2' }, { chunk: [listedRoot('$missed', 700)] }], 600);
    try {
      f.gap();
      await settle();
      expect(f.requests).toEqual([null, 'p2']);
      expect(f.listedIds()).toEqual(['$missed']);
    } finally {
      f.stop();
    }
  });

  it('ignores thread timeline resets', async () => {
    const { requests, gap } = setup([{ chunk: [listedRoot('$a', 900)] }], 600);
    gap({});
    await settle();
    expect(requests).toEqual([]);
  });

  it('relists on a limited thread overlap without resetting or paging, until stopped', async () => {
    const thread = fixtureThread();
    const { room, requests, listedIds, paginate, ready, stop } = setup(
      [{ chunk: [listedRoot('$loaded', 700)] }],
      500
    );
    room.getThreads.mockReturnValue([thread]);
    room.getThread.mockReturnValue(thread);
    try {
      room.emit(RoomEvent.LimitedSyncThreadOverlap);
      await settle();
      expect(listedIds()).toEqual(['$loaded']);
      expect(paginate).not.toHaveBeenCalled();
      expect(thread.resetLiveTimeline).not.toHaveBeenCalled();
      expect(appJotaiStore.get(ready)).toBe(true);
    } finally {
      stop();
    }
    room.emit(RoomEvent.LimitedSyncThreadOverlap);
    expect(requests).toEqual([null]);
  });

  it.each([
    { support: FeatureSupport.Stable, loaded: true, requests: [null] },
    { support: FeatureSupport.Stable, loaded: false, requests: [] },
    { support: FeatureSupport.None, loaded: true, requests: [] },
  ])(
    'relists without list timelines only for a loaded thread and list support ($support, $loaded)',
    async ({ support, loaded, requests }) => {
      const previous = Thread.hasServerSideListSupport;
      Thread.hasServerSideListSupport = support;
      const f = setup([{ chunk: [] }], 600);
      try {
        f.room.threadsTimelineSets = [];
        f.room.getThreads.mockReturnValue([{ ...fixtureThread(), initialEventsFetched: loaded }]);
        f.gap();
        await settle();
        expect(f.requests).toEqual(requests);
      } finally {
        f.stop();
        Thread.hasServerSideListSupport = previous;
      }
    }
  );

  it.each([
    { name: 'stops on a clean older SDK page without ties', boundary: 'old' },
    { name: 'follows an unchanged page of tied SDK threads', boundary: 'equal' },
    { name: 'follows an unchanged SDK tie on a mixed page', boundary: 'mixed' },
    { name: 'retries past a newly registered SDK tie after a 429', boundary: 'missing' },
    { name: 'retries past a changed SDK tie on a mixed page after a 429', boundary: 'changed' },
  ])('$name', async ({ boundary }) => {
    const retry = boundary === 'missing' || boundary === 'changed';
    const { hasServerSideListSupport, hasServerSideSupport } = Thread;
    Thread.hasServerSideListSupport = Thread.hasServerSideSupport = FeatureSupport.Stable;
    const mx = createClient({ baseUrl: 'https://example.org', userId: READER });
    const room = new Room(ROOM, mx, READER, { timelineSupport: true });
    mx.store.storeRoom(room);
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ chunk: [] });
    const root = (id: string, ts = 700, replyId = `${id}-reply`) => ({
      ...listedRoot(id, ts, { latest_event: sdkReply(id, replyId, ts) }),
      room_id: ROOM,
    });
    const older = root('$a', 650);
    const chunk = [older, root('$b')];
    const request = vi
      .spyOn(mx, 'createThreadListMessagesRequest')
      .mockImplementation(async () => ({
        start: 'recent',
        end: 'older',
        chunk: structuredClone(chunk),
      }));
    const ids = () =>
      room
        .getThreads()
        .map((thread) => thread.id)
        .sort();
    const stop = relistThreadsAfterGaps(mx);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await room.createThreadsTimelineSets();
      await room.fetchRoomThreads();
      expect(ids()).toEqual(['$a', '$b']);
      expect(room.getThreads().every((thread) => !thread.initialEventsFetched)).toBe(true);
      expect(room.getThread('$b')?.findEventById('$b-reply')).toBeUndefined();
      expect(room.getThread('$b')?.replyToEvent?.getTs()).toBe(700);
      await room.addLiveEvents(
        [new MatrixEvent({ ...chunk[0], event_id: '$live', origin_server_ts: 800, unsigned: {} })],
        { addToState: false }
      );
      request.mockClear();
      const head =
        boundary === 'missing'
          ? root('$missed')
          : root('$b', 700, boundary === 'changed' ? '$changed-reply' : '$b-reply');
      const heads = boundary === 'old' ? [] : [head];
      if (boundary === 'old' || boundary === 'mixed' || boundary === 'changed')
        heads.unshift(older);
      const first = { start: 'recent', end: 'older', chunk: heads };
      const last = {
        start: 'older',
        chunk: [root('$old', 650), root('$missed-next')],
      };
      const retried = deferred<typeof last>();
      request.mockResolvedValueOnce(structuredClone(first));
      if (retry) {
        request
          .mockRejectedValueOnce(
            new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 1000 }, 429)
          )
          .mockResolvedValueOnce(structuredClone(first))
          .mockReturnValueOnce(retried.promise);
      } else if (boundary !== 'old') {
        request.mockResolvedValueOnce(last);
      }
      const process = vi.spyOn(room, 'processListedThreadRoots');
      const ready = threadListGapReadyAtom(room);
      const cursors = () => request.mock.calls.map(([, from]) => from);
      vi.useFakeTimers();
      room.resetLiveTimeline(null, null);
      await vi.advanceTimersByTimeAsync(0);
      if (retry) {
        expect(ids()).toEqual(boundary === 'missing' ? ['$a', '$b', '$missed'] : ['$a', '$b']);
        expect(warn).toHaveBeenCalledOnce();
        mx.emit(ClientEvent.Sync, SyncState.Syncing, null);
        room.resetLiveTimeline(null, null);
        await vi.advanceTimersByTimeAsync(999);
        expect(cursors()).toEqual([null, 'older']);
        expect(appJotaiStore.get(ready)).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        expect(cursors()).toEqual([null, 'older', null, 'older']);
        expect(appJotaiStore.get(ready)).toBe(false);
        retried.resolve(last);
        await vi.advanceTimersByTimeAsync(0);
      } else {
        expect(cursors()).toEqual(boundary === 'old' ? [null] : [null, 'older']);
      }
      expect(ids()).toEqual([
        '$a',
        '$b',
        ...(boundary === 'missing' ? ['$missed'] : []),
        ...(boundary === 'old' ? [] : ['$missed-next']),
      ]);
      expect(process.mock.calls.map(([events]) => events.map((event) => event.getId()))).toEqual(
        boundary === 'old' ? [] : [...(retry ? [[head.event_id]] : []), ['$missed-next']]
      );
      expect(appJotaiStore.get(ready)).toBe(true);
    } finally {
      stop();
      vi.useRealTimers();
      warn.mockRestore();
      Object.assign(Thread, { hasServerSideListSupport, hasServerSideSupport });
    }
  });

  it('publishes a changed loaded summary before a /relations request can finish', async () => {
    const page = deferred<boolean>();
    const root = listedRoot('$loaded', 700, {
      latest_event: { event_id: '$missed-reply', origin_server_ts: 700 },
      'io.mindroom.title': { event_id: '$title', origin_server_ts: 800 },
    });
    const { room, gap, paginate, ready, stop } = setup([{ chunk: [root] }], 600);
    const thread = fixtureThread();
    thread.pendingTimelineReset = true;
    room.getThread.mockReturnValue(thread);
    room.processListedThreadRoots.mockImplementation((_roots, _backwards, [raw]) => {
      thread.serverThreadSummary = wireBundle(raw);
    });
    paginate.mockReturnValue(page.promise);
    gap();
    await settle();
    expect(thread.emit).toHaveBeenCalledExactlyOnceWith(ThreadEvent.Update, thread);
    expect(paginate).toHaveBeenCalledOnce();
    expect(appJotaiStore.get(ready)).toBe(false);
    stop();
    page.resolve(false);
  });

  const loadedReplyAcrossRelists = async () => {
    const previous = Thread.hasServerSideListSupport;
    Thread.hasServerSideListSupport = FeatureSupport.Stable;
    const mx = createClient({
      baseUrl: 'https://example.org',
      userId: READER,
      timelineSupport: true,
    });
    const room = new Room(ROOM, mx, READER, { timelineSupport: true });
    mx.store.storeRoom(room);
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const pending = sdkReply('$loaded', '$pending', 500);
    pending.content['io.mindroom.stream_status'] = 'pending';
    const held = new MatrixEvent(pending);
    const root = new MatrixEvent({ ...listedRoot('$loaded', 500), room_id: ROOM, unsigned: {} });
    const thread = room.createThread('$loaded', root, [], false);
    thread.initialEventsFetched = true;
    thread.replayEvents = null;
    await room.addLiveEvents([held], { addToState: false });
    const pages = vi.spyOn(mx, 'createThreadListMessagesRequest');
    const stopRelist = relistThreadsAfterGaps(mx);
    const stopEdits = keepSyncedEdits(mx);
    const edit = (event_id: string, origin_server_ts: number, status?: string): IEvent => ({
      ...sdkReply('$loaded', event_id, origin_server_ts),
      content: {
        'm.new_content': {
          msgtype: 'm.text',
          body: event_id,
          ...(status && { 'io.mindroom.stream_status': status }),
        },
        'm.relates_to': {
          rel_type: 'm.replace',
          event_id: '$pending',
          'm.in_reply_to': { event_id: '$other' },
        },
      },
    });
    const bundle = (edit?: IEvent) => {
      const reply = edit
        ? { ...pending, unsigned: { 'm.relations': { 'm.replace': edit } } }
        : sdkReply('$loaded', '$new-reply', 1000);
      return listedRoot('$loaded', reply.origin_server_ts, {
        latest_event: reply,
        'io.mindroom.latest_reply': reply,
      });
    };
    const relist = async (edit?: IEvent, end?: string) => {
      pages.mockResolvedValue({ start: 'recent', chunk: [bundle(edit)], end });
      room.emit(RoomEvent.LimitedSyncThreadOverlap);
      await settle();
      expect(pages).toHaveBeenCalled();
    };
    const redact = (eventId: string, ts: number) =>
      room.addLiveEvents(
        [
          new MatrixEvent({
            room_id: ROOM,
            sender: READER,
            event_id: `$withdraw-${eventId.slice(1)}`,
            origin_server_ts: ts,
            type: 'm.room.redaction',
            redacts: eventId,
            content: { redacts: eventId },
          }),
        ],
        { addToState: false }
      );
    const stop = () => {
      stopRelist();
      stopEdits();
      Thread.hasServerSideListSupport = previous;
    };
    return { mx, room, thread, held, edit, bundle, relist, redact, pages, stop };
  };

  it.each(['higher incoming ID', 'lower incoming ID', 'invalid held edit'] as const)(
    'recovers from an already known summary below the watermark (%s)',
    async (ordering) => {
      const { mx, room, thread, held, edit, bundle, relist, pages, stop } =
        await loadedReplyAcrossRelists();
      const paginate = vi.spyOn(mx, 'paginateEventTimeline');
      const incoming = edit(
        ordering === 'higher incoming ID' ? '$z-edit' : '$a-edit',
        700,
        'completed'
      );
      const applied = edit(
        incoming.event_id === '$a-edit' ? '$z-edit' : '$a-edit',
        700,
        'streaming'
      );
      if (ordering === 'invalid held edit') delete applied.content['m.new_content'];
      held.makeReplaced(new MatrixEvent(applied));
      thread.serverThreadSummary = wireBundle(bundle(incoming));
      room.createThread('$newer', new MatrixEvent(sdkReply('$newer', '$newer', 1500)), [], false);
      try {
        await relist(incoming, 'older');
        const wins = ordering !== 'lower incoming ID';
        expect(held.replacingEvent()?.getId()).toBe(wins ? incoming.event_id : applied.event_id);
        expect(getCurrentReplyPhase(held)).toBe(wins ? 'ended' : 'live');
        expect(pages).toHaveBeenCalledTimes(1);
        expect(paginate).not.toHaveBeenCalled();
      } finally {
        stop();
      }
    }
  );

  it('recovers a correction and a resumed stream from later relists without sync edits', async () => {
    const { held, thread, edit, relist, stop } = await loadedReplyAcrossRelists();
    const shown = () => getEditedEvent('$pending', held, thread.timelineSet)?.getId();
    try {
      await relist(edit('$finish', 700, 'completed'));
      expect(shown()).toBe('$finish');
      expect(getCurrentReplyPhase(held)).toBe('ended');
      await relist(edit('$z-correction', 700));
      expect(shown()).toBe('$z-correction');
      expect(getFinishingEdit(held)?.getId()).toBe('$finish');
      await relist(edit('$resume', 800, 'streaming'));
      expect(shown()).toBe('$resume');
      expect(getCurrentReplyPhase(held)).toBe('live');
      expect(thread.events.map((event) => event.getId())).not.toContain('$resume');
    } finally {
      stop();
    }
  });

  it('restores the earlier finish when a later relisted finish is withdrawn', async () => {
    const { room, held, thread, edit, relist, redact, stop } = await loadedReplyAcrossRelists();
    const shown = () => getEditedEvent('$pending', held, thread.timelineSet);
    setReplacementRetentionPolicy(getReleasableEdits);
    try {
      await relist(edit('$first-finish', 700, 'completed'));
      await relist(edit('$resume', 800, 'streaming'));
      expect(getCurrentReplyPhase(held)).toBe('live');
      await relist(edit('$second-finish', 900, 'completed'));
      expect(shown()?.getId()).toBe('$second-finish');
      await redact('$second-finish', 1000);
      expect(room.redactedBundledEdits.has('$second-finish')).toBe(true);
      expect(shown()?.getContent()['m.new_content'].body).toBe('$first-finish');
      expect(getFinishingEdit(held)?.getTs()).toBe(700);
      expect(getFinishingEdit(held)?.getSender()).toBe(held.getSender());
      expect(getCurrentReplyPhase(held)).toBe('ended');
    } finally {
      setReplacementRetentionPolicy(undefined);
      stop();
    }
  });

  it('does not remember a finish redacted while relation aggregation is pending', async () => {
    const { room, held, thread, edit, relist, redact, stop } = await loadedReplyAcrossRelists();
    const aggregate = room.relations.aggregateChildEvent.bind(room.relations);
    const spy = vi
      .spyOn(room.relations, 'aggregateChildEvent')
      .mockImplementationOnce(async (...args) => {
        await aggregate(...args);
        await redact('$finish', 750);
      });
    try {
      await relist(edit('$finish', 700, 'completed'));
      expect(spy).toHaveBeenCalled();
      expect(room.redactedBundledEdits.has('$finish')).toBe(true);
      expect(getEditedEvent('$pending', held, thread.timelineSet)).toBeUndefined();
      expect(getCurrentReplyPhase(held)).toBe('live');
    } finally {
      spy.mockRestore();
      stop();
    }
  });

  it.each([
    { redaction: 'authorized', requests: 2, finish: undefined },
    { redaction: 'authorized, target only in the content', requests: 2, finish: undefined },
    { redaction: 'authorized, in a slow sync batch', requests: 2, finish: undefined },
    { redaction: 'authorized, first reread rate limited', requests: 3, finish: undefined },
    { redaction: 'authorized, stopped during the reread', requests: 2, finish: undefined },
    { redaction: 'unauthorized', requests: 2, finish: '$finish' },
    { redaction: 'unrelated', requests: 1, finish: '$finish' },
  ])(
    'reads a page again when a redaction names it in flight ($redaction)',
    async ({ redaction, requests, finish }) => {
      const { mx, room, thread, held, edit, bundle, pages, stop } =
        await loadedReplyAcrossRelists();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const listed = bundle(edit('$finish', 700, 'completed'));
      const withdrawn = structuredClone(listed);
      delete wireBundle(withdrawn)?.latest_event?.unsigned['m.relations'];
      const [stale, reread] = [deferred<unknown>(), deferred<unknown>()];
      const answer = (root: IEvent) => ({ start: 'recent', chunk: [root] });
      pages
        .mockReturnValueOnce(stale.promise as ReturnType<typeof mx.createThreadListMessagesRequest>)
        .mockReturnValueOnce(
          reread.promise as ReturnType<typeof mx.createThreadListMessagesRequest>
        )
        .mockResolvedValue(answer(withdrawn));
      const target = redaction === 'unrelated' ? '$elsewhere' : '$finish';
      const events: IEvent[] = [
        {
          event_id: '$withdrawal',
          sender: redaction === 'unauthorized' ? '@other:elsewhere.org' : READER,
          type: 'm.room.redaction',
          origin_server_ts: 800,
          unsigned: {},
          content: { redacts: target },
          ...(!redaction.includes('content') && { redacts: target }),
        },
      ];
      const parent = deferred<IEvent>();
      if (redaction.includes('slow')) {
        vi.spyOn(mx, 'fetchRoomEvent').mockReturnValue(parent.promise);
        const orphan = edit('$orphan', 810);
        orphan.content['m.relates_to'] = { rel_type: 'm.replace', event_id: '$unknown' };
        events.push(orphan);
      }
      const shown = () => ({
        applied: held.replacingEvent()?.getId(),
        remembered: getFinishingEdit(held)?.getId(),
        phase: getCurrentReplyPhase(held),
        preview: getSameSenderBundledEdit(thread.serverThreadSummary?.latest_event ?? {})?.event_id,
      });
      const none = { applied: undefined, remembered: undefined, phase: 'live', preview: undefined };
      try {
        room.emit(RoomEvent.LimitedSyncThreadOverlap);
        const api = new SyncApi(mx, {}, { logger, canResetEntireTimeline: () => false });
        const synced = api['processSyncResponse'](
          { nextSyncToken: 'next', catchingUp: false },
          {
            next_batch: 'next',
            account_data: { events: [] },
            rooms: {
              invite: {},
              leave: {},
              knock: {},
              join: {
                [ROOM]: {
                  summary: {},
                  state: { events: [] },
                  ephemeral: { events: [] },
                  account_data: { events: [] },
                  unread_notifications: {},
                  timeline: { events, prev_batch: 'before', limited: false },
                },
              },
            },
          }
        );
        await settle();
        expect(room.redactedBundledEdits.has('$finish')).toBe(false);
        stale.resolve(answer(listed));
        await settle();
        if (requests > 1) expect(shown()).toEqual(none);
        parent.resolve(sdkReply('$other', '$unknown', 600));
        await synced;
        await settle();
        if (requests > 1) {
          expect(shown()).toEqual(none);
          expect(pages.mock.calls.map(([, from]) => from)).toEqual([null, null]);
        }
        if (redaction.includes('stopped')) stop();
        if (redaction.includes('limited'))
          reread.reject(new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 1 }, 429));
        else reread.resolve(answer(finish || redaction.includes('stopped') ? listed : withdrawn));
        await vi.waitFor(() => expect(pages).toHaveBeenCalledTimes(requests));
        await settle();
        const expected = finish
          ? { applied: finish, remembered: finish, phase: 'ended', preview: finish }
          : none;
        expect(shown()).toEqual(expected);
        // Nothing noted for one request may affect the next.
        if (redaction.includes('stopped')) return;
        pages.mockResolvedValue(answer(finish ? listed : withdrawn));
        room.emit(RoomEvent.LimitedSyncThreadOverlap);
        await settle();
        expect(shown()).toEqual(expected);
        expect(pages).toHaveBeenCalledTimes(requests + 1);
      } finally {
        warn.mockRestore();
        stop();
      }
    }
  );

  it.each(['retained', 'displaced', 'known', 'superseded'] as const)(
    'withdraws a relisted edit with the bundle %s',
    async (summary) => {
      const { room, held, thread, edit, relist, redact, stop } = await loadedReplyAcrossRelists();
      const shown = () => getEditedEvent('$pending', held, thread.timelineSet);
      const finish = edit('$finish', 700, 'completed');
      finish.content['m.new_content']['io.mindroom.synthetic_note'] = 'withdrawn metadata';
      try {
        await relist(finish);
        expect(shown()?.getContent()['m.new_content']).toMatchObject({ body: '$finish' });
        if (summary === 'known') room.addKnownEvent(new MatrixEvent(structuredClone(finish)));
        if (summary === 'displaced') await relist();
        let beforeRedaction: MatrixEvent | undefined;
        if (summary === 'superseded') {
          await relist(edit('$correction', 800));
          beforeRedaction = shown();
          expect(beforeRedaction?.getContent()['m.new_content']).toMatchObject({
            body: '$correction',
            'io.mindroom.synthetic_note': 'withdrawn metadata',
          });
        }
        await redact('$finish', 1100);
        expect(room.redactedBundledEdits.has('$finish')).toBe(true);
        expect(shown()?.getId()).toBe(summary === 'superseded' ? '$correction' : undefined);
        expect(
          shown()?.getContent()['m.new_content']?.['io.mindroom.synthetic_note']
        ).toBeUndefined();
        expect(
          beforeRedaction?.getContent()['m.new_content']?.['io.mindroom.synthetic_note']
        ).toBeUndefined();
        expect(getFinishingEdit(held)).toBeUndefined();
        expect(getCurrentReplyPhase(held)).toBe('ended');
        // A withdrawn raw copy cannot return after loss of the owning row or a stale listing.
        room.forgetKnownEvent('$finish');
        expect(
          thread.serverThreadSummary?.latest_event?.unsigned?.['m.relations']?.['m.replace']
            ?.event_id
        ).not.toBe('$finish');
        await relist(finish);
        expect(shown()?.getId()).toBe(summary === 'superseded' ? '$correction' : undefined);
      } finally {
        stop();
      }
    }
  );

  it.each([
    'valid',
    'wrong target',
    'wrong sender',
    'wrong room',
    'wrong type',
    'state edit',
    'redacted',
    'missing content',
    'not streamed',
    'closed',
    'deleted',
    'superseded',
  ] as const)(
    'recovers only a usable replacement for the held streamed reply (%s)',
    async (variant) => {
      const replyId = '$pending';
      const raw = sdkReply('$loaded', replyId, 500);
      if (variant !== 'not streamed') raw.content['io.mindroom.stream_status'] = 'pending';
      const held = new MatrixEvent(raw);
      const replacement = (id: string, status?: string): IEvent => ({
        ...raw,
        event_id: id,
        origin_server_ts: 700,
        content: {
          'm.new_content': {
            msgtype: 'm.text',
            body: id,
            ...(status && { 'io.mindroom.stream_status': status }),
          },
          // A reply fallback is not the target of a replacement.
          'm.relates_to': {
            rel_type: 'm.replace',
            event_id: replyId,
            'm.in_reply_to': { event_id: '$other' },
          },
        },
      });
      const finish = replacement('$finish', 'completed');
      if (variant === 'wrong target')
        finish.content['m.relates_to'] = {
          rel_type: 'm.replace',
          event_id: '$other',
          'm.in_reply_to': { event_id: replyId },
        };
      if (variant === 'wrong sender') finish.sender = '@other:example.org';
      if (variant === 'wrong room') finish.room_id = '!other:example.org';
      if (variant === 'wrong type') finish.type = 'm.reaction';
      if (variant === 'state edit') finish.state_key = '';
      if (variant === 'missing content') {
        delete finish.content['m.new_content'];
        finish.content['io.mindroom.stream_status'] = 'completed';
      }
      const withFinish = { ...raw, unsigned: { 'm.relations': { 'm.replace': finish } } };
      const root = listedRoot('$loaded', 500, {
        latest_event:
          variant === 'valid'
            ? {
                ...withFinish,
                unsigned: { 'm.relations': { 'm.replace': { ...finish, type: 'm.reaction' } } },
              }
            : withFinish,
        'io.mindroom.latest_reply': withFinish,
      });
      const { room, mx, paginate, stop } = setup([{ chunk: [root] }], 600);
      const redacted = new Set(variant === 'redacted' ? [finish.event_id] : []);
      Object.assign(room, { redactedBundledEdits: redacted });
      const aggregateChildEvent = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
      Object.assign(room, {
        relations: { aggregateChildEvent, getChildEventsForEvent: () => undefined },
      });
      const thread = fixtureThread(held);
      Object.assign(thread, { id: '$loaded', flushPendingTimelineReset: vi.fn() });
      room.getThread.mockReturnValue(thread);
      room.processListedThreadRoots.mockImplementation(() => {
        thread.serverThreadSummary = wireBundle(root);
      });
      try {
        room.emit(RoomEvent.LimitedSyncThreadOverlap);
        if (variant === 'closed') markClientClosed(mx);
        if (variant === 'deleted') mx.emit(ClientEvent.DeleteRoom, ROOM);
        if (variant === 'superseded') markClientDeactivated(mx);
        await settle();
        expect(paginate).not.toHaveBeenCalled();
        expect(held.replacingEvent()).toBeNull();
        if (variant === 'closed' || variant === 'deleted' || variant === 'superseded')
          expect(room.processListedThreadRoots).not.toHaveBeenCalled();
        expect(aggregateChildEvent).toHaveBeenCalledTimes(variant === 'valid' ? 1 : 0);
      } finally {
        stop();
      }
    }
  );

  it('publishes a changed title on an unopened thread that keeps its shown reply', async () => {
    const root = listedRoot('$unopened', 500, {
      'io.mindroom.title': { event_id: '$new-title', origin_server_ts: 550 },
    });
    const { room, gap, paginate, stop } = setup([{ chunk: [root] }], 600);
    const thread = {
      ...fixtureThread(),
      initialEventsFetched: false,
      serverThreadSummary: wireBundle(listedRoot('$unopened', 500)),
    };
    room.getThread.mockReturnValue(thread);
    room.processListedThreadRoots.mockImplementation((_roots, _backwards, [raw]) => {
      thread.serverThreadSummary = wireBundle(raw);
    });
    try {
      gap();
      await settle();
      expect(thread.emit).toHaveBeenCalledExactlyOnceWith(ThreadEvent.Update, thread);
      expect(paginate).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it.each(['standalone message', 'thread reaction', 'reply edit'] as const)(
    'discovers a thread older than a live %s',
    async (kind) => {
      const { room, gap, listedIds, stop } = setup([{ chunk: [listedRoot('$missed', 900)] }], 500);
      const held = new MatrixEvent(sdkReply('$loaded', '$held', 500));
      const thread = fixtureThread(held);
      room.getThreads.mockReturnValue([thread]);
      const reaction = kind === 'thread reaction';
      const edit = kind === 'reply edit';
      const content = { msgtype: 'm.text', body: 'Updated text' };
      const live = new MatrixEvent({
        event_id: '$live',
        room_id: ROOM,
        sender: READER,
        type: reaction ? 'm.reaction' : 'm.room.message',
        origin_server_ts: 1000,
        content: reaction
          ? { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$held', key: '+1' } }
          : edit
            ? {
                ...content,
                'm.new_content': content,
                'm.relates_to': { rel_type: 'm.replace', event_id: '$held' },
              }
            : content,
      });
      if (reaction || edit) live.setThreadId('$loaded');
      if (edit) held.makeReplaced(live);
      const timelineSet =
        reaction || edit ? thread.getUnfilteredTimelineSet() : room.getUnfilteredTimelineSet();
      try {
        room.emit(RoomEvent.Timeline, live, room, false, false, {
          liveEvent: true,
          timeline: { getTimelineSet: () => timelineSet },
        });
        gap();
        await settle();
        expect(listedIds()).toEqual(['$missed']);
      } finally {
        stop();
      }
    }
  );

  it('uses the confirmed reply floor despite a pending echo and repairs stale threads below it', async () => {
    const { room, requests, gap, listedIds, stop } = setup(
      [
        {
          chunk: [
            listedRoot('$old', 200),
            listedRoot('$new', 800),
            listedRoot('$loaded', 550, {
              latest_event: { event_id: '$missed-reply', origin_server_ts: 550 },
            }),
          ],
          end: 'p2',
        },
        { chunk: [listedRoot('$also-new', 750), listedRoot('$older', 100)], end: 'p3' },
      ],
      600
    );
    const confirmed = new MatrixEvent(sdkReply('$loaded', '$confirmed', 600));
    const pending = new MatrixEvent(sdkReply('$loaded', '$pending', 1600));
    pending.setStatus(EventStatus.SENDING);
    const thread = {
      ...fixtureThread(confirmed),
      replyToEvent: pending,
      lastReply: (matches: (event: MatrixEvent) => boolean) => [pending, confirmed].find(matches),
    };
    room.getThreads.mockReturnValue([thread]);
    room.getThread.mockImplementation((id) => (id === '$loaded' ? thread : undefined));
    try {
      gap();
      await settle();
      expect(listedIds()).toEqual(['$new', '$loaded', '$also-new']);
      expect(requests).toEqual([null, 'p2']);
    } finally {
      stop();
    }
  });

  it('uses title, conversational reply and same-sender edit times from the wire', async () => {
    const latestEdited = (id: string, editSender: string) =>
      listedRoot(id, 500, {
        latest_event: {
          event_id: `${id}-reply`,
          origin_server_ts: 500,
          sender: '@author:example.org',
          unsigned: {
            'm.relations': { 'm.replace': { sender: editSender, origin_server_ts: 900 } },
          },
        },
      });
    const { gap, listedIds } = setup(
      [
        {
          chunk: [
            latestEdited('$edited', '@author:example.org'),
            latestEdited('$not-edited', '@other:example.org'),
            listedRoot('$title', 500, { 'io.mindroom.title': { origin_server_ts: 800 } }),
            listedRoot('$conversation', 500, {
              'io.mindroom.latest_reply': { origin_server_ts: 700 },
            }),
          ],
        },
      ],
      600
    );
    gap();
    await settle();
    expect(listedIds()).toEqual(['$edited', '$title', '$conversation']);
  });

  it('reads every page without a floor and uses the first page ordering time on the next gap', async () => {
    const older = deferred<Page>();
    const reply = sdkReply('$first', '$first-reply', 900);
    reply.unsigned = { 'm.relations': { 'm.replace': { sender: READER, origin_server_ts: 1300 } } };
    const { room, gap, requests, listedIds, ready, stop } = setup(
      [
        { chunk: [listedRoot('$first', 900, { latest_event: reply })], end: 'p2' },
        older.promise,
        { chunk: [listedRoot('$new', 1000), listedRoot('$between', 800)], end: 'old' },
      ],
      0
    );
    const pending = new MatrixEvent({ origin_server_ts: 1500 });
    pending.setStatus(EventStatus.SENDING);
    room.getThreads.mockReturnValue([{ replyToEvent: pending }]);
    try {
      gap();
      await settle();
      expect(requests).toEqual([null, 'p2']);
      expect(listedIds()).toEqual(['$first']);
      expect(appJotaiStore.get(ready)).toBe(false);
      older.resolve({ chunk: [listedRoot('$second', 700)] });
      await settle();
      expect(listedIds()).toEqual(['$first', '$second']);
      expect(appJotaiStore.get(ready)).toBe(true);

      gap();
      await settle();
      expect(requests).toEqual([null, 'p2', null]);
      expect(listedIds()).toEqual(['$first', '$second', '$new']);
    } finally {
      stop();
    }
  });

  it('reads more than ten pages and continues past an unchanged page at the sync floor', async () => {
    const since = 600;
    const pages = Array.from({ length: 11 }, (_, page) => ({
      chunk: Array.from({ length: 30 }, (_, i) => {
        const n = page * 30 + i;
        return listedRoot(`$root-${n}`, 1000 - n);
      }),
      end: `page-${page + 2}`,
    }));
    const atFloor = listedRoot('$at-floor', since);
    const { room, gap, requests, listedIds, ready, stop } = setup(
      [
        ...pages,
        { chunk: [atFloor], end: 'older' },
        { chunk: [listedRoot('$older', since - 1)], end: 'oldest' },
      ],
      since
    );
    const known = {
      replyToEvent: new MatrixEvent(sdkReply('$at-floor', '$at-floor-reply', since)),
      serverThreadSummary: wireBundle(atFloor),
    };
    room.getThreads.mockReturnValue([known]);
    room.getThread.mockImplementation((id) => (id === '$at-floor' ? known : undefined));
    try {
      gap();
      await settle();
      expect(requests).toEqual([null, ...pages.map(({ end }) => end), 'older']);
      expect(listedIds()).toEqual(Array.from({ length: 330 }, (_, i) => `$root-${i}`));
      expect(appJotaiStore.get(ready)).toBe(true);
    } finally {
      stop();
    }
  });

  it('catches up on a higher encrypted reply count even when a pending echo makes the SDK length match', async () => {
    const held = new MatrixEvent({
      event_id: '$loaded-reply',
      origin_server_ts: 700,
      type: 'm.room.encrypted',
    });
    const thread = {
      ...fixtureThread(held),
      pendingTimelineReset: true,
      length: 2,
      pendingReplyCount: 1,
    };
    const { room, gap, paginate } = setup(
      [{ chunk: [listedRoot('$loaded', 700, { count: 2 })] }],
      600
    );
    room.getThread.mockReturnValue(thread);
    gap();
    await settle();
    expect(thread.resetLiveTimeline).toHaveBeenCalledOnce();
    expect(paginate).toHaveBeenCalledOnce();
  });

  it('catches up an unchanged listed thread at the sync floor without stopping pagination', async () => {
    const held = new MatrixEvent(sdkReply('$loaded', '$held', 500));
    const root = listedRoot('$loaded', held.getTs(), { latest_event: held.event, count: 2 });
    const { room, gap, requests, paginate, stop } = setup(
      [{ chunk: [root], end: 'p2' }, { chunk: [listedRoot('$older', 400)] }],
      held.getTs()
    );
    const thread = {
      ...fixtureThread(held),
      pendingTimelineReset: true,
      rootEvent: mapped(structuredClone(root)),
      serverThreadSummary: undefined,
    };
    thread.resetLiveTimeline.mockImplementation(async () => {
      thread.pendingTimelineReset = false;
    });
    room.getThreads.mockReturnValue([thread]);
    room.getThread.mockImplementation((id) => (id === '$loaded' ? thread : undefined));
    paginate.mockResolvedValue(false);
    try {
      gap();
      await settle();
      expect(requests).toEqual([null, 'p2']);
      expect(thread.resetLiveTimeline).toHaveBeenCalledOnce();
      expect(paginate).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  });

  it.each([
    { back: null, forward: null, reply: false, paginates: true },
    { back: 'back', forward: 'forward', reply: true, paginates: true },
    { back: null, forward: 'forward', reply: true, paginates: false },
  ])(
    'keeps the SDK post-gap timeline ($back / $forward, live reply: $reply)',
    async ({ back, forward, reply, paginates }) => {
      const previous = Thread.hasServerSideListSupport;
      Thread.hasServerSideListSupport = FeatureSupport.Stable;
      const missed = sdkReply('$loaded', '$missed', 700);
      const relations = vi.fn<(url: URL) => void>();
      const mx = createClient({
        baseUrl: 'https://example.org',
        userId: READER,
        accessToken: 'token',
        timelineSupport: true,
        fetchFn: async (input) => {
          const url = new URL(String(input));
          if (!decodeURIComponent(url.pathname).endsWith('/relations/$loaded'))
            throw new Error(`Unexpected request ${url.pathname}`);
          relations(url);
          return Response.json({ chunk: [missed], next_batch: 'older' });
        },
      });
      const room = new Room(ROOM, mx, READER, { timelineSupport: true });
      mx.store.storeRoom(room);
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
      const thread = room.createThread(
        '$loaded',
        new MatrixEvent({ event_id: '$loaded', type: 'm.room.message', room_id: ROOM }),
        [],
        false
      );
      thread.initialEventsFetched = true;
      const oldTimeline = thread.liveTimeline;
      const convert = deferred<{ chunk: IEvent[]; start: string; end: string }>();
      vi.spyOn(mx, 'createMessagesRequest').mockReturnValue(convert.promise);
      vi.spyOn(mx, 'createThreadListMessagesRequest').mockResolvedValue({
        start: 'recent',
        chunk: [listedRoot('$loaded', 700, { latest_event: missed })],
      });
      const reset = vi.spyOn(thread, 'resetLiveTimeline');
      const stop = relistThreadsAfterGaps(mx);
      try {
        room.resetLiveTimeline(back, forward);
        const resets = reset.mock.calls.length;
        if (reply) {
          thread.addEvent(
            new MatrixEvent({
              event_id: '$loaded-reply',
              room_id: ROOM,
              origin_server_ts: 800,
              type: 'm.room.encrypted',
              content: { 'm.relates_to': { rel_type: 'm.thread', event_id: thread.id } },
            }),
            false
          );
        }
        const target = thread.liveTimeline;
        expect(target).not.toBe(oldTimeline);
        await settle();
        if (forward) expect(relations).not.toHaveBeenCalled();
        convert.resolve({ chunk: [], start: 'converted-forward', end: 'converted-back' });
        await settle();
        if (paginates) {
          await vi.waitFor(() =>
            expect(thread.findEventById('$missed')?.getContent().body).toBe('Recovered reply')
          );
          expect(relations).toHaveBeenCalledOnce();
          expect(relations.mock.calls[0]?.[0].searchParams.get('from')).toBe(
            back ? 'converted-back' : null
          );
        } else {
          expect(relations).not.toHaveBeenCalled();
        }
        expect(reset).toHaveBeenCalledTimes(resets);
        expect(thread.liveTimeline).toBe(target);
        expect(target.getPaginationToken(Direction.Backward)).toBe(paginates ? 'older' : null);
        expect(target.getEvents().map((event) => event.getId())).toEqual([
          ...(paginates ? ['$missed'] : []),
          ...(reply ? ['$loaded-reply'] : []),
        ]);
      } finally {
        stop();
        Thread.hasServerSideListSupport = previous;
      }
    }
  );

  it.each([true, false])(
    'restores the failed latest reply page after a live reconnect (page includes live reply: %s)',
    async (includesLive) => {
      const { hasServerSideListSupport, hasServerSideSupport } = Thread;
      Thread.hasServerSideListSupport = Thread.hasServerSideSupport = FeatureSupport.Stable;
      const mx = createClient({
        baseUrl: 'https://example.org',
        userId: READER,
        timelineSupport: true,
      });
      const room = new Room(ROOM, mx, READER, { timelineSupport: true });
      mx.store.storeRoom(room);
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
      vi.spyOn(mx, 'createMessagesRequest').mockResolvedValue({
        chunk: [],
        start: 'fwd',
        end: 'back',
      });
      const prior = sdkReply('$loaded', '$prior', 500);
      const missed = sdkReply('$loaded', '$missed', 700);
      const live = sdkReply('$loaded', '$live', 800);
      const listed = listedRoot('$loaded', 700, { latest_event: missed, count: 2 });
      vi.spyOn(mx, 'createThreadListMessagesRequest').mockImplementation(async () => ({
        start: 'recent',
        chunk: [structuredClone(listed)],
      }));
      const oldRoot = listedRoot('$loaded', 500, { latest_event: prior });
      vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(oldRoot);
      const thread = room.createThread(
        '$loaded',
        new MatrixEvent({ ...oldRoot, room_id: ROOM }),
        [],
        false
      );
      thread.initialEventsFetched = true;
      const add = (raw: IEvent) =>
        room.addLiveEvents([new MatrixEvent(raw)], { addToState: false });
      const failure = new ConnectionError('latest reply page failed');
      const retry = deferred<{ chunk: IEvent[]; next_batch: string }>();
      const relations = vi
        .spyOn(mx, 'fetchRelations')
        .mockRejectedValueOnce(failure)
        .mockReturnValueOnce(retry.promise);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const stop = relistThreadsAfterGaps(mx);
      const ready = threadListGapReadyAtom(room);
      const ids = () => thread.liveTimeline.getEvents().map((event) => event.getId());
      try {
        await add(prior);
        expect(ids()).toEqual(['$prior']);
        room.resetLiveTimeline('sync-back', 'sync-forward');
        await vi.waitFor(() =>
          expect(warn.mock.calls.map(([, error]) => error)).toContain(failure)
        );
        expect(ids()).toEqual([]);
        expect(appJotaiStore.get(ready)).toBe(false);

        await add(live);
        expect(ids()).toEqual(['$live']);
        const tail = thread.liveTimeline;
        const liveEvent = thread.findEventById('$live');
        expect(tail.getPaginationToken(Direction.Backward)).toBeNull();
        mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Reconnecting);
        await settle();
        expect(appJotaiStore.get(ready)).toBe(false);
        expect(relations).toHaveBeenCalledTimes(2);

        retry.resolve({
          chunk: includesLive ? [live, missed, prior] : [missed, prior],
          next_batch: 'older',
        });
        await vi.waitFor(() => expect(appJotaiStore.get(ready)).toBe(true));
        expect(thread.liveTimeline).toBe(tail);
        expect(ids()).toEqual(['$prior', '$missed', '$live']);
        expect(thread.findEventById('$live')).toBe(liveEvent);
        expect(tail.getPaginationToken(Direction.Backward)).toBe('older');
      } finally {
        stop();
        warn.mockRestore();
        Object.assign(Thread, { hasServerSideListSupport, hasServerSideSupport });
      }
    }
  );

  it.each([
    { signal: 'reset', pages: 2 },
    { signal: 'overlap', pages: 1 },
  ])(
    'keeps actual gap pagination separate from a concurrent $signal',
    async ({ signal, pages }) => {
      const first = deferred<boolean>();
      const latest = listedRoot('$loaded', 500);
      const { room, gap, requests, paginate, ready, stop } = setup(
        [{ chunk: [latest] }, { chunk: [latest] }],
        600
      );
      const thread = fixtureThread(
        new MatrixEvent({ event_id: '$loaded-reply', origin_server_ts: 500 })
      );
      thread.pendingTimelineReset = true;
      thread.resetLiveTimeline.mockImplementation(async () => {
        thread.pendingTimelineReset = false;
      });
      room.getThreads.mockReturnValue([thread]);
      room.getThread.mockReturnValue(thread);
      paginate.mockReturnValueOnce(first.promise).mockResolvedValue(false);
      // A larger count starts catch-up even though this device already has the named reply.
      thread.length = 0;
      thread.serverThreadSummary = undefined;
      room.processListedThreadRoots.mockImplementation(() => {
        thread.serverThreadSummary = wireBundle(latest);
      });
      try {
        gap();
        await settle();
        expect(paginate).toHaveBeenCalledOnce();
        thread.length = 1;
        if (signal === 'overlap') room.emit(RoomEvent.LimitedSyncThreadOverlap);
        else gap();
        first.resolve(false);
        await settle();
        expect(requests).toEqual([null, null]);
        expect(paginate).toHaveBeenCalledTimes(pages);
        expect(thread.resetLiveTimeline).toHaveBeenCalledOnce();
        expect(appJotaiStore.get(ready)).toBe(true);
      } finally {
        stop();
      }
    }
  );

  it('reads again for a gap that comes while it reads', async () => {
    const { requests, gap, stop } = setup(
      [{ chunk: [listedRoot('$a', 900)] }, { chunk: [listedRoot('$b', 950)] }],
      600
    );
    gap();
    gap();
    await settle();
    await settle();
    expect(requests).toEqual([null, null]);
    stop();
  });

  it('keeps an in-flight list answer across a transient pause and restart', async () => {
    const response = deferred<Page>();
    const { mx, gap, listedIds, ready, requests, stop } = setup([response.promise], 600);
    try {
      mx.clientRunning = true;
      gap();
      expect(appJotaiStore.get(ready)).toBe(false);
      mx.clientRunning = false;
      mx.emit(ClientEvent.Sync, SyncState.Stopped, SyncState.Syncing);
      response.resolve({ chunk: [listedRoot('$missed', 700)] });
      await settle();
      mx.clientRunning = true;
      mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Stopped);
      await settle();
      expect(listedIds()).toEqual(['$missed']);
      expect(appJotaiStore.get(ready)).toBe(true);
      expect(requests).toEqual([null]);
    } finally {
      stop();
    }
  });

  it.each(['list request', 'timeline reset', 'timeline pagination'])(
    'stops in-flight repair after the %s',
    async (phase) => {
      const latest = { chunk: [listedRoot('$loaded', 900)], end: 'p2' };
      const list = deferred<Page>();
      const reset = deferred<void>();
      const page = deferred<boolean>();
      const { room, gap, stop, paginate, listedIds, requests } = setup(
        [phase === 'list request' ? list.promise : latest],
        600
      );
      const thread = {
        ...fixtureThread(),
        pendingTimelineReset: true,
        resetLiveTimeline: () => (phase === 'timeline reset' ? reset.promise : Promise.resolve()),
      };
      room.getThread.mockReturnValue(thread);
      paginate.mockReturnValue(page.promise);
      gap();
      await settle();
      stop();
      list.resolve(latest);
      reset.resolve();
      page.resolve(false);
      await settle();
      expect(listedIds()).toEqual(phase === 'list request' ? [] : ['$loaded']);
      expect(paginate).toHaveBeenCalledTimes(phase === 'timeline pagination' ? 1 : 0);
      expect(thread.emit).not.toHaveBeenCalled();
      expect(requests).toEqual([null]);
    }
  );

  it('keeps cleanup off through a delayed failure and repairs from the earliest failed gap', async () => {
    vi.useFakeTimers();
    const first = deferred<Page>();
    const retry = deferred<Page>();
    const { room, requests, gap, listedIds, ready, sync, stop } = setup(
      [first.promise, retry.promise, { chunk: [listedRoot('$missed', 700)] }],
      600
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const transitions: boolean[] = [];
    const unsubscribe = appJotaiStore.sub(ready, () => transitions.push(appJotaiStore.get(ready)));
    try {
      expect(appJotaiStore.get(ready)).toBe(true);
      gap();
      room.getThreads.mockReturnValue([{ replyToEvent: { getTs: () => 850 } }]);
      gap();
      expect(appJotaiStore.get(ready)).toBe(false);
      expect(requests).toEqual([null]);

      first.reject(new ConnectionError('first gap failed'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(requests).toEqual([null]);
      sync();
      expect(requests).toEqual([null, null]);
      retry.reject(new ConnectionError('first retry failed'));
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toEqual([null, null]);
      expect(appJotaiStore.get(ready)).toBe(false);

      gap();
      expect(requests).toEqual([null, null]);
      sync();
      await vi.advanceTimersByTimeAsync(0);
      expect(listedIds()).toEqual(['$missed']);
      expect(transitions).toEqual([false, true]);
    } finally {
      unsubscribe();
      stop();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('recovers after an outage on the next live sync, without another gap', async () => {
    vi.useFakeTimers();
    const failed = deferred<Page>();
    const { requests, gap, listedIds, ready, sync, stop } = setup(
      [failed.promise, { chunk: [listedRoot('$missed', 900)] }],
      600
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      gap();
      failed.reject(new ConnectionError('offline'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(requests).toEqual([null]);
      expect(appJotaiStore.get(ready)).toBe(false);

      sync({ fromCache: true });
      sync({ catchingUp: true });
      await vi.advanceTimersByTimeAsync(0);
      expect(requests).toEqual([null]);
      sync();
      await vi.advanceTimersByTimeAsync(0);
      expect(listedIds()).toEqual(['$missed']);
      expect(appJotaiStore.get(ready)).toBe(true);
    } finally {
      stop();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not retry a permanent 403 on a timer or on live sync', async () => {
    vi.useFakeTimers();
    const denied = deferred<Page>();
    const { requests, gap, ready, sync, stop } = setup([denied.promise], 600);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      gap();
      denied.reject(new MatrixError({ errcode: 'M_FORBIDDEN' }, 403));
      await vi.advanceTimersByTimeAsync(20_000);
      sync();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(requests).toEqual([null]);
      expect(appJotaiStore.get(ready)).toBe(false);
    } finally {
      stop();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('waits through live sync and retries a thread-list 429 without another gap', async () => {
    vi.useFakeTimers();
    const limited = deferred<Page>();
    const { requests, gap, ready, sync, stop } = setup([limited.promise, { chunk: [] }], 600);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      gap();
      limited.reject(new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 1000 }, 429));
      await vi.advanceTimersByTimeAsync(0);
      sync({ fromCache: false, catchingUp: false });
      await vi.advanceTimersByTimeAsync(999);
      expect(requests).toEqual([null]);
      expect(appJotaiStore.get(ready)).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      expect(requests).toEqual([null, null]);
      expect(appJotaiStore.get(ready)).toBe(true);
    } finally {
      stop();
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('retries an emptied timeline even when the retry stops on an unchanged first page', async () => {
    const floor = 950;
    const prior = sdkReply('$newer', '$prior', 900);
    // A changed summary below the floor opens page two on the first attempt only.
    const first = {
      chunk: [
        listedRoot('$old', 850),
        listedRoot('$newer', 900, { latest_event: sdkReply('$newer', '$new', 900), count: 2 }),
      ],
      end: 'p2',
    };
    const held = new MatrixEvent(sdkReply('$loaded', '$held', 500));
    const edited = {
      ...held.event,
      unsigned: {
        'm.relations': {
          'm.replace': { event_id: '$edit', sender: READER, origin_server_ts: 800 },
        },
      },
    };
    const second = { chunk: [listedRoot('$loaded', 500, { latest_event: edited })] };
    const { room, gap, requests, sync, ready, paginate, stop } = setup(
      [first, second, first],
      floor
    );
    const newer = {
      initialEventsFetched: false,
      replyToEvent: new MatrixEvent(prior),
      serverThreadSummary: wireBundle(listedRoot('$newer', 900, { latest_event: prior })),
      emit: vi.fn(),
    };
    const empty = { getEvents: () => [], getPaginationToken: () => null };
    let live = { getEvents: () => [held], getPaginationToken: () => null };
    const loaded = {
      ...fixtureThread(held),
      pendingTimelineReset: true,
      getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => live }),
      resetLiveTimeline: vi.fn(async () => {
        loaded.pendingTimelineReset = false;
        live = empty;
      }),
    };
    const newest = { replyToEvent: new MatrixEvent(sdkReply('$floor', '$floor-reply', floor)) };
    room.getThreads.mockReturnValue([newest, newer, loaded]);
    room.getThread.mockImplementation((id) => {
      if (id === '$newer') return newer;
      return id === '$loaded' ? loaded : undefined;
    });
    room.processListedThreadRoots.mockImplementation((_roots, _toStart, wire) => {
      const root = wire.find(({ event_id }) => event_id === '$newer');
      if (root) newer.serverThreadSummary = wireBundle(root);
    });
    const page = deferred<boolean>();
    const failure = new ConnectionError('edited reply page failed');
    paginate.mockRejectedValueOnce(failure);
    paginate.mockReturnValueOnce(page.promise);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      gap();
      await settle();
      expect(requests).toEqual([null, 'p2']);
      expect(live).toBe(empty);
      expect(paginate).toHaveBeenCalledOnce();
      expect(warn.mock.calls.map(([, error]) => error)).toEqual([failure]);
      expect(appJotaiStore.get(ready)).toBe(false);

      sync();
      await settle();
      expect(requests).toEqual([null, 'p2', null]);
      expect(paginate).toHaveBeenNthCalledWith(2, empty, { backwards: true });
      expect(loaded.resetLiveTimeline).toHaveBeenCalledOnce();
      expect(appJotaiStore.get(ready)).toBe(false);

      page.resolve(false);
      await settle();
      expect(appJotaiStore.get(ready)).toBe(true);
    } finally {
      stop();
      warn.mockRestore();
    }
  });

  it.each([new ConnectionError('latest replies failed'), new MatrixError({}, 500)])(
    'retries a loaded thread after %s even though its gap marker was consumed',
    async (failure) => {
      vi.useFakeTimers();
      const latest = { chunk: [listedRoot('$loaded', 900)] };
      const { room, gap, ready, sync, stop, paginate } = setup([latest, latest], 600);
      const thread = {
        ...fixtureThread(),
        pendingTimelineReset: true,
        resetLiveTimeline: vi.fn(async () => {
          thread.pendingTimelineReset = false;
        }),
      };
      room.getThread.mockReturnValue(thread);
      const page = deferred<boolean>();
      paginate.mockRejectedValueOnce(failure).mockReturnValueOnce(page.promise);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        gap();
        await vi.advanceTimersByTimeAsync(1000);
        expect(paginate).toHaveBeenCalledOnce();
        sync();
        await vi.advanceTimersByTimeAsync(0);
        expect(thread.resetLiveTimeline).toHaveBeenCalledOnce();
        expect(paginate).toHaveBeenCalledTimes(2);
        expect(appJotaiStore.get(ready)).toBe(false);

        page.resolve(false);
        await vi.advanceTimersByTimeAsync(0);
        expect(appJotaiStore.get(ready)).toBe(true);
      } finally {
        stop();
        warn.mockRestore();
        vi.useRealTimers();
      }
    }
  );
});
