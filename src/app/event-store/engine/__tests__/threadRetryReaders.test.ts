// @vitest-environment node

import {
  DeviceId,
  EncryptionSettings,
  OlmMachine,
  RoomId,
  UserId,
  initAsync,
} from '@matrix-org/matrix-sdk-crypto-wasm';
import {
  createClient,
  EventTimelineSet,
  MatrixEvent,
  MatrixEventEvent,
  MemoryStore,
  RelationType,
  Room,
  type IEvent,
} from 'matrix-js-sdk';
import type { CryptoBackend } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import 'fake-indexeddb/auto';
import { createElement } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import type { HydratedThreadCachePage } from '../../threads/types';
import { hydrateThreadFromCache } from '../../../threads/open/threadOpenCacheController';
import { runThreadOpenCacheFirst } from '../../../threads/open/threadOpenCacheFirst';
import { keepRecoveredEventsInLoadedSpan } from '../../../threads/open/useThreadGapRecovery';
import { useThreadTimelineState } from '../../../timeline/useThreadTimelineState';
import {
  captureCacheStoreWriteLease,
  readCachedThreadSnapshot,
  saveThreadEventsToCacheCommitted,
} from '../../cache/db';
import {
  canPersistDecryptedEvent,
  decryptDetachedEvents,
  persistThreadEventCacheSnapshotCommitted,
  rememberEventCacheWriteLease,
} from '../../cache/eventRepository';
import { aggregateCachedRelationEvents } from '../../cache/eventCacheEditUtils';
import { deleteCacheStoreDb } from '../../cache/db/cacheStoreDb';
import { buildThreadCacheCoverage } from '../../cache/threadCacheCoverage';
import { getThreadOpenSeedSnapshot } from '../../cache/threadOpenSeedCache';
import { createBackfillScheduler } from '../backfillScheduler';
import { scheduleReconcile, type ScheduleReconcileArgs } from '../reconciler';
import { createSyncEngine } from '../syncEngine';
import { enqueueThreadApprovalBackfill } from '../threadApprovalBackfill';

const ROOM = '!retry:example.org';
const ROOT = '$retry-root';
const REPLY = '$retry-reply';
const SENDER = '@retry-sender:example.org';
const VIEWER = '@retry-viewer:example.org';
const RELATION = { rel_type: 'm.thread', event_id: ROOT };

