// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { createClient, EventTimelineSet, KnownMembership, MatrixEvent, Room } from 'matrix-js-sdk';
import { Activity, useLayoutEffect } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { discardAllThreadsRoom } from '../../event-store/cache/db/cacheStoreAllThreads';
import { clearRoomCachedContent } from '../../event-store/cache/db/cacheEviction';
import { resetCacheStoreForTesting } from '../../event-store/cache/db/cacheStoreDb';
import {
  ALL_THREADS_LOCATION_ROOM,
  captureAllThreadsWriteLease,
  captureCacheStoreWriteLease,
  loadAllThreadsCheckpoint,
  loadCachedEventsAcrossRoomScopes,
  loadCachedRoomEvent,
  loadCachedThreadRootsForRoom,
  deleteRoomEventsFromCache,
  saveRoomEventsToCache,
  saveAllThreadsFacts,
  saveAllThreadsLocation,
} from '../../event-store/cache/eventRepository';
import { loadRoomThreads, roomThreadListIsListed } from '../../event-store/threads/roomThreadList';
import type { ScrollAnchorMemory, ScrollAnchorSnapshot } from '../../ui/scrollAnchorMemory';
import {
  buildCrossRoomThreadIndexEntry,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { getThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { restoreCachedRoomThreads } from '../../event-store/sdk/roomTimelineSdk';
import * as windowReader from './allThreadsCheckpointWindow';
import { useAllThreadsCheckpoint } from './useAllThreadsCheckpoint';
import { filterAndSortMultiRoomThreads } from './allThreadsModel';
import { createDefaultThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';

vi.mock('../../event-store/cache/db/cacheStoreLegacyWipe', () => ({
  performLegacyDbWipe: vi.fn(async () => undefined),
}));
vi.mock('../../event-store/engine/engineContext', async () => {
  const { createEnginePersistFacade } =
    await import('../../event-store/engine/enginePersistFacade');
  const sessionId = 'orchard-snapshot';
  const engine = { sessionId, persist: createEnginePersistFacade({ sessionId }) };
  return { useOptionalSyncEngine: () => engine };
});
const SESSION = 'orchard-snapshot';
const ORCHARD = '!orchard:example.org';
const GARDEN = '!garden:example.org';
const ME = '@grower:example.org';

const setup = (paused = false, freeText = '') => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ chunk: [] });
  const roomById = new Map([ORCHARD, GARDEN].map((id) => [id, new Room(id, mx, ME)]));
  roomById.forEach((room) => {
    room.updateMyMembership(KnownMembership.Join);
    mx.store.storeRoom(room);
  });
  const scrollMemory: ScrollAnchorMemory = new Map();
  const noEntries = [] as const;
  const indexed = new Map();
  const searchRoomIds = freeText.trim() ? new Set([ORCHARD]) : undefined;
  let reportViewport: ((snapshot: ScrollAnchorSnapshot) => void) | undefined;
  const frames: string[] = [];
  const List = ({ live }: { live: readonly CrossRoomThreadIndexEntry[] }) => {
    const { entries, ready, roots, onViewport } = useAllThreadsCheckpoint({
      mx,
      roomById,
      live,
      indexed,
      paused,
      global: true,
      scrollMemory,
      scopeKey: 'all',
      roomsVersion: 0,
      searchRoomIds,
    });
    reportViewport = onViewport;
    const matched = freeText
      ? filterAndSortMultiRoomThreads({
          entries,
          roomsById: new Map([...roomById].map(([id, room]) => [id, { name: room.name, room }])),
          allowedRoomIds: new Set([ORCHARD]),
          filterState: { ...createDefaultThreadFilterState(), freeText },
          hasMindroomAgents: false,
          snoozeNow: Date.now(),
        }).orderedKeys
      : [];
    const contents = ready
      ? (freeText ? matched.join(',') : entries.map(({ summaryText }) => summaryText).join(',')) ||
        'empty'
      : 'restoring';
    useLayoutEffect(() => {
      frames.push(contents);
    });
    const waiting = entries.flatMap((entry) => {
      const { pendingQuestion } = getThreadSignalsReader(mx).read(
        roomById.get(entry.roomId)!,
        entry,
        ME,
        Date.now(),
        roots?.get(entry.key)
      );
      return pendingQuestion ? [pendingQuestion.eventId] : [];
    });
    return (
      <output
        data-local-roots={roots?.size ?? 0}
        data-waiting={waiting.join(',')}
        data-count={matched.length}
      >
        {contents}
      </output>
    );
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
    mx,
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
    unread: false,
    involved: true,
    forUser: false,
    people: [ME],
    participants: [ME],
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

it.each(['visible', 'parked'] as const)(
  'keeps the unaffected same-room card in every committed frame (%s)',
  async (mode) => {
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
      expect(
        facts
          .get(ORCHARD)
          ?.map(({ id }) => id)
          .sort()
      ).toEqual(['$gate', '$path']);
    });
  }
);

