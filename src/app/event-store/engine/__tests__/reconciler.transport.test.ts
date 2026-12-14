import { createClient, MatrixEvent, Room, type IEvent } from 'matrix-js-sdk';
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBackfillScheduler } from '../backfillScheduler';
import { scheduleReconcile } from '../reconciler';
import {
  beginThreadReconcileContinuation,
  deleteCacheStoreDb,
  loadCachedThreadEvent,
  loadThreadReconcileContinuation,
  saveThreadEventsToCacheCommitted,
} from '../../cache/db';
import { persistThreadEventCacheSnapshotCommitted } from '../../cache/eventRepository';

const ROOM_ID = '!room:example.org';
const ROOT_ID = '$root';
const REPLY_ID = '$reply';
const DEADLINE_MS = 15_000;
const reply: Partial<IEvent> = {
  event_id: REPLY_ID,
  room_id: ROOM_ID,
  sender: '@alice:example.org',
  type: 'm.room.message',
  origin_server_ts: 1,
  content: {
    body: 'Sent',
    msgtype: 'm.text',
    'm.relates_to': { rel_type: 'm.thread', event_id: ROOT_ID },
  },
};
const json = (chunk: Partial<IEvent>[]) =>
  new Response(JSON.stringify({ chunk }), { headers: { 'Content-Type': 'application/json' } });
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
});

describe('omitted reply verification', () => {
  const redacted: Partial<IEvent> = {
    ...reply,
    content: {},
    unsigned: {
      redacted_because: {
        event_id: '$redaction',
        type: 'm.room.redaction',
        redacts: REPLY_ID,
      } as IEvent,
    },
  };

  const setupOmittedReply = async (
    sessionId: string,
    fetchReply: (signal: AbortSignal) => Promise<Response> = async () => Response.json(redacted)
  ) => {
    const fetchFn = vi.fn(async (url: string | URL | Request, options?: RequestInit) => {
      const request = new URL(String(url));
      const path = decodeURIComponent(request.pathname);
      if (path.endsWith(`/rooms/${ROOM_ID}/event/${REPLY_ID}`)) return fetchReply(options!.signal!);
      if (!path.endsWith(`/rooms/${ROOM_ID}/relations/${ROOT_ID}`)) {
        throw new Error(`Unexpected request: ${path}`);
      }
      if (request.searchParams.has('from')) {
        return Response.json(
          { errcode: 'M_UNKNOWN_TOKEN', error: 'Expired cursor' },
          { status: 400 }
        );
      }
      return json([]);
    });
    const mx = createClient({ baseUrl: 'http://127.0.0.1', userId: '@alice:example.org', fetchFn });
    const room = new Room(ROOM_ID, mx, '@alice:example.org');
    mx.store.storeRoom(room);
    const scheduler = createBackfillScheduler({ mx, maxConcurrent: 1 });
    const persistRepair = vi.fn(persistThreadEventCacheSnapshotCommitted);
    const onRepaired = vi.fn();
    let result: ReturnType<typeof scheduleReconcile> | undefined;
    cleanups.push(async () => {
      scheduler.abortAll();
      mx.http.abort();
      await result?.catch(() => undefined);
      await deleteCacheStoreDb(sessionId);
    });
    await saveThreadEventsToCacheCommitted(sessionId, ROOM_ID, ROOT_ID, [reply]);
    const reload = () => loadCachedThreadEvent(sessionId, ROOM_ID, ROOT_ID, REPLY_ID);
    const cached = (await reload())!;
    const reconcile = (hydrated = new MatrixEvent(cached)) => {
      result = scheduleReconcile({
        mx,
        room,
        roomId: ROOM_ID,
        threadId: ROOT_ID,
        sessionId,
        scheduler,
        persistRepair,
        onRepaired,
        cachedPage: {
          cacheCoverage: { eventCount: 1, relationSnapshotComplete: true, tailLoaded: true },
          events: [cached],
          hydratedEvents: [hydrated],
          hasMoreBefore: false,
        },
      });
      return result;
    };
    const requests = () => fetchFn.mock.calls.map(([url]) => new URL(String(url)));
    return { room, scheduler, reconcile, reload, persistRepair, onRepaired, requests };
  };

  it('scrubs an omitted reply on disk even when its hydrated live instance is redacted', async () => {
    const { room, reconcile, reload, requests } = await setupOmittedReply('omitted-stale-row');
    const live = new MatrixEvent(redacted);
    vi.spyOn(room, 'findEventById').mockImplementation((id) =>
      id === REPLY_ID ? live : undefined
    );
    expect(live.isRedacted()).toBe(true);
    expect((await reload())?.content?.body).toBe('Sent');

    await expect(reconcile(live)).resolves.toMatchObject({ repaired: true, durable: true });
    expect(requests().map((url) => decodeURIComponent(url.pathname))).toEqual([
      expect.stringMatching(/\/relations\/\$root$/),
      expect.stringMatching(/\/event\/\$reply$/),
    ]);
    const cached = await reload();
    expect(cached?.unsigned?.redacted_because?.redacts).toBe(REPLY_ID);
    expect(cached?.content).not.toHaveProperty('body');
  });

  it('verifies after a rejected cursor and an empty head drain without stamping the cache start', async () => {
    const sessionId = 'omitted-expired-cursor';
    const { reconcile, reload, persistRepair, requests } = await setupOmittedReply(sessionId);
    await beginThreadReconcileContinuation(sessionId, ROOM_ID, ROOT_ID, {
      generation: 'saved',
      startedAt: 1,
      nextToken: 'expired',
      overlapEventIds: [REPLY_ID],
    });

    await expect(reconcile()).resolves.toMatchObject({
      repaired: true,
      durable: true,
      iterations: 2,
    });
    expect(requests().map((url) => url.searchParams.get('from'))).toEqual(['expired', null, null]);
    expect(persistRepair.mock.calls[0]?.[0].beforeTokenForEarliest).toBeUndefined();
    expect((await reload())?.unsigned?.redacted_because?.redacts).toBe(REPLY_ID);
    expect(await loadThreadReconcileContinuation(sessionId, ROOM_ID, ROOT_ID)).toBeUndefined();
  });

  it('cancels a stalled by-ID transport request and frees the slot without applying a repair', async () => {
    const fetchReply = vi.fn(
      (signal: AbortSignal) =>
        new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
    );
    const { scheduler, reconcile, reload, onRepaired, persistRepair } = await setupOmittedReply(
      'omitted-cancel',
      fetchReply
    );
    const result = reconcile();
    await vi.waitFor(() => expect(fetchReply).toHaveBeenCalledOnce());
    const queued = scheduler.enqueue({
      roomId: '!other:example.org',
      kind: 'reconcile',
      priority: 0,
      execute: async () => 'next',
    });
    expect(scheduler.abort(ROOM_ID, ROOT_ID, 'reconcile')).toBe(true);

    await expect(result).resolves.toMatchObject({ aborted: true, repaired: false });
    await expect(queued).resolves.toBe('next');
    expect(fetchReply.mock.calls[0]?.[0].aborted).toBe(true);
    expect(persistRepair).not.toHaveBeenCalled();
    expect(onRepaired).not.toHaveBeenCalled();
    expect((await reload())?.content?.body).toBe('Sent');
  });
});