const gate = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const fixture = async () => {
  await initAsync();
  const sender = await OlmMachine.initialize(new UserId(SENDER), new DeviceId('SENDER'));
  const roomId = new RoomId(ROOM);
  await sender.shareRoomKey(roomId, [], new EncryptionSettings());
  const ciphertext = JSON.parse(
    await sender.encryptRoomEvent(
      roomId,
      'm.room.message',
      JSON.stringify({ msgtype: 'm.text', body: 'invented reply', 'm.relates_to': RELATION })
    )
  ) as Record<string, unknown>;
  const keySession = ciphertext.session_id;
  if (typeof keySession !== 'string') throw new Error('Missing fixture session');
  const reply = {
    event_id: REPLY,
    sender: SENDER,
    room_id: ROOM,
    origin_server_ts: Date.now(),
    type: 'm.room.encrypted',
    content: { ...ciphertext, 'm.relates_to': RELATION },
    unsigned: { age: 30, transaction_id: 'invented-transaction' },
  } satisfies Partial<IEvent>;
  const root = {
    event_id: ROOT,
    sender: SENDER,
    room_id: ROOM,
    origin_server_ts: reply.origin_server_ts - 1,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'invented root' },
  } satisfies Partial<IEvent>;
  const replies: Partial<IEvent>[] = [reply];
  const olderReplies: Partial<IEvent>[] = [];
  let fetches = 0;
  let beforeRelations: (() => Promise<void>) | undefined;
  const mx = createClient({
    baseUrl: 'https://retry.example.org',
    userId: VIEWER,
    deviceId: 'VIEWER',
    accessToken: 'invented-token',
    store: new MemoryStore(),
    fetchFn: async (input) => {
      const url = new URL(String(input));
      const path = decodeURIComponent(url.pathname);
      if (path.includes(`/rooms/${ROOM}/relations/${ROOT}`)) {
        fetches += 1;
        await beforeRelations?.();
        if (olderReplies.length && url.searchParams.get('from') === 'older') {
          return Response.json({ chunk: olderReplies });
        }
        return Response.json({
          chunk: replies,
          next_batch: path.endsWith(ROOT) ? 'older' : undefined,
        });
      }
      if (path.endsWith('/keys/upload')) return Response.json({ one_time_key_counts: {} });
      if (path.endsWith('/keys/query')) return Response.json({ device_keys: {} });
      if (path.endsWith('/room_keys/version')) {
        return Response.json({ errcode: 'M_NOT_FOUND' }, { status: 404 });
      }
      throw new Error(`Unexpected invented fixture request: ${path}`);
    },
  });
  const installedRoom = () => {
    const room = new Room(ROOM, mx, VIEWER, { timelineSupport: true });
    room.currentState.setStateEvents([
      new MatrixEvent({
        room_id: ROOM,
        event_id: '$encryption',
        sender: SENDER,
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      }),
    ]);
    mx.store.storeRoom(room);
    return room;
  };
  const room = installedRoom();
  const scheduler = createBackfillScheduler({ mx });
  const engine = createSyncEngine({ mx });
  const { sessionId } = engine;
  await mx.initRustCrypto({ useIndexedDB: false });
  const crypto = mx.getCrypto();
  if (!crypto) throw new Error('Missing fixture crypto');
  const { eventDecryptor } = crypto as unknown as {
    eventDecryptor: { getEventsPendingRoomKey(roomId: string, sessionId: string): MatrixEvent[] };
  };
  const pending = () => eventDecryptor.getEventsPendingRoomKey(ROOM, keySession);
  const holdAttempt = () => {
    const hold = gate();
    const backend = crypto as unknown as CryptoBackend;
    const decryptEvent = backend.decryptEvent.bind(backend);
    const spy = vi.spyOn(backend, 'decryptEvent').mockImplementation(async (event) => {
      try {
        return await decryptEvent(event);
      } finally {
        // Keep the MatrixEvent in flight while the real Rust result waits for render.
        await hold.promise;
      }
    });
    return () => {
      spy.mockRestore();
      hold.resolve();
    };
  };
  const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded');
  const settle = async () => {
    await Promise.all(decrypt.mock.results.map(({ value }) => value));
    const waiters = pending();
    await Promise.all(waiters.map((event) => event.getDecryptionPromise()));
    expect(waiters.every((event) => event.isDecryptionFailure())).toBe(true);
    return waiters;
  };
  const lateKey = async () => {
    const waiters = pending();
    await crypto.importRoomKeysAsJson(
      await sender.exportRoomKeys((session) => session.sessionId === keySession)
    );
    await vi.waitFor(() => {
      expect(pending()).toHaveLength(0);
      expect(waiters.map((event) => event.getContent().body)).toEqual(
        waiters.map(() => 'invented reply')
      );
    });
  };
  const cache = (expectedReplyCount = 1) => {
    const complete = olderReplies.length === 0;
    return saveThreadEventsToCacheCommitted(
      sessionId,
      ROOM,
      ROOT,
      structuredClone([reply, ...olderReplies]),
      structuredClone(root),
      complete ? null : 'cached-before',
      true,
      complete,
      expectedReplyCount,
      complete
    );
  };
  const read = (currentRoom = room, isCurrentThread = () => true) =>
    hydrateThreadFromCache({ mx, room: currentRoom, sessionId, isCurrentThread }, ROOT);
  const approval = () => enqueueThreadApprovalBackfill(mx, scheduler, ROOM, ROOT);
  const onRepaired = vi.fn();
  const persistRepair = vi.fn(persistThreadEventCacheSnapshotCommitted);
  const reconcile = (
    cachedPage: HydratedThreadCachePage = {
      rootEvent: root,
      events: [reply],
      hasMoreBefore: false,
      cacheCoverage: { eventCount: 2, tailLoaded: false, relationSnapshotComplete: false },
    },
    observe: ScheduleReconcileArgs['onRepaired'] = onRepaired
  ) =>
    scheduleReconcile({
      mx,
      room,
      roomId: ROOM,
      sessionId,
      threadId: ROOT,
      scheduler,
      cachedPage,
      onRepaired: observe,
      persistRepair,
    });
  return {
    mx,
    room,
    reply,
    replies,
    olderReplies,
    pending,
    settle,
    lateKey,
    cache,
    read,
    approval,
    reconcile,
    onRepaired,
    persistRepair,
    installedRoom,
    holdAttempt,
    scheduler,
    sessionId,
    clear: () => engine.offline.clear(ROOM),
    fetches: () => fetches,
    deferRelations: (gate: () => Promise<void>) => {
      beforeRelations = gate;
    },
    close: async () => {
      scheduler.abortAll();
      engine.stop();
      mx.stopClient();
      sender.close();
      roomId.free();
      await deleteCacheStoreDb(sessionId);
    },
  };
};

