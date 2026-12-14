import React from 'react';
import 'fake-indexeddb/auto';
import { MatrixEvent, createClient, Room as SdkRoom } from 'matrix-js-sdk';
import type { IEvent, MatrixClient, Room } from 'matrix-js-sdk';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEnginePersistFacade } from '../../event-store/engine/enginePersistFacade';
import {
  createSyncEngine,
  createBackfillScheduler,
  SyncEngineProvider,
} from '../../event-store/engine';
import type { SyncEngine, SyncEngineProviderProps } from '../../event-store/engine';
import { resetCacheStoreForTesting, saveThreadEventsToCache } from '../../event-store/cache/db';
import {
  clearThreadOpenSeedSnapshotsForTests,
  getThreadOpenSeedSnapshot,
} from '../../event-store/cache/threadOpenSeedCache';
import { loadThreadCachedSnapshot } from '../../event-store/cache/eventRepository';
import { useThreadSeedPrewarmController } from './threadSeedPrewarmController';
import { deferred } from './test-utils/deferred';

vi.mock('../../event-store/cache/eventRepository', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../event-store/cache/eventRepository')>();
  return { ...original, loadThreadCachedSnapshot: vi.fn(original.loadThreadCachedSnapshot) };
});

const SESSION_ID = 'session-prewarm-test';
const ROOM_ID = '!room:example.org';
const THREAD_ID = '$thread-root:example.org';

const rawReply = (id: string, ts: number): Partial<IEvent> => ({
  event_id: id,
  origin_server_ts: ts,
  type: 'm.room.message',
  room_id: ROOM_ID,
  sender: '@alice:example.org',
  content: {
    body: id,
    'm.relates_to': { event_id: THREAD_ID, rel_type: 'm.thread' },
  },
});

const makeRootEvent = () =>
  new MatrixEvent({
    content: { body: 'root', msgtype: 'm.text' },
    event_id: THREAD_ID,
    origin_server_ts: 1_000,
    room_id: ROOM_ID,
    sender: '@alice:example.org',
    type: 'm.room.message',
  });

let harnessRenderer: ReactTestRenderer | undefined;
function Harness({ mx, room, sessionId }: { mx: MatrixClient; room: Room; sessionId: string }) {
  useThreadSeedPrewarmController({
    room,
    mx,
    sessionId,
    prefetchDepthRef: { current: 10_000 },
    priorityTargets: [{ threadId: THREAD_ID }],
    debugTraceId: 'prewarm-test',
  });
  return null;
}

const showRoom = async (mx: MatrixClient, room: Room, engine: SyncEngine) => {
  const element = React.createElement(
    SyncEngineProvider,
    { engine } as SyncEngineProviderProps,
    React.createElement(Harness, { mx, room, sessionId: engine.sessionId })
  );
  await act(async () => {
    if (harnessRenderer) harnessRenderer.update(element);
    else harnessRenderer = create(element);
  });
};

const renderPrewarm = async (mx: MatrixClient, room: Room, engine: SyncEngine) => {
  const enqueue = vi.spyOn(engine.scheduler, 'enqueue');
  await showRoom(mx, room, engine);
  expect(enqueue).toHaveBeenCalledOnce();
  await act(async () => {
    await enqueue.mock.results[0]!.value;
  });
  expect(loadThreadCachedSnapshot).toHaveBeenCalledOnce();
};

beforeEach(() => {
  resetCacheStoreForTesting();
  clearThreadOpenSeedSnapshotsForTests();
  vi.mocked(loadThreadCachedSnapshot).mockClear();
});
afterEach(() => {
  act(() => harnessRenderer?.unmount());
  harnessRenderer = undefined;
  vi.restoreAllMocks();
  resetCacheStoreForTesting();
  clearThreadOpenSeedSnapshotsForTests();
});

