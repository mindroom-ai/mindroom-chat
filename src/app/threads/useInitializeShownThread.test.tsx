import 'fake-indexeddb/auto';
import { Capacitor } from '@capacitor/core';
import { IDBFactory } from 'fake-indexeddb';
import { Activity, StrictMode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  ReceiptType,
  Room,
  SyncState,
  type IEvent,
} from 'matrix-js-sdk';
import { Feature, ServerSupport } from 'matrix-js-sdk/lib/feature';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSyncEngine, SyncEngineProvider } from '../event-store/engine';
import {
  loadCachedThreadEvent,
  loadCachedThreadSummaries,
  openCacheStore,
  resetCacheStoreForTesting,
  THREAD_SUMMARIES_STORE,
} from '../event-store/cache/db';
import { clearThreadSummarySharedState } from '../event-store/threads/threadSummaryState';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import {
  getThreadUnread,
  loadRoomThreads,
  readOlderThreads,
  loadSkippedThread,
} from '../event-store/threads/roomThreadList';
import { buildThreadRecord } from '../event-store/threads/threadRecord';
import { registerNavigationMotion } from '../navigation/motionState';
import { deferred } from './open/test-utils/deferred';
import { useInitializeOpenThread } from './useInitializeOpenThread';
import { SHOWN_THREAD_DWELL_MS, useInitializeShownThread } from './useInitializeShownThread';

const roomId = '!room:example.org';
const me = '@alice:example.org';
const bob = '@bob:example.org';
const rootId = '$root';

const message = (eventId: string, ts: number, sender = bob, threadRoot?: string): IEvent => ({
  event_id: eventId,
  room_id: roomId,
  sender,
  type: 'm.room.message',
  origin_server_ts: ts,
  unsigned: {},
  content: {
    msgtype: 'm.text',
    body: eventId,
    ...(threadRoot ? { 'm.relates_to': { rel_type: 'm.thread', event_id: threadRoot } } : {}),
  },
});
/** A root as listed by /threads: bob's latest reply at ts 300 is known only from this summary. */
const listedRoot = (count: number): IEvent => ({
  ...message(rootId, 100, me),
  unsigned: {
    'm.relations': {
      'm.thread': {
        count,
        current_user_participated: true,
        latest_event: message('$summary-reply', 300, bob, rootId),
      },
    },
  },
});

