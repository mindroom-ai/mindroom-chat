import { EventEmitter } from 'events';
import { describe, expect, it, vi } from 'vitest';
import {
  ClientEvent,
  MatrixError,
  RoomEvent,
  SyncState,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type SyncStateData,
} from 'matrix-js-sdk';
import { appJotaiStore } from '../../lib/state/jotaiStore';
import { relistThreadsAfterGaps, threadListGapReadyAtom } from './threadListGaps';

const ROOM = '!room:example.org';

/** A listed root whose thread's newest event is at `latestTs`. */
const listedRoot = (id: string, latestTs: number): Partial<IEvent> => ({
  event_id: id,
  type: 'm.room.message',
  origin_server_ts: latestTs - 1000,
  content: { body: id },
  unsigned: {
    'm.relations': {
      'm.thread': {
        latest_event: { event_id: `${id}-reply`, origin_server_ts: latestTs },
        count: 1,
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
    getThreads: vi.fn(() => [{ replyToEvent: { getTs: () => knownTs } }]),
    getThread: vi.fn<(id: string) => unknown>(),
    processListedThreadRoots: vi.fn<(events: MatrixEvent[], toStart: boolean) => void>(),
  });
  const requests: (string | null)[] = [];
  const mx = Object.assign(new EventEmitter(), {
    getRooms: () => [room],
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
  return { room, requests, gap, listedIds, ready, sync, stop, paginate: mx.paginateEventTimeline };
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

describe('relistThreadsAfterGaps', () => {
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

  it('ignores thread timeline resets and rooms whose thread list was never read', async () => {
    const { room, requests, gap } = setup([{ chunk: [listedRoot('$a', 900)] }], 600);
    gap({});
    room.threadsTimelineSets = [];
    gap();
    await settle();
    expect(requests).toEqual([]);
  });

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

  it('keeps cleanup off through a delayed failure and repairs from the earliest failed gap', async () => {
    const first = deferred<Page>();
    const chained = deferred<Page>();
    const retry = deferred<Page>();
    const { room, requests, gap, listedIds, ready, stop } = setup(
      [first.promise, chained.promise, retry.promise, { chunk: [listedRoot('$missed', 700)] }],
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

      first.reject(new Error('first gap failed'));
      await settle();
      expect(requests).toEqual([null, null]);
      chained.reject(new Error('chained gap failed'));
      await settle();
      expect(requests).toEqual([null, null, null]);
      retry.reject(new Error('bounded retry failed'));
      await settle();
      expect(requests).toEqual([null, null, null]);
      expect(appJotaiStore.get(ready)).toBe(false);

      gap();
      await settle();
      expect(listedIds()).toEqual(['$missed']);
      expect(transitions).toEqual([false, true]);
    } finally {
      unsubscribe();
      stop();
      warn.mockRestore();
    }
  });

  it('recovers after two outage failures on the next live sync, without another gap', async () => {
    const failed = deferred<Page>();
    const { requests, gap, listedIds, ready, sync, stop } = setup(
      [failed.promise, failed.promise, { chunk: [listedRoot('$missed', 900)] }],
      600
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      gap();
      failed.reject(new Error('offline'));
      await settle();
      expect(requests).toEqual([null, null]);
      expect(appJotaiStore.get(ready)).toBe(false);

      sync({ fromCache: true });
      sync({ catchingUp: true });
      await settle();
      expect(requests).toEqual([null, null]);
      sync();
      await settle();
      expect(listedIds()).toEqual(['$missed']);
      expect(appJotaiStore.get(ready)).toBe(true);
    } finally {
      stop();
      warn.mockRestore();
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

  it('retries a loaded thread whose gap marker was consumed before pagination failed', async () => {
    const latest = { chunk: [listedRoot('$loaded', 900)] };
    const { room, gap, ready, stop, paginate } = setup([latest, latest], 600);
    const thread = {
      initialEventsFetched: true,
      pendingTimelineReset: true,
      resetLiveTimeline: vi.fn(async () => {
        thread.pendingTimelineReset = false;
      }),
      getUnfilteredTimelineSet: () => ({ getLiveTimeline: () => ({}) }),
      emit: vi.fn(),
    };
    room.getThread.mockReturnValue(thread);
    const page = deferred<boolean>();
    paginate
      .mockRejectedValueOnce(new Error('latest replies failed'))
      .mockReturnValueOnce(page.promise);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      gap();
      await settle();
      expect(thread.resetLiveTimeline).toHaveBeenCalledOnce();
      expect(paginate).toHaveBeenCalledTimes(2);
      expect(appJotaiStore.get(ready)).toBe(false);

      page.resolve(false);
      await settle();
      expect(appJotaiStore.get(ready)).toBe(true);
    } finally {
      stop();
      warn.mockRestore();
    }
  });
});
