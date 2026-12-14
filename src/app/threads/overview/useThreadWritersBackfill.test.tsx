// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { createClient, MatrixEvent, MatrixEventEvent, Room } from 'matrix-js-sdk';
import { DecryptionError, type CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { Activity } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { deleteCacheStoreDb } from '../../event-store/cache/db';
import { registerEncryptedRoomCheck } from '../../event-store/cache/db/cacheStoreEncryption';
import { putLegacyRows } from '../../event-store/cache/db/__tests__/legacyRows';
import {
  deleteThreadEventFromCacheByEventId,
  loadCachedThreadEvent,
  loadLatestCachedThreadEventsBatch,
  saveThreadEventsToCache,
} from '../../event-store/cache/eventRepository';
import { createBackfillScheduler } from '../../event-store/engine/backfillScheduler';
import {
  collectThreadWriterIds,
  getThreadWriters,
  recordThreadWriters,
  useThreadWriters,
} from '../../event-store/threads/threadWriters';
import {
  clearThreadSummarySharedState,
  useThreadSummaryStateMap,
} from '../../event-store/threads/threadSummaryState';
import { afterNextPaint } from '../../lib/nextPaint';
import { setKnownMindroomAgents } from '../../matrix/protocol/agentTrustStore';
import { INTERACTION_IDLE_POLL_MS } from '../../navigation/interactionIdle';
import { registerNavigationMotion } from '../../navigation/motionState';
import type { ThreadRecord } from '../../event-store/threads/types';
import {
  useThreadWritersBackfill,
  type UseThreadWritersBackfillOptions,
} from './useThreadWritersBackfill';

vi.mock('../../event-store/cache/eventRepository', async (original) => {
  const repository = await original<typeof import('../../event-store/cache/eventRepository')>();
  return {
    ...repository,
    loadCachedThreadEvent: vi.fn(repository.loadCachedThreadEvent),
    loadLatestCachedThreadEventsBatch: vi.fn(repository.loadLatestCachedThreadEventsBatch),
  };
});
vi.mock('../../event-store/engine', async (original) => {
  const engine = await original<typeof import('../../event-store/engine')>();
  return { ...engine, useSyncEngine: () => ({ scheduler }) };
});

const scheduler = createBackfillScheduler();
const read = vi.mocked(loadLatestCachedThreadEventsBatch);
const sessionId = 'writers-session';
const roomId = '!room:example.org';
const rootId = '$thread';
const ownId = '@reader:example.org';
const middleId = '@middle:example.org';
const optionsFor = (ids: string[]): UseThreadWritersBackfillOptions => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ownId });
  return {
    room: new Room(roomId, mx, ownId),
    mx,
    sessionId,
    records: new Map(ids.map((id) => [id, { status: { replyCount: 2 } } as ThreadRecord])),
    fetchMissing: false,
    onApplyThreadRelations: vi.fn(),
    beginThreadCacheWrite: () => vi.fn(),
  };
};

const message = (event_id: string, sender: string, origin_server_ts: number) => ({
  room_id: roomId,
  type: 'm.room.message',
  event_id,
  sender,
  origin_server_ts,
  unsigned: {},
  content: { msgtype: 'm.text', body: 'Hello' },
});
const replies = [message('$middle-reply', middleId, 2), message('$latest-reply', ownId, 3)].map(
  (event) => ({
    ...event,
    content: { ...event.content, 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } },
  })
);
const repliesWithWake = replies.map((reply) =>
  reply.sender === middleId
    ? {
        ...reply,
        content: { ...reply.content, 'io.mindroom.silent_scheduled': true },
      }
    : reply
);

// Let both the scheduled start and any IndexedDB read it initiated complete.
const flushCacheRead = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      afterNextPaint(resolve);
    });
    await Promise.allSettled(
      read.mock.results.flatMap((result) => (result.type === 'return' ? [result.value] : []))
    );
  });

const expectWriters = async (room: Room) => {
  await vi.waitFor(() =>
    expect(getThreadWriters(room).get(rootId)).toEqual({
      senderIds: [ownId, middleId],
      complete: true,
    })
  );
  expect(room.getThread(rootId)).toBeNull();
};

afterEach(async () => {
  cleanup();
  clearThreadSummarySharedState(sessionId);
  setKnownMindroomAgents(ownId, new Set());
  read.mockReset();
  vi.mocked(loadCachedThreadEvent).mockReset();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await deleteCacheStoreDb(sessionId);
});