describe('threadSeedPrewarmController cache-only seeds', () => {
  const setup = () => {
    const rootEvent = makeRootEvent();
    const room = {
      roomId: ROOM_ID,
      getThread: () => null,
      findEventById: (eventId: string) => (eventId === THREAD_ID ? rootEvent : undefined),
      getLastActiveTimestamp: () => 0,
    } as unknown as Room;
    const fetchRelations = vi.fn(async () => ({
      chunk: [rawReply('$reply-1', 2_000)],
      next_batch: undefined,
    }));
    const mx = {
      getEventMapper: () => (raw: Partial<IEvent>) => new MatrixEvent(raw),
      fetchRelations,
      getRoom: () => room,
    } as unknown as MatrixClient;
    const persistThreadEventCache = vi.fn();
    const engine = {
      scheduler: createBackfillScheduler({ mx }),
      persist: { ...createEnginePersistFacade({ sessionId: SESSION_ID }), persistThreadEventCache },
      sessionId: SESSION_ID,
    } as unknown as SyncEngine;
    return { mx, room, engine, fetchRelations, persistThreadEventCache };
  };

  it('leaves cold-cache networking to the engine', async () => {
    const { mx, room, engine, fetchRelations, persistThreadEventCache } = setup();
    await renderPrewarm(mx, room, engine);
    expect(fetchRelations).not.toHaveBeenCalled();
    expect(persistThreadEventCache).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'seeds a complete cached snapshot without network (relations-proven: %s)',
    async (relationSnapshotComplete) => {
      const { mx, room, engine, fetchRelations, persistThreadEventCache } = setup();
      await saveThreadEventsToCache(
        SESSION_ID,
        ROOM_ID,
        THREAD_ID,
        [rawReply('$cached-reply', 1_500)],
        { event_id: THREAD_ID, origin_server_ts: 1_000, type: 'm.room.message' },
        null,
        true,
        true,
        1,
        relationSnapshotComplete
      );

      await renderPrewarm(mx, room, engine);
      expect(getThreadOpenSeedSnapshot(room, THREAD_ID).map((event) => event.getId())).toContain(
        '$cached-reply'
      );
      expect(fetchRelations).not.toHaveBeenCalled();
      expect(persistThreadEventCache).not.toHaveBeenCalled();
    }
  );
});

it('does not publish a held seed read after room clear', async () => {
  const mx = createClient({
    baseUrl: 'https://seed.example.org',
    userId: '@alice:seed.example.org',
  });
  const room = new SdkRoom(ROOM_ID, mx, '@alice:seed.example.org');
  mx.store.storeRoom(room);
  const engine = createSyncEngine({ mx });
  await saveThreadEventsToCache(engine.sessionId, ROOM_ID, THREAD_ID, [rawReply('$held-seed', 1)]);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The seed read finds the cached reply, then waits until the room is cleared.
  const load = vi.mocked(loadThreadCachedSnapshot);
  const readCache = load.getMockImplementation()!;
  load.mockClear();
  let readSnapshot: Awaited<ReturnType<typeof readCache>>;
  let markRead!: () => void;
  const read = new Promise<void>((resolve) => {
    markRead = resolve;
  });
  load.mockImplementationOnce(async (options) => {
    readSnapshot = await readCache(options);
    markRead();
    await held;
    return readSnapshot;
  });
  const enqueue = vi.spyOn(engine.scheduler, 'enqueue');
  await showRoom(mx, room, engine);
  await read;
  expect(readSnapshot?.events.map((event) => event.getId())).toEqual(['$held-seed']);
  await engine.offline.clear(ROOM_ID);
  await act(async () => {
    release();
    await enqueue.mock.results[0]!.value;
  });
  expect(getThreadOpenSeedSnapshot(room, THREAD_ID)).toEqual([]);
  engine.stop();
});

it('does not requeue a same-ID prewarm when the previous room settles late', async () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
  const firstRoom = new SdkRoom(ROOM_ID, mx, '@alice:example.org');
  const nextRoom = new SdkRoom('!replacement:example.org', mx, '@alice:example.org');
  mx.store.storeRoom(firstRoom);
  mx.store.storeRoom(nextRoom);
  const engine = createSyncEngine({ mx });
  await saveThreadEventsToCache(engine.sessionId, ROOM_ID, THREAD_ID, [rawReply('$old', 1)]);
  const oldRead = deferred<void>();
  const nextRead = deferred<undefined>();
  const load = vi.mocked(loadThreadCachedSnapshot);
  const readCache = load.getMockImplementation()!;
  load
    .mockImplementationOnce(async (options) => {
      await oldRead.promise;
      return readCache(options);
    })
    .mockReturnValueOnce(nextRead.promise);
  const enqueue = vi.spyOn(engine.scheduler, 'enqueue');

  try {
    await showRoom(mx, firstRoom, engine);
    await showRoom(mx, nextRoom, engine);
    expect(load).toHaveBeenCalledTimes(2);
    await act(async () => {
      oldRead.resolve();
      await enqueue.mock.results[0]!.value;
    });
    expect(getThreadOpenSeedSnapshot(firstRoom, THREAD_ID)).toEqual([]);

    // Another list render during the replacement read must not queue it again. If that
    // read fails, an extra queued retry would be visible as a third scheduler job.
    await showRoom(mx, nextRoom, engine);
    await act(async () => {
      nextRead.reject(new Error('Cache read failed'));
      await enqueue.mock.results[1]!.value;
    });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(getThreadOpenSeedSnapshot(nextRoom, THREAD_ID)).toEqual([]);
  } finally {
    engine.stop();
  }
});