it.each(['cache', 'approval', 'reconcile'] as const)(
  'reoffers its own real Rust retry on sequential %s reads and receives the late key',
  async (reader) => {
    const f = await fixture();
    try {
      if (reader === 'cache') expect(await f.cache()).toBe(true);
      const read = async () => {
        if (reader === 'cache') {
          const result = await f.read();
          expect(result?.hydratedEvents?.some((event) => event.getId() === REPLY)).toBe(true);
          return;
        }
        if (reader === 'approval') {
          const result = await f.approval();
          expect(result.error).toBeUndefined();
          expect(result.events.map((event) => event.getId())).toEqual([REPLY]);
          return;
        }
        expect(await f.reconcile()).toMatchObject({ repaired: false, fetchedCount: 1 });
        expect(f.onRepaired).not.toHaveBeenCalled();
        expect(f.persistRepair).not.toHaveBeenCalled();
      };
      await read();
      const first = await f.settle();
      expect(first).toHaveLength(1);
      const waiter = first[0]!;
      const timestamp = waiter.localTimestamp;
      const retried = vi.fn();
      waiter.on(MatrixEventEvent.Decrypted, retried);
      for (const age of [55, 99]) {
        f.replies[0] = { ...f.reply, unsigned: { ...f.reply.unsigned, age } };
        await read();
        const pending = await f.settle();
        expect(pending).toHaveLength(1);
        expect(pending[0] === waiter).toBe(true);
        expect(waiter.localTimestamp).toBe(timestamp);
      }
      expect(retried).toHaveBeenCalledTimes(2);
      expect(f.fetches()).toBe(reader === 'cache' ? 0 : 3);
      expect(f.room.findEventById(REPLY)).toBeUndefined();
      await f.lateKey();
    } finally {
      await f.close();
    }
  }
);

it('keeps independent readers, the private abort and durable permission separate across clear', async () => {
  const f = await fixture();
  try {
    expect(await f.cache()).toBe(true);
    const [cache, approvals] = await Promise.all([f.read(), f.approval(), f.reconcile()]);
    const cached = cache?.hydratedEvents?.find((event) => event.getId() === REPLY);
    const approved = approvals.events[0]!;
    const readers = await f.settle();
    expect(readers).toHaveLength(3);
    expect(readers.includes(cached!)).toBe(true);
    expect(readers.includes(approved)).toBe(true);
    expect(cached === approved).toBe(false);
    expect(readers.every((event) => !canPersistDecryptedEvent(event, f.sessionId))).toBe(true);

    const [cacheAgain, approvalAgain] = await Promise.all([f.read(), f.approval(), f.reconcile()]);
    expect(cacheAgain?.hydratedEvents?.includes(cached!)).toBe(true);
    expect(approvalAgain.events[0] === approved).toBe(true);
    expect(await f.settle()).toHaveLength(3);

    const privateReader = new AbortController();
    const detached = new MatrixEvent(structuredClone(f.reply));
    await decryptDetachedEvents(f.mx, [detached], privateReader.signal);
    expect(f.pending()).toHaveLength(4);
    privateReader.abort();
    expect(f.pending().includes(detached)).toBe(false);

    // A later write owner can claim an object; its old discovery tag must not offer it again.
    rememberEventCacheWriteLease(approved, captureCacheStoreWriteLease(f.sessionId, ROOM));
    const next = (await f.approval()).events[0]!;
    expect(next === approved).toBe(false);
    expect(canPersistDecryptedEvent(approved, f.sessionId)).toBe(true);
    expect(canPersistDecryptedEvent(next, f.sessionId)).toBe(false);
    expect((await f.approval()).events[0] === next).toBe(true);

    await f.clear();
    expect((await f.read())?.hydratedEvents).toBeUndefined();
    expect(getThreadOpenSeedSnapshot(f.room, ROOT)).toEqual([]);
    expect(canPersistDecryptedEvent(approved, f.sessionId)).toBe(false);
    const afterClear = (await f.approval()).events[0]!;
    expect(afterClear === next).toBe(false);

    const replacementRoom = f.installedRoom();
    expect(replacementRoom === f.room).toBe(false);
    const afterReplacement = (await f.approval()).events[0]!;
    expect(afterReplacement === afterClear).toBe(false);
    expect((await f.approval()).events[0] === afterReplacement).toBe(true);
    expect(await f.settle()).toHaveLength(6);
    await f.lateKey();
    expect(detached.isDecryptionFailure()).toBe(true);
    expect((await f.read(replacementRoom))?.hydratedEvents).toBeUndefined();
  } finally {
    await f.close();
  }
});

