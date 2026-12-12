// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createClient, Room } from 'matrix-js-sdk';
import { Activity } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearRoomCachedContent } from '../../event-store/cache/db/cacheEviction';
import { resetCacheStoreForTesting } from '../../event-store/cache/db/cacheStoreDb';
import {
  ALL_THREADS_LOCATION_ROOM,
  captureAllThreadsWriteLease,
  captureCacheStoreWriteLease,
  loadAllThreadsCheckpoint,
  deleteRoomEventsFromCache,
  saveRoomEventsToCache,
  saveAllThreadsFacts,
  saveAllThreadsLocation,
} from '../../event-store/cache/eventRepository';
import * as windowReader from './allThreadsCheckpointWindow';
import { useAllThreadsCheckpoint } from './useAllThreadsCheckpoint';

vi.mock('../../event-store/cache/db/cacheStoreLegacyWipe', () => ({
  performLegacyDbWipe: vi.fn(async () => undefined),
}));
vi.mock('../../event-store/engine/engineContext', () => ({
  useOptionalSyncEngine: () => ({ sessionId: 'orchard-snapshot' }),
}));
const SESSION = 'orchard-snapshot';
const ORCHARD = '!orchard:example.org';
const GARDEN = '!garden:example.org';
const ME = '@grower:example.org';

const setup = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  const roomById = new Map([ORCHARD, GARDEN].map((id) => [id, new Room(id, mx, ME)]));
  roomById.forEach((room) => mx.store.storeRoom(room));
  const scrollMemory = new Map();
  const noEntries = [] as const;
  const indexed = new Map();
  const List = () => {
    const { entries, ready, roots } = useAllThreadsCheckpoint({
      mx,
      roomById,
      live: noEntries,
      indexed,
      paused: false,
      global: true,
      scrollMemory,
      scopeKey: 'all',
      roomsVersion: 0,
    });
    return (
      <output data-local-roots={roots?.size ?? 0}>
        {ready ? entries.map(({ summaryText }) => summaryText).join(',') || 'empty' : 'restoring'}
      </output>
    );
  };
  const page = (threadOpen: boolean) => (
    <>
      <Activity mode={threadOpen ? 'hidden' : 'visible'}>
        <List />
      </Activity>
      {threadOpen && <h1>Open orchard thread</h1>}
    </>
  );
  return page;
};

const save = async (roomId: string, text: string) => {
  expect(
    await saveAllThreadsFacts(captureAllThreadsWriteLease(SESSION, roomId), [
      {
        id: '$root',
        activity: 10,
        indexed: false,
        presentation: {
          rootSender: ME,
          root: text,
          replyCount: 0,
          messageCount: 0,
          unread: false,
          involved: true,
          forUser: false,
          people: [ME],
          participants: [ME],
          repliers: [],
        },
      },
    ])
  ).toBe(true);
};

beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));
afterEach(() => {
  cleanup();
  resetCacheStoreForTesting();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['clear', 'remove event'] as const)(
  'does not reuse an invalid room snapshot on Back (%s)',
  async (action) => {
    await save(ORCHARD, 'Orchard bench');
    await save(GARDEN, 'Garden gate');
    await saveRoomEventsToCache(SESSION, GARDEN, [
      {
        room_id: GARDEN,
        event_id: '$root',
        origin_server_ts: 10,
        sender: ME,
        type: 'm.room.message',
        content: { msgtype: 'm.text', body: 'Garden gate' },
      },
    ]);
    await saveAllThreadsLocation(captureCacheStoreWriteLease(SESSION, ALL_THREADS_LOCATION_ROOM), {
      scrollTop: 600,
      anchors: [{ roomId: GARDEN, rootId: '$root', offset: 12 }],
    });
    const page = setup();
    const { rerender } = render(page(false));
    expect((await screen.findByText('Orchard bench,Garden gate')).dataset.localRoots).toBe('1');
    rerender(page(true));
    await screen.findByRole('heading', { name: 'Open orchard thread' });
    await act(async () => {
      if (action === 'clear') await clearRoomCachedContent(SESSION, GARDEN);
      else await deleteRoomEventsFromCache(SESSION, GARDEN, ['$root']);
    });
    rerender(page(false));
    expect(screen.getByRole('status').textContent).toBe('Orchard bench');
    expect(screen.getByRole('status').dataset.localRoots).toBe('0');
    // Wait past the ordinary incremental save without creating a new visit.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    expect((await loadAllThreadsCheckpoint(SESSION, [ORCHARD, GARDEN])).facts.has(GARDEN)).toBe(
      false
    );
  }
);

it('settles the initial handoff when optional viewport hydration rejects', async () => {
  await save(ORCHARD, 'Orchard bench');
  await saveAllThreadsLocation(captureCacheStoreWriteLease(SESSION, ALL_THREADS_LOCATION_ROOM), {
    scrollTop: 600,
    anchors: [{ roomId: ORCHARD, rootId: '$root', offset: 12 }],
  });
  const read = vi
    .spyOn(windowReader, 'readCheckpointWindow')
    .mockRejectedValueOnce(new Error('IDB read failed'));
  render(setup()(false));
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('empty'));
  expect(read).toHaveBeenCalledOnce();
});