it('drops a deleted checkpoint question from workflow and the next save after listing', async () => {
  const now = Date.now();
  const root = new MatrixEvent({
    event_id: '$root',
    room_id: ORCHARD,
    origin_server_ts: now - 3000,
    sender: ME,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Orchard bench' },
  });
  const question = {
    ...root.event,
    event_id: '$question',
    origin_server_ts: now - 1000,
    sender: '@mindroom_code:example.org',
    content: {
      msgtype: 'm.text',
      body: 'Which tray?',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      'io.mindroom.interactive': {
        creator_agent: 'code',
        question_text: 'Which tray?',
        options: { '1': 'wood', '🪵': 'wood' },
        source_event_id: '$root',
      },
    },
  };
  await saveRoomEventsToCache(SESSION, ORCHARD, [root.event, question]);
  const row = fact('$root', 'Orchard bench');
  await saveAllThreadsFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    {
      ...row,
      indexed: true,
      activity: question.origin_server_ts,
      replyId: '$question',
      waitingIds: ['$question'],
      presentation: { ...row.presentation, replyCount: 4, preview: question.content.body },
    },
  ]);
  await saveAllThreadsLocation(captureCacheStoreWriteLease(SESSION, ALL_THREADS_LOCATION_ROOM), {
    scrollTop: 0,
    anchors: [{ roomId: ORCHARD, rootId: '$root', offset: 0 }],
  });
  const { page, roomById } = setup();
  const { rerender } = render(page(false));
  expect((await screen.findByText('Orchard bench')).dataset.waiting).toBe('$question');

  const room = roomById.get(ORCHARD)!;
  const survivor = new MatrixEvent({
    ...question,
    event_id: '$survivor',
    sender: '@gardener:example.org',
    origin_server_ts: now - 2000,
    content: {
      msgtype: 'm.text',
      body: 'Use the clay pot',
      'm.relates_to': question.content['m.relates_to'],
    },
  });
  root.setUnsigned({ 'm.relations': { 'm.thread': { count: 1, latest_event: survivor.event } } });
  room.processListedThreadRoots([root], true, [root.event]);
  const thread = room.getThread('$root')!;
  root.setThread(thread);
  survivor.setThread(thread);
  thread.addEvents([survivor], false);
  const list = new EventTimelineSet(room);
  list.addLiveEvent(root, { addToState: false });
  const sets: EventTimelineSet[] = room.threadsTimelineSets;
  sets.push(list);
  const live = buildCrossRoomThreadIndexEntry({
    room,
    threadRootId: '$root',
    threadRootEvent: root,
    currentUserId: ME,
  })!;
  rerender(page(false, [live]));
  expect(screen.getByRole('status').dataset).toMatchObject({ waiting: '', localRoots: '0' });
  await waitFor(async () => {
    const { facts } = await loadAllThreadsCheckpoint(SESSION, [ORCHARD]);
    expect(facts.get(ORCHARD)?.[0]).toMatchObject({ replyId: '$survivor' });
    expect(facts.get(ORCHARD)?.[0]?.waitingIds).toBeUndefined();
  });
});

it('keeps the last viewport across a quick tap, Back without scrolling, and cold reopen', async () => {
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
  rerender(page(false));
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

const liveBench = (room: Room, eventId = '$bench', text = 'Orchard bench') => {
  const event = new MatrixEvent({
    room_id: room.roomId,
    event_id: eventId,
    origin_server_ts: 10,
    sender: ME,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: text },
  });
  room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
  return buildCrossRoomThreadIndexEntry({ room, threadRootId: eventId, currentUserId: ME })!;
};

it.each(['new', 'restored'] as const)(
  'keeps a %s standalone after the SDK resets its timeline, saves it, and reopens it cold',
  async (source) => {
    if (source === 'restored')
      await saveAllThreadsFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
        fact('$bench', 'Orchard bench'),
      ]);
    const { page, roomById } = setup();
    const room = roomById.get(ORCHARD)!;
    const live = liveBench(room);
    const { rerender, unmount } = render(page(false, [live]));
    await screen.findByText('Orchard bench');
    await waitFor(async () => {
      const { facts } = await loadAllThreadsCheckpoint(SESSION, [ORCHARD]);
      expect(facts.get(ORCHARD)?.[0]?.id).toBe('$bench');
    });
    room.resetLiveTimeline('limited', null);
    const gate = liveBench(room, '$gate', 'Garden gate');
    rerender(page(false, [gate]));
    expect(screen.getByRole('status').textContent).toContain('Orchard bench');
    await waitFor(async () => {
      const { facts } = await loadAllThreadsCheckpoint(SESSION, [ORCHARD]);
      expect(
        facts
          .get(ORCHARD)
          ?.map(({ id }) => id)
          .sort()
      ).toEqual(['$bench', '$gate']);
    });
    unmount();
    render(setup().page(false));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Orchard bench'));
  }
);