it('does not adopt a changed wire and still prefers a stale SDK lookup for redaction healing', async () => {
  const f = await fixture();
  try {
    expect(await f.cache()).toBe(true);
    const original = (await f.approval()).events[0]!;
    f.replies[0] = {
      ...f.reply,
      unsigned: { ...f.reply.unsigned, transaction_id: 'different-transaction' },
    };
    const changed = (await f.approval()).events[0]!;
    expect(changed === original).toBe(false);
    expect((await f.approval()).events[0] === changed).toBe(true);
    expect(await f.settle()).toHaveLength(2);

    const held = f.room.addKnownEvent(new MatrixEvent(structuredClone(f.reply)));
    f.replies[0] = {
      ...f.reply,
      content: {},
      unsigned: {
        redacted_because: {
          event_id: '$retry-redaction',
          type: 'm.room.redaction',
          sender: SENDER,
          redacts: REPLY,
          content: {},
          unsigned: {},
          origin_server_ts: Date.now(),
        },
      },
    };
    expect((await f.reconcile()).repaired).toBe(true);
    expect(f.room.findEventById(REPLY) === held).toBe(true);
    expect(held.isRedacted()).toBe(true);
    expect((await f.read())?.hydratedEvents?.includes(held)).toBe(true);
    f.replies[0] = f.reply;
    expect((await f.approval()).events).toEqual([]);
    expect(
      getThreadOpenSeedSnapshot(f.room, ROOT).find((event) => event.getId() === REPLY) === held
    ).toBe(true);
    await f.lateKey();
    expect(held.isRedacted()).toBe(true);
  } finally {
    await f.close();
  }
});

it('keeps one reconciliation retry when a shortfall drain only commits the confirmed start', async () => {
  const f = await fixture();
  try {
    f.olderReplies.push({
      event_id: '$older-reply',
      room_id: ROOM,
      sender: SENDER,
      origin_server_ts: f.reply.origin_server_ts - 1,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'older reply', 'm.relates_to': RELATION },
    });
    // The retained count can exceed the surviving replies after a deletion.
    expect(await f.cache(3)).toBe(true);
    const read = () => readCachedThreadSnapshot(f.sessionId, ROOM, ROOT);
    let page = await read();
    expect(page.beforeToken).toBe('cached-before');
    let owner: MatrixEvent | undefined;
    for (const visit of [1, 2, 3]) {
      expect(
        await f.reconcile({
          ...page,
          cacheCoverage: buildThreadCacheCoverage({ ...page, eventCount: page.events.length + 1 }),
        })
      ).toMatchObject({ repaired: false, aborted: false, iterations: 2, fetchedCount: 2 });
      expect(f.persistRepair).toHaveBeenCalledTimes(visit);
      expect(f.persistRepair.mock.lastCall?.[0]).toMatchObject({
        beforeTokenForEarliest: null,
        relationSnapshotMode: 'authoritative',
      });
      expect(await f.persistRepair.mock.results[visit - 1]?.value.write).toBe(true);
      page = await read();
      expect(page).toMatchObject({
        beforeToken: null,
        expectedReplyCount: 3,
        relationSnapshotComplete: false,
        snapshotComplete: false,
      });
      expect(f.onRepaired).not.toHaveBeenCalled();
      expect(f.room.findEventById(REPLY)).toBeUndefined();
      const waiters = await f.settle();
      expect(waiters.length, `settled SDK retry owners after scan ${visit}`).toBe(1);
      owner ??= waiters[0]!;
      expect(waiters[0] === owner).toBe(true);
      expect(canPersistDecryptedEvent(owner, f.sessionId)).toBe(false);
    }
    await f.lateKey();
  } finally {
    await f.close();
  }
});