it.each(['IndexedDB', '/relations'])(
  'rebuilds completed People writers from %s on trust grant and revocation',
  async (source) => {
    const options = optionsFor([rootId]);
    const { room, mx } = options;
    options.fetchMissing = source === '/relations';
    const relations = vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: repliesWithWake });
    if (options.fetchMissing) {
      room.addKnownEvent(new MatrixEvent(message(rootId, ownId, 1)));
      options.onApplyThreadRelations = ({ rootId, events, relationSnapshotComplete }) => {
        recordThreadWriters(
          room,
          rootId,
          collectThreadWriterIds(events, rootId, room),
          relationSnapshotComplete === true
        );
      };
    } else {
      await saveThreadEventsToCache(sessionId, roomId, rootId, repliesWithWake);
    }
    renderHook(() => useThreadWritersBackfill(options));
    const first = renderHook(() => useThreadWriters(room));
    const second = renderHook(() => useThreadWriters(room));
    const expectComplete = (senderIds: string[]) =>
      waitFor(() => {
        expect(first.result.current.get(rootId)).toEqual({ senderIds, complete: true });
        expect(second.result.current).toBe(first.result.current);
      });
    await expectComplete([ownId, middleId]);

    act(() => setKnownMindroomAgents(ownId, new Set([middleId])));
    expect(first.result.current.size).toBe(0);
    expect(second.result.current.size).toBe(0);
    await expectComplete([ownId]);

    act(() => setKnownMindroomAgents(ownId, new Set()));
    await expectComplete([ownId, middleId]);
    expect(read).toHaveBeenCalledTimes(3);
    expect(relations).toHaveBeenCalledTimes(options.fetchMissing ? 3 : 0);
  }
);

it('does not reuse or apply a /relations request started under old trust', async () => {
  const options = { ...optionsFor([rootId]), fetchMissing: true };
  const { room, mx, onApplyThreadRelations } = options;
  room.addKnownEvent(new MatrixEvent(message(rootId, ownId, 1)));
  let finishOld!: (page: Awaited<ReturnType<typeof mx.fetchRelations>>) => void;
  const old = new Promise<Awaited<ReturnType<typeof mx.fetchRelations>>>((resolve) => {
    finishOld = resolve;
  });
  const relations = vi
    .spyOn(mx, 'fetchRelations')
    .mockReturnValueOnce(old)
    .mockResolvedValue({ chunk: repliesWithWake });
  renderHook(() => useThreadWritersBackfill(options));
  await vi.waitFor(() => expect(relations).toHaveBeenCalledOnce());

  act(() => setKnownMindroomAgents(ownId, new Set([middleId])));
  await vi.waitFor(() => expect(onApplyThreadRelations).toHaveBeenCalledOnce());
  expect(relations).toHaveBeenCalledTimes(2);
  expect(relations.mock.calls[0]?.[4]?.abortSignal?.aborted).toBe(true);
  await act(async () => finishOld({ chunk: [] }));
  expect(onApplyThreadRelations).toHaveBeenCalledOnce();
});

it('retries a queued writer backfill when Compact is hidden and revealed', async () => {
  const runningIds = ['$running-1', '$running-2'];
  const ids = [...runningIds, rootId];
  const options = { ...optionsFor(ids), fetchMissing: true };
  const { room, mx } = options;
  ids.forEach((id) => room.addKnownEvent(new MatrixEvent(message(id, ownId, 1))));
  options.onApplyThreadRelations = ({ rootId, events, relationSnapshotComplete }) => {
    recordThreadWriters(
      room,
      rootId,
      collectThreadWriterIds(events, rootId, room),
      relationSnapshotComplete === true
    );
  };
  let finishInFlight!: (page: Awaited<ReturnType<typeof mx.fetchRelations>>) => void;
  const inFlight = new Promise<Awaited<ReturnType<typeof mx.fetchRelations>>>((resolve) => {
    finishInFlight = resolve;
  });
  const relations = vi
    .spyOn(mx, 'fetchRelations')
    .mockReturnValueOnce(inFlight)
    .mockReturnValueOnce(inFlight)
    .mockImplementation(async (_roomId, id) => ({ chunk: id === rootId ? replies : [] }));
  function Backfill() {
    useThreadWritersBackfill(options);
    return null;
  }
  const tree = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>
      <Backfill />
    </Activity>
  );
  const view = render(tree('visible'));
  const queuedJob = () => scheduler.pendingJobs().find((job) => job.threadId === rootId);
  try {
    await waitFor(() => {
      expect(queuedJob()).toBeDefined();
      expect(relations.mock.calls.map(([, id]) => id)).toEqual(runningIds);
    });
    const queued = queuedJob();
    view.rerender(tree('hidden'));
    expect(queued?.signal.aborted).toBe(true);
    expect(queuedJob()).toBeUndefined();

    // Reveal before the cancelled requests' promise handlers can run.
    view.rerender(tree('visible'));
    const retry = queuedJob();
    await expect(queued?.promise).rejects.toMatchObject({ name: 'AbortError' });
    expect(retry).toBeDefined();
  } finally {
    await act(async () => finishInFlight({ chunk: [] }));
  }
  await expectWriters(room);
  expect(relations.mock.calls.filter(([, id]) => id === rootId)).toHaveLength(1);
});