const fixture = (
  createNodeMock: () => unknown = () => ({}),
  warm?: 'plain' | 'encrypted',
  cardId = rootId,
  skip?: 'saved' | 'fail' | 'no bundle',
  fetchRoot?: (signal?: AbortSignal | null) => Promise<Response>
) => {
  const summaryId = '$summary-notice';
  const clear = message(summaryId, 310, bob, rootId);
  clear.content = {
    ...clear.content,
    msgtype: 'm.notice',
    body: 'Warmed title',
    'io.mindroom.thread_summary': { summary: 'Warmed title' },
  };
  const summary =
    warm === 'encrypted'
      ? {
          ...clear,
          type: 'm.room.encrypted',
          content: {
            ciphertext: 'encrypted title',
            'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
          },
        }
      : clear;
  const requests: string[] = [];
  let fail = skip === 'fail';
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { headers: { 'Content-Type': 'application/json' } });
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: me,
    accessToken: 'token',
    timelineSupport: true,
    fetchFn: async (input, options) => {
      const path = decodeURIComponent(new URL(String(input)).pathname);
      requests.push(path);
      if (path.endsWith('/threads'))
        return json(
          new URL(String(input)).searchParams.get('from')
            ? { chunk: [listedRoot(2)] }
            : {
                chunk: Array.from({ length: 30 }, (_, i) => ({
                  ...listedRoot(2),
                  event_id: `$recent-${i}`,
                })),
                next_batch: 'older',
              }
        );
      if (path.includes('/event/')) {
        if (fetchRoot) return fetchRoot(options?.signal);
        if (fail) {
          fail = false;
          return new Response(JSON.stringify({ errcode: 'M_UNKNOWN' }), { status: 502 });
        }
        return json(skip === 'no bundle' ? message(rootId, 100) : listedRoot(2));
      }
      const reply = message('$summary-reply', 300, bob, rootId);
      return json({ chunk: warm ? [summary, reply] : [reply], next_batch: 'older' });
    },
  });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room(roomId, mx, me, { timelineSupport: true });
  mx.store.storeRoom(room);
  const engine = warm
    ? createSyncEngine({ mx, getPrefetchConfig: () => ({ scope: 'current-room-only' }) })
    : undefined;
  if (warm === 'encrypted') {
    mx.canSupport.set(Feature.RelationsRecursion, ServerSupport.Stable);
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
      if (event.getId() === summaryId && event.getType() === 'm.room.encrypted')
        event['setClearData']({ clearEvent: { type: clear.type, content: clear.content } });
    });
  }
  engine?.start();
  if (!skip) room.processThreadRoots([mx.getEventMapper()(listedRoot(2))], true);
  const thread = room.getThread(rootId)!;
  // Alice read the thread up to ts 200.
  room.addReceipt(
    new MatrixEvent({
      type: 'm.receipt',
      room_id: roomId,
      content: { $read: { [ReceiptType.Read]: { [me]: { thread_id: rootId, ts: 200 } } } },
    })
  );
  const Card = ({ scrollRoot }: { scrollRoot: { current: Element } | undefined }) => (
    <div ref={useInitializeShownThread(roomId, cardId, scrollRoot)} />
  );
  let renderer: ReactTestRenderer | undefined;
  const render = (mode: 'visible' | 'hidden' = 'visible', scrollRoot?: { current: Element }) =>
    act(() => {
      const element = (
        <MatrixClientProvider value={mx}>
          {engine ? (
            <SyncEngineProvider engine={engine}>
              <Activity mode={mode}>
                <Card scrollRoot={scrollRoot} />
              </Activity>
            </SyncEngineProvider>
          ) : (
            <Activity mode={mode}>
              <Card scrollRoot={scrollRoot} />
            </Activity>
          )}
        </MatrixClientProvider>
      );
      if (renderer) renderer.update(element);
      // Node has no IntersectionObserver, so a mounted card counts as on screen.
      else renderer = create(element, { createNodeMock });
    });
  const unmount = () =>
    act(() => {
      renderer?.unmount();
      renderer = undefined;
    });
  const goLive = (previous = SyncState.Prepared) =>
    act(() => {
      mx.emit(ClientEvent.Sync, SyncState.Syncing, previous);
    });
  const settle = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(SHOWN_THREAD_DWELL_MS);
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    });
  return { mx, room, thread, requests, render, unmount, goLive, settle, engine, summaryId };
};

