// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { Activity, useLayoutEffect } from 'react';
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
import type { ScrollAnchorMemory, ScrollAnchorSnapshot } from '../../ui/scrollAnchorMemory';
import {
  buildCrossRoomThreadIndexEntry,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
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
  const scrollMemory: ScrollAnchorMemory = new Map();
  const noEntries = [] as const;
  const indexed = new Map();
  let reportViewport: ((snapshot: ScrollAnchorSnapshot) => void) | undefined;
  const frames: string[] = [];
  const List = ({ live }: { live: readonly CrossRoomThreadIndexEntry[] }) => {
    const { entries, ready, roots, onViewport } = useAllThreadsCheckpoint({
      mx,
      roomById,
      live,
      indexed,
      paused: false,
      global: true,
      scrollMemory,
      scopeKey: 'all',
      roomsVersion: 0,
    });
    reportViewport = onViewport;
    const contents = ready ? entries.map(({ summaryText }) => summaryText).join(',') || 'empty' : 'restoring';
    useLayoutEffect(() => {
      frames.push(contents);
    });
    return <output data-local-roots={roots?.size ?? 0}>{contents}</output>;
  };
  const page = (threadOpen: boolean, live: readonly CrossRoomThreadIndexEntry[] = noEntries) => (
    <>
      <Activity mode={threadOpen ? 'hidden' : 'visible'}>
        <List live={live} />
      </Activity>
      {threadOpen && <h1>Open orchard thread</h1>}
    </>
  );
  return {
    page,
    frames,
    roomById,
    scrollMemory,
    reportViewport: (s: ScrollAnchorSnapshot) => reportViewport?.(s),
  };
};

const fact = (id: string, text: string) => ({
  id,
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
});

const save = async (roomId: string, text: string) => {
  expect(
    await saveAllThreadsFacts(captureAllThreadsWriteLease(SESSION, roomId), [fact('$root', text)])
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
    const { page } = setup();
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

it.each(['visible', 'parked'] as const)('keeps the unaffected same-room card in every committed frame (%s)', async (mode) => {
  await saveAllThreadsFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    fact('$root', 'Orchard bench'),
    fact('$gate', 'Orchard gate'),
  ]);
  const { page, roomById, frames } = setup();
  const { rerender } = render(page(false));
  await screen.findByText('Orchard bench,Orchard gate');
  if (mode === 'parked') rerender(page(true));
  frames.length = 0;
  await act(async () => {
    await saveRoomEventsToCache(SESSION, ORCHARD, [
      {
        room_id: ORCHARD,
        event_id: '$redaction',
        origin_server_ts: 11,
        sender: ME,
        type: 'm.room.redaction',
        redacts: '$root',
        content: {},
      },
    ]);
  });
  if (mode === 'parked') rerender(page(false));
  await screen.findByText('Orchard gate');
  expect(frames.length).toBeGreaterThan(0);
  expect(frames).toEqual(frames.map(() => 'Orchard gate'));
  const newRoot = new MatrixEvent({
    room_id: ORCHARD,
    event_id: '$path',
    origin_server_ts: 12,
    sender: ME,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Orchard path' },
  });
  const live = buildCrossRoomThreadIndexEntry({
    room: roomById.get(ORCHARD)!,
    threadRootId: '$path',
    threadRootEvent: newRoot,
    currentUserId: ME,
  })!;
  rerender(page(false, [live]));
  await waitFor(async () => {
    const { facts } = await loadAllThreadsCheckpoint(SESSION, [ORCHARD]);
    expect(facts.get(ORCHARD)?.map(({ id }) => id)).toEqual(['$path', '$gate']);
  });
});

it('saves an unchanged Back sample when the scroll write was canceled on tap', async () => {
  await save(ORCHARD, 'Orchard bench');
  const anchor = { roomId: ORCHARD, rootId: '$root', offset: 12 };
  await saveAllThreadsLocation(captureCacheStoreWriteLease(SESSION, ALL_THREADS_LOCATION_ROOM), {
    scrollTop: 600,
    anchors: [anchor],
  });
  const { page, reportViewport } = setup();
  const { rerender, unmount } = render(page(false));
  await screen.findByText('Orchard bench');
  const position = {
    scrollTop: 950,
    anchors: [{ key: getCrossRoomThreadIndexKey(ORCHARD, '$root'), offset: 12 }],
  };
  act(() => {
    reportViewport(position);
    rerender(page(true));
  });
  expect((await loadAllThreadsCheckpoint(SESSION, [])).location?.scrollTop).toBe(600);
  rerender(page(false));
  act(() => reportViewport(position));
  await waitFor(async () => {
    expect((await loadAllThreadsCheckpoint(SESSION, [])).location?.scrollTop).toBe(950);
  });

  unmount();
  const cold = setup();
  render(cold.page(false));
  await screen.findByText('Orchard bench');
  expect(cold.scrollMemory.get('all')).toEqual(position);
});

it('settles the initial handoff when optional viewport hydration rejects', async () => {
  await save(ORCHARD, 'Orchard bench');
  await saveAllThreadsLocation(captureCacheStoreWriteLease(SESSION, ALL_THREADS_LOCATION_ROOM), {
    scrollTop: 600,
    anchors: [{ roomId: ORCHARD, rootId: '$root', offset: 12 }],
  });
  const read = vi
    .spyOn(windowReader, 'readCheckpointWindow')
    .mockRejectedValueOnce(new Error('IDB read failed'));
  render(setup().page(false));
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('empty'));
  expect(read).toHaveBeenCalledOnce();
});