it('does not blank a first passive pane with a usable live list', () => {
  const { page, roomById, frames } = setup(true);
  render(page(false, [liveBench(roomById.get(ORCHARD)!)]));
  expect(frames).toEqual(['Orchard bench']);
});

it('shows existing live cards on the first frame of a warm remount', async () => {
  const { page, frames, roomById } = setup();
  const { unmount } = render(page(false));
  await screen.findByText('empty');
  unmount();
  frames.length = 0;
  render(page(false, [liveBench(roomById.get(ORCHARD)!)]));
  expect(frames[0]).toBe('Orchard bench');
});

it('restores the saved position on a fresh client whose background listing has finished', async () => {
  const { page, frames, roomById, scrollMemory } = setup();
  const live = liveBench(roomById.get(ORCHARD)!);
  await saveAllThreadsFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    fact(live.threadRootId, 'Orchard bench'),
  ]);
  await saveAllThreadsLocation(captureCacheStoreWriteLease(SESSION, ALL_THREADS_LOCATION_ROOM), {
    scrollTop: 600,
    anchors: [{ roomId: ORCHARD, rootId: live.threadRootId, offset: 12 }],
  });
  await Promise.all(
    [...roomById.values()].map(async (room) => {
      vi.spyOn(room, 'fetchRoomThreads').mockResolvedValue(undefined);
      await loadRoomThreads(room);
      expect(roomThreadListIsListed(room)).toBe(true);
    })
  );

  render(page(false, [live]));
  await screen.findByText('Orchard bench');
  expect(scrollMemory.get('all')).toEqual({
    scrollTop: 600,
    anchors: [{ key: live.key, offset: 12 }],
  });
  expect(frames[0]).toBe('restoring');
});

it('persists a visible standalone root without giving single-room restore a fake thread', async () => {
  const { page, roomById, reportViewport } = setup();
  const live = liveBench(roomById.get(ORCHARD)!);
  render(page(false, [live]));
  await screen.findByText('Orchard bench');
  await waitFor(async () => {
    const { facts } = await loadAllThreadsCheckpoint(SESSION, [ORCHARD]);
    expect(facts.get(ORCHARD)?.[0]?.id).toBe('$bench');
  });
  act(() => reportViewport({ scrollTop: 0, anchors: [{ key: live.key, offset: 0 }] }));
  await waitFor(async () => {
    expect(
      (await loadCachedEventsAcrossRoomScopes(SESSION, ORCHARD, ['$bench'])).has('$bench')
    ).toBe(true);
  });
  const coldRoom = setup().roomById.get(ORCHARD)!;
  const roots = await loadCachedThreadRootsForRoom(SESSION, ORCHARD);
  restoreCachedRoomThreads(
    coldRoom,
    roots.map(({ rootEvent }) => ({ rootEvent: new MatrixEvent(rootEvent) }))
  );
  expect(coldRoom.getThreads()).toEqual([]);
  expect(await loadCachedRoomEvent(SESSION, ORCHARD, '$bench')).toBeDefined();
});