it.each(['empty', 'partial'] as const)(
  'rechecks an initially %s thread on remount, then skips it once its writers are complete',
  async (initial) => {
    const options = optionsFor([rootId]);
    if (initial === 'partial') {
      await saveThreadEventsToCache(sessionId, roomId, rootId, replies.slice(1));
    }
    const first = renderHook(() => useThreadWritersBackfill(options));
    await flushCacheRead();
    expect(read).toHaveBeenCalledExactlyOnceWith(sessionId, roomId, [rootId], 200);
    const cached = await read.mock.results[0]?.value;
    expect(cached?.get(rootId)?.events).toHaveLength(initial === 'partial' ? 1 : 0);
    first.unmount();

    // Another tab's database writes don't go through this tab's repository.
    await putLegacyRows(sessionId, roomId, {
      events: replies.map((rawEvent) => ({ scope: rootId, rawEvent })),
    });
    const reopened = renderHook(() => useThreadWritersBackfill(options));
    await flushCacheRead();
    expect(read).toHaveBeenCalledTimes(2);
    await expectWriters(options.room);
    reopened.unmount();

    renderHook(() => useThreadWritersBackfill(options));
    await flushCacheRead();
    expect(read).toHaveBeenCalledTimes(2);
  }
);

it('retries a rejected cache read on remount', async () => {
  await saveThreadEventsToCache(sessionId, roomId, rootId, replies);
  read.mockRejectedValueOnce(new Error('Transient IndexedDB failure'));
  const options = optionsFor([rootId]);
  const view = renderHook(() => useThreadWritersBackfill(options));
  await flushCacheRead();
  expect(read).toHaveBeenCalledOnce();
  expect(getThreadWriters(options.room).has(rootId)).toBe(false);
  view.unmount();

  renderHook(() => useThreadWritersBackfill(options));
  await flushCacheRead();
  expect(read).toHaveBeenCalledTimes(2);
  await expectWriters(options.room);
});

it('keeps workflow answer writers but excludes titles and redacted replies in the encrypted cache', async () => {
  const options = optionsFor([rootId]);
  const { mx, room } = options;
  vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
  const ada = '@ada:example.org';
  const relation = { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } };
  const encryptedReply = (id: string, sender: string, ts: number) => ({
    ...message(id, sender, ts),
    type: 'm.room.encrypted',
    content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: id, ...relation },
  });
  await saveThreadEventsToCache(sessionId, roomId, rootId, [
    encryptedReply('$answer', ada, 2),
    encryptedReply('$title', '@mindroom_router:example.org', 3),
    encryptedReply('$redacted', '@ben:example.org', 4),
  ]);
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    if (!event.isEncrypted()) return;
    await Promise.resolve();
    if (event.getId() === '$answer') {
      event['setClearData']({
        clearEvent: { type: 'io.mindroom.workflow_answer', content: { option: 'Yes' } },
      });
      return;
    }
    const isTitle = event.getId() === '$title';
    event['setClearData']({
      clearEvent: {
        type: 'm.room.message',
        content: isTitle
          ? {
              msgtype: 'm.notice',
              body: 'A title',
              'io.mindroom.thread_summary': { version: 1, summary: 'A title' },
            }
          : { msgtype: 'm.text', body: 'Hello' },
      },
    });
    // Only the SDK event knows about the redaction, not the cached wire reply.
    if (event.getId() === '$redacted') vi.spyOn(event, 'isRedacted').mockReturnValue(true);
  });

  renderHook(() => useThreadWritersBackfill(options));
  await flushCacheRead();
  await vi.waitFor(() =>
    expect(getThreadWriters(room).get(rootId)).toEqual({ senderIds: [ada], complete: true })
  );
  expect(room.getThread(rootId)).toBeNull();
});

