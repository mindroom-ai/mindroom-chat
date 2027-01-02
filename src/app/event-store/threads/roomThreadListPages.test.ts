import {
  ClientEvent,
  createClient,
  Direction,
  Room,
  SyncState,
  ThreadEvent,
  type IEvent,
} from 'matrix-js-sdk';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hasCompleteServerThreadList,
  hasReadWholeThreadList,
  isListedThread,
  loadSkippedThread,
  readOlderThreads,
  loadRoomThreads,
  roomThreadListIsComplete,
  roomThreadListIsListed,
} from './roomThreadList';
import { restoreCachedRoomThreads } from '../sdk/roomTimelineSdk';

const ROOM = '!big:example.org';
const READER = '@reader:example.org';
const WRITER = '@writer:example.org';
/** Threads in the room; thread 0 has the newest activity. */
const THREADS = 500;

/**
 * Thread `index` as the server lists it, with its one reply in the bundle. The reader replied to
 * the even threads, so the reader's own list holds every other thread of the room's list.
 */
const listedRoot = (index: number): IEvent => {
  const rootId = `$thread-${index}`;
  const ts = (THREADS - index) * 1_000;
  const readerReplied = index % 2 === 0;
  const reply = {
    event_id: `${rootId}-reply`,
    room_id: ROOM,
    sender: readerReplied ? READER : WRITER,
    type: 'm.room.message',
    origin_server_ts: ts + 1,
    unsigned: {},
    content: {
      msgtype: 'm.text',
      body: `Reply ${index}`,
      'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
    },
  };
  return {
    event_id: rootId,
    room_id: ROOM,
    sender: WRITER,
    type: 'm.room.message',
    origin_server_ts: ts,
    content: { msgtype: 'm.text', body: `Topic ${index}` },
    unsigned: {
      'm.relations': {
        'm.thread': { count: 1, current_user_participated: readerReplied, latest_event: reply },
      },
    },
  };
};

/** A /threads request: which list, from which token, at what time, and how many were open. */
type ListRequest = { include: string | null; from: string | null; at: number; open: number };

/** A failure the transport gives instead of a page: a dropped connection or an HTTP status. */
type Failure = 'dropped' | number;

/**
 * A real SDK client whose transport answers /threads 30 roots at a time, newest activity first,
 * as the server does. A later page answers a moment after it is asked for, as over a network.
 * `fail` may answer a request with a failure instead; every request counts, failed or not.
 */
