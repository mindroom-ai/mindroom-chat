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
function Harness({
  mx,
  room,
  sessionId,
  extraThreadId,
}: {
  mx: MatrixClient;
  room: Room;
  sessionId: string;
  extraThreadId?: string;
}) {
  useThreadSeedPrewarmController({
    room,
    mx,
    sessionId,
    prefetchDepthRef: { current: 10_000 },
    priorityTargets: (extraThreadId ? [THREAD_ID, extraThreadId] : [THREAD_ID]).map((threadId) => ({
      threadId,
    })),
    debugTraceId: 'prewarm-test',
  });
  return null;
}

const showRoom = async (
  mx: MatrixClient,
  room: Room,
  engine: SyncEngine,
  extraThreadId?: string
) => {
  const element = React.createElement(
    SyncEngineProvider,
    { engine } as SyncEngineProviderProps,
    React.createElement(Harness, { mx, room, sessionId: engine.sessionId, extraThreadId })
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
  const setup = (rootLoaded = true) => {
    const rootEvent = makeRootEvent();
    const room = {
      roomId: ROOM_ID,
      getThread: () => null,
      findEventById: (eventId: string) =>
        rootLoaded && eventId === THREAD_ID ? rootEvent : undefined,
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
    const persist = createEnginePersistFacade({ sessionId: SESSION_ID });
    const writes: unknown[] = [
      vi.spyOn(persist, 'persistThreadEventCache'),
      vi.spyOn(persist, 'persistRoomEventCache'),
    ];
    const forRoom = persist.forRoom;
    const lease = vi.spyOn(persist, 'forRoom').mockImplementation((room) => {
      const operation = forRoom(room);
      writes.push(
        vi.spyOn(operation, 'persistThreadEventCache'),
        vi.spyOn(operation, 'persistRoomEventCache')
      );
      return operation;
    });
    const engine = {
      scheduler: createBackfillScheduler({ mx }),
      persist,
      sessionId: SESSION_ID,
    } as unknown as SyncEngine;
    const expectNoWrites = () => {
      expect(lease).toHaveBeenCalledWith(room);
      writes.forEach((write) => expect(write).not.toHaveBeenCalled());
    };
    return { mx, room, engine, fetchRelations, expectNoWrites };
  };

  it.each([true, false])(
    'leaves the cold cache to the engine (root loaded: %s)',
    async (rootLoaded) => {
      const { mx, room, engine, fetchRelations, expectNoWrites } = setup(rootLoaded);
      await renderPrewarm(mx, room, engine);
      expect(getThreadOpenSeedSnapshot(room, THREAD_ID)).toEqual([]);
      expect(fetchRelations).not.toHaveBeenCalled();
      expectNoWrites();
    }
  );

  it.each([true, false])(
    'seeds a complete cached snapshot without network (relations-proven: %s)',
    async (relationSnapshotComplete) => {
      const { mx, room, engine, fetchRelations, expectNoWrites } = setup();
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
      expectNoWrites();
    }
  );
});

it('clears a published prewarm seed before the engine starts', async () => {
  const mx = createClient({
    baseUrl: 'https://seed.example.org',
    userId: '@alice:seed.example.org',
  });
  const room = new SdkRoom(ROOM_ID, mx, '@alice:seed.example.org');
  mx.store.storeRoom(room);
  const engine = createSyncEngine({ mx });
  try {
    await saveThreadEventsToCache(engine.sessionId, ROOM_ID, THREAD_ID, [rawReply('$seed', 1)]);
    await renderPrewarm(mx, room, engine);
    expect(getThreadOpenSeedSnapshot(room, THREAD_ID).map((event) => event.getId())).toEqual([
      '$seed',
    ]);
    await engine.offline.clear(ROOM_ID);
    expect(getThreadOpenSeedSnapshot(room, THREAD_ID)).toEqual([]);
  } finally {
    engine.stop();
  }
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

    // Queue another target during the replacement read, but not the active ID again.
    const extraThreadId = '$extra:example.org';
    await showRoom(mx, nextRoom, engine, extraThreadId);
    expect(enqueue).toHaveBeenCalledTimes(2);
    await act(async () => {
      nextRead.reject(new Error('Cache read failed'));
      await enqueue.mock.results[1]!.value;
    });
    expect(enqueue.mock.calls.map(([job]) => job.threadId)).toEqual([
      THREAD_ID,
      THREAD_ID,
      extraThreadId,
    ]);
    await act(async () => {
      await enqueue.mock.results[2]!.value;
    });
    // The failed read is eligible again when it is next requested.
    await showRoom(mx, nextRoom, engine);
    expect(enqueue).toHaveBeenCalledTimes(4);
    expect(enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: THREAD_ID }));
    await act(async () => {
      await enqueue.mock.results[3]!.value;
    });
    expect(getThreadOpenSeedSnapshot(nextRoom, THREAD_ID)).toEqual([]);
  } finally {
    engine.stop();
  }
});