const setup = (heldAttempts: number) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const signals: AbortSignal[] = [];
  const fetchFn = vi.fn(async (_url: string | URL | Request, options?: RequestInit) => {
    if (signals.length >= heldAttempts) return json([reply]);
    const signal = options!.signal!;
    signals.push(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
        once: true,
      });
    });
  });
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId: '@alice:example.org',
    fetchFn,
  });
  const room = new Room(ROOM_ID, mx, '@alice:example.org');
  mx.store.storeRoom(room);
  const scheduler = createBackfillScheduler({ mx, maxConcurrent: 1 });
  const sessionId = `transport-${heldAttempts}`;
  const results: Promise<unknown>[] = [];
  const reconcile = (onRepaired = vi.fn()) => {
    const result = scheduleReconcile({
      mx,
      room,
      roomId: ROOM_ID,
      threadId: ROOT_ID,
      sessionId,
      scheduler,
      onRepaired,
    });
    results.push(result.catch(() => undefined));
    return result;
  };
  cleanups.push(async () => {
    scheduler.abortAll();
    mx.http.abort();
    await Promise.all(results);
    await deleteCacheStoreDb(sessionId);
  });
  return { mx, room, scheduler, reconcile, fetchFn, signals, sessionId };
};

describe('reconciliation transport recovery', () => {
  it('aborts a stalled HTTP request and repairs every coalesced observer on one fresh retry', async () => {
    const { reconcile, signals, fetchFn } = setup(1);
    const firstObserver = vi.fn();
    const currentObserver = vi.fn();
    const first = reconcile(firstObserver);
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
    const reopened = reconcile(currentObserver);
    await vi.advanceTimersByTimeAsync(DEADLINE_MS);
    expect(signals[0]!.aborted).toBe(true);
    await expect(reopened).resolves.toMatchObject({ repaired: true, aborted: false });
    await first;
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(
      currentObserver.mock.calls[0]![0].some(
        (event: { getId(): string }) => event.getId() === '$reply'
      )
    ).toBe(true);
    expect(firstObserver).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'bounds retries and permits a fresh reopen (saved cursor: %s)',
    async (savedCursor) => {
      const { reconcile, scheduler, fetchFn, signals, sessionId } = setup(2);
      if (savedCursor)
        await beginThreadReconcileContinuation(sessionId, ROOM_ID, ROOT_ID, {
          generation: 'saved',
          startedAt: 1,
          nextToken: 'older',
          overlapEventIds: [],
        });
      const first = reconcile();
      await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
      const otherJob = vi.fn(async () => 'next');
      const queued = scheduler.enqueue({
        roomId: '!other:example.org',
        kind: 'reconcile',
        priority: 0,
        execute: otherJob,
      });
      await vi.advanceTimersByTimeAsync(DEADLINE_MS * 2);
      expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
      await expect(first).resolves.toMatchObject({ repaired: false });
      await expect(queued).resolves.toBe('next');
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(
        fetchFn.mock.calls.slice(0, 2).map(([url]) => new URL(String(url)).searchParams.get('from'))
      ).toEqual(savedCursor ? ['older', 'older'] : [null, null]);
      await expect(reconcile()).resolves.toMatchObject({ repaired: true });
    }
  );

  it('cancels an in-flight HTTP request on scheduler abort without retrying', async () => {
    const { reconcile, scheduler, fetchFn, signals } = setup(1);
    const result = reconcile();
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
    scheduler.abortAll();
    await vi.advanceTimersByTimeAsync(0);
    expect(signals[0]!.aborted).toBe(true);
    await result.catch(() => undefined);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