const serve = (
  beforePage?: (room: Room) => void,
  fail?: (request: ListRequest) => Failure | undefined,
  pageRoots?: (roots: IEvent[], start: number) => Partial<IEvent>[],
  threadCount = THREADS,
  beforeResponse?: (request: ListRequest) => Promise<void> | undefined,
  nextToken?: (from: string | null) => string | undefined
) => {
  const all = Array.from({ length: threadCount }, (_, index) => listedRoot(index));
  const lists: Record<string, IEvent[]> = {
    all,
    participated: all.filter((_, index) => index % 2 === 0),
  };
  const requests: ListRequest[] = [];
  /** Requests of each list that have not answered yet. */
  const open: Record<string, number> = {};
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  const client = createClient({
    baseUrl: 'https://example.org',
    userId: READER,
    accessToken: 'token',
    timelineSupport: true,
    fetchFn: async (input) => {
      const url = new URL(String(input));
      const path = decodeURIComponent(url.pathname);
      if (!path.endsWith('/threads')) throw new Error(`Unexpected request ${path}`);
      const include = url.searchParams.get('include');
      const from = url.searchParams.get('from');
      open[include ?? 'all'] = (open[include ?? 'all'] ?? 0) + 1;
      const request = { include, from, at: Date.now(), open: open[include ?? 'all'] ?? 0 };
      requests.push(request);
      const responseWait = beforeResponse?.(request);
      if (responseWait) await responseWait;
      if (from) {
        const listedRoom = client.getRoom(ROOM);
        if (listedRoom) beforePage?.(listedRoom);
        await new Promise((resolve) => {
          setTimeout(resolve, 5);
        });
      }
      open[include ?? 'all'] = (open[include ?? 'all'] ?? 1) - 1;
      const failure = fail?.(request);
      if (failure === 'dropped') throw new TypeError('Failed to fetch');
      if (failure !== undefined) {
        return new Response(JSON.stringify({ errcode: 'M_UNKNOWN', error: 'Try again later' }), {
          status: failure,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      const list = lists[include ?? 'all'] ?? [];
      const start = Number(from ?? 0);
      const end = start + Number(url.searchParams.get('limit'));
      const roots = list.slice(start, end);
      return json({
        chunk: include === 'all' && pageRoots ? pageRoots(roots, start) : roots,
        next_batch: nextToken?.(from) ?? (end < list.length ? String(end) : undefined),
      });
    },
  });
  vi.spyOn(client, 'supportsThreads').mockReturnValue(true);
  const room = new Room(ROOM, client, READER, { timelineSupport: true });
  room.setMaxListeners(0);
  client.store.storeRoom(room);
  return { room, requests };
};

describe('room thread list pages', () => {
  let support: [FeatureSupport, FeatureSupport, FeatureSupport];
  beforeEach(() => {
    support = [
      Thread.hasServerSideSupport,
      Thread.hasServerSideListSupport,
      Thread.hasServerSideFwdPaginationSupport,
    ];
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    Thread.hasServerSideListSupport = FeatureSupport.Stable;
    Thread.hasServerSideFwdPaginationSupport = FeatureSupport.Stable;
  });
  afterEach(() => {
    [
      Thread.hasServerSideSupport,
      Thread.hasServerSideListSupport,
      Thread.hasServerSideFwdPaginationSupport,
    ] = support;
    vi.restoreAllMocks();
  });

  const myTimeline = (room: Room) => room.threadsTimelineSets[1]!.getLiveTimeline();

  it.each([0, 30])('uses the terminal All page of %i roots for My', async (count) => {
    const { room, requests } = serve(undefined, undefined, undefined, count);
    await room.createThreadsTimelineSets();
    myTimeline(room).setPaginationToken('old-token', Direction.Backward);

    await room.fetchRoomThreads();

    expect(requests.map(({ include, from }) => [include, from])).toEqual([['all', null]]);
    expect(myTimeline(room).getPaginationToken(Direction.Backward)).toBeNull();
    expect(
      myTimeline(room)
        .getEvents()
        .map((event) => event.getId())
    ).toEqual(Array.from({ length: count / 2 }, (_, index) => `$thread-${count - 2 - index * 2}`));
    expect(room.getThreads()).toHaveLength(count);
    if (count) {
      expect(room.getThread('$thread-0')?.hasCurrentUserParticipated).toBe(true);
      expect(room.getThread('$thread-1')?.hasCurrentUserParticipated).toBe(false);
    }
  });

  it('finds participated roots beyond the first All page without paging All', async () => {
    const { room, requests } = serve(undefined, undefined, undefined, 31);
    await room.createThreadsTimelineSets();

    await room.fetchRoomThreads();

    expect(requests.map(({ include, from }) => [include, from])).toEqual([
      ['all', null],
      ['participated', null],
    ]);
    const allTimeline = room.threadsTimelineSets[0]!.getLiveTimeline();
    expect(allTimeline.getPaginationToken(Direction.Backward)).toBe('30');
    expect(myTimeline(room).getEvents()[0]?.getId()).toBe('$thread-30');
    expect(room.getThread('$thread-30')?.hasCurrentUserParticipated).toBe(true);
  });

  it('fetches My when a terminal All page lacks participation metadata', async () => {
    const { room, requests } = serve(
      undefined,
      undefined,
      (roots) => roots.map((root) => ({ ...root, unsigned: {} })),
      2
    );
    await room.createThreadsTimelineSets();

    await room.fetchRoomThreads();

    expect(requests.map(({ include }) => include)).toEqual(['all', 'participated']);
    expect(
      myTimeline(room)
        .getEvents()
        .map((event) => event.getId())
    ).toEqual(['$thread-0']);
    expect(room.getThread('$thread-0')?.hasCurrentUserParticipated).toBe(true);
  });

  it('rethrows a rate-limited All request and uses only the successful page on retry', async () => {
    let limited = true;
    const { room, requests } = serve(
      undefined,
      ({ include }) => (include === 'all' && limited ? 429 : undefined),
      undefined,
      2
    );
    await room.createThreadsTimelineSets();

    await expect(room.fetchRoomThreads()).rejects.toMatchObject({ httpStatus: 429 });
    expect(requests.map(({ include }) => include)).toEqual(['all']);
    expect(myTimeline(room).getEvents()).toEqual([]);

    limited = false;
    await room.fetchRoomThreads();

    expect(requests.map(({ include }) => include)).toEqual(['all', 'all']);
    expect(
      myTimeline(room)
        .getEvents()
        .map((event) => event.getId())
    ).toEqual(['$thread-0']);
    expect(room.getThread('$thread-0')?.hasCurrentUserParticipated).toBe(true);
  });

  it.each(['all', 'participated'])(
    'discards a late %s page after the client stops',
    async (held) => {
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { room, requests } = serve(undefined, undefined, undefined, 31, ({ include }) =>
        include === held ? pending : undefined
      );
      await room.createThreadsTimelineSets();
      const onPage = vi.fn();
      const updates = room.listenerCount(ThreadEvent.Update);
      const fetching = room.fetchRoomThreads(onPage);
      await vi.waitFor(() => expect(requests.at(-1)?.include).toBe(held));

      room.client.stopClient();
      // startClient would renew the signal; don't start the unrelated sync loop in this test.
      vi.spyOn(room.client, 'getBackgroundAbortSignal').mockReturnValue(
        new AbortController().signal
      );
      release();

      await expect(fetching).rejects.toMatchObject({ name: 'AbortError' });
      const beforeRetry = held === 'all' ? ['all'] : ['all', 'participated'];
      expect(requests.map(({ include }) => include)).toEqual(beforeRetry);
      expect(onPage).toHaveBeenCalledTimes(held === 'all' ? 0 : 1);
      expect(room.getThread(held === 'all' ? '$thread-0' : '$thread-30')).toBeNull();
      expect(room.listenerCount(ThreadEvent.Update)).toBe(updates);

      await room.fetchRoomThreads();

      expect(requests.map(({ include }) => include)).toEqual([
        ...beforeRetry,
        'all',
        'participated',
      ]);
      expect(room.getThread('$thread-30')?.hasCurrentUserParticipated).toBe(true);
    }
  );

  it('lists every thread when a page starts with a thread the reader’s own list showed', async () => {
    // The reader's list holds thread 30, the newest of the room list's second page, before that
    // page arrives. The list used to keep that page's token and stop after it.
    const { room, requests } = serve();

    await loadRoomThreads(room);

    expect(room.getThreads()).toHaveLength(THREADS);
    expect(roomThreadListIsComplete(room)).toBe(true);
    // Each page of the room's list once, and the first page of the reader's list.
    const pages = Array.from({ length: Math.ceil(THREADS / 30) }, (_, page) =>
      page === 0 ? null : String(page * 30)
    );
    expect(requests.filter(({ include }) => include === 'all').map(({ from }) => from)).toEqual(
      pages
    );
    expect(requests.filter(({ include }) => include === 'participated')).toHaveLength(1);
  });

  it('lists every thread after a reload restored them all from the cache', async () => {
    // A reload restores every thread the page saved before the list is read. A restored thread
    // that updates (its reply count, a streaming check, a cached preview) puts its root in the
    // room's list. Here every third thread updates while the list loads, the newest of each page
    // among them, so each later page arrives with its newest root listed and the others not. A
    // busy room's list stopped there for good, and its older threads kept their cached summaries.
    const { room, requests } = serve((listedRoom) => {
      listedRoom.getThreads().forEach((thread) => {
        if (Number(thread.id.split('-')[1]) % 3 === 0) thread.emit(ThreadEvent.Update, thread);
      });
    });
    const mapper = room.client.getEventMapper();
    restoreCachedRoomThreads(
      room,
      Array.from({ length: THREADS }, (_, index) => ({ rootEvent: mapper(listedRoot(index)) }))
    );
    expect(room.getThreads()).toHaveLength(THREADS);

    await loadRoomThreads(room);

    expect(roomThreadListIsComplete(room)).toBe(true);
    const pages = Array.from({ length: Math.ceil(THREADS / 30) }, (_, page) =>
      page === 0 ? null : String(page * 30)
    );
    expect(requests.filter(({ include }) => include === 'all').map(({ from }) => from)).toEqual(
      pages
    );
  });
  it('requires a full page of known old rows, including bundled replies', async () => {
    const cutoff = 400_000;
    const { room, requests } = serve(undefined, undefined, (roots, start) => {
      if (start === 30) return [];
      const old = (root: IEvent) => ({ ...root, unsigned: {}, origin_server_ts: cutoff - 1 });
      if (start === 0) return roots.map((root, i) => (i === 10 ? old(root) : root));
      if (start === 60) return roots.map((root) => ({ ...old(root), origin_server_ts: undefined }));
      if (start === 90) {
        return roots.map((root, i) => {
          if (i !== 15) return old(root);
          return {
            ...old(root),
            unsigned: {
              'm.relations': {
                'm.thread': { 'io.mindroom.latest_reply': { origin_server_ts: cutoff } },
              },
            },
          };
        });
      }
      if (start === 120) {
        return roots.map((root, i) =>
          i === 15 ? { ...old(root), origin_server_ts: undefined } : old(root)
        );
      }
      return roots;
    });
    const tokens = () =>
      requests.filter(({ include }) => include === 'all').map(({ from }) => from);
    await loadRoomThreads(room, undefined, undefined, { resume: true, cutoff });

    expect(tokens()).toEqual([null, '30', '60', '90', '120', '150']);
    expect(roomThreadListIsComplete(room)).toBe(false);
    expect(roomThreadListIsListed(room)).toBe(false);
    expect(hasCompleteServerThreadList(room)).toBe(false);

    await loadRoomThreads(room, undefined, undefined, { resume: true, cutoff });
    expect(tokens()).toEqual([null, '30', '60', '90', '120', '150']);
    await loadRoomThreads(room, undefined, undefined, { resume: true, cutoff: 350_000 });
    expect(tokens()).toEqual([null, '30', '60', '90', '120', '150', '180']);
    expect(roomThreadListIsListed(room)).toBe(false);

    await loadRoomThreads(room, undefined, undefined, { resume: true });
    expect(tokens().slice(0, 8)).toEqual([null, '30', '60', '90', '120', '150', '180', '210']);
    expect(hasCompleteServerThreadList(room)).toBe(true);
  });

  it.each(['root', 'latest_event', 'io.mindroom.latest_reply', 'other sender'] as const)(
    'pages past old threads with a recent bundled edit (%s)',
    async (key) => {
      const cutoff = 600_000;
      const { room, requests } = serve(undefined, undefined, (roots, start) => {
        if (start !== 0) return roots;
        const root = roots[0]!;
        const bundle = root.unsigned['m.relations']?.['m.thread'] as {
          latest_event: IEvent;
          'io.mindroom.latest_reply'?: IEvent;
        };
        const target = key === 'root' ? root : bundle.latest_event;
        const edited = {
          ...target,
          unsigned: {
            ...target.unsigned,
            'm.relations': {
              ...target.unsigned?.['m.relations'],
              'm.replace': {
                sender: key === 'other sender' ? WRITER : target.sender,
                origin_server_ts: cutoff,
                event_id: '$recent-edit',
                type: 'm.room.message',
                content: { 'm.new_content': { msgtype: 'm.text', body: 'Edited notes' } },
              },
            },
          },
        };
        if (key === 'root') roots[0] = edited;
        else bundle[key === 'other sender' ? 'latest_event' : key] = edited;
        return roots;
      });
      await loadRoomThreads(room, undefined, undefined, { resume: true, cutoff });
      expect(requests.filter(({ include }) => include === 'all').map(({ from }) => from)).toEqual(
        key === 'other sender' ? [null] : [null, '30']
      );
      expect(roomThreadListIsComplete(room)).toBe(false);
    }
  );

  it('settles the bounded caller while a shared unbounded load continues from the same cursor', async () => {
    const { room, requests } = serve();
    const recent = loadRoomThreads(room, undefined, undefined, { cutoff: 480_000 });
    const anyTime = loadRoomThreads(room);

    await recent;
    expect(roomThreadListIsListed(room)).toBe(false);
    await anyTime;
    expect(roomThreadListIsListed(room)).toBe(true);
    const all = requests.filter(({ include }) => include === 'all');
    expect(all).toHaveLength(Math.ceil(THREADS / 30));
    expect(all.every(({ open }) => open === 1)).toBe(true);
  });

  it('waits for a non-resuming first page even when the committed page covers the cutoff', async () => {
    const { room, requests } = serve();
    const cutoff = 510_000;
    await loadRoomThreads(room, undefined, undefined, { resume: true, cutoff });

    let finishFirstPage!: () => void;
    const pending = new Promise<void>((resolve) => {
      finishFirstPage = resolve;
    });
    const firstPage = vi.spyOn(room, 'fetchRoomThreads').mockReturnValueOnce(pending);
    const refresh = loadRoomThreads(room, undefined, undefined, { resume: false, cutoff });
    const recent = loadRoomThreads(room, undefined, undefined, { resume: true, cutoff });
    const settled = vi.fn();
    void recent.then(settled);
    await vi.waitFor(() => expect(firstPage).toHaveBeenCalledOnce());
    expect(settled).not.toHaveBeenCalled();
    finishFirstPage();
    await Promise.all([refresh, recent]);
    expect(firstPage).toHaveBeenCalledOnce();
    expect(requests.filter(({ include }) => include === 'all').map(({ from }) => from)).toEqual([
      null,
    ]);
  });

  it.each(['list reset', 'sync gap', 'in-flight sync gap'])(
    'does not reuse coverage across a %s',
    async (reset) => {
      if (reset === 'in-flight sync gap') {
        const { room, requests } = serve((listedRoom) => {
          if (requests.at(-1)?.from === '30') listedRoom.resetLiveTimeline('sync-back', null);
        });
        await loadRoomThreads(room, undefined, undefined, { resume: true, cutoff: 480_000 });
        expect(requests.filter(({ include }) => include === 'all').map(({ from }) => from)).toEqual(
          [null, '30', '60']
        );
        return;
      }
      const { room, requests } = serve();
      const range = { resume: true, cutoff: 510_000 };
      await loadRoomThreads(room, undefined, undefined, range);

      const set = room.threadsTimelineSets[0]!;
      if (reset === 'list reset') set.resetLiveTimeline('30');
      else room.resetLiveTimeline('sync-back', null);
      await loadRoomThreads(room, undefined, undefined, range);
      expect(requests.filter(({ include }) => include === 'all').map(({ from }) => from)).toEqual([
        null,
        '30',
      ]);
    }
  );

  describe('a read that stops before the end', () => {
    /** The room list's pages in order, each once: `null` is the first page. */
    const PAGES = Array.from({ length: Math.ceil(THREADS / 30) }, (_, page) =>
      page === 0 ? null : String(page * 30)
    );
    const roomPages = (requests: ListRequest[]) =>
      requests.filter(({ include }) => include === 'all').map(({ from }) => from);
    /** The pages in order, `page` asked for `times` times in a row. */
    const pagesWith = (page: string | null, times: number) =>
      PAGES.flatMap((from) => (from === page ? Array<string | null>(times).fill(from) : [from]));

    /** Watches a load: whether it settled, and how. */
    const watch = (load: Promise<void>) => {
      const outcome: { settled: boolean; error?: unknown } = { settled: false };
      load.then(
        () => {
          outcome.settled = true;
        },
        (error: unknown) => {
          outcome.settled = true;
          outcome.error = error;
        }
      );
      return outcome;
    };

    /** Runs the clock `step` ms at a time until `done` or `limitMs`; returns the time passed. */
    const runClockUntil = async (
      done: () => boolean,
      limitMs: number,
      step = 5
    ): Promise<number> => {
      let passed = 0;
      while (!done() && passed < limitMs) {
        // eslint-disable-next-line no-await-in-loop
        await vi.advanceTimersByTimeAsync(step);
        passed += step;
      }
      return passed;
    };

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const bounded = async (room: Room) => {
      const load = watch(
        loadRoomThreads(room, undefined, undefined, { resume: true, cutoff: 510_000 })
      );
      await runClockUntil(() => load.settled, 100);
      expect(load).toEqual({ settled: true });
    };

    it('leaves matching roots and the SDK cursor alone, and resumes an interrupted read', async () => {
      const { room, requests } = serve(undefined, undefined, undefined, 65);
      await bounded(room);
      const timeline = room.threadsTimelineSets[0]!.getLiveTimeline();
      const first = new AbortController();
      const options = {
        hasRow: () => true,
        isSaved: (root: Partial<IEvent>) => root.event_id !== '$thread-35',
        cutoff: 0,
      };
      const read = watch(
        readOlderThreads(room, { ...options, signal: first.signal, onLoaded: () => first.abort() })
      );
      await runClockUntil(() => read.settled, 100);
      expect(roomPages(requests)).toEqual([null, '30']);
      expect(isListedThread(room, '$omitted')).toBeUndefined();
      const resume = watch(
        readOlderThreads(room, { ...options, signal: new AbortController().signal })
      );
      await runClockUntil(() => resume.settled, 100);
      await readOlderThreads(room, { ...options, signal: new AbortController().signal });
      expect(roomPages(requests)).toEqual([null, '30', '60']);
      expect(isListedThread(room, '$thread-63')).toBe(true);
      expect(isListedThread(room, '$omitted')).toBe(false);
      expect(timeline.getPaginationToken(Direction.Backward)).toBe('30');
      expect(room.getThreads()).toHaveLength(46);
      expect(room.getThread('$thread-35')?.serverThreadSummary?.count).toBe(1);
      const sdk = watch(loadRoomThreads(room, undefined, undefined, { resume: true }));
      await runClockUntil(() => sdk.settled, 100);
      expect(room.getThreads()).toHaveLength(65);
    });

    it('does not carry root requests from a scrub or a finished list into a new read', async () => {
      let listed = false;
      const { room } = serve(
        undefined,
        undefined,
        (roots, start) =>
          start === 30 && !listed
            ? roots.filter(({ event_id }) => event_id !== '$thread-35')
            : roots,
        65
      );
      await bounded(room);
      const options = {
        signal: new AbortController().signal,
        isSaved: () => true,
        hasRow: () => true,
      };
      expect(loadSkippedThread(room, '$thread-39')).toBeUndefined();
      const first = watch(readOlderThreads(room, options));
      await runClockUntil(() => first.settled, 100);
      expect(hasReadWholeThreadList(room)).toBe(true);
      expect(room.getThread('$thread-39')).toBeNull();
      expect(loadSkippedThread(room, '$thread-35', true)).toBeUndefined();
      listed = true;
      const again = watch(
        readOlderThreads(room, { ...options, hasRow: (id) => id !== '$thread-37' })
      );
      await runClockUntil(() => again.settled, 100);
      expect(room.getThread('$thread-35')).toBeNull();
    });

    it.each(['between reads', 'during the request'])(
      'does not reuse the older page age across a sync gap %s',
      async (when) => {
        const { room, requests } = serve((room) => {
          if (when === 'during the request' && requests.at(-1)?.from === '30')
            room.resetLiveTimeline('sync-back', null);
        });
        await bounded(room);
        const options = {
          hasRow: () => true,
          isSaved: () => true,
          cutoff: 480_000,
          signal: new AbortController().signal,
        };
        const read = watch(readOlderThreads(room, options));
        await runClockUntil(() => read.settled, 100);
        expect(read).toEqual({ settled: true });
        if (when === 'between reads') {
          expect(roomPages(requests)).toEqual([null, '30']);
          room.resetLiveTimeline('sync-back', null);
          const resumed = watch(readOlderThreads(room, options));
          await runClockUntil(() => resumed.settled, 100);
          expect(resumed).toEqual({ settled: true });
        }
        expect(roomPages(requests)).toEqual([null, '30', '60']);
      }
    );

    it.each(['error', 'abort', 'repeat', 'cutoff'])(
      'does not prove an omission on %s',
      async (stop) => {
        const life = new AbortController();
        const { room } = serve(
          stop === 'abort' ? () => life.abort() : undefined,
          ({ from }) => (stop === 'error' && from ? 403 : undefined),
          undefined,
          65,
          undefined,
          (from) => (stop === 'repeat' && from ? from : undefined)
        );
        await bounded(room);
        const read = watch(
          readOlderThreads(room, {
            hasRow: () => true,
            isSaved: () => false,
            cutoff: stop === 'cutoff' ? 510_000 : 0,
            signal: life.signal,
          })
        );
        await runClockUntil(() => read.settled, 100);
        expect(read.settled).toBe(true);
        expect(hasReadWholeThreadList(room)).toBe(false);
        expect(isListedThread(room, '$omitted')).toBeUndefined();
        if (stop === 'abort') expect(room.getThread('$thread-35')).toBeNull();
      }
    );

    it('settles a bounded caller that joins while an older shared page is in flight', async () => {
      const { room, requests } = serve();
      const anyTime = watch(loadRoomThreads(room));
      await runClockUntil(() => roomPages(requests).includes('30'), 100, 1);
      expect(roomPages(requests)).toEqual([null, '30']);

      const recent = watch(
        loadRoomThreads(room, undefined, undefined, { resume: true, cutoff: 510_000 })
      );
      await vi.advanceTimersByTimeAsync(0);
      expect.soft(recent).toEqual({ settled: true });
      expect(anyTime.settled).toBe(false);
      expect(roomPages(requests)).toEqual([null, '30']);
      await runClockUntil(() => anyTime.settled, 2_000);
      expect(anyTime).toEqual({ settled: true });
      expect(roomThreadListIsComplete(room)).toBe(true);
      expect(roomPages(requests)).toEqual(PAGES);
    });

    it('widens the bounded range without duplicating an in-flight unbounded page', async () => {
      const { room, requests } = serve();
      const narrow = new AbortController();
      const recent = watch(loadRoomThreads(room, undefined, narrow.signal, { cutoff: 510_000 }));
      const anyTime = watch(loadRoomThreads(room));
      await runClockUntil(() => roomPages(requests).includes('30'), 100, 1);
      expect(recent.settled).toBe(true);
      expect(anyTime.settled).toBe(false);
      expect(roomPages(requests)).toEqual([null, '30']);
      expect(roomThreadListIsComplete(room)).toBe(false);

      narrow.abort();
      const wider = watch(
        loadRoomThreads(room, undefined, undefined, { resume: true, cutoff: 420_000 })
      );
      await runClockUntil(() => wider.settled, 500, 1);
      expect(wider).toEqual({ settled: true });
      expect(roomPages(requests).slice(0, 4)).toEqual([null, '30', '60', '90']);
      expect(anyTime.settled).toBe(false);
      await runClockUntil(() => anyTime.settled, 2_000, 5);
      expect(anyTime).toEqual({ settled: true });
      expect(roomThreadListIsComplete(room)).toBe(true);
      expect(roomPages(requests)).toEqual(PAGES);
    });

    it('goes on from the page a dropped connection lost, waiting longer while it stays down', async () => {
      // The fourth page fails three times. The read must not end there: a room whose list stopped
      // kept its older threads' cached summaries for the rest of the session.
      let failures = 0;
      const { room, requests } = serve(undefined, ({ include, from }) => {
        if (include !== 'all' || from !== '90' || failures === 3) return undefined;
        failures += 1;
        return 'dropped';
      });

      const load = watch(loadRoomThreads(room));
      await runClockUntil(() => load.settled, 60_000);

      expect(load).toEqual({ settled: true });
      expect(room.getThreads()).toHaveLength(THREADS);
      expect(roomThreadListIsComplete(room)).toBe(true);
      // The lost page four times, every other page once: the read went on from its token.
      expect(roomPages(requests)).toEqual(pagesWith('90', 4));
      const tries = requests.filter(({ from }) => from === '90').map(({ at }) => at);
      const waits = tries.slice(1).map((at, index) => at - (tries[index] ?? 0));
      expect(waits.map((wait) => Math.round(wait / 1_000))).toEqual([1, 2, 4]);
    });

    it('reads the first page again when the server answers it with an error', async () => {
      let failures = 0;
      const { room, requests } = serve(undefined, ({ include, from }) => {
        if (include !== 'all' || from !== null || failures === 2) return undefined;
        failures += 1;
        return 502;
      });

      const load = watch(loadRoomThreads(room));
      await runClockUntil(() => load.settled, 60_000);

      expect(load).toEqual({ settled: true });
      expect(roomThreadListIsComplete(room)).toBe(true);
      expect(room.getThreads()).toHaveLength(THREADS);
      expect(roomPages(requests)).toEqual(pagesWith(null, 3));
    });

    it('tries again as soon as the connection is back', async () => {
      // The connection drops as the fourth page is asked for, and stays down until it is back.
      let online = true;
      let failures = 0;
      const { room, requests } = serve(undefined, ({ include, from }) => {
        if (include === 'all' && from === '90' && failures === 0) online = false;
        if (online) return undefined;
        failures += 1;
        return 'dropped';
      });

      const load = watch(loadRoomThreads(room));
      await runClockUntil(() => failures === 1, 5_000);
      online = true;
      // The sync loop got through again after failing.
      room.client.emit(ClientEvent.Sync, SyncState.Catchup, SyncState.Reconnecting);
      const waited = await runClockUntil(
        () => requests.filter(({ from }) => from === '90').length === 2,
        5_000
      );

      // Well before the first wait of a second would have ended.
      expect(waited).toBeLessThan(100);
      await runClockUntil(() => load.settled, 60_000);
      expect(load).toEqual({ settled: true });
      expect(roomPages(requests)).toEqual(pagesWith('90', 2));
    });

    it('lets a caller that comes while the read waits wake it, without a second reader', async () => {
      let failures = 0;
      const { room, requests } = serve(undefined, ({ include, from }) => {
        if (include !== 'all' || from !== '90' || failures === 1) return undefined;
        failures += 1;
        return 'dropped';
      });

      const first = watch(loadRoomThreads(room));
      await runClockUntil(() => failures === 1, 5_000);
      // The room opens again, twice, while the read waits to try again.
      const second = watch(loadRoomThreads(room));
      const third = watch(loadRoomThreads(room));
      const waited = await runClockUntil(
        () => requests.filter(({ from }) => from === '90').length === 2,
        5_000
      );
      await runClockUntil(() => first.settled && second.settled && third.settled, 60_000);

      expect(waited).toBeLessThan(100);
      expect([first, second, third]).toEqual([
        { settled: true },
        { settled: true },
        { settled: true },
      ]);
      // One reader: the lost page once more, and never two pages of the list at a time.
      expect(roomPages(requests)).toEqual(pagesWith('90', 2));
      expect(
        requests
          .filter(({ include, from }) => include === 'all' && from !== null)
          .map(({ open }) => open)
      ).toEqual(Array<number>(pagesWith('90', 2).length - 1).fill(1));
    });

    it('ends when its only caller leaves during the wait; the next one goes on from the lost page', async () => {
      let failures = 0;
      const { room, requests } = serve(undefined, ({ include, from }) => {
        if (include !== 'all' || from !== '90' || failures === 1) return undefined;
        failures += 1;
        return 'dropped';
      });

      const leaving = new AbortController();
      const first = watch(loadRoomThreads(room, undefined, leaving.signal));
      await runClockUntil(() => failures === 1, 5_000);
      leaving.abort();
      await runClockUntil(() => first.settled, 100);
      expect(first).toEqual({ settled: true });
      // Nobody reads the list while nobody shows it.
      const asked = requests.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(requests).toHaveLength(asked);
      expect(roomThreadListIsComplete(room)).toBe(false);

      const second = watch(loadRoomThreads(room));
      await runClockUntil(() => second.settled, 60_000);

      expect(second).toEqual({ settled: true });
      expect(roomThreadListIsComplete(room)).toBe(true);
      expect(roomPages(requests)).toEqual(pagesWith('90', 2));
    });

    it('ends after six tries of a page the server keeps failing while the sync gets through', async () => {
      // As before, so a room whose list the server cannot serve does not hold the others back.
      const { room, requests } = serve(undefined, ({ include, from }) =>
        include === 'all' && from === '90' ? 502 : undefined
      );

      const load = watch(loadRoomThreads(room));
      await runClockUntil(() => load.settled, 120_000, 100);

      expect(load.settled).toBe(true);
      expect(load.error).toMatchObject({ httpStatus: 502 });
      expect(roomPages(requests)).toEqual([null, '30', '60', '90', '90', '90', '90', '90', '90']);
    });

    it('keeps trying while the sync cannot get through either', async () => {
      let failures = 0;
      const { room, requests } = serve(undefined, ({ include, from }) => {
        if (include !== 'all' || from !== '90' || failures === 10) return undefined;
        failures += 1;
        return 'dropped';
      });
      vi.spyOn(room.client, 'getSyncState').mockReturnValue(SyncState.Reconnecting);

      const load = watch(loadRoomThreads(room));
      await runClockUntil(() => load.settled, 300_000, 100);

      expect(load).toEqual({ settled: true });
      expect(roomThreadListIsComplete(room)).toBe(true);
      expect(roomPages(requests)).toEqual(pagesWith('90', 11));
    });

    it('does not try again when the server refuses the page', async () => {
      const { room, requests } = serve(undefined, ({ include, from }) =>
        include === 'all' && from === '90' ? 403 : undefined
      );

      const load = watch(loadRoomThreads(room));
      await runClockUntil(() => load.settled, 60_000);

      expect(load.settled).toBe(true);
      expect(load.error).toMatchObject({ httpStatus: 403 });
      expect(roomPages(requests)).toEqual([null, '30', '60', '90']);
    });
  });
});