it('keeps unused reconciliation retries across Back and gap filtering until render accepts one', async () => {
  const f = await fixture();
  let mounted: ReactTestRenderer | undefined;
  let render!: ReturnType<typeof useThreadTimelineState>;
  function View() {
    render = useThreadTimelineState({
      room: f.room,
      threadId: ROOT,
      threadInitialCacheHydrated: true,
    });
    return null;
  }
  try {
    expect(await f.cache()).toBe(true);
    const stale = await f.read();
    await f.reconcile(stale);
    const warm = await f.settle();
    expect(warm).toHaveLength(2);
    const waiter = warm[1]!;
    const originalTimestamp = waiter.localTimestamp;
    const holdRelations = () => {
      const requested = gate();
      const release = gate();
      f.deferRelations(async () => {
        requested.resolve();
        await release.promise;
      });
      return { requested, release };
    };

    const early = holdRelations();
    const cancelled = f.reconcile(stale);
    await early.requested.promise;
    const aborted = f.scheduler.abort(ROOM, ROOT, 'reconcile');
    early.release.resolve();
    expect(aborted).toBe(true);
    expect(await cancelled).toMatchObject({ aborted: true, repaired: false });
    expect(await f.read(f.room, () => false)).toBeUndefined();
    expect((await f.settle()).every((event, index) => event === warm[index])).toBe(true);
    expect(f.onRepaired).not.toHaveBeenCalled();

    const age = 7000;
    f.replies[0] = { ...f.reply, unsigned: { ...f.reply.unsigned, age } };
    const newer = {
      ...f.reply,
      event_id: '$new-thread-reply',
      origin_server_ts: f.reply.origin_server_ts + 1,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'new', 'm.relates_to': RELATION },
    };
    f.replies.unshift(newer);
    act(() => {
      mounted = create(createElement(View));
    });
    let current = true;
    let repair!: ReturnType<typeof f.reconcile>;
    const append = vi.fn((...args: Parameters<typeof render.setSupplementalThreadEvents>) => {
      act(() => render.setSupplementalThreadEvents(...args));
    });
    const open = () =>
      runThreadOpenCacheFirst({
        debugTraceId: undefined,
        notifyEventsChanged: vi.fn(),
        onCacheHydrated: vi.fn(),
        hydrateThreadFromCache: async () => stale,
        isCurrentThreadOpen: () => current,
        scheduleReconcile: ({ cachedPage, onRepaired }) =>
          (repair = f.reconcile(cachedPage, onRepaired)),
        room: f.room,
        threadId: ROOT,
        setSupplementalThreadEvents: append,
        shouldScrollToLatestOnOpen: true,
      });

    const back = holdRelations();
    await open();
    await back.requested.promise;
    current = false;
    back.release.resolve();
    expect(await repair).toMatchObject({ repaired: true, durable: true });
    expect(append).not.toHaveBeenCalled();
    expect(f.room.getThread(ROOT)).toBeNull();
    expect(canPersistDecryptedEvent(waiter, f.sessionId)).toBe(false);
    expect
      .soft(waiter.localTimestamp, 'Back must not change the unused waiter')
      .toBe(originalTimestamp);

    const loaded = [new MatrixEvent(newer)];
    expect(
      await f.reconcile(stale, (events, ...handoff) => {
        const kept = keepRecoveredEventsInLoadedSpan(ROOT, [...events], loaded);
        expect(kept.map((event) => event.getId())).toContain(newer.event_id);
        expect(kept.map((event) => event.getId())).not.toContain(REPLY);
        append(ROOT, kept, ...handoff);
      })
    ).toMatchObject({ repaired: true, durable: true });
    expect(render.getThreadRenderEvents(ROOT).map((event) => event.getId())).not.toContain(REPLY);
    const pending = await f.settle();
    expect.soft(pending.length, 'same stale page after Back and gap filtering').toBe(2);
    expect(pending[1] === waiter).toBe(true);
    expect.soft(waiter.localTimestamp).toBe(originalTimestamp);
    expect(canPersistDecryptedEvent(waiter, f.sessionId)).toBe(false);

    current = true;
    const before = Date.now();
    await open();
    expect(await repair).toMatchObject({ repaired: true, durable: true });
    const adopted = render.getThreadRenderEvents(ROOT).find((event) => event.getId() === REPLY)!;
    expect(adopted === waiter, 'render adopts the original waiter').toBe(true);
    const adoptedTimestamp = waiter.localTimestamp;
    expect(adoptedTimestamp).toBeGreaterThanOrEqual(before - age);
    expect(adoptedTimestamp).toBeLessThanOrEqual(Date.now() - age);
    expect(waiter.getAge()).toBe(f.reply.unsigned.age);
    expect(canPersistDecryptedEvent(waiter, f.sessionId)).toBe(false);

    f.replies.shift();
    expect((await f.reconcile()).repaired).toBe(false);
    expect.soft(await f.settle()).toHaveLength(3);
    await f.lateKey();
    const lateRow = render.getThreadRenderEvents(ROOT).find((event) => event.getId() === REPLY);
    expect(lateRow === waiter).toBe(true);
    expect(waiter.getContent().body).toBe('invented reply');
    expect(waiter.localTimestamp).toBe(adoptedTimestamp);
    expect(waiter.getAge()).toBe(f.reply.unsigned.age);
  } finally {
    act(() => mounted?.unmount());
    await f.close();
  }
});