it.each(['ready', 'late key', 'unmounted', 'redacted'])(
  'recovers a title outside the overview cache tail (%s)',
  async (scenario) => {
    const options = optionsFor([rootId]);
    const { mx, room } = options;
    mx.store.storeRoom(room);
    vi.spyOn(room, 'hasEncryptionStateEvent').mockReturnValue(true);
    const relations = vi.spyOn(mx, 'fetchRelations');
    const clientDecrypted = vi.fn();
    mx.on(MatrixEventEvent.Decrypted, clientDecrypted);
    const stopEncryption = registerEncryptedRoomCheck(sessionId, () => true);
    const relation = { 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } };
    const titleId = '$older-title';
    const title = {
      ...message(titleId, ownId, 1),
      type: 'm.room.encrypted',
      content: { session_id: 'title-session', ciphertext: 'encrypted-title', ...relation },
    };
    const pending = new Set<MatrixEvent>();
    let hasKey = scenario === 'ready';
    const decryptEvent: CryptoBackend['decryptEvent'] = async (event) => {
      if (!hasKey) {
        pending.add(event);
        throw new DecryptionError(
          DecryptionFailureCode.HISTORICAL_MESSAGE_NO_KEY_BACKUP,
          'Unavailable'
        );
      }
      pending.delete(event);
      return {
        clearEvent: {
          type: 'm.room.message',
          content: {
            ...relation,
            msgtype: 'm.notice',
            body: 'Older cached title',
            'io.mindroom.thread_summary': { version: 1, summary: 'Older cached title' },
          },
        },
      };
    };
    const crypto = {
      decryptEvent,
      eventDecryptor: {
        getEventsPendingRoomKey: () => [...pending],
        removeEventFromPendingList: (event: MatrixEvent) => pending.delete(event),
      },
    };
    Object.assign(mx, { cryptoBackend: crypto });
    try {
      await saveThreadEventsToCache(sessionId, roomId, rootId, [
        title,
        ...Array.from({ length: 32 }, (_, i) => ({
          ...message(`$newer-${i}`, middleId, i + 2),
          content: { msgtype: 'm.text', body: 'Reply', ...relation },
        })),
      ]);
      const tail = await read(sessionId, roomId, [rootId], 32);
      expect(tail.get(rootId)?.events).toHaveLength(32);
      expect(tail.get(rootId)?.events.map((event) => event.event_id)).not.toContain(titleId);
      const view = renderHook(() => {
        useThreadWritersBackfill(options);
        return useThreadSummaryStateMap({ sessionId, roomId }).get(rootId)?.summaryText;
      });
      await flushCacheRead();
      await waitFor(() => expect(getThreadWriters(room).get(rootId)?.complete).toBe(true));
      if (scenario !== 'ready') {
        expect(view.result.current).toBeUndefined();
        expect.soft([...pending].map((event) => event.getId())).toEqual([titleId]);
      }
      if (scenario === 'unmounted') {
        view.unmount();
        expect(pending.size).toBe(0);
        return;
      }
      if (scenario === 'redacted')
        await deleteThreadEventFromCacheByEventId(sessionId, roomId, titleId);
      if (scenario !== 'ready') {
        hasKey = true;
        await act(async () => {
          for (const event of [...pending]) {
            await event.attemptDecryption(crypto as unknown as CryptoBackend);
          }
        });
      }
      if (scenario === 'redacted') {
        const loadTitle = vi.mocked(loadCachedThreadEvent);
        expect(loadTitle).toHaveBeenCalledExactlyOnceWith(sessionId, roomId, rootId, titleId);
        await act(async () => {
          await loadTitle.mock.results[0]?.value;
        });
        expect(view.result.current).toBeUndefined();
      } else {
        await waitFor(() => expect(view.result.current).toBe('Older cached title'));
      }
      expect(pending.size).toBe(0);
      expect(relations).not.toHaveBeenCalled();
      expect(clientDecrypted).not.toHaveBeenCalled();
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      stopEncryption();
    }
  }
);