describe('useInitializeShownThread', () => {
  let support: FeatureSupport;
  let unregisterMotion: (() => void) | undefined;
  beforeEach(() => {
    vi.useFakeTimers();
    support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
  });
  afterEach(() => {
    unregisterMotion?.();
    unregisterMotion = undefined;
    vi.useRealTimers();
    Thread.hasServerSideSupport = support;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('loads a shown thread once after the first live sync', async () => {
    const f = fixture();
    // A summary-only thread already reflects its newest reply in counts and unread state.
    expect(f.thread.length).toBe(2);
    expect(getThreadUnread(f.thread, me)).toBe(true);
    expect(
      buildThreadRecord({ room: f.room, threadRootId: rootId, currentUserId: me }).status.isUnread
    ).toBe(true);

    f.render();
    await f.settle();
    expect(f.requests).toEqual([]);

    f.goLive();
    await f.settle();
    expect(f.thread.initialEventsFetched).toBe(true);
    const loaded = f.requests.length;
    expect(loaded).toBe(2);

    f.render();
    f.unmount();
    f.render();
    f.goLive(SyncState.Syncing);
    await f.settle();
    expect(f.requests).toHaveLength(loaded);

    // A live reply on the shown thread counts once and stays unread.
    await f.room.addLiveEvents([new MatrixEvent(message('$live', 400, bob, rootId))], {
      addToState: false,
    });
    await f.settle();
    expect(f.thread.length).toBe(3);
    expect(f.thread.replyToEvent?.getId()).toBe('$live');
    expect(getThreadUnread(f.thread, me)).toBe(true);
    expect(f.requests).toHaveLength(loaded);
    f.unmount();
  });

  it.each(['saved', 'fail', 'no bundle', 'standalone'] as const)(
    'dwells before loading a skipped card, with no empty SDK thread (%s)',
    async (mode) => {
      vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('ios');
      vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
      const list = Thread.hasServerSideListSupport;
      Thread.hasServerSideListSupport = FeatureSupport.Stable;
      const f = fixture(
        undefined,
        undefined,
        mode === 'standalone' ? '$standalone' : rootId,
        mode === 'standalone' ? 'saved' : mode
      );
      const signal = new AbortController().signal;
      try {
        await loadRoomThreads(f.room, undefined, signal, { resume: true, cutoff: 1000 });
        const older = readOlderThreads(f.room, { hasRow: () => true, signal, isSaved: () => true });
        await vi.advanceTimersByTimeAsync(5);
        await older;
        f.requests.length = 0;
        f.render();
        f.goLive();
        expect(f.requests).toEqual([]);
        expect(f.room.getThread(rootId)).toBeNull();
        await f.settle();
        if (mode === 'fail') {
          expect(f.requests).toEqual([expect.stringContaining('/event/')]);
          expect(f.room.getThread(rootId)).toBeNull();
          f.goLive(SyncState.Reconnecting);
          await f.settle();
        }
        if (mode === 'standalone' || mode === 'no bundle') {
          expect(f.requests).toHaveLength(mode === 'standalone' ? 0 : 1);
          expect(f.room.getThread(rootId)).toBeNull();
        } else {
          expect(f.room.getThread(rootId)?.rootEvent?.getId()).toBe(rootId);
          expect(f.room.getThread(rootId)?.initialEventsFetched).toBe(false);
          expect(f.requests.filter((path) => path.includes('/relations/'))).toHaveLength(0);
          await f.settle();
          expect(f.room.getThread(rootId)?.initialEventsFetched).toBe(true);
          expect(f.requests.filter((path) => path.includes('/event/'))).toHaveLength(
            mode === 'fail' ? 3 : 2
          );
          expect(f.requests.filter((path) => path.includes('/relations/'))).toHaveLength(1);
        }
      } finally {
        f.unmount();
        Thread.hasServerSideListSupport = list;
      }
    }
  );

  it('aborts skipped root fetches when the client stops', async () => {
    const list = Thread.hasServerSideListSupport;
    Thread.hasServerSideListSupport = FeatureSupport.Stable;
    const rootResponse = deferred<Response>();
    let transportSignal: AbortSignal | null | undefined;
    const f = fixture(undefined, undefined, rootId, 'saved', (signal) => {
      transportSignal = signal;
      signal?.addEventListener('abort', () => rootResponse.reject(signal.reason), { once: true });
      return rootResponse.promise;
    });
    const signal = new AbortController().signal;
    try {
      await loadRoomThreads(f.room, undefined, signal, { resume: true, cutoff: Infinity });
      const older = readOlderThreads(f.room, { hasRow: () => true, signal, isSaved: () => true });
      await vi.advanceTimersByTimeAsync(5);
      await older;
      const request = loadSkippedThread(f.room, rootId);
      const outcome = request?.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(transportSignal?.aborted).toBe(false);
      f.mx.stopClient();
      expect(transportSignal?.aborted).toBe(true);
      await outcome;
      expect(f.room.getThread(rootId)).toBeNull();
    } finally {
      rootResponse.resolve(
        new Response(JSON.stringify(listedRoot(2)), {
          headers: { 'Content-Type': 'application/json' },
        })
      );
      Thread.hasServerSideListSupport = list;
    }
  });

  it.each(['plain', 'encrypted'] as const)(
    'warms replies and %s summaries without a second relations request',
    async (mode) => {
      globalThis.indexedDB = new IDBFactory();
      resetCacheStoreForTesting();
      clearThreadSummarySharedState();
      vi.useRealTimers();
      const f = fixture(undefined, mode);
      const { sessionId } = f.engine!;
      try {
        f.render();
        f.goLive();
        await vi.waitFor(async () => {
          expect(f.thread.initialEventsFetched).toBe(true);
          const reply = await loadCachedThreadEvent(sessionId, roomId, rootId, '$summary-reply');
          expect(reply?.content?.body).toBe('$summary-reply');
          const summaries = await loadCachedThreadSummaries(sessionId, roomId);
          expect(summaries.get(rootId)?.summaryText).toBe('Warmed title');
        });
        expect(f.requests.filter((path) => path.includes('/relations/'))).toHaveLength(1);
        if (mode === 'encrypted') {
          const event = await loadCachedThreadEvent(sessionId, roomId, rootId, f.summaryId);
          expect(event?.type).toBe('m.room.encrypted');
          expect(event?.content?.body).toBeUndefined();
          const db = (await openCacheStore(sessionId))!;
          const count = db
            .transaction(THREAD_SUMMARIES_STORE)
            .objectStore(THREAD_SUMMARIES_STORE)
            .count();
          const plaintextRows = await new Promise((resolve) => {
            count.onsuccess = () => resolve(count.result);
          });
          expect(plaintextRows).toBe(0);
        }
      } finally {
        f.unmount();
        f.engine?.stop();
        clearThreadSummarySharedState();
      }
    }
  );

  // The viewport observer is shared across cards and persists between mounts.
  type Report = (card: Element, visible: boolean) => void;
  let report!: Report;
  const reportNear = new WeakMap<EventTarget, Report>();
  const stubObserver = () =>
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(
          callback: (entries: Array<Partial<IntersectionObserverEntry>>) => void,
          options?: IntersectionObserverInit
        ) {
          const change: Report = (target, visible) =>
            callback([{ target, isIntersecting: visible }]);
          if (options?.root) reportNear.set(options.root, change);
          else report = change;
        }

        observe = vi.fn();

        unobserve = vi.fn();
      }
    );

  it('loads only cards that stay on screen', async () => {
    stubObserver();
    const card = {} as Element;
    const f = fixture(() => card);
    const initialize = vi.spyOn(f.thread, 'initialize').mockReturnValue(undefined);
    f.render();
    f.goLive();
    await f.settle();
    // Rendered below the fold.
    expect(initialize).not.toHaveBeenCalled();

    act(() => report(card, true));
    act(() => report(card, false));
    await f.settle();
    expect(initialize).not.toHaveBeenCalled();

    act(() => report(card, true));
    await f.settle();
    expect(initialize).toHaveBeenCalledOnce();
    f.unmount();
  });

  it('waits out fast projected traversal without blocking another list or slow reading', async () => {
    stubObserver();
    const projectedList = () =>
      Object.assign(new EventTarget(), {
        scrollTop: 0,
        clientHeight: 100,
        hasAttribute: (name: string) => name === 'data-defer-fast-thread-inits',
      });
    const list = projectedList();
    const otherList = projectedList();
    const mount = (view: EventTarget) => {
      const element = {} as Element;
      const f = fixture(() => element);
      const initialize = vi.spyOn(f.thread, 'initialize').mockReturnValue(undefined);
      f.render('visible', { current: view as Element });
      f.goLive();
      return { element, initialize, unmount: f.unmount };
    };
    const top = mount(list);
    const otherTop = mount(otherList);
    const stays = mount(list);
    const passes = mount(list);
    const other = mount(otherList);
    const firstLane = deferred<void>();
    const secondLane = deferred<void>();
    top.initialize.mockReturnValue(firstLane.promise);
    otherTop.initialize.mockReturnValue(secondLane.promise);
    const advance = (ms: number) =>
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    const scroll = (view: typeof list, top: number) => {
      view.scrollTop = top;
      view.dispatchEvent(new Event('scroll'));
    };
    const dwell = SHOWN_THREAD_DWELL_MS;
    try {
      act(() => {
        report(top.element, true);
        report(otherTop.element, true);
      });
      advance(dwell);
      expect(top.initialize).toHaveBeenCalledOnce();
      expect(otherTop.initialize).toHaveBeenCalledOnce();
      expect(reportNear.has(list)).toBe(false);

      act(() => {
        scroll(list, 54);
        scroll(otherList, 10);
        reportNear.get(list)!(stays.element, true);
        reportNear.get(list)!(passes.element, true);
        reportNear.get(otherList)!(other.element, true);
      });
      const traverse = () => {
        // Each leg is shorter than the lead; distance still adds up when direction reverses.
        for (let i = 0; i < 10; i += 1) {
          advance(dwell / 10);
          act(() => scroll(list, i % 2 === 0 ? 0 : 54));
        }
      };
      traverse();
      expect(other.initialize).not.toHaveBeenCalled();
      // A lane frees up after the fast cards' dwell, but only the other list can use it.
      await act(async () => firstLane.resolve());
      expect(stays.initialize).not.toHaveBeenCalled();
      expect(other.initialize).toHaveBeenCalledOnce();
      act(() => reportNear.get(list)!(passes.element, false));

      for (let i = 0; i < 7; i += 1) {
        advance(dwell / 5);
        act(() => scroll(list, list.scrollTop + 5));
      }
      expect(stays.initialize).toHaveBeenCalledOnce();
      expect(passes.initialize).not.toHaveBeenCalled();

      act(() => reportNear.get(list)!(passes.element, true));
      traverse();
      expect(passes.initialize).not.toHaveBeenCalled();
      advance(dwell);
      expect(passes.initialize).toHaveBeenCalledOnce();
    } finally {
      [top, otherTop, stays, passes, other].forEach(({ unmount }) => void unmount());
      await act(async () => {
        firstLane.resolve();
        secondLane.resolve();
      });
    }
  });

  it('limits shown cards, drops stale work, and lets explicit opens bypass the queue', async () => {
    stubObserver();
    const cards = Array.from({ length: 5 }, () => {
      const element = {} as Element;
      const f = fixture(() => element);
      const initialize = vi.spyOn(f.thread, 'initialize').mockReturnValue(undefined);
      f.render();
      f.goLive();
      return { ...f, element, initialize };
    });
    const first = cards[0]!;
    const second = cards[1]!;
    const hidden = cards[2]!;
    const removed = cards[3]!;
    const waiting = cards[4]!;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    first.initialize.mockReturnValue(pending);
    second.initialize.mockReturnValue(pending);
    await first.settle();
    expect(cards.every(({ initialize }) => initialize.mock.calls.length === 0)).toBe(true);

    act(() => cards.forEach(({ element }) => report(element, true)));
    await first.settle();
    expect(cards.map(({ initialize }) => initialize.mock.calls.length)).toEqual([1, 1, 0, 0, 0]);

    unregisterMotion = registerNavigationMotion(() => true);
    act(() => report(hidden.element, false));
    removed.unmount();
    const Open = () => {
      useInitializeOpenThread(hidden.room, rootId);
      return null;
    };
    let opened!: ReactTestRenderer;
    act(() => {
      opened = create(<Open />);
    });
    expect(hidden.initialize).toHaveBeenCalledOnce();

    release();
    await first.settle();
    expect(waiting.initialize).not.toHaveBeenCalled();
    unregisterMotion();
    await first.settle();
    expect(cards.map(({ initialize }) => initialize.mock.calls.length)).toEqual([1, 1, 1, 0, 1]);

    act(() => opened.unmount());
    cards.forEach((card) => void card.unmount());
  });

  it.each([true, false])(
    'initializes and retries without rendering (IntersectionObserver: %s)',
    async (withObserver) => {
      if (withObserver) stubObserver();
      const f = fixture();
      const card = {} as Element;
      const rendered = vi.fn();
      const root = '$later';
      const Card = () => {
        rendered();
        return <div ref={useInitializeShownThread(roomId, root)} />;
      };
      const tree = () => (
        <MatrixClientProvider value={f.mx}>
          <Card />
        </MatrixClientProvider>
      );
      let renderer!: ReactTestRenderer;
      act(() => {
        renderer = create(tree(), { createNodeMock: () => card });
      });
      expect(rendered).toHaveBeenCalledOnce();
      if (withObserver) act(() => report(card, true));
      f.goLive();
      act(() => {
        f.room.processThreadRoots(
          [f.mx.getEventMapper()({ ...listedRoot(1), event_id: root })],
          true
        );
      });
      const initialize = vi.spyOn(f.room.getThread(root)!, 'initialize').mockReturnValue(undefined);
      expect(rendered).toHaveBeenCalledOnce();

      // An unrelated render now sees the same thread that arrived through ThreadEvent.New.
      const halfDwell = SHOWN_THREAD_DWELL_MS / 2;
      act(() => {
        vi.advanceTimersByTime(halfDwell);
      });
      expect(initialize).not.toHaveBeenCalled();
      act(() => renderer.update(tree()));
      act(() => {
        vi.advanceTimersByTime(halfDwell);
      });
      expect(initialize).toHaveBeenCalledOnce();
      await f.settle();
      expect(initialize).toHaveBeenCalledOnce();

      f.goLive(SyncState.Reconnecting);
      await f.settle();
      expect(initialize).toHaveBeenCalledTimes(2);
      f.goLive(SyncState.Reconnecting);
      act(() => renderer.unmount());
      await f.settle();
      expect(initialize).toHaveBeenCalledTimes(2);
      expect(rendered).toHaveBeenCalledTimes(2);
    }
  );

  it('observes a ref that attaches after an initially missing room appears in StrictMode', async () => {
    const f = fixture();
    const getRoom = vi.spyOn(f.mx, 'getRoom').mockReturnValue(null);
    const initialize = vi.spyOn(f.thread, 'initialize').mockReturnValue(undefined);
    const Card = () => {
      const ref = useInitializeShownThread(roomId, rootId);
      return f.mx.getRoom(roomId) ? <div ref={ref} /> : null;
    };
    const tree = () => (
      <StrictMode>
        <MatrixClientProvider value={f.mx}>
          <Card />
        </MatrixClientProvider>
      </StrictMode>
    );
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(tree(), { createNodeMock: () => ({}) });
    });
    f.goLive();
    await f.settle();
    expect(initialize).not.toHaveBeenCalled();
    getRoom.mockReturnValue(f.room);
    act(() => renderer.update(tree()));
    await f.settle();
    expect(initialize).toHaveBeenCalledOnce();
    act(() => renderer.unmount());
  });

  it('starts a fresh dwell after an Activity hides the card', () => {
    const f = fixture();
    const initialize = vi.spyOn(f.thread, 'initialize').mockReturnValue(undefined);
    const advance = (ms: number) =>
      act(() => {
        vi.advanceTimersByTime(ms);
      });
    f.render();
    f.goLive();
    advance(SHOWN_THREAD_DWELL_MS / 2);
    f.render('hidden');
    advance(SHOWN_THREAD_DWELL_MS);
    expect(initialize).not.toHaveBeenCalled();

    f.render();
    advance(SHOWN_THREAD_DWELL_MS - 1);
    expect(initialize).not.toHaveBeenCalled();
    advance(1);
    expect(initialize).toHaveBeenCalledOnce();
    f.unmount();
  });

  it('skips cards scrolled past and retries a failed load after reconnecting', async () => {
    const f = fixture();
    f.render();
    f.goLive();
    f.unmount();
    await f.settle();
    expect(f.requests).toEqual([]);

    const initialize = vi.spyOn(f.thread, 'initialize').mockReturnValue(undefined);
    f.render();
    await f.settle();
    expect(initialize).toHaveBeenCalledOnce();
    f.goLive(SyncState.Reconnecting);
    await f.settle();
    expect(initialize).toHaveBeenCalledTimes(2);
    f.unmount();
  });
});