it('keeps one in-flight cache retry and one SDK decryption listener per relation owner across render mounts', async () => {
  const f = await fixture();
  try {
    expect(await f.cache()).toBe(true);
    const timelineSets = [
      f.room.getUnfilteredTimelineSet(),
      new EventTimelineSet(undefined, { timelineSupport: true }, f.mx),
    ];
    const aggregate = (events: MatrixEvent[]) =>
      aggregateCachedRelationEvents(events, timelineSets, new Set());
    let original: MatrixEvent | undefined;
    let initialListeners = 0;
    for (const mount of [1, 2, 3]) {
      const release = f.holdAttempt();
      let events: MatrixEvent[] = [];
      let reply: MatrixEvent;
      try {
        events = (await f.read())?.hydratedEvents ?? [];
        reply = events.find((event) => event.getId() === REPLY)!;
        expect(reply.isBeingDecrypted()).toBe(true);
        if (!original) {
          original = reply;
          initialListeners = original.listenerCount(MatrixEventEvent.Decrypted);
          await vi.waitFor(() => expect(f.pending()).toEqual([original]));
          expect(original.isDecryptionFailure()).toBe(false);
          const retry = vi.spyOn(original, 'attemptDecryption');
          const overlapping = await f.read();
          expect(
            overlapping?.hydratedEvents?.find((event) => event.getId() === REPLY) === original
          ).toBe(true);
          expect(retry).not.toHaveBeenCalled();
          expect(f.pending()).toEqual([original]);
          retry.mockRestore();
        }
        aggregate(events);
      } finally {
        release();
      }
      const pending = await f.settle();
      expect(pending).toHaveLength(1);
      expect(reply === original).toBe(true);
      expect(reply.listenerCount(MatrixEventEvent.Decrypted), `mount ${mount}`).toBe(
        initialListeners + timelineSets.length
      );
      aggregate(events);
      expect(reply.listenerCount(MatrixEventEvent.Decrypted)).toBe(
        initialListeners + timelineSets.length
      );
    }
    await f.lateKey();
    expect(original?.listenerCount(MatrixEventEvent.Decrypted)).toBe(initialListeners);
    for (const { relations } of timelineSets) {
      expect(
        relations
          .getChildEventsForEvent(ROOT, RelationType.Thread, 'm.room.message')
          ?.getRelations()
          .includes(original!)
      ).toBe(true);
    }
  } finally {
    await f.close();
  }
});