it.each([
  { people: 'already open', active: true },
  { people: 'opened later', active: false },
])('falls back to /relations on cache rejection with People $people', async ({ active }) => {
  read.mockRejectedValueOnce(new Error('Transient IndexedDB failure'));
  const options = { ...optionsFor([rootId]), fetchMissing: active };
  vi.spyOn(options.room, 'findEventById').mockReturnValue(
    new MatrixEvent(message(rootId, ownId, 1))
  );
  const relations = vi.spyOn(options.mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  const view = renderHook(useThreadWritersBackfill, { initialProps: options });
  await flushCacheRead();
  if (!active) {
    expect(relations).not.toHaveBeenCalled();
    view.rerender({ ...options, fetchMissing: true });
  }
  await vi.waitFor(() =>
    expect(relations).toHaveBeenCalledExactlyOnceWith(
      roomId,
      rootId,
      null,
      null,
      expect.any(Object)
    )
  );
  expect(read).toHaveBeenCalledOnce();
});

it.each(['resume', 'abort'])('yields during writer extraction before %s', async (action) => {
  vi.useFakeTimers();
  const unprocessed = '$later';
  const options = optionsFor([rootId, unprocessed]);
  const processed = new Set<string>();
  vi.spyOn(performance, 'now').mockImplementation(() => processed.size * 13);
  const page = (id: string) => ({
    get events() {
      processed.add(id);
      return [
        {
          ...message(`${id}-reply`, middleId, 2),
          content: { 'm.relates_to': { rel_type: 'm.thread', event_id: id } },
        },
      ];
    },
    hasMoreBefore: false,
    relationSnapshotComplete: true,
  });
  read.mockImplementation(async (_session, _room, ids) => new Map(ids.map((id) => [id, page(id)])));
  const view = renderHook(() => useThreadWritersBackfill(options));
  await act(async () => {
    vi.advanceTimersToNextFrame();
    await vi.advanceTimersByTimeAsync(1);
  });
  expect([...processed]).toEqual([rootId]);
  if (action === 'abort') view.unmount();
  await act(async () => vi.runAllTimersAsync());
  if (action === 'abort') {
    expect([...getThreadWriters(options.room).keys()]).toEqual([rootId]);
    expect([...processed]).toEqual([rootId]);

    renderHook(() => useThreadWritersBackfill(options));
    await act(async () => vi.runAllTimersAsync());
  }
  expect(read.mock.calls.map(([, , ids]) => ids)).toEqual(
    action === 'abort' ? [[rootId, unprocessed], [unprocessed]] : [[rootId, unprocessed]]
  );
  expect([...getThreadWriters(options.room).keys()]).toEqual([rootId, unprocessed]);
});

it('waits for navigation on room open and between 16-thread batches in StrictMode', async () => {
  vi.useFakeTimers();
  let moving = true;
  const unregister = registerNavigationMotion(() => moving);
  try {
    const ids = Array.from({ length: 17 }, (_, i) => `$thread-${i}`);
    const options = optionsFor(ids);
    const { room } = options;
    read.mockResolvedValue(new Map<string, never>());
    let finishRead!: (pages: Map<string, never>) => void;
    read.mockReturnValueOnce(
      new Promise((resolve) => {
        finishRead = resolve;
      })
    );
    const first = renderHook<void, UseThreadWritersBackfillOptions>(useThreadWritersBackfill, {
      initialProps: { ...options, records: new Map<string, ThreadRecord>() },
      reactStrictMode: true,
    });
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(read).not.toHaveBeenCalled();
    // The first records arrive after the frame. Use the queued task rather than wait another frame.
    first.rerender(options);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(read).not.toHaveBeenCalled();
    moving = false;
    await act(async () => vi.advanceTimersByTimeAsync(INTERACTION_IDLE_POLL_MS));
    expect(read.mock.calls).toEqual([[options.sessionId, room.roomId, ids.slice(0, 16), 200]]);
    moving = true;
    await act(async () => {
      finishRead(new Map<string, never>());
    });
    expect(read).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(read).toHaveBeenCalledOnce();
    moving = false;
    await act(async () => vi.advanceTimersByTimeAsync(INTERACTION_IDLE_POLL_MS));
    expect(read.mock.calls).toEqual([
      [sessionId, room.roomId, ids.slice(0, 16), 200],
      [sessionId, room.roomId, ids.slice(16), 200],
    ]);

    first.rerender({ ...options, records: new Map(options.records) });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    unregister();
    vi.useRealTimers();
  }
});
