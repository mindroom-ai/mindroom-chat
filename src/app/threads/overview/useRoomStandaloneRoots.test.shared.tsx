import 'fake-indexeddb/auto';
import { cleanup, waitFor as waitForTestingLibrary } from '@testing-library/react';
import {
  createClient,
  Room,
  RoomEvent,
  SyncState,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { afterEach, vi } from 'vitest';
import { deleteCacheStoreDb } from '../../event-store/cache/db';
import { SyncEngineProvider } from '../../event-store/engine/engineContext';
import type { OfflineRoomController } from '../../event-store/engine/roomOfflineState';
import { createSyncEngine } from '../../event-store/engine/syncEngine';
import type { SyncEngine } from '../../event-store/engine/types';
import { notifyStandaloneRootRecovery } from '../../event-store/threads/roomStandaloneRoots';

vi.setConfig({ testTimeout: 15_000 });

export const waitFor = <T,>(check: () => T) => waitForTestingLibrary(check, { timeout: 5_000 });

vi.mock('../../lib/nextPaint', async (original) => ({
  ...(await original<typeof import('../../lib/nextPaint')>()),
  afterNextPaint: (run: () => void) => {
    const timer = setTimeout(run, 0);
    return () => clearTimeout(timer);
  },
}));

export const roomId = '!room:example.org';
export const userId = '@writer:example.org';
export const sessionId = 'standalone-room-test';
export const text = (eventId: string, ts: number): IEvent => ({
  event_id: eventId,
  origin_server_ts: ts,
  type: 'm.room.message',
  unsigned: {},
  room_id: roomId,
  sender: userId,
  content: { msgtype: 'm.text', body: 'Sample question' },
});
export const messages = (count: number, offset = 0) =>
  Array.from({ length: count }, (_, i) => text(`$question${i + offset}`, 30_000 - i - offset));

afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await deleteCacheStoreDb(sessionId);
});

export const setup = () => {
  const mx = createClient({
    baseUrl: 'https://example.org',
    userId,
    accessToken: 'test-token',
    timelineSupport: true,
  });
  const room = new Room(roomId, mx, userId, { timelineSupport: true });
  mx.getRoom = (id) => (id === roomId ? room : null);
  const request = vi.spyOn(mx, 'createMessagesRequest');
  const wrapWithOffline = (offline?: OfflineRoomController) => {
    const engine = { offline, sessionId, mx } as SyncEngine;
    return function Wrapper({ children }: { children: ReactNode }) {
      return <SyncEngineProvider engine={engine}>{children}</SyncEngineProvider>;
    };
  };
  return {
    mx,
    room,
    request,
    wrapper: wrapWithOffline(),
    wrapWithOffline,
    commit: (events: readonly MatrixEvent[]) => notifyStandaloneRootRecovery(room, events),
    options: {
      room,
      sessionId,
      signal: new AbortController().signal,
    },
  };
};

export const pendingMessages = () => {
  type Page = Awaited<ReturnType<MatrixClient['createMessagesRequest']>>;
  let resolve!: (page: Page) => void;
  const promise = new Promise<Page>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
};

export const startSyncEngine = (mx: ReturnType<typeof createClient>, room: Room) => {
  const handleLiveEvent = vi.fn();
  const engine = createSyncEngine({
    mx,
    connection: {
      getSnapshot: () => ({ connected: true, unmetered: false }),
      subscribe: () => () => undefined,
    },
    writeThrough: { handleLiveEvent, flush: vi.fn() },
    gapTracker: {
      handleTimelineReset: vi.fn(), // Gap filling defers and never commits a page.
      handleSyncPrepared: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn(),
    },
  });
  vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
  mx.reEmitter.reEmit(room, [RoomEvent.TimelineReset]);
  engine.start();
  return engine;
};