it.each(['offline root', 'offline reply', 'offline title', 'missing keys', 'unfiltered'] as const)(
  'opens offscreen encrypted search with the ordinary matcher (%s)',
  async (mode) => {
    const { mx, page, roomById, reportViewport } = setup(
      false,
      mode === 'unfiltered' ? '' : 'lavender'
    );
    const room = roomById.get(ORCHARD)!;
    room.currentState.setStateEvents([
      new MatrixEvent({
        room_id: ORCHARD,
        event_id: '$encryption',
        sender: ME,
        type: 'm.room.encryption',
        state_key: '',
        content: { algorithm: 'm.megolm.v1.aes-sha2' },
      }),
    ]);
    const root = (eventId: string) => ({
      room_id: ORCHARD,
      event_id: eventId,
      origin_server_ts: 10,
      sender: ME,
      type: 'm.room.encrypted',
      content: { ciphertext: eventId },
    });
    const first = '$bench';
    const offscreen = '$lavender';
    const detail = mode === 'offline reply' || mode === 'offline title' ? '$detail' : undefined;
    const relation = { rel_type: 'm.thread', event_id: offscreen };
    await saveRoomEventsToCache(SESSION, ORCHARD, [
      root(first),
      root(offscreen),
      ...(detail
        ? [{ ...root(detail), content: { ciphertext: detail, 'm.relates_to': relation } }]
        : []),
    ]);
    await saveAllThreadsFacts(
      captureAllThreadsWriteLease(SESSION, ORCHARD),
      [first, offscreen].map((id) => ({
        id,
        indexed: id === offscreen && !!detail,
        replyId: id === offscreen && mode === 'offline reply' ? detail : undefined,
        titleId: id === offscreen && mode === 'offline title' ? detail : undefined,
        activity: 10,
        senderId: ME,
        unread: false,
        rootTs: 10,
      }))
    );
    await saveAllThreadsLocation(captureCacheStoreWriteLease(SESSION, ALL_THREADS_LOCATION_ROOM), {
      scrollTop: 0,
      anchors: [{ roomId: ORCHARD, rootId: first, offset: 0 }],
    });
    const giveKey = (event: MatrixEvent) =>
      event['setClearData']({
        clearEvent: {
          type: 'm.room.message',
          content: {
            msgtype:
              detail && event.getId() === detail && mode === 'offline title'
                ? 'm.notice'
                : 'm.text',
            body:
              event.getId() === (detail ?? offscreen) ? 'Lavender by the path' : 'Orchard bench',
            ...(detail && event.getId() === detail ? { 'm.relates_to': relation } : null),
            ...(mode === 'offline title' && event.getId() === detail
              ? { 'io.mindroom.thread_summary': { version: 1, summary: 'Lavender by the path' } }
              : null),
          },
        },
      });
    vi.spyOn(mx, 'getCrypto').mockReturnValue({} as NonNullable<ReturnType<typeof mx.getCrypto>>);
    const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
      if (event.getId() === first || mode !== 'missing keys') giveKey(event);
    });
    const { rerender } = render(page(false));
    if (mode === 'unfiltered') {
      await waitFor(() =>
        expect(screen.getByRole('status').textContent).toContain('Orchard bench')
      );
      expect(decrypt.mock.calls.map(([event]) => event.getId())).toEqual([first]);
    } else if (mode === 'missing keys') {
      await screen.findByText('empty');
      expect(screen.getByRole('status').dataset.count).toBe('0');
      const event = new MatrixEvent(root(offscreen));
      giveKey(event);
      room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
      rerender(
        page(false, [
          buildCrossRoomThreadIndexEntry({ room, threadRootId: offscreen, currentUserId: ME })!,
        ])
      );
      expect(screen.getByRole('status').dataset.count).toBe('1');
    } else {
      const key = getCrossRoomThreadIndexKey(ORCHARD, offscreen);
      expect((await screen.findByText(key)).dataset.count).toBe('1');
      act(() => reportViewport({ scrollTop: 100, anchors: [{ key, offset: 0 }] }));
      act(() =>
        reportViewport({
          scrollTop: 110,
          anchors: [{ key: getCrossRoomThreadIndexKey(ORCHARD, first), offset: 0 }],
        })
      );
      expect(screen.getByRole('status').textContent).toBe(key);
    }
    expect(mx.http.authedRequest).not.toHaveBeenCalled();
  }
);

it('saves during continuous updates and flushes only the dirty latest frame on departure', async () => {
  const { page, roomById } = setup();
  const { rerender, unmount } = render(page(false));
  await screen.findByText('empty');
  const room = roomById.get(ORCHARD)!;
  const facts = async () => (await loadAllThreadsCheckpoint(SESSION, [ORCHARD])).facts.get(ORCHARD);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    for (const id of ['$one', '$two', '$three']) {
      act(() => rerender(page(false, [liveBench(room, id, id)])));
      act(() => {
        vi.advanceTimersByTime(90);
      });
    }
    expect((await facts())?.map(({ id }) => id)).toEqual(['$one', '$two', '$three']);
    act(() => rerender(page(false, [liveBench(room, '$last', 'Last')])));
    unmount();
    expect((await facts())?.map(({ id }) => id)).toEqual(['$one', '$two', '$three', '$last']);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['evict', 'leave'] as const)('does not write retained facts back after %s', async (how) => {
  await save(ORCHARD, 'Old orchard bench');
  const { page, roomById } = setup();
  const { rerender, unmount } = render(page(false));
  await screen.findByText('Old orchard bench');
  const room = roomById.get(ORCHARD)!;
  const entry = liveBench(room);
  rerender(page(false, [entry]));
  await act(async () => {
    if (how === 'evict') await clearRoomCachedContent(SESSION, ORCHARD);
    else {
      room.updateMyMembership(KnownMembership.Leave);
      await discardAllThreadsRoom(SESSION, ORCHARD);
    }
  });
  room.resetLiveTimeline('limited', null);
  rerender(page(false));
  expect(screen.getByRole('status').textContent).toBe('empty');
  unmount();
  expect((await loadAllThreadsCheckpoint(SESSION, [ORCHARD])).facts.has(ORCHARD)).toBe(false);
});
