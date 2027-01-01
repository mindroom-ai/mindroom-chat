// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { Capacitor } from '@capacitor/core';
import { IDBFactory } from 'fake-indexeddb';
import {
  ClientEvent,
  createClient,
  Direction,
  EventStatus,
  EventTimelineSet,
  KnownMembership,
  MatrixError,
  MatrixEvent,
  MatrixEventEvent,
  NotificationCountType,
  Room,
  RoomEvent,
  RoomStateEvent,
  SyncState,
  ThreadFilterType,
  type IRoomEvent,
} from 'matrix-js-sdk';
import { ReceiptType } from 'matrix-js-sdk/lib/@types/read_receipts';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { Activity, useLayoutEffect, type PropsWithChildren } from 'react';
import { createStore, Provider } from 'jotai';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ClientConfigProvider } from '../../config/useClientConfig';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { PaneCollapsedContext } from '../../lib/hooks/usePaneCollapsed';
import { allRoomsAtom } from '../../matrix/state/roomList';
import {
  MINDROOM_ACTIVE_RUNS_EVENT,
  observeActiveRunsSync,
} from '../../matrix/protocol/activeRunsContract';
import {
  MINDROOM_TOOL_APPROVAL_EVENT,
  MINDROOM_TOOL_APPROVAL_RESPONSE_EVENT,
} from '../../matrix/protocol/toolApproval';
import {
  clearThreadReceiptTargets,
  rememberThreadReceiptTargets,
} from '../../matrix/threadReceiptTargets';
import { keepUnthreadedReceiptEvents, setThreadReceiptFailed } from '../../matrix/receiptReadTs';
import { keepCachedHistoryReplies } from '../../event-store/cache/cachedHistoryReplies';
import { closeClient, onClientClose } from '../../matrix/client/closeClient';
import { relistThreadsAfterGaps } from '../../matrix/client/threadListGaps';
import { registerTrustClient } from '../../matrix/protocol/agentTrustStore';
import { keepSyncedEdits } from '../../matrix/client/syncedEdits';
import { keepThreadReplyCounts } from '../../matrix/client/threadReplyCounts';
import * as engineContext from '../../event-store/engine/engineContext';
import { createSyncEngine, stopSyncEngineForClient } from '../../event-store/engine/syncEngine';
import { useAllThreadsRooms } from './useAllThreadsRooms';
import { ALL_THREADS_SCOPE, getAllThreadsScopeKey } from './roomCatalog';
import { AllThreadsView } from './AllThreadsView';
import { threadListNeighbor } from '../../room/threadListStep';
import { useAllThreadsController } from './useAllThreadsController';
import { useThreadIndex, type UseThreadIndexOptions } from '../overview/useThreadIndex';
import { useRoomThreadResolutionMap } from '../tags/useRoomThreadTags';
import { useThreadOverviewRefreshCounter } from '../overview/threadOverviewRefreshCounter';
import { useRoomThreadSummaryState } from '../../event-store/threads/useRoomThreadSummaryState';
import { useThreadStreamingState } from '../../event-store/threads/useThreadStreamingState';
import { clearThreadSummarySharedState } from '../../event-store/threads/threadSummaryState';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { displayThreadMessageCount } from '../overview/compactThreadCardViewModel';
import {
  clearCompactRoomSectionsStore,
  getCompactRoomSectionsAtom,
} from '../overview/compactRoomSections';
import * as compactColumnsAvailable from '../overview/useCompactColumnsAvailable';
import { seedCompactColumnsPosition } from '../overview/useCompactColumnsBoard';
import { stubColumnLayout, stubCompactLayout } from '../overview/compactBlocks.test.shared';
import { displayThreadReplyCount } from '../threadBadgeViewModel';
import {
  clearRoomThreadFiltersStore,
  getRoomThreadFilterStorageKey,
  roomThreadFilterAtomFamily,
} from '../overview/roomThreadFilterState';
import {
  decrypted,
  enableEncryption,
  listRoot,
  liveEntry,
  captureLive,
  reply,
  root,
} from './test-utils/checkpointFixtures';
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { deferred } from '../open/test-utils/deferred';
import {
  discardAllThreadsRoom,
  recordAllThreadsRemovals,
} from '../../event-store/cache/db/cacheStoreAllThreads';
import { enqueueCacheWork } from '../../event-store/cache/db/cacheScheduler';
import { holdUnsavedRoomCacheGap } from '../../event-store/cache/db/cacheStoreGap';
import { readMetaRecord, updateMetaRecord } from '../../event-store/cache/db/cacheStoreMeta';
import {
  buildEventCacheKey,
  buildRedactedRelationMetaKey,
  EVENTS_STORE,
  META_STORE,
  ROOM_SCOPE,
} from '../../event-store/cache/db/cacheStoreSchema';
import { transactionComplete } from '../../event-store/cache/db/cacheStorePages';
import {
  factKey,
  SCOPE as CHECKPOINT_SCOPE,
} from '../../event-store/cache/db/cacheStoreThreadFacts';
import { createEngineWriteThrough } from '../../event-store/engine/engineWriteThrough';
import * as interactionIdle from '../../navigation/interactionIdle';
import { clearRoomCachedContent } from '../../event-store/cache/db/cacheEviction';
import { saveRoomEventsToCacheCommitted } from '../../event-store/cache/db/cacheStoreSaves';
import { trackPendingThreadEvent } from '../../event-store/cache/pendingThreadEvents';
import {
  resetCacheStoreForTesting,
  deleteCacheStoreDb,
  openCacheStore,
} from '../../event-store/cache/db/cacheStoreDb';
import {
  ALL_THREADS_LOCATION_ROOM,
  THREAD_CATALOGUE_LIMIT,
  captureAllThreadsWriteLease,
  captureCacheStoreWriteLease,
  loadAllThreadsCheckpoint,
  loadCachedEventsAcrossRoomScopes,
  loadCachedRoomEvent,
  loadCachedThreadEvent,
  loadCachedThreadRootsForRoom,
  deleteRoomEventsFromCache,
  saveRoomEventsToCache,
  saveThreadEventsToCache,
  saveAllThreadsFacts,
  type AllThreadsFact,
  saveAllThreadsLocation,
} from '../../event-store/cache/eventRepository';
import { hasLoadedEveryThreadReply } from '../../event-store/threads/threadUtils';
import { DAY_MS } from '../../event-store/threads/threadTimeFilter';
import { loadRoomThreads, roomThreadListIsListed } from '../../event-store/threads/roomThreadList';
import type { ScrollAnchorMemory, ScrollAnchorSnapshot } from '../../ui/scrollAnchorMemory';
import { ROOM_OVERVIEW_HEIGHT } from '../../ui/styles/threadHeaderInset';
import {
  applyCrossRoomThreadIndexBatch,
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import * as crossRoomIndex from '../cross-room/crossRoomThreadIndex';
import * as discovery from './standaloneThreadEntries';
import { useCrossRoomThreadIndex } from '../cross-room/useCrossRoomThreadIndex';
import { QUESTION_WAITS_MS } from '../cross-room/threadSignals';
import { getThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { createInitializedThreadForRoot } from '../../event-store/sdk/threadBootstrapSdk';
import { restoreCachedRoomThreads } from '../../event-store/sdk/roomTimelineSdk';
import { setRoomEventPinned } from '../../event-store/threads/threadPinning';
import { MINDROOM_THREAD_TAGS_EVENT, RESOLVED_TAG } from '../../event-store/threads/threadTags';
import { StateEvent } from '../../matrix/types/room';
import * as detached from '../../matrix/client/detachedEventDecryption';
import * as eventRepository from '../../event-store/cache/eventRepository';
import * as windowReader from './allThreadsCheckpointWindow';
import * as checkpointModel from './allThreadsCheckpointModel';
import * as checkpointProjections from './allThreadsProjection';
import * as allThreadsModel from './allThreadsModel';
import { useAllThreadsCheckpoint } from './useAllThreadsCheckpoint';
import { createAllThreadsRoomSnapshot } from './allThreadsRoomSnapshot';
import { filterAndSortMultiRoomThreads } from './allThreadsModel';
import { entrySearchText } from './allThreads.test.shared';
import {
  createDefaultThreadFilterState,
  hasActiveThreadFilters,
  serializeThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { findMatchingSavedView } from '../../event-store/threads/savedThreadViews';
import { QUIET_AFTER_MS } from '../../event-store/threads/threadWorkflow';

vi.mock('../../composer/RoomInput', () => ({ RoomInput: () => null }));
vi.mock('../../event-store/cache/db/cacheStoreLegacyWipe', () => ({
  performLegacyDbWipe: vi.fn(async () => undefined),
}));
vi.mock('../../event-store/engine/engineContext', async () => {
  const { createEnginePersistFacade } =
    await import('../../event-store/engine/enginePersistFacade');
  const engine = {
    sessionId: SESSION,
    isStarted: () => true,
    persist: createEnginePersistFacade({ sessionId: SESSION }),
  };
  return { useOptionalSyncEngine: () => engine, useSyncEngine: () => engine };
});
const SESSION = vi.hoisted(() => 'orchard-snapshot');
const ORCHARD = '!orchard:example.org';
const GARDEN = '!garden:example.org';
const ME = '@grower:example.org';

const setup = (
  paused = false,
  freeText = '',
  lazyLoadMembers = false,
  checkWaiting = false,
  roomIds = [ORCHARD, GARDEN],
  continuousDiscovery = false
) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: ME });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  vi.spyOn(mx.http, 'authedRequest').mockResolvedValue({ chunk: [] });
  const roomById = new Map(roomIds.map((id) => [id, new Room(id, mx, ME, { lazyLoadMembers })]));
  roomById.forEach((room) => {
    room.updateMyMembership(KnownMembership.Join);
    mx.store.storeRoom(room);
  });
  if (continuousDiscovery) {
    onClientClose(mx, relistThreadsAfterGaps(mx));
    registerTrustClient(mx);
    observeActiveRunsSync(mx);
    for (const room of roomById.values()) {
      mx.reEmitter.reEmit(room, [
        RoomEvent.Timeline,
        RoomEvent.TimelineReset,
        RoomEvent.MyMembership,
      ]);
    }
    onTestFinished(() => closeClient(mx));
  }
  const store = createStore();
  store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [...roomById.keys()] });
  const scrollMemory: ScrollAnchorMemory = new Map();
  const noEntries = [] as const;
  const searchRoomIds = new Set([ORCHARD]);
  let invalidate: ((room: Room) => void) | undefined;
  let projected: readonly CrossRoomThreadIndexEntry[] = noEntries;
  let reportViewport: ((snapshot: ScrollAnchorSnapshot, departing?: boolean) => void) | undefined;
  const frames: string[] = [];
  const localBodies: unknown[][] = [];
  const List = ({
    live,
    memberVersion,
    freeText,
  }: {
    live: readonly CrossRoomThreadIndexEntry[];
    memberVersion: number;
    freeText: string;
  }) => {
    const { checkpointVersion } = useAllThreadsRooms(ALL_THREADS_SCOPE, paused);
    const { entries, ready, roots, onListed, onViewport } = useAllThreadsCheckpoint({
      mx,
      roomById,
      live,
      paused,
      global: true,
      scrollMemory,
      scopeKey: 'all',
      roomsVersion: checkpointVersion,
      memberVersion,
      searchRoomIds: freeText.trim() ? searchRoomIds : undefined,
    });
    invalidate = onListed;
    projected = entries;
    reportViewport = onViewport;
    const signalsOf = (entry: CrossRoomThreadIndexEntry) =>
      getThreadSignalsReader(mx).read(
        roomById.get(entry.roomId)!,
        entry,
        ME,
        Date.now(),
        roots?.get(entry.key)
      );
    const matched =
      freeText || checkWaiting
        ? filterAndSortMultiRoomThreads({
            entries,
            roomsById: new Map([...roomById].map(([id, room]) => [id, { name: room.name, room }])),
            allowedRoomIds: new Set([ORCHARD]),
            filterState: {
              ...createDefaultThreadFilterState(),
              freeText,
              ...(checkWaiting && { waiting: 'include' }),
            },
            signalsOf,
            hasMindroomAgents: false,
            snoozeNow: Date.now(),
          }).orderedKeys
        : [];
    const summaries = freeText
      ? matched.join(',')
      : entries.map(({ summaryText }) => summaryText).join(',');
    const contents = ready || entries.length > 0 ? summaries || 'empty' : 'restoring';
    useLayoutEffect(() => {
      frames.push(contents);
      localBodies.push(
        Array.from(roots?.values() ?? [], ({ root }) => root?.event?.getContent().body)
      );
    });
    const waiting = entries.flatMap((entry) => {
      const { pendingQuestion } = signalsOf(entry);
      return pendingQuestion ? [pendingQuestion.eventId] : [];
    });
    return (
      <output
        data-ready={ready}
        data-local-roots={roots?.size ?? 0}
        data-waiting={waiting.join(',')}
        data-count={matched.length}
        data-tags={entries.flatMap(({ tags }) => tags).join(',')}
        data-badge={entries[0]?.threadRecord.presentation.messageCount}
        data-preview={entries[0]?.threadRecord.presentation.latestReplyPreviewText}
        data-unread={entries[0]?.isUnread}
      >
        {contents}
      </output>
    );
  };
  const page = (
    threadOpen: boolean,
    live: readonly CrossRoomThreadIndexEntry[] = noEntries,
    memberVersion = 0,
    search = freeText
  ) => (
    <Provider store={store}>
      <MatrixClientProvider value={mx}>
        <Activity mode={threadOpen ? 'hidden' : 'visible'}>
          <List live={live} memberVersion={memberVersion} freeText={search} />
        </Activity>
        {threadOpen && <h1>Open orchard thread</h1>}
      </MatrixClientProvider>
    </Provider>
  );
  return {
    mx,
    store,
    page,
    frames,
    localBodies,
    roomById,
    scrollMemory,
    entries: () => projected,
    entry: (roomId: string) => projected.find((entry) => entry.roomId === roomId),
    invalidate: (roomId: string) => invalidate?.(roomById.get(roomId)!),
    reportViewport: (s: ScrollAnchorSnapshot, departing?: boolean) =>
      reportViewport?.(s, departing),
  };
};

const controllerWrapper = ({ mx, store }: ReturnType<typeof setup>) => {
  const queryClient = new QueryClient();
  return ({ children }: PropsWithChildren) => (
    <Provider store={store}>
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <ClientConfigProvider value={{}}>
            <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>
          </ClientConfigProvider>
        </QueryClientProvider>
      </MemoryRouter>
    </Provider>
  );
};

const fact = (id: string, text: string) => ({
  id,
  activity: 10,
  indexed: false,
  senderId: ME,
  replyCount: 0,
  unread: false,
  presentation: {
    root: text,
    mentionsViewer: true,
    originalSenderIsViewer: false,
    people: [ME],
    participants: [ME],
  },
});

const seedFacts = (lease: ReturnType<typeof captureAllThreadsWriteLease>, rows: AllThreadsFact[]) =>
  saveAllThreadsFacts(lease, new Map(rows.map((next) => [next.id, { next }])));
const save = async (roomId: string, text: string) => {
  expect(
    await seedFacts(captureAllThreadsWriteLease(SESSION, roomId), [fact('$root', text)])
  ).toEqual(new Map());
};

const saveLocation = (location: Parameters<typeof saveAllThreadsLocation>[1]) =>
  saveAllThreadsLocation(captureCacheStoreWriteLease(SESSION, ALL_THREADS_LOCATION_ROOM), location);
const savedIds = async (id: string) =>
  (await loadAllThreadsCheckpoint(SESSION, [id])).facts
    .get(id)
    ?.map(({ id }) => id)
    .sort();

const savedRow = async () =>
  (await loadAllThreadsCheckpoint(SESSION, [ORCHARD])).facts.get(ORCHARD)?.[0];

const viewerMatches = (room: Room, entry: CrossRoomThreadIndexEntry) =>
  [
    { forMe: true },
    { people: [ME] },
    { fromTerms: [{ state: 'include' as const, value: 'me' }] },
  ].map((filter) =>
    filterAndSortMultiRoomThreads({
      entries: [entry],
      roomsById: new Map([[ORCHARD, { name: room.name, room }]]),
      allowedRoomIds: new Set([ORCHARD]),
      filterState: { ...createDefaultThreadFilterState(), ...filter },
      viewerUserId: ME,
      hasMindroomAgents: false,
      snoozeNow: Date.now(),
    }).orderedKeys.includes(entry.key)
  );

it('refreshes a cached checkpoint-only run on first live sync without a live index entry', async () => {
  await save(ORCHARD, 'Cached orchard status');
  const { mx, roomById, page, entry, store } = setup();
  const room = roomById.get(ORCHARD)!;
  const cached = { fromCache: true };
  const sync = vi.spyOn(mx, 'getSyncStateData').mockReturnValue(cached);
  const agent = '@mindroom_helper:example.org';
  const ts = Date.now();
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: StateEvent.RoomMember,
      room_id: ORCHARD,
      sender: agent,
      state_key: agent,
      content: { membership: KnownMembership.Join },
    }),
    new MatrixEvent({
      type: MINDROOM_ACTIVE_RUNS_EVENT,
      event_id: '$saved-run',
      room_id: ORCHARD,
      sender: agent,
      state_key: agent,
      origin_server_ts: ts,
      content: { version: 1, updated_at: ts, ttl_ms: 30_000, threads: [{ thread_id: '$root' }] },
    }),
  ]);
  render(page(false));
  await waitFor(() => expect(entry(ORCHARD)?.summaryText).toBe('Cached orchard status'));
  expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(0);
  expect(entry(ORCHARD)?.threadRecord.status.isStreaming).toBe(false);

  await act(async () => {
    const live = { fromCache: false };
    sync.mockReturnValue(live);
    mx.emit(ClientEvent.Sync, SyncState.Prepared, SyncState.Prepared, live);
  });
  expect(entry(ORCHARD)?.threadRecord.status.isStreaming).toBe(true);
});

beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));
afterEach(() => {
  clearThreadReceiptTargets(ME);
  cleanup();
  clearThreadSummarySharedState(SESSION);
  clearCompactRoomSectionsStore(ME);
  clearRoomThreadFiltersStore(ME);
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
    await saveLocation({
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
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
      fact('$root', 'Orchard bench'),
      fact('$gate', 'Orchard gate'),
    ]);
    const { page, roomById, frames } = setup();
    const { rerender } = render(page(false));
    await screen.findByText('Orchard gate,Orchard bench');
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
    const live = liveEntry(roomById.get(ORCHARD)!, newRoot);
    rerender(page(false, [live]));
    await waitFor(async () => {
      expect(await savedIds(ORCHARD)).toEqual(['$gate', '$path']);
    });
  }
);

const foldedSend = () => {
  const send = { id: 'send', version: 2, total: 2 };
  const file = root();
  file.event.content = {
    msgtype: 'm.file',
    body: 'notes.txt',
    url: 'mxc://example.org/notes',
    'io.mindroom.submission': { ...send, index: 0, role: 'attachment', more: true },
  };
  const text = reply('$caption', 200, 'Lavender', {
    'io.mindroom.submission': { ...send, index: 1, role: 'caption', more: false },
  });
  return { file, text };
};

const editCaption = (id: string, ts: number, body: string) =>
  reply(id, ts, `* ${body}`, {
    'm.relates_to': { rel_type: 'm.replace', event_id: '$caption' },
    'm.new_content': { msgtype: 'm.text', body },
  });

it('keeps the file preview when a folded caption has no display text', async () => {
  const { file, text } = foldedSend();
  const room = setup().roomById.get(ORCHARD)!;
  await room.addLiveEvents([file, text], { addToState: false, fromCache: true });
  text.makeReplaced(editCaption('$edit', 300, '---'));
  const live = liveEntry(room);
  expect(displayThreadReplyCount(live.threadRecord)).toBe(0);
  const fact = captureLive(room, live);
  expect(fact.presentation?.caption?.eventId).toBe('$caption');
  expect(fact.presentation?.root).toBeUndefined();
  expect(live.rootPreviewText).toBe('notes.txt');
  const cold = checkpointModel.createCheckpointRoomReader(setup().roomById.get(ORCHARD)!, ME);
  const reopened = cold(fact, undefined, { root: new MatrixEvent(file.event) });
  expect(reopened.entry?.rootPreviewText).toBe('notes.txt');
});

it('updates an offscreen folded caption from sync without replacing its answer', async () => {
  const { file, text } = foldedSend();
  const answer = reply('$answer', 300, 'Bring a spade', { 'm.mentions': { user_ids: [ME] } });
  answer.event.sender = '@helper:example.org';
  const warm = setup().roomById.get(ORCHARD)!;
  await warm.addLiveEvents([file, text, answer], { addToState: false, fromCache: true });
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    captureLive(warm, liveEntry(warm)),
  ]);
  const { mx, page, roomById, entry } = setup(false, 'Rosemary');
  const room = roomById.get(ORCHARD)!;
  const stop = keepSyncedEdits(mx);
  try {
    const view = render(page(false));
    const status = screen.getByRole('status');
    await waitFor(() => expect(entry(ORCHARD)?.summaryText).toBe('Lavender'));
    const edit = editCaption('$new', 400, 'Rosemary');
    await act(async () => {
      await room.addLiveEvents([edit], { addToState: false });
      mx.emit(ClientEvent.Event, edit);
    });
    expect(room.findEventById('$caption')).toBeFalsy();
    expect.soft(status.dataset).toMatchObject({
      localRoots: '0',
      count: '1',
      preview: 'Bring a spade',
    });
    expect.soft(entry(ORCHARD)?.summaryText).toBe('Rosemary');
    expect.soft(entrySearchText(entry(ORCHARD)!)).not.toContain('lavender');
    view.unmount();
    expect(await savedRow()).toMatchObject({
      replyId: '$answer',
      presentation: {
        root: 'Rosemary',
        caption: { eventId: '$caption', edit: { eventId: '$new' } },
        replyParticipation: { eventId: '$answer', senderId: answer.getSender() },
      },
    });
  } finally {
    stop();
  }
});

it.each(['latest_event', 'io.mindroom.latest_reply'])(
  'recaptures a folded caption edited only in %s on a partial listing',
  async (key) => {
    const { file, text } = foldedSend();
    const warm = setup().roomById.get(ORCHARD)!;
    await warm.addLiveEvents([file, text], { addToState: false, fromCache: true });
    const save = async (next: AllThreadsFact, before?: AllThreadsFact) => {
      await saveAllThreadsFacts(
        captureAllThreadsWriteLease(SESSION, ORCHARD),
        new Map([[next.id, { before, next }]])
      );
      return (await savedRow())!;
    };
    const initial = await save(captureLive(warm, liveEntry(warm)));
    const list = (fact: typeof initial, edit: MatrixEvent) => {
      const room = setup().roomById.get(ORCHARD)!;
      const listed = new MatrixEvent({ ...file.event });
      const bundle = {
        count: 1,
        latest_event: text.event,
        'io.mindroom.latest_reply': text.event,
        [key]: { ...text.event, unsigned: { 'm.relations': { 'm.replace': edit.event } } },
      };
      listed.setUnsigned({ 'm.relations': { 'm.thread': bundle } });
      room.processListedThreadRoots([listed], true, [listed.event]);
      return checkpointModel.createCheckpointRoomReader(room, ME)(fact, liveEntry(room, listed));
    };
    const check = (entry: CrossRoomThreadIndexEntry) => {
      expect(entry.summaryText).toBe('Rosemary');
      expect(entrySearchText(entry)).toContain('rosemary');
      expect(entrySearchText(entry)).not.toContain('lavender');
      expect(entry.threadRecord.presentation.latestReplyPreviewText).toBeUndefined();
      expect(displayThreadReplyCount(entry.threadRecord)).toBe(0);
    };
    const fresh = list(initial, editCaption('$new', 400, 'Rosemary'));
    check(fresh.entry!);
    const saved = await save(fresh.next!.fact, initial);
    expect(saved.replyId).toBeUndefined();
    const cold = checkpointModel.createCheckpointRoomReader(setup().roomById.get(ORCHARD)!, ME);
    check(cold(saved).entry!);
    check(list(saved, editCaption('$old', 300, 'Sage')).entry!);
    const room = setup().roomById.get(ORCHARD)!;
    const answered = listRoot(
      room,
      new MatrixEvent(file.event),
      reply('$answer', 350, 'Bring a spade'),
      2
    );
    const next = checkpointModel.createCheckpointRoomReader(room, ME)(saved, answered).next!;
    const reopened = cold(await save(next.fact, saved)).entry!;
    expect(reopened.summaryText).toBe('Rosemary');
    expect(reopened.threadRecord.presentation.latestReplyPreviewText).toBe('Bring a spade');
    expect(displayThreadReplyCount(reopened.threadRecord)).toBe(1);
  }
);

it.each(['$caption', '$edit', 'encrypted caption', 'encrypted edit'])(
  'keeps only safe folded caption text on cold reopen (%s)',
  async (source) => {
    const room = setup().roomById.get(ORCHARD)!;
    const { file, text } = foldedSend();
    const caption = source === 'encrypted caption' ? decrypted(text) : text;
    await room.addLiveEvents([file, caption], { addToState: false, fromCache: true });
    const edited = source.endsWith('edit');
    if (edited) {
      const edit = editCaption('$edit', 400, 'Lavender beds');
      caption.makeReplaced(source === 'encrypted edit' ? decrypted(edit) : edit);
    }
    const title = edited ? 'Lavender beds' : 'Lavender';
    if (!source.startsWith('encrypted')) {
      const initial = captureLive(room, liveEntry(room));
      const reopened = setup().roomById.get(ORCHARD)!;
      const listedFile = new MatrixEvent({ ...file.event });
      listedFile.setUnsigned({
        'm.relations': { 'm.thread': { count: 1, latest_event: caption.event } },
      });
      reopened.processListedThreadRoots([listedFile], true, [listedFile.event]);
      const read = checkpointModel.createCheckpointRoomReader(reopened, ME);
      const { entry, next } = read(initial, liveEntry(reopened, listedFile));
      expect(entry?.summaryText).toBe(title);
      expect(entry?.threadRecord.presentation.latestReplyPreviewText).toBeUndefined();
      expect(displayThreadReplyCount(entry!.threadRecord)).toBe(0);
      expect(next!.fact.replyId).toBeUndefined();
    }
    const answer = reply('$answer', 300, 'Bring a spade');
    await room.addLiveEvents([answer], { addToState: false, fromCache: true });
    const live = liveEntry(room);
    expect(live.summaryText).toBe(title);
    const counts = ({ threadRecord }: CrossRoomThreadIndexEntry) => ({
      rawMessages: threadRecord.presentation.messageCount,
      rawReplies: threadRecord.status.replyCount,
      card: displayThreadMessageCount(threadRecord),
      badge: displayThreadReplyCount(threadRecord),
    });
    const folded = { rawMessages: 2, rawReplies: 2, card: 1, badge: 1 };
    expect(counts(live)).toEqual(folded);
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [captureLive(room, live)]);
    const row = await savedRow();
    if (source.startsWith('encrypted')) {
      expect(JSON.stringify(row)).not.toContain('Lavender');
      expect(row?.presentation).toBeUndefined();
      return;
    }
    const cold = checkpointModel.createCheckpointRoomReader(setup().roomById.get(ORCHARD)!, ME);
    const offscreen = cold(row).entry!;
    expect(offscreen.summaryText).toBe(title);
    expect.soft(counts(offscreen), 'offscreen').toEqual(folded);
    const visible = cold(row, undefined, { root: new MatrixEvent(file.event) });
    expect.soft(visible.entry?.summaryText).toBe(title);
    expect.soft(counts(visible.entry!), 'hydrated file').toEqual(folded);
    const listed = (count: number) => {
      const room = setup().roomById.get(ORCHARD)!;
      const live = listRoot(
        room,
        new MatrixEvent(file.event),
        new MatrixEvent(answer.event),
        count
      );
      return checkpointModel.createCheckpointRoomReader(room, ME)(row, live);
    };
    const partial = listed(2);
    expect.soft(counts(partial.entry!), 'partial listing').toEqual(folded);
    const recaptured = cold(partial.next!.fact).entry!;
    expect.soft(recaptured.summaryText).toBe(title);
    expect.soft(counts(recaptured), 'recaptured').toEqual(folded);
    const decreased = listed(1).entry!;
    expect(decreased.summaryText).not.toContain('Lavender');
    expect(counts(decreased)).toEqual({ rawMessages: 1, rawReplies: 1, card: 1, badge: 1 });
    const thread = room.getThread('$root')!;
    thread
      .getUnfilteredTimelineSet()
      .getLiveTimeline()
      .setPaginationToken(null, Direction.Backward);
    expect(hasLoadedEveryThreadReply(thread)).toBe(true);
    const complete = checkpointModel.createCheckpointRoomReader(room, ME)(row, live);
    expect(counts(complete.entry!)).toEqual(folded);
    await saveRoomEventsToCache(SESSION, ORCHARD, [
      {
        ...file.event,
        event_id: '$redaction',
        type: 'm.room.redaction',
        redacts: source,
        content: {},
      },
    ]);
    const after = cold(await savedRow()).entry!;
    expect.soft(after.summaryText).not.toContain('Lavender');
    expect.soft(entrySearchText(after)).not.toContain('lavender');
    expect(after.threadRecord.presentation.latestReplyPreviewText).toBe('Bring a spade');
    const raw = edited ? 2 : 1;
    expect(counts(after)).toEqual({ rawMessages: raw, rawReplies: raw, card: 1, badge: 1 });
  }
);

it('counts the surviving file reply when a folded pair loses its last file', async () => {
  const file = (index: number) =>
    reply(`$file${index}`, 200 + index, `notes${index}.txt`, {
      msgtype: 'm.file',
      url: `mxc://example.org/notes${index}`,
      'io.mindroom.submission': {
        id: 'send',
        version: 2,
        total: 2,
        index,
        role: 'attachment',
        more: index === 0,
      },
    });
  const warm = setup().roomById.get(ORCHARD)!;
  await warm.addLiveEvents([root(), file(0), file(1)], { addToState: false, fromCache: true });
  const live = liveEntry(warm);
  expect(displayThreadReplyCount(live.threadRecord)).toBe(1);
  const fact = captureLive(warm, live);
  const cold = setup().roomById.get(ORCHARD)!;
  cold.redactedBundledEdits.add('$file1');
  const listed = listRoot(cold, root(), file(0), 1);
  const read = checkpointModel.createCheckpointRoomReader(cold, ME);
  const record = read(fact, listed).entry!.threadRecord;
  expect(record.status.replyCount).toBe(1);
  expect(displayThreadReplyCount(record)).toBe(1);
});

it('keeps a checkpoint-only thread after its preview reply is redacted before listing', async () => {
  const older = reply('$older', 200, 'Use the clay pot');
  const latest = reply('$latest', 300, 'Use the wooden planter');
  const event = root();
  event.setUnsigned({
    'm.relations': {
      'm.thread': {
        count: 2,
        latest_event: latest.event,
        'io.mindroom.latest_reply': latest.event,
      },
    },
  });
  await saveRoomEventsToCache(SESSION, ORCHARD, [event.event, older.event, latest.event]);
  const row = fact('$root', 'Plant the lavender');
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    {
      ...row,
      indexed: true,
      activity: 300,
      rootTs: 100,
      replyCount: 2,
      replyId: '$latest',
      replyTs: 300,
      confirmedCount: { eventId: '$latest', ts: 300 },
      presentation: { ...row.presentation, preview: 'Use the wooden planter' },
    },
  ]);
  await saveLocation({
    scrollTop: 0,
    anchors: [{ roomId: ORCHARD, rootId: '$root', offset: 0 }],
  });
  const { page, roomById, frames } = setup();
  const { unmount } = render(page(false));
  expect((await screen.findByText('Plant the lavender')).dataset).toMatchObject({
    badge: '2',
    preview: 'Use the wooden planter',
  });
  expect(roomById.get(ORCHARD)?.getThread('$root')).toBeFalsy();
  frames.length = 0;
  await act(async () => {
    await saveRoomEventsToCache(SESSION, ORCHARD, [
      {
        room_id: ORCHARD,
        event_id: '$redaction',
        origin_server_ts: 400,
        sender: latest.getSender(),
        type: 'm.room.redaction',
        redacts: '$latest',
        content: {},
      },
    ]);
  });
  expect(screen.getByText('Plant the lavender').dataset.badge).toBe('1');
  expect(screen.getByRole('status').dataset.preview).toBeUndefined();
  expect(screen.getByRole('status').dataset.localRoots).toBe('1');
  expect(frames.length).toBeGreaterThan(0);
  expect(new Set(frames)).toEqual(new Set(['Plant the lavender']));
  unmount();

  render(setup().page(false));
  expect((await screen.findByText('Plant the lavender')).dataset.badge).toBe('1');
  expect(screen.getByRole('status').dataset.preview).toBeUndefined();
  const { facts } = await loadAllThreadsCheckpoint(SESSION, [ORCHARD]);
  expect(facts.get(ORCHARD)?.[0]?.confirmedCount).toEqual({ ts: 300 });
});

it.each(['viewer', 'third-party mention'])(
  'retains only surviving attribution after an older reply is redacted (%s)',
  async (source) => {
    const own = source === 'viewer';
    const replySender = own ? ME : '@helper:example.org';
    const older = new MatrixEvent({
      ...reply('$older', 200, 'Earlier reply').event,
      sender: replySender,
    });
    const independent = '@orchard-bot:example.org';
    const latestSender = '@gardener:example.org';
    const row = fact('$root', 'Plant the lavender');
    const senderId = root().getSender()!;
    await saveRoomEventsToCache(SESSION, ORCHARD, [older.event]);
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
      {
        ...row,
        senderId,
        indexed: true,
        replyCount: 3,
        ...(own && { ownReplyId: '$older' }),
        replyId: '$latest',
        replyTs: 300,
        confirmedCount: { eventId: '$latest', ts: 300, viewerParticipated: true },
        presentation: {
          ...row.presentation,
          mentionsViewer: false,
          latestSender,
          preview: 'Surviving reply',
          people: [...new Set([senderId, ME, replySender, independent, latestSender])],
          participants: [...new Set([senderId, ME, replySender, independent, latestSender])],
          replyParticipation: { eventId: '$older', senderId: replySender },
        },
      },
    ]);
    const mount = async () => {
      const client = setup();
      const view = render(client.page(false));
      await screen.findByText('Plant the lavender');
      return {
        view,
        matches: () => viewerMatches(client.roomById.get(ORCHARD)!, client.entry(ORCHARD)!),
      };
    };
    const warm = await mount();
    expect(warm.matches().slice(0, 2)).toEqual([true, true]);
    await act(async () => {
      await saveRoomEventsToCache(SESSION, ORCHARD, [
        {
          room_id: ORCHARD,
          event_id: '$redaction',
          origin_server_ts: 400,
          sender: replySender,
          type: 'm.room.redaction',
          redacts: '$older',
          content: {},
        },
      ]);
    });
    expect.soft(warm.matches().slice(0, 2)).toEqual([!own, !own]);
    warm.view.unmount();
    expect.soft((await mount()).matches().slice(0, 2)).toEqual([!own, !own]);
    const saved = (await savedRow())!;
    expect.soft(saved.confirmedCount).toEqual({
      eventId: '$latest',
      ts: 300,
      ...(!own && { viewerParticipated: true }),
    });
    const surviving = [senderId, ...(!own ? [ME] : []), independent, latestSender];
    expect(saved.presentation).toMatchObject({ people: surviving, participants: surviving });
  }
);

it.each(['before', 'at', 'saved sync'] as const)(
  'subtracts a redacted sync reply against a retained count (%s)',
  async (position) => {
    const warm = setup();
    const room = warm.roomById.get(ORCHARD)!;
    const stop = keepThreadReplyCounts(warm.mx);
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    try {
      const event = root();
      const lastListed = reply('$listed', 150, 'Use the clay pot');
      event.setUnsigned({
        'm.relations': { 'm.thread': { count: 50, latest_event: lastListed.event } },
      });
      const a = reply('$a', 200, 'First new reply');
      const b = reply('$b', 300, 'Second new reply');
      const savedSync = position === 'saved sync';
      if (savedSync) {
        await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
          {
            ...fact('$root', 'Plant the lavender'),
            indexed: true,
            replyCount: 52,
            confirmedCount: { eventId: '$b', ts: 300 },
            replyId: '$b',
            replyTs: 300,
          },
        ]);
        await room.addLiveEvents([event, lastListed, a, b], { addToState: false, fromCache: true });
      } else room.processListedThreadRoots([event], true, [event.event]);
      const thread = room.getThread('$root')!;
      if (savedSync) {
        expect(thread.serverThreadSummary).toBeUndefined();
        thread
          .getUnfilteredTimelineSet()
          .getLiveTimeline()
          .setPaginationToken('older', Direction.Backward);
      }
      const view = render(warm.page(false, [liveEntry(room)]));
      const card = await screen.findByText('Plant the lavender');
      expect(card.dataset.badge).toBe(savedSync ? '52' : '50');
      if (!savedSync)
        for (const [event, count] of [
          [a, 51],
          [b, 52],
        ] as const) {
          // eslint-disable-next-line no-await-in-loop
          await room.addLiveEvents([event], { addToState: false });
          view.rerender(warm.page(false, [liveEntry(room)]));
          expect(card.dataset.badge).toBe(String(count));
        }
      await waitFor(async () => expect((await savedRow())?.replyCount).toBe(52));
      const target = position === 'at' ? b : a;
      await room.addLiveEvents(
        [
          new MatrixEvent({
            ...target.event,
            event_id: '$redaction',
            type: 'm.room.redaction',
            redacts: target.getId(),
            content: {},
          }),
        ],
        { addToState: false }
      );
      view.rerender(warm.page(false, [liveEntry(room)]));
      expect(thread.initialEventsFetched).toBe(false);
      expect(thread.length).toBe(51);
      expect(card.dataset).toMatchObject({
        badge: '51',
        preview: position === 'at' ? 'First new reply' : 'Second new reply',
      });
      await waitFor(async () => expect((await savedRow())?.replyCount).toBe(51));
      view.unmount();
      render(setup().page(false));
      expect((await screen.findByText('Plant the lavender')).dataset.badge).toBe('51');
    } finally {
      Thread.hasServerSideSupport = support;
      stop();
    }
  }
);

it.each(['with the same server summary', 'after restart from cache'] as const)(
  'advances a paginated count past a redacted latest reply %s',
  async (mode) => {
    const event = root();
    const older = reply('$older', 200, 'Use the clay pot');
    const latest = reply('$latest', 300, 'Use the wooden planter');
    const next = reply('$next', 500, 'Move to the window');
    const redaction = () =>
      new MatrixEvent({
        ...latest.event,
        event_id: '$redaction',
        origin_server_ts: 400,
        type: 'm.room.redaction',
        redacts: '$latest',
        content: {},
      });
    event.setUnsigned({ 'm.relations': { 'm.thread': { count: 50, latest_event: latest.event } } });
    await saveRoomEventsToCache(SESSION, ORCHARD, [event.event, older.event, latest.event]);
    const card = () => screen.getByText('Plant the lavender').dataset;
    const warm = setup();
    const room = warm.roomById.get(ORCHARD)!;
    await room.addLiveEvents([event, older, latest], { addToState: false, fromCache: true });
    room.processListedThreadRoots([event], true, [event.event]);
    const stop = keepThreadReplyCounts(warm.mx);
    try {
      const thread = room.getThread('$root')!;
      thread
        .getUnfilteredTimelineSet()
        .getLiveTimeline()
        .setPaginationToken('older', Direction.Backward);
      const view = render(warm.page(false, [liveEntry(room)]));
      expect((await screen.findByText('Plant the lavender')).dataset).toMatchObject({
        badge: '50',
        preview: 'Use the wooden planter',
      });
      await waitFor(async () => expect((await savedRow())?.replyCount).toBe(50));

      await room.addLiveEvents([redaction()], { addToState: false });
      view.rerender(warm.page(false, [liveEntry(room)]));
      const summary = thread.serverThreadSummary;
      expect(summary?.count).toBe(49);
      expect(card().badge).toBe('49');
      expect(card().preview).not.toBe('Use the wooden planter');
      await waitFor(async () => expect((await savedRow())?.replyCount).toBe(49));
      const afterRedaction = await savedRow();
      expect(afterRedaction?.replyId).not.toBe('$latest');
      await act(async () => {
        await saveRoomEventsToCache(SESSION, ORCHARD, [redaction().event]);
      });

      const cold = mode === 'after restart from cache' ? setup() : undefined;
      if (cold) {
        view.unmount();
        const reopened = render(cold.page(false));
        expect((await screen.findByText('Plant the lavender')).dataset.badge).toBe('49');
        const coldRoom = cold.roomById.get(ORCHARD)!;
        const cachedRoot = (await loadCachedRoomEvent(SESSION, ORCHARD, '$root'))!;
        await coldRoom.addLiveEvents([new MatrixEvent(cachedRoot), new MatrixEvent(older.event)], {
          addToState: false,
          fromCache: true,
        });
        reopened.rerender(cold.page(false, [liveEntry(coldRoom)]));
        expect(card().badge).toBe('49');
        await coldRoom.addLiveEvents([next], { addToState: false });
        reopened.rerender(cold.page(false, [liveEntry(coldRoom)]));
      } else {
        await room.addLiveEvents([next], { addToState: false });
        view.rerender(warm.page(false, [liveEntry(room)]));
        expect(thread.serverThreadSummary).toBe(summary);
      }
      expect(card()).toMatchObject({ badge: '50', preview: 'Move to the window' });
      expect(afterRedaction?.confirmedCount).toEqual({ ts: 300 });
      const active = cold ?? warm;
      const activeRoom = active.roomById.get(ORCHARD)!;
      await activeRoom.addLiveEvents([redaction(), new MatrixEvent(next.event)], {
        addToState: false,
      });
      act(() => active.invalidate(ORCHARD));
      expect(card()).toMatchObject({ badge: '50', preview: 'Move to the window' });
      await waitFor(async () =>
        expect(await savedRow()).toMatchObject({
          replyCount: 50,
          confirmedCount: { eventId: '$next', ts: 500 },
        })
      );
    } finally {
      stop();
    }
  }
);

const saveQuestion = async (now = Date.now()) => {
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
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    {
      ...row,
      indexed: true,
      activity: question.origin_server_ts,
      replyId: '$question',
      waitingIds: ['$question'],
      replyCount: 4,
      presentation: { ...row.presentation, preview: question.content.body },
    },
  ]);
  return { root, question, now };
};

it('drops a deleted checkpoint question from workflow and the next save after listing', async () => {
  const { root, question, now } = await saveQuestion();
  await saveLocation({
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
  const live = liveEntry(room, root);
  rerender(page(false, [live]));
  expect(screen.getByRole('status').dataset).toMatchObject({ waiting: '', localRoots: '0' });
  await waitFor(async () => {
    const { facts } = await loadAllThreadsCheckpoint(SESSION, [ORCHARD]);
    expect(facts.get(ORCHARD)?.[0]).toMatchObject({ replyId: '$survivor' });
    expect(facts.get(ORCHARD)?.[0]?.waitingIds).toBeUndefined();
  });
  rerender(page(false, [{ ...live, generation: live.generation + 1 }]));
  expect(screen.getByRole('status').dataset).toMatchObject({
    waiting: '',
    preview: 'Use the clay pot',
  });
});

it('keeps the last viewport across a quick tap, Back without scrolling, and cold reopen', async () => {
  await save(ORCHARD, 'Orchard bench');
  const anchor = { roomId: ORCHARD, rootId: '$root', offset: 12 };
  await saveLocation({
    scrollTop: 600,
    anchors: [anchor],
  });
  const { page, reportViewport } = setup();
  const { rerender, unmount } = render(page(false));
  await screen.findByText('Orchard bench');
  const position = {
    scrollTop: 950,
    anchors: [
      { key: getCrossRoomThreadIndexKey(GARDEN, '$other'), offset: -8, index: 6000 },
      { key: getCrossRoomThreadIndexKey(ORCHARD, '$root'), offset: 12, index: 6001 },
    ],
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
  const cold = setup(false, '', false, false, [ORCHARD]);
  render(cold.page(false));
  await screen.findByText('Orchard bench');
  expect(cold.scrollMemory.get('all')).toEqual({ ...position, anchors: position.anchors.slice(1) });
});

const liveBench = (room: Room, eventId = '$bench', text = 'Orchard bench', ts = 10) => {
  const event = new MatrixEvent({
    room_id: room.roomId,
    event_id: eventId,
    origin_server_ts: ts,
    sender: ME,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: text },
  });
  room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
  return liveEntry(room, event);
};

it('retries an unchanged viewport on departure after a failed save', async () => {
  const { page, roomById, reportViewport } = setup();
  const live = liveBench(roomById.get(ORCHARD)!);
  render(page(false, [live]));
  await screen.findByText('Orchard bench');
  const position = { scrollTop: 950, anchors: [{ key: live.key, offset: 12 }] };
  const write = vi.spyOn(eventRepository, 'saveAllThreadsLocation').mockResolvedValueOnce(false);
  act(() => reportViewport(position));
  expect(write).toHaveBeenCalledTimes(1);
  expect((await loadAllThreadsCheckpoint(SESSION, [])).location).toBeUndefined();
  act(() => reportViewport(position, true));
  expect(write).toHaveBeenCalledTimes(2);
  expect((await loadAllThreadsCheckpoint(SESSION, [])).location?.scrollTop).toBe(950);
});

it.each(['catalogue', 'viewport'])(
  'keeps the last good checkpoint through a failed %s read and another offline restart',
  async (failure) => {
    await save(ORCHARD, 'Orchard bench');
    await saveLocation({
      scrollTop: 600,
      anchors: [{ roomId: ORCHARD, rootId: '$root', offset: 12 }],
    });
    const error = new Error('IDB read failed');
    if (failure === 'viewport')
      vi.spyOn(windowReader, 'readCheckpointWindow').mockRejectedValueOnce(error);
    else vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint').mockRejectedValueOnce(error);
    const warm = setup();
    const live = liveBench(warm.roomById.get(ORCHARD)!, '$gate', 'Garden gate');
    const view = render(warm.page(false, [live]));
    await screen.findByText(/Garden gate/);
    if (failure === 'viewport') {
      expect.soft(warm.entries()).toHaveLength(2);
      expect.soft(warm.scrollMemory.get('all')?.scrollTop).toBe(600);
    } else warm.reportViewport({ scrollTop: 0, anchors: [{ key: live.key, offset: 0 }] });
    view.unmount();
    expect
      .soft(await savedIds(ORCHARD))
      .toEqual(failure === 'viewport' ? ['$gate', '$root'] : ['$root']);
    const cold = setup();
    render(cold.page(false));
    await screen.findByText(/Orchard bench/);
    expect(cold.scrollMemory.get('all')?.scrollTop).toBe(600);
  }
);

it.each([
  ['ios', true, 14],
  ['android', true, undefined],
  ['ios', false, undefined],
  ['web', false, undefined],
] as const)('defaults Time only in native iOS (%s, native=%s)', async (platform, native, days) => {
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue(platform);
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(native);
  const visit = coldVisit();
  const view = visit.multi('all');
  const space = visit.multi('space');
  await waitFor(() => expect(view.result.current.checkpoint.ready).toBe(true));
  const expected = days === undefined ? undefined : { kind: 'within', days };
  expect(view.result.current.result.effectiveFilterState.time).toEqual(expected);
  expect(space.result.current.result.effectiveFilterState.time).toEqual(expected);
});

it.each([
  ['all', 'ios', true, 14],
  ['space', 'ios', true, 14],
  ['all', 'ios', false, undefined],
  ['all', 'web', false, undefined],
  ['space', 'android', true, undefined],
] as const)(
  'preserves legacy %s filters on %s (native=%s) while defaulting unset Time',
  async (scope, platform, native, days) => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue(platform);
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(native);
    const visit = coldVisit();
    const scopeKey =
      scope === 'all' ? getAllThreadsScopeKey(ALL_THREADS_SCOPE) : visit.space.roomId;
    const legacy = {
      ...createDefaultThreadFilterState(),
      unread: 'include' as const,
      sortDirection: 'asc' as const,
      tags: new Map([['garden', 'exclude' as const]]),
    };
    localStorage.setItem(
      getRoomThreadFilterStorageKey(ME, scopeKey),
      JSON.stringify(serializeThreadFilterState(legacy))
    );
    const view = visit.multi(scope);
    await waitFor(() => expect(view.result.current.checkpoint.ready).toBe(true));
    const time = days === undefined ? undefined : { kind: 'within', days };
    const effective = () => view.result.current.result.effectiveFilterState;
    expect(effective()).toMatchObject(legacy);
    expect(effective().time).toEqual(time);
    act(() => view.result.current.updateFilter((state) => ({ ...state, sortDirection: 'desc' })));
    expect(effective()).toMatchObject({ ...legacy, sortDirection: 'desc' });
    expect(effective().time).toEqual(time);
  }
);

it.each([
  { kind: 'within', days: 7 },
  { kind: 'olderThan', days: 30 },
] as const)('restores the saved iOS Time choice %j on mount', async (time) => {
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('ios');
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
  localStorage.setItem(
    getRoomThreadFilterStorageKey(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE)),
    JSON.stringify(serializeThreadFilterState({ ...createDefaultThreadFilterState(), time }))
  );
  const view = coldVisit().multi('all');
  await waitFor(() => expect(view.result.current.checkpoint.ready).toBe(true));
  expect(view.result.current.result.effectiveFilterState.time).toEqual(time);
});

it.each(['reset', 'saved view'] as const)(
  'remembers Any time on iOS after applying %s and editing other filters',
  async (action) => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('ios');
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    const defaults = createDefaultThreadFilterState();
    const saved = {
      id: 'saved',
      name: 'New replies',
      state: { ...defaults, unread: 'include' as const },
      createdAt: 1,
      updatedAt: 1,
    };
    const first = coldVisit().multi('space');
    expect(first.result.current.result.effectiveFilterState.time).toEqual({
      kind: 'within',
      days: 14,
    });
    act(() => {
      if (action === 'reset') first.result.current.resetFilters();
      else first.result.current.applyView(saved.state);
    });
    first.unmount();

    const next = coldVisit().multi('space');
    await waitFor(() => expect(next.result.current.checkpoint.ready).toBe(true));
    const effective = () => next.result.current.result.effectiveFilterState;
    expect(effective().time).toBeUndefined();
    expect(serializeThreadFilterState(effective())).not.toHaveProperty('time');
    if (action === 'reset') expect(hasActiveThreadFilters(effective())).toBe(false);
    else {
      expect(
        findMatchingSavedView([saved], effective(), defaults, {
          grouped: false,
          hasMindroomAgents: false,
        })
      ).toBe(saved);
    }
    act(() => next.result.current.updateFilter((state) => ({ ...state, sortDirection: 'asc' })));
    expect(effective().time).toBeUndefined();
    next.unmount();
    const last = coldVisit().multi('space');
    await waitFor(() => expect(last.result.current.checkpoint.ready).toBe(true));
    expect(last.result.current.result.effectiveFilterState.time).toBeUndefined();
    expect(last.result.current.result.effectiveFilterState.sortDirection).toBe('asc');
  }
);

it('shows the existing Time chip and remembers choosing Any time after remount', async () => {
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('ios');
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
  const { wrapper } = coldVisit();
  const page = <AllThreadsView scope={ALL_THREADS_SCOPE} />;
  const view = render(page, { wrapper });
  fireEvent.click(screen.getByRole('button', { name: 'Time: Last 14 days' }));
  fireEvent.click(screen.getByRole('button', { name: 'Any time' }));
  expect(screen.getByRole('button', { name: 'Time' })).toBeTruthy();
  const key = getRoomThreadFilterStorageKey(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE));
  expect(localStorage.getItem(key)).not.toBeNull();
  view.unmount();

  render(page, { wrapper: coldVisit().wrapper });
  expect(screen.getByRole('button', { name: 'Time' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Time: Last 14 days' })).toBeNull();
});

it('settles the recent range without dropping an older saved row, then resumes when Time is cleared', async () => {
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('ios');
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
  const visit = setup(false, '', false, false, [ORCHARD]);
  const room = visit.roomById.get(ORCHARD)!;
  const listing = vi.spyOn(visit.mx, 'createThreadListMessagesRequest');
  const ts = Date.now() - 20 * DAY_MS;
  const chunk = Array.from({ length: 30 }, (_, i) => ({
    room_id: ORCHARD,
    sender: ME,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: `Sample thread ${i}` },
    event_id: `$sample-${i}`,
    origin_server_ts: ts,
  }));
  listing.mockImplementation((_id, from, _limit, _dir, filter) => {
    if (filter !== ThreadFilterType.All) return Promise.resolve({ chunk: [] });
    if (from === null) return Promise.resolve({ chunk, end: 'older' });
    return Promise.resolve({ chunk: [{ ...chunk[0]!, event_id: '$retained' }] });
  });
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    { ...fact('$retained', 'Old bench'), indexed: true },
  ]);
  const old = Thread.hasServerSideListSupport;
  Thread.hasServerSideListSupport = FeatureSupport.Stable;
  try {
    visit.store.set(crossRoomThreadIndexAtom, (snapshot) => ({ ...snapshot, bootstrapped: true }));
    const { result } = renderHook(() => useAllThreadsController(ALL_THREADS_SCOPE), {
      wrapper: controllerWrapper(visit),
    });
    const tokens = () =>
      listing.mock.calls.filter((call) => call[4] === ThreadFilterType.All).map((call) => call[1]);
    await waitFor(() => expect(result.current.isSettled).toBe(true));
    expect(result.current.showLoading).toBe(false);
    expect(tokens()).toEqual([null]);
    expect(roomThreadListIsListed(room)).toBe(false);
    expect(result.current.displayKeys).toEqual([]);
    expect(result.current.checkpoint.entries.map(({ threadRootId }) => threadRootId)).toContain(
      '$retained'
    );
    expect(await savedIds(ORCHARD)).toContain('$retained');

    act(() => result.current.updateFilter((state) => ({ ...state, time: undefined })));
    await waitFor(() => expect(roomThreadListIsListed(room)).toBe(true));
    expect(tokens()).toEqual([null, 'older']);
    expect(result.current.result.effectiveFilterState.time).toBeUndefined();
    expect(result.current.displayKeys).toContain(getCrossRoomThreadIndexKey(ORCHARD, '$retained'));
  } finally {
    Thread.hasServerSideListSupport = old;
  }
});

it.each(['complete', 'pending'])('hides totals only for bounded iOS Time (%s)', async (status) => {
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('ios');
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
  stubResizeObserver();
  const visit = setup(false, '', false, false, [ORCHARD]);
  const room = visit.roomById.get(ORCHARD)!;
  const old = Thread.hasServerSideListSupport;
  Thread.hasServerSideListSupport = FeatureSupport.Stable;
  try {
    const now = Date.now();
    const live = [
      liveBench(room, '$bench', 'Orchard bench', now),
      liveBench(room, '$gate', 'Garden gate'),
    ];
    visit.store.set(crossRoomThreadIndexAtom, (snapshot) => ({
      ...snapshot,
      bootstrapped: true,
      entries: new Map(live.map((entry) => [entry.key, entry])),
    }));
    visit.store.set(roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE)), {
      ...createDefaultThreadFilterState(),
      freeText: 'bench',
      time: { kind: 'within', days: 14 },
    });
    const chunk = Array.from({ length: 30 }, (_, i) => ({
      room_id: ORCHARD,
      sender: ME,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'Old thread' },
      event_id: `$sample-${i}`,
      origin_server_ts: now - 20 * DAY_MS,
    }));
    const first = deferred<{ chunk: typeof chunk; end?: string }>();
    const tail = deferred<{ chunk: never[] }>();
    const listing = vi
      .spyOn(visit.mx, 'createThreadListMessagesRequest')
      .mockImplementation((_id, from, _limit, _dir, filter) => {
        if (filter !== ThreadFilterType.All) return Promise.resolve({ chunk: [] });
        return from === null ? first.promise : tail.promise;
      });
    const { container } = render(<AllThreadsView scope={ALL_THREADS_SCOPE} />, {
      wrapper: controllerWrapper(visit),
    });
    const info = await screen.findByRole('button', { name: 'Thread statistics: 1 thread' });
    const infoHeading = () => screen.getByRole('dialog').firstElementChild?.textContent;
    const spoken = () => container.querySelector('[aria-live="polite"]')?.textContent;
    expect(spoken()).toBe('');
    const hasTail = status === 'pending';
    await act(async () => first.resolve(hasTail ? { chunk, end: 'older' } : { chunk: [] }));
    if (!hasTail) await waitFor(() => expect(roomThreadListIsListed(room)).toBe(true));
    expect.soft(spoken()).toBe('');
    expect.soft(screen.queryByText('Showing 1 thread')).not.toBeNull();
    fireEvent.click(info);
    expect.soft(infoHeading()).toBe('1 thread');
    fireEvent.click(info);

    fireEvent.click(screen.getByRole('button', { name: 'Time: Last 14 days' }));
    fireEvent.click(screen.getByRole('button', { name: 'Any time' }));
    if (hasTail) {
      await waitFor(() =>
        expect(listing.mock.calls.some(([, from]) => from === 'older')).toBe(true)
      );
      expect(roomThreadListIsListed(room)).toBe(false);
    }
    expect.soft(spoken()).toBe('Showing 1 of 2 thread');
    fireEvent.click(info);
    expect.soft(infoHeading()).toBe('Showing 1 of 2');
    await act(async () => tail.resolve({ chunk: [] }));
  } finally {
    Thread.hasServerSideListSupport = old;
  }
});

it('honors a complete listing that arrives before the cold catalogue', async () => {
  const client = setup();
  const room = client.roomById.get(ORCHARD)!;
  const old = Thread.hasServerSideListSupport;
  Thread.hasServerSideListSupport = FeatureSupport.Stable;
  try {
    const list = new EventTimelineSet(room);
    list.getLiveTimeline().setPaginationToken(null, Direction.Backward);
    const sets: EventTimelineSet[] = room.threadsTimelineSets;
    sets.push(list);
    vi.spyOn(room, 'fetchRoomThreads').mockResolvedValue(undefined);
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
      { ...fact('$gone', 'Gone'), indexed: true },
      fact('$kept', 'Kept'),
    ]);
    const load = eventRepository.loadAllThreadsCheckpoint;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint').mockImplementationOnce(
      async (...args) => {
        await blocked;
        return load(...args);
      }
    );
    const { result, unmount } = renderHook(() => useAllThreadsController(ALL_THREADS_SCOPE), {
      wrapper: controllerWrapper(client),
    });
    await waitFor(() => expect(roomThreadListIsListed(room)).toBe(true));
    release();
    await waitFor(() => expect(result.current.checkpoint.ready).toBe(true));
    expect(result.current.checkpoint.entries.map(({ threadRootId }) => threadRootId)).toEqual([
      '$kept',
    ]);
    unmount();
    expect(await savedIds(ORCHARD)).toEqual(['$kept']);
  } finally {
    Thread.hasServerSideListSupport = old;
  }
});

it('matches the original live list on cold reopen, resync and a second restart', async () => {
  const fillRoom = async ({ roomById }: ReturnType<typeof setup>) => {
    const room = roomById.get(ORCHARD)!;
    await room.addLiveEvents([root(), reply('$reply', 200, 'Water the lavender')], {
      addToState: false,
    });
    return liveEntry(room);
  };
  const now = Date.now();
  const observe = (
    { roomById, mx }: ReturnType<typeof setup>,
    entries: readonly CrossRoomThreadIndexEntry[]
  ) => {
    const list = (filter: Partial<ReturnType<typeof createDefaultThreadFilterState>>) =>
      filterAndSortMultiRoomThreads({
        entries,
        roomsById: new Map([...roomById].map(([id, room]) => [id, { name: room.name, room }])),
        allowedRoomIds: new Set(roomById.keys()),
        filterState: { ...createDefaultThreadFilterState(), ...filter },
        viewerUserId: ME,
        hasMindroomAgents: true,
        groupSections: true,
        snoozeNow: now,
        signalsOf: (entry) =>
          getThreadSignalsReader(mx).read(roomById.get(entry.roomId)!, entry, ME, now),
      });
    const { scopedTotalCount, orderedKeys, entryByKey, sections } = list({});
    return {
      scopedTotalCount,
      orderedKeys,
      sections,
      unread: list({ unread: 'include' }).orderedKeys,
      forMe: list({ forMe: true }).orderedKeys,
      matchingReply: list({ freeText: 'Water' }).orderedKeys,
      cards: orderedKeys.map((key) => {
        const {
          isUnread,
          threadRecord: { presentation, status },
        } = entryByKey.get(key)!;
        return [
          isUnread,
          status.replyCount,
          presentation.rootPreviewText,
          presentation.latestReplyPreviewText,
        ];
      }),
    };
  };
  const warm = setup();
  const bench = liveBench(warm.roomById.get(GARDEN)!);
  const thread = await fillRoom(warm);
  // Compute the oracle from SDK-backed rows before the checkpoint ever sees them.
  const live = [bench, thread];
  const expected = observe(warm, live);
  expect(expected).toMatchObject({
    scopedTotalCount: 2,
    orderedKeys: [thread.key, bench.key],
    unread: [thread.key],
    forMe: [bench.key],
    matchingReply: [thread.key],
    sections: [{ id: 'needsYou' }, { id: 'quiet' }],
    cards: [
      [true, 1, 'Plant the lavender', 'Water the lavender'],
      [false, 0, 'Orchard bench', undefined],
    ],
  });
  const view = render(warm.page(false, live));
  await waitFor(() => expect(warm.entries()).toHaveLength(2));
  expect(observe(warm, warm.entries())).toEqual(expected);
  view.unmount();
  expect(await savedIds(ORCHARD)).toEqual(['$root']);
  expect(await savedIds(GARDEN)).toEqual(['$bench']);

  const cold = setup();
  const reopened = render(cold.page(false));
  await waitFor(() => expect(cold.entries()).toHaveLength(2));
  expect(observe(cold, cold.entries())).toEqual(expected);
  const synced = await fillRoom(cold);
  reopened.rerender(cold.page(false, [synced]));
  expect(observe(cold, cold.entries())).toEqual(expected);
  reopened.rerender(cold.page(false, [synced, liveBench(cold.roomById.get(GARDEN)!)]));
  expect(observe(cold, cold.entries())).toEqual(expected);
  reopened.unmount();
  const restarted = setup();
  render(restarted.page(false));
  await waitFor(() => expect(restarted.entries()).toHaveLength(2));
  expect(observe(restarted, restarted.entries())).toEqual(expected);
});

it('keeps all 5001 live cards but saves the latest visible oldest card and position', async () => {
  const warm = setup();
  const first = liveBench(warm.roomById.get(ORCHARD)!);
  const live = Array.from({ length: 5001 }, (_, i) => ({
    ...first,
    threadRootId: `$item${i}`,
    key: getCrossRoomThreadIndexKey(ORCHARD, `$item${i}`),
    lastActivityTs: i + 10,
  }));
  const view = render(warm.page(false, live));
  await waitFor(() => expect(warm.entries()).toHaveLength(5001));
  const position = (...indices: number[]) => ({
    scrollTop: 600,
    anchors: indices.map((i) => ({ key: live[i]!.key, offset: 12 })),
  });
  act(() => warm.reportViewport(position(1)));
  view.rerender(warm.page(false, [...live]));
  expect(warm.entries()).toHaveLength(5001);
  act(() => warm.reportViewport(position(0, 1)));
  act(() => warm.reportViewport(position(0), true));
  act(() => warm.reportViewport(position(), true));
  view.unmount();
  const cold = setup();
  render(cold.page(false));
  await waitFor(() => expect(cold.entries()).toHaveLength(5000), { timeout: 5000 });
  expect(cold.scrollMemory.get('all')).toEqual(position(0));
  expect(cold.entries().some(({ key }) => key === live[0]!.key)).toBe(true);
  const globalKeys = new Set(await savedIds(ORCHARD));
  expect(globalKeys.size).toBe(5000);
  expect.soft(globalKeys.has('$item0')).toBe(true);
  expect.soft(globalKeys.has('$item1')).toBe(false);
  const older = await loadAllThreadsCheckpoint(SESSION, [ORCHARD], { limit: 5000 });
  expect(older.facts.get(ORCHARD)?.some((f) => f.id === '$item1')).toBe(true);
}, 15000);

it.each([false, true])(
  'applies a thread receipt without a live thread (parked: %s)',
  async (parked) => {
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
      {
        ...fact('$root', 'Orchard bench'),
        indexed: true,
        replyCount: 1,
        unreadReply: { eventId: '$reply', ts: 200 },
        replyTs: 200,
        replyId: '$reply',
      },
    ]);
    await save(GARDEN, 'Garden gate');
    const { mx, roomById, page, entry } = setup();
    const capture = vi.spyOn(checkpointModel, 'createCheckpointRoomReader');
    const stop = keepUnthreadedReceiptEvents(mx);
    try {
      rememberThreadReceiptTargets(ME, ORCHARD, [
        {
          threadId: '$root',
          raw: reply('$reply', 200, 'Orchard reply').event,
          find: () => undefined,
        },
      ]);
      const view = render(page(false));
      await screen.findByText('Orchard bench,Garden gate');
      expect(entry(ORCHARD)?.isUnread).toBe(true);
      const garden = entry(GARDEN);
      capture.mockClear();
      if (parked) view.rerender(page(true));
      const receipt = {
        type: 'm.receipt',
        content: {
          $reply: {
            'm.read': {
              [ME]: { thread_id: '$root', ts: 300 },
            },
          },
        },
      };
      act(() => {
        mx.emit(RoomEvent.Receipt, new MatrixEvent(receipt), roomById.get(ORCHARD)!);
      });
      if (parked) view.rerender(page(false));
      expect(entry(ORCHARD)?.isUnread).toBe(false);
      // A parked view also refreshes its whole catalogue on reveal.
      if (!parked) {
        expect(capture.mock.calls.map(([room]) => room.roomId)).toEqual([ORCHARD]);
        expect(entry(GARDEN)).toBe(garden);
      }
    } finally {
      stop();
    }
  }
);

it('refreshes sender labels and capture only in the room whose members loaded', async () => {
  const { mx, page, entry, roomById } = setup(false, '', true);
  const orchard = roomById.get(ORCHARD)!;
  const response = reply('$reply', 200, 'Water the lavender');
  await orchard.addLiveEvents([root(), response], { addToState: false, fromCache: true });
  const live = [liveEntry(orchard), liveBench(roomById.get(GARDEN)!, '$gate', 'Garden gate')];
  for (const observed of live) {
    const row = captureLive(roomById.get(observed.roomId)!, observed);
    await seedFacts(captureAllThreadsWriteLease(SESSION, observed.roomId), [row]);
  }
  const capture = vi.spyOn(checkpointModel, 'createCheckpointRoomReader');
  const { rerender } = render(page(false, live));
  await screen.findByText('Plant the lavender,Garden gate');
  const garden = entry(GARDEN);
  const sender = response.getSender()!;
  expect(entry(ORCHARD)?.threadRecord.presentation.lastSenderDisplayName).toBe(sender);
  capture.mockClear();

  vi.spyOn(mx.store, 'getOutOfBandMembers').mockResolvedValue([
    {
      room_id: ORCHARD,
      event_id: '$member',
      origin_server_ts: 5,
      sender,
      state_key: sender,
      type: 'm.room.member',
      content: { membership: 'join', displayname: 'Garden Writer' },
    },
  ]);
  await act(async () => {
    await orchard.loadMembersIfNeeded();
    rerender(page(false, live, 1));
  });
  expect(orchard.membersLoaded()).toBe(true);
  expect(entry(ORCHARD)?.threadRecord.presentation.lastSenderDisplayName).toBe('Garden Writer');
  expect(capture.mock.calls.map(([room]) => room.roomId)).toEqual([ORCHARD]);
  expect(entry(GARDEN)).toBe(garden);
  await waitFor(async () => {
    expect(
      (await loadAllThreadsCheckpoint(SESSION, [ORCHARD])).facts.get(ORCHARD)?.[0]
    ).toHaveProperty('presentation.senderName', 'Garden Writer');
  });
});

it('keeps a projection when handoff recaptures the same serialized evidence', async () => {
  const { page, entry, invalidate, roomById } = setup();
  const room = roomById.get(ORCHARD)!;
  const live = liveBench(room);
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [captureLive(room, live)]);
  await save(GARDEN, 'Garden gate');
  const { rerender } = render(page(false, [live]));
  await screen.findByText('Orchard bench,Garden gate');
  const first = entry(ORCHARD);
  rerender(page(false, [live]));
  expect(entry(ORCHARD)).toBe(first);
  const garden = entry(GARDEN);
  act(() => invalidate(GARDEN));
  expect(entry(GARDEN)).not.toBe(garden);
  expect(entry(ORCHARD)).toBe(first);
});

it.each(['new', 'restored'] as const)(
  'keeps a %s standalone after the SDK resets its timeline, saves it, and reopens it cold',
  async (source) => {
    if (source === 'restored')
      await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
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
      expect(await savedIds(ORCHARD)).toEqual(['$bench', '$gate']);
    });
    unmount();
    render(setup().page(false));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Orchard bench'));
  }
);

it('keeps a server-confirmed finish behind a later title after an unrelated deletion', async () => {
  const answer = reply('$answer', 200, 'Starting', { 'io.mindroom.stream_status': 'streaming' });
  const edit = reply('$edit', 400, '* Use the clay pot', {
    'm.relates_to': { rel_type: 'm.replace', event_id: '$answer' },
    'm.new_content': {
      ...answer.getContent(),
      body: 'Use the clay pot',
      'io.mindroom.stream_status': 'completed',
    },
  });
  answer.setUnsigned({ 'm.relations': { 'm.replace': edit.event } });
  const title = reply('$title', 300, 'Planters', {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': { version: 1, summary: 'Planters' },
  });
  const list = async (count: number) => {
    const warm = setup();
    const room = warm.roomById.get(ORCHARD)!;
    const event = root();
    event.setUnsigned({
      'm.relations': {
        'm.thread': {
          count,
          latest_event: title.event,
          'io.mindroom.title': title.event,
          'io.mindroom.latest_reply': answer.event,
        },
      },
    });
    room.processListedThreadRoots([event], true, [event.event]);
    const view = render(warm.page(false, [liveEntry(room)]));
    await waitFor(async () => expect((await savedRow())?.replyCount).toBe(count));
    expect(warm.entry(ORCHARD)?.threadRecord.presentation.latestReplyPreviewText).toBe(
      'Use the clay pot'
    );
    view.unmount();
  };
  await list(3);
  await list(2);
  expect(await savedRow()).toMatchObject({
    confirmedCount: { eventId: '$title', ts: 300 },
    replyId: '$answer',
    replyTs: 400,
  });
  render(setup().page(false));
  expect((await screen.findByText('Planters')).dataset.preview).toBe('Use the clay pot');
});

it.each(['before', 'after'])(
  'uses the surviving preview when listed %s first capture, live and offline',
  async (when) => {
    const warm = setup();
    const room = warm.roomById.get(ORCHARD)!;
    const now = Date.now();
    const event = new MatrixEvent({ ...root().event, sender: ME, origin_server_ts: now - 3000 });
    const removed = new MatrixEvent({
      ...reply('$removed', now - 1000, 'Which tray?', {
        'io.mindroom.interactive': {
          creator_agent: 'code',
          question_text: 'Which tray?',
          options: { '1': 'wood', '🪵': 'wood' },
          source_event_id: '$root',
        },
      }).event,
      sender: '@mindroom_code:example.org',
    });
    const survivor = reply('$survivor', now - 2000, 'Use the clay pot');
    const bundle = (count: number, latest: MatrixEvent) => ({
      'm.relations': {
        'm.thread': { count, latest_event: latest.event, 'io.mindroom.latest_reply': latest.event },
      },
    });
    event.setUnsigned(bundle(4, removed));
    await saveRoomEventsToCache(SESSION, ORCHARD, [event.event, removed.event]);
    await room.addLiveEvents([event], { addToState: false, fromCache: true });
    const live = liveEntry(room);
    const view = render(warm.page(false, when === 'after' ? [live] : []));
    if (when === 'after') {
      expect((await screen.findByText('Plant the lavender')).dataset).toMatchObject({
        badge: '4',
        preview: 'Which tray?',
      });
      await waitFor(async () => expect((await savedRow())?.replyId).toBe('$removed'));
    } else await screen.findByText('empty');
    // The server is the only witness: the removed reply and its redaction never entered sync.
    const refreshed = { ...event.event, unsigned: bundle(1, survivor) };
    const mapped = warm.mx.getEventMapper()(refreshed);
    room.processListedThreadRoots([mapped], true, [refreshed]);
    view.rerender(warm.page(false, [when === 'after' ? liveEntry(room) : live]));
    const assertCard = (card: HTMLElement) =>
      expect.soft(card.dataset).toMatchObject({
        badge: '1',
        preview: 'Use the clay pot',
      });
    assertCard(screen.getByText('Plant the lavender'));
    expect.soft(warm.entry(ORCHARD)?.lastActivityTs).toBe(survivor.getTs());
    act(() =>
      warm.reportViewport({
        scrollTop: 0,
        anchors: [{ key: getCrossRoomThreadIndexKey(ORCHARD, '$root'), offset: 0 }],
      })
    );
    await waitFor(async () => expect((await savedRow())?.replyCount).toBe(1));
    expect((await loadCachedRoomEvent(SESSION, ORCHARD, '$root'))?.unsigned).toMatchObject(
      bundle(4, removed)
    );
    expect
      .soft(await savedRow())
      .toMatchObject({ replyId: '$survivor', activity: survivor.getTs() });
    view.unmount();
    const cold = setup(false, '', false, true);
    render(cold.page(false));
    assertCard(await screen.findByText('Plant the lavender'));
    expect(cold.roomById.get(ORCHARD)?.getThread('$root')).toBeFalsy();
    expect.soft(cold.entry(ORCHARD)?.lastActivityTs).toBe(survivor.getTs());
    expect(screen.getByRole('status').dataset).toMatchObject({ waiting: '', count: '0' });
  }
);

it.each(['unrelated listing', 'cold reopen with a stale cached root'] as const)(
  'keeps a confirmed 4→1 badge after %s',
  async (after) => {
    const { page, roomById, invalidate, entry } = setup();
    const room = roomById.get(ORCHARD)!;
    const event = root();
    const gardener = '@gardener:example.org';
    const survivor = new MatrixEvent({
      ...reply('$survivor', 300, 'Use the clay pot').event,
      sender: gardener,
    });
    const title = reply('$title', 200, 'Planters', {
      msgtype: 'm.notice',
      'io.mindroom.thread_summary': { version: 1, summary: 'Planters', message_count: 4 },
    });
    const bundle = (count: number) => ({
      'm.relations': {
        'm.thread': { count, latest_event: survivor.event, current_user_participated: count > 1 },
      },
    });
    const matching = (room: Room, entry: CrossRoomThreadIndexEntry) =>
      [
        { forMe: true },
        { people: [ME] },
        { fromTerms: [{ state: 'include' as const, value: 'me' }] },
        { people: [gardener] },
        { fromTerms: [{ state: 'include' as const, value: 'gardener' }] },
      ].map(
        (filter) =>
          filterAndSortMultiRoomThreads({
            entries: [entry],
            roomsById: new Map([[ORCHARD, { name: room.name, room }]]),
            allowedRoomIds: new Set([ORCHARD]),
            filterState: { ...createDefaultThreadFilterState(), ...filter },
            viewerUserId: ME,
            hasMindroomAgents: false,
            snoozeNow: Date.now(),
          }).orderedKeys.length
      );
    event.setUnsigned(bundle(4));
    await room.addLiveEvents([event, title, survivor], { addToState: false, fromCache: true });
    expect(room.getThread('$root')?.serverThreadSummary).toBeUndefined();
    const { unmount } = render(page(false, [liveEntry(room)]));
    expect((await screen.findByText('Planters')).dataset.badge).toBe('4');
    await waitFor(async () => expect(await savedIds(ORCHARD)).toEqual(['$root']));
    const list = (count: number) => {
      room.processListedThreadRoots([event], true, [{ ...event.event, unsigned: bundle(count) }]);
      act(() => invalidate(ORCHARD));
    };
    list(4);
    expect(matching(room, entry(ORCHARD)!)).toEqual([1, 1, 1, 1, 1]);
    await waitFor(async () => expect((await savedRow())?.presentation?.people).toContain(ME));
    list(1);
    expect(screen.getByText('Planters').dataset.badge).toBe('1');
    expect(matching(room, entry(ORCHARD)!)).toEqual([0, 0, 0, 1, 1]);
    await waitFor(async () =>
      expect(await savedRow()).toMatchObject({
        replyCount: 1,
        presentation: { people: [event.getSender(), gardener] },
      })
    );
    if (after === 'unrelated listing') act(() => invalidate(GARDEN));
    else {
      await saveLocation({
        scrollTop: 0,
        anchors: [{ roomId: ORCHARD, rootId: '$root', offset: 0 }],
      });
      await saveRoomEventsToCache(SESSION, ORCHARD, [
        { ...event.event, unsigned: bundle(4) },
        survivor.event,
      ]);
      await saveRoomEventsToCache(SESSION, ORCHARD, [{ ...event.event, unsigned: bundle(1) }]);
      const cachedRoot = (await loadCachedRoomEvent(SESSION, ORCHARD, '$root'))!;
      expect(cachedRoot.unsigned).toMatchObject(bundle(4));
      unmount();
      const cold = setup();
      const reopened = render(cold.page(false));
      expect((await screen.findByText('Planters')).dataset).toMatchObject({
        badge: '1',
        localRoots: '1',
      });

      const coldRoom = cold.roomById.get(ORCHARD)!;
      expect(coldRoom.getThread('$root')).toBeFalsy();
      expect(matching(coldRoom, cold.entry(ORCHARD)!)).toEqual([0, 0, 0, 1, 1]);
      await coldRoom.addLiveEvents(
        [cachedRoot, title.event, survivor.event].map((raw) => new MatrixEvent(raw)),
        { addToState: false, fromCache: true }
      );
      const showLive = () => reopened.rerender(cold.page(false, [liveEntry(coldRoom)]));
      showLive();
      expect(screen.getByText('Planters').dataset.badge).toBe('1');
      await coldRoom.addLiveEvents([reply('$new', 400, 'Move to the window')], {
        addToState: false,
      });
      showLive();
      expect(screen.getByText('Planters').dataset.badge).toBe('2');
      await waitFor(async () => {
        const row = (await loadAllThreadsCheckpoint(SESSION, [ORCHARD])).facts.get(ORCHARD)?.[0];
        expect(row?.replyCount).toBe(2);
      });
      const pending = reply('~water', 500, 'Water the pot');
      pending.setStatus(EventStatus.SENDING);
      pending.setTxnId('water');
      coldRoom.on(RoomEvent.LocalEchoUpdated, trackPendingThreadEvent);
      act(() => coldRoom.addPendingEvent(pending, 'water'));
      showLive();
      expect(screen.getByText('Planters').dataset.badge).toBe('3');
      act(() => {
        coldRoom.updatePendingEvent(pending, EventStatus.NOT_SENT);
        coldRoom.updatePendingEvent(pending, EventStatus.CANCELLED);
      });
      showLive();
      expect(screen.getByText('Planters').dataset.badge).toBe('2');
      reopened.unmount();
      render(setup().page(false));
      expect((await screen.findByText('Planters')).dataset.badge).toBe('2');
      return;
    }
    expect((await screen.findByText('Planters')).dataset.badge).toBe('1');
  }
);

it('recaptures encrypted wire-only participation for offline filters', async () => {
  const warm = setup();
  const room = warm.roomById.get(ORCHARD)!;
  enableEncryption(room);
  const event = decrypted(root());
  const survivor = decrypted(reply('$survivor', 300, 'Use the clay pot'));
  const bundle = (participated: boolean) => ({
    'm.relations': {
      'm.thread': {
        count: 2,
        latest_event: survivor.event,
        current_user_participated: participated,
      },
    },
  });
  event.setUnsigned(bundle(true));
  await saveRoomEventsToCache(SESSION, ORCHARD, [event.event, survivor.event]);
  await room.addLiveEvents([event, survivor], { addToState: false, fromCache: true });

  const coldRoom = setup().roomById.get(ORCHARD)!;
  enableEncryption(coldRoom);
  const cachedRoot = new MatrixEvent(await loadCachedRoomEvent(SESSION, ORCHARD, '$root'));
  cachedRoot['setClearData']({
    clearEvent: { type: event.getType(), content: event.getContent() },
  });
  expect(cachedRoot.getContent().body).toBe('Plant the lavender');
  expect(cachedRoot.getWireContent()).toMatchObject({ ciphertext: 'opaque' });
  expect(cachedRoot.getUnsigned()).toMatchObject(bundle(true));
  const readOffline = checkpointModel.createCheckpointRoomReader(coldRoom, ME);
  const view = render(warm.page(false));
  for (const participated of [true, false, true]) {
    room.processListedThreadRoots([event], true, [
      { ...event.event, unsigned: bundle(participated) },
    ]);
    act(() => warm.invalidate(ORCHARD));
    view.rerender(warm.page(false, [liveEntry(room)]));
    // eslint-disable-next-line no-await-in-loop
    await waitFor(async () => {
      expect(warm.entry(ORCHARD)?.isForUser).toBe(participated);
      const fact = (await savedRow())!;
      expect(fact).toMatchObject({ replyCount: 2, replyId: '$survivor' });
      expect(fact.ownReplyId).toBeUndefined();
      expect(fact.confirmedCount).toEqual({
        eventId: '$survivor',
        ts: 300,
        ...(participated && { viewerParticipated: true }),
      });
      expect(JSON.stringify(fact)).not.toMatch(/Plant the lavender|Use the clay pot|presentation/);
      const entry = readOffline(fact, undefined, { root: cachedRoot }).entry!;
      expect(entry.rootPreviewText).toBe('Plant the lavender');
      expect(entry).toMatchObject({ isInvolved: false, isForUser: participated });
      expect(viewerMatches(coldRoom, entry)).toEqual([participated, participated, participated]);
      expect(coldRoom.getThread('$root')).toBeFalsy();
    });
  }
  const fact = (await savedRow())!;
  const forMe = (row: typeof fact) =>
    readOffline(row, undefined, { root: cachedRoot }).entry?.isForUser;
  expect(forMe({ ...fact, replyCount: 0 })).toBe(false);
  coldRoom.redactedBundledEdits.add('$survivor');
  expect(forMe(fact)).toBe(false);
});

it.each(['only own reply', 'another own reply survives', 'server-only participation'] as const)(
  'recaptures encrypted participation after redacting a covered reply (%s)',
  async (source) => {
    const warm = setup();
    const room = warm.roomById.get(ORCHARD)!;
    enableEncryption(room);
    const event = decrypted(root());
    const ownSurvivor = source === 'another own reply survives';
    const serverOnly = source === 'server-only participation';
    const makeReply = (id: string, ts: number, own: boolean) =>
      decrypted(new MatrixEvent({ ...reply(id, ts, id).event, ...(own && { sender: ME }) }));
    const removed = makeReply('$removed', 200, !serverOnly);
    const survivor = makeReply('$survivor', 300, ownSurvivor);
    const bundle = { count: 4, latest_event: survivor.event, current_user_participated: true };
    event.setUnsigned({ 'm.relations': { 'm.thread': bundle } });
    await saveRoomEventsToCache(SESSION, ORCHARD, [event.event, removed.event, survivor.event]);
    await saveLocation({
      scrollTop: 0,
      anchors: [{ roomId: ORCHARD, rootId: '$root', offset: 0 }],
    });
    await room.addLiveEvents([event, removed, survivor], { addToState: false, fromCache: true });
    room.processListedThreadRoots([event], true, [event.event]);
    const stop = keepThreadReplyCounts(warm.mx);
    try {
      const live = liveEntry(room);
      const view = render(warm.page(false, [live]));
      await screen.findByText('Plant the lavender');
      await waitFor(async () =>
        expect(await savedRow()).toMatchObject({
          replyCount: 4,
          confirmedCount: { eventId: '$survivor', viewerParticipated: true },
        })
      );
      expect((await savedRow())?.ownReplyId).toBe(
        ownSurvivor ? '$survivor' : serverOnly ? undefined : '$removed'
      );

      await room.addLiveEvents(
        [
          new MatrixEvent({
            ...removed.event,
            event_id: '$redaction',
            origin_server_ts: 400,
            type: 'm.room.redaction',
            redacts: '$removed',
            content: {},
          }),
        ],
        { addToState: false }
      );
      expect(removed.isRedacted()).toBe(true);
      expect(event.getUnsigned()).toMatchObject({
        'm.relations': { 'm.thread': { count: 3, current_user_participated: true } },
      });
      view.rerender(warm.page(false, [liveEntry(room)]));
      await waitFor(async () => expect((await savedRow())?.replyCount).toBe(3));
      const recaptured = (await savedRow())!;
      expect(recaptured.ownReplyId).toBe(ownSurvivor ? '$survivor' : undefined);
      expect.soft(recaptured.confirmedCount).toEqual({
        eventId: '$survivor',
        ts: 300,
        ...(serverOnly && { viewerParticipated: true }),
      });
      expect(recaptured).not.toHaveProperty('presentation');
      view.unmount();

      const cold = setup();
      const coldRoom = cold.roomById.get(ORCHARD)!;
      enableEncryption(coldRoom);
      const cachedRoot = await loadCachedRoomEvent(SESSION, ORCHARD, '$root');
      expect(cachedRoot?.unsigned).toMatchObject({ 'm.relations': { 'm.thread': bundle } });
      vi.spyOn(cold.mx, 'getCrypto').mockReturnValue(
        {} as NonNullable<ReturnType<typeof cold.mx.getCrypto>>
      );
      vi.spyOn(cold.mx, 'decryptEventIfNeeded').mockImplementation(async (e) => {
        if (e.getId() === '$root')
          e['setClearData']({ clearEvent: { type: event.getType(), content: event.getContent() } });
      });
      render(cold.page(false));
      await screen.findByText('Plant the lavender');
      expect(coldRoom.getThread('$root')).toBeFalsy();
      const expected = ownSurvivor || serverOnly;
      expect(viewerMatches(coldRoom, cold.entry(ORCHARD)!)).toEqual([expected, expected, expected]);
    } finally {
      stop();
    }
  }
);

it.each(['approved', 'denied'] as const)(
  'uses complete history for People and For Me on Back (%s)',
  async (action) => {
    const warm = setup();
    const room = warm.roomById.get(ORCHARD)!;
    const event = root();
    const other = reply('$approval', 200, 'May I water the plants?');
    const contribution = new MatrixEvent({
      ...other.event,
      event_id: '$decision',
      origin_server_ts: 300,
      sender: ME,
      type: MINDROOM_TOOL_APPROVAL_RESPONSE_EVENT,
      content: {
        status: action,
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: '$root',
          is_falling_back: true,
          'm.in_reply_to': { event_id: '$approval' },
        },
      },
    });
    event.setUnsigned({
      'm.relations': {
        'm.thread': { count: 2, latest_event: contribution.event, current_user_participated: true },
      },
    });
    room.processListedThreadRoots([event], true, [event.event]);
    const thread = room.getThread('$root')!;
    const live = liveEntry(room);
    const view = render(warm.page(false, [live]));
    await waitFor(() =>
      expect(viewerMatches(room, warm.entry(ORCHARD)!)).toEqual([true, true, true])
    );
    await waitFor(async () => expect((await savedRow())?.presentation?.people).toContain(ME));
    view.rerender(warm.page(true, [live]));
    await screen.findByRole('heading', { name: 'Open orchard thread' });
    thread.addEventsAsHistory([event, other, contribution]);
    thread
      .getUnfilteredTimelineSet()
      .getLiveTimeline()
      .setPaginationToken(null, Direction.Backward);
    expect(hasLoadedEveryThreadReply(thread)).toBe(true);
    view.rerender(warm.page(false, [liveEntry(room)]));
    const entry = warm.entry(ORCHARD)!;
    expect(entry.isInvolved).toBe(false);
    expect(viewerMatches(room, entry)).toEqual([true, true, true]);
  }
);

it.each(['wire timestamp', 'legacy undated pointer'] as const)(
  'reopens saved encrypted search after a readable reply replaces a missing-key %s',
  async (mode) => {
    const event = decrypted(root());
    const opaque = new MatrixEvent(decrypted(reply('$opaque', 300, 'Use the wooden box')).event);
    const newer = reply('$newer', 400, 'Set out the garden trays');
    const wire = decrypted(newer).event;
    const loadFact = async () =>
      (await loadAllThreadsCheckpoint(SESSION, [ORCHARD])).facts.get(ORCHARD)?.[0];
    const start = (search = '') => {
      const client = setup(false, search);
      enableEncryption(client.roomById.get(ORCHARD)!);
      vi.spyOn(client.mx, 'getCrypto').mockReturnValue(
        {} as NonNullable<ReturnType<typeof client.mx.getCrypto>>
      );
      vi.spyOn(client.mx, 'decryptEventIfNeeded').mockImplementation(async (e) => {
        if (e.getId() === newer.getId()) {
          e['setClearData']({ clearEvent: { type: newer.getType(), content: newer.getContent() } });
        }
      });
      return client;
    };
    const warm = start();
    const warmRoom = warm.roomById.get(ORCHARD)!;
    event.setUnsigned({ 'm.relations': { 'm.thread': { count: 1, latest_event: opaque.event } } });
    warmRoom.processListedThreadRoots([event], true, [event.event]);
    const warmPage = render(warm.page(false, [liveEntry(warmRoom, event)]));
    await waitFor(async () => expect(await loadFact()).toMatchObject({ replyId: '$opaque' }));
    const missing = (await loadFact())!;
    if (mode === 'wire timestamp') expect(missing.replyTs).toBe(300);
    warmPage.unmount();
    if (mode === 'legacy undated pointer')
      await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
        { ...missing, replyTs: undefined },
      ]);
    await saveRoomEventsToCache(SESSION, ORCHARD, [opaque.event, wire]);

    const next = start();
    const room = next.roomById.get(ORCHARD)!;
    const earlier = decrypted(reply('$earlier', 200, 'Check the pots'));
    await room.addLiveEvents([decrypted(root()), earlier], { addToState: false });
    room
      .getThread('$root')!
      .getUnfilteredTimelineSet()
      .getLiveTimeline()
      .setPaginationToken('limited', Direction.Backward);
    const nextPage = render(next.page(false, [liveEntry(room)]));
    if (mode === 'wire timestamp') {
      await waitFor(async () =>
        expect(await loadFact()).toMatchObject({
          replyId: '$opaque',
          replyTs: 300,
          rootTs: 100,
        })
      );
    }
    await room.addLiveEvents([decrypted(newer)], { addToState: false });
    nextPage.rerender(next.page(false, [liveEntry(room)]));
    await waitFor(() =>
      expect(screen.getByRole('status').dataset).toMatchObject({
        preview: 'Set out the garden trays',
        unread: 'true',
      })
    );
    await waitFor(async () =>
      expect(await loadFact()).toMatchObject({ replyId: '$newer', replyTs: 400 })
    );
    expect(JSON.stringify(await loadFact())).not.toMatch(/garden trays|wooden box|presentation/i);
    nextPage.unmount();

    render(start('garden trays').page(false));
    await waitFor(() =>
      expect(screen.getByRole('status').dataset).toMatchObject({
        count: '1',
        preview: 'Set out the garden trays',
        unread: 'true',
      })
    );
  }
);

it.each(['$root', '$reply'])(
  'reopens encrypted edits stored separately after a checkpoint-only %s update',
  async (target) => {
    const warm = setup();
    const room = warm.roomById.get(ORCHARD)!;
    enableEncryption(room);
    const originals = [root(), reply('$reply', 200, 'Clay pot')];
    const edits = originals.map((event, i) =>
      reply(`$edit${i}`, 300 + i, '* Rosemary', {
        'm.relates_to': { rel_type: 'm.replace', event_id: event.getId() },
        'm.new_content': { msgtype: 'm.text', body: `Rosemary ${i}` },
      })
    );
    await room.addLiveEvents(originals.map(decrypted), { addToState: false, fromCache: true });
    const stop = keepSyncedEdits(warm.mx);
    try {
      edits.forEach((edit) => warm.mx.emit(ClientEvent.Event, decrypted(edit)));
      const row = captureLive(room, liveEntry(room));
      expect(row.rootEdit?.eventId).toBe('$edit0');
      expect(row.replyEdit?.eventId).toBe('$edit1');
      expect(row.presentation).toBeUndefined();
      await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [row]);
    } finally {
      stop();
    }
    for (const events of [originals, edits])
      await saveRoomEventsToCache(
        SESSION,
        ORCHARD,
        events.map((e) => decrypted(e).event)
      );
    const update = reply('$new', 400, '* Sage', {
      'm.relates_to': { rel_type: 'm.replace', event_id: target },
      'm.new_content': { msgtype: 'm.text', body: 'Sage' },
    });
    const reopen = async () => {
      const cold = setup(false, 'Sage');
      enableEncryption(cold.roomById.get(ORCHARD)!);
      vi.spyOn(cold.mx, 'getCrypto').mockReturnValue(
        {} as NonNullable<ReturnType<typeof cold.mx.getCrypto>>
      );
      vi.spyOn(cold.mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
        const clear = [...originals, ...edits, update].find((e) => e.getId() === event.getId())!;
        event['setClearData']({
          clearEvent: { type: clear.getType(), content: clear.getContent() },
        });
      });
      const view = render(cold.page(false));
      const preview = () => cold.entry(ORCHARD)?.threadRecord.presentation;
      await waitFor(() => expect(preview()?.latestReplyPreviewText).toBeDefined());
      expect(cold.roomById.get(ORCHARD)!.findEventById(target)).toBeFalsy();
      return { ...view, mx: cold.mx, preview };
    };
    const mounted = await reopen();
    expect(mounted.preview()).toMatchObject({
      rootPreviewText: 'Rosemary 0',
      latestReplyPreviewText: 'Rosemary 1',
    });
    const before = await savedRow();
    const stopEdits = keepSyncedEdits(mounted.mx);
    const expected = {
      rootPreviewText: target === '$root' ? 'Sage' : 'Rosemary 0',
      latestReplyPreviewText: target === '$reply' ? 'Sage' : 'Rosemary 1',
    };
    try {
      await saveRoomEventsToCache(SESSION, ORCHARD, [decrypted(update).event]);
      act(() => {
        mounted.mx.emit(ClientEvent.Event, decrypted(update));
      });
      expect(mounted.preview()).toMatchObject(expected);
    } finally {
      mounted.unmount();
      stopEdits();
    }
    expect.soft(await savedRow()).toEqual({
      ...before,
      [target === '$root' ? 'rootEdit' : 'replyEdit']: { eventId: '$new', ts: 400 },
    });
    expect((await reopen()).preview()).toMatchObject(expected);
  }
);

it.each(['reply', 'edit'])(
  'keeps the newer encrypted %s across saved sync, scrolling and cold reopen',
  async (kind) => {
    const event = decrypted(root());
    const older = decrypted(reply('$older', 200, 'Use the clay pot'));
    const waiting = new MatrixEvent(decrypted(reply('$waiting', 150, 'Which tray?')).event);
    const edited = kind === 'edit';
    const newer = edited
      ? reply('$edit', 300, '* Use the lavender planter', {
          'm.relates_to': { rel_type: 'm.replace', event_id: '$older' },
          'm.new_content': { msgtype: 'm.text', body: 'Use the lavender planter' },
        })
      : reply('$newer', 300, 'Use the lavender planter');
    const wire = edited
      ? new MatrixEvent({
          ...older.event,
          unsigned: { 'm.relations': { 'm.replace': decrypted(newer).event } },
        })
      : decrypted(newer);
    const pointer = wire.getId()!;
    const start = (search = '') => {
      const client = setup(false, search);
      enableEncryption(client.roomById.get(ORCHARD)!);
      vi.spyOn(client.mx, 'getCrypto').mockReturnValue(
        {} as NonNullable<ReturnType<typeof client.mx.getCrypto>>
      );
      vi.spyOn(client.mx, 'decryptEventIfNeeded').mockImplementation(async (e) => {
        const clear =
          e.getId() === newer.getId() ? newer : e.getId() === '$older' ? older : undefined;
        if (clear)
          e['setClearData']({ clearEvent: { type: clear.getType(), content: clear.getContent() } });
      });
      return client;
    };
    const { page, roomById, reportViewport } = start();
    const room = roomById.get(ORCHARD)!;
    await room.addLiveEvents([event, waiting, older], { addToState: false, fromCache: true });
    const thread = room.getThread('$root')!;
    expect(thread.serverThreadSummary).toBeUndefined();
    thread
      .getUnfilteredTimelineSet()
      .getLiveTimeline()
      .setPaginationToken('limited', Direction.Backward);
    const live = liveEntry(room);
    expect(live.threadRecord.presentation.latestReplyPreviewText).toBe('Use the clay pot');
    await saveRoomEventsToCache(SESSION, ORCHARD, [wire.event, waiting.event]);
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
      {
        id: '$root',
        indexed: true,
        senderId: live.rootSenderId,
        unread: true,
        activity: 300,
        replyCount: 4,
        replyId: pointer,
        waitingIds: ['$waiting'],
        ...(edited && { replyEdit: { eventId: '$edit', ts: 300 } }),
      },
    ]);
    await saveLocation({
      scrollTop: 0,
      anchors: [{ roomId: ORCHARD, rootId: '$root', offset: 0 }],
    });
    const { unmount, rerender } = render(page(false, [live]));
    await waitFor(() =>
      expect(screen.getByRole('status').dataset).toMatchObject({
        preview: 'Use the lavender planter',
        badge: '4',
      })
    );
    await waitFor(async () => {
      const row = (await loadAllThreadsCheckpoint(SESSION, [ORCHARD])).facts.get(ORCHARD)?.[0];
      expect(row?.rootTs).toBe(100); // Wait for the live observation to be saved.
      expect(row?.replyId).toBe(pointer);
      expect(row?.waitingIds).toEqual(['$waiting']); // The saved sync could not decrypt it.
      if (edited) expect(row?.replyEdit?.eventId).toBe('$edit');
      expect(JSON.stringify(row)).not.toMatch(/lavender|presentation|search/i);
    });
    const viewport = (id: string) =>
      act(() =>
        reportViewport({
          scrollTop: 0,
          anchors: [{ key: getCrossRoomThreadIndexKey(ORCHARD, id), offset: 0 }],
        })
      );
    viewport('$root');
    viewport('$offscreen');
    rerender(page(false, [live]));
    expect(screen.getByRole('status').dataset.preview).toBe('Use the clay pot');
    viewport('$root');
    await waitFor(() =>
      expect(screen.getByRole('status').dataset.preview).toBe('Use the lavender planter')
    );
    unmount();
    render(start('lavender planter').page(false));
    await waitFor(() =>
      expect(screen.getByRole('status').dataset).toMatchObject({
        preview: 'Use the lavender planter',
        count: '1',
      })
    );
  }
);

it('does not blank a first passive pane with a usable live list', () => {
  const { page, roomById, frames } = setup(true);
  render(page(false, [liveBench(roomById.get(ORCHARD)!)]));
  expect(frames).toEqual(['Orchard bench']);
  expect(screen.getByRole('status').dataset.ready).toBe('false');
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

it('publishes an opening larger than the read limit once, around a save it reads', async () => {
  const roomIds = Array.from({ length: 40 }, (_, n) => `!bed${n}:example.org`);
  const saveRoot = (roomId: string, body: string) =>
    saveRoomEventsToCacheCommitted(SESSION, roomId, [
      { ...root().event, room_id: roomId, content: { msgtype: 'm.text', body } },
    ]);
  await Promise.all(
    roomIds.flatMap((id) => [save(id, 'Water the bed'), saveRoot(id, 'Water the bed')])
  );
  await saveLocation({
    scrollTop: 0,
    anchors: roomIds.map((roomId) => ({ roomId, rootId: '$root', offset: 0 })),
  });
  const { page, localBodies } = setup(false, '', false, false, roomIds);
  const load = vi.spyOn(eventRepository, 'loadCachedEventsAcrossRoomScopes');
  const saved = new Promise<boolean>((resolve) => {
    load.mockImplementationOnce((...args) => {
      resolve(saveRoot(roomIds.at(-1)!, 'Weed the bed'));
      return loadCachedEventsAcrossRoomScopes(...args);
    });
  });

  render(page(false));
  expect(await saved).toBe(true);
  expect(localBodies.flat()).toEqual([]);
  // The save committed before the last room was read, so its card shows the saved text.
  const complete = [...roomIds.slice(1).map(() => 'Water the bed'), 'Weed the bed'];
  await waitFor(() => expect(localBodies.at(-1)).toEqual(complete));
  expect(new Set(localBodies.map(String))).toEqual(new Set(['', String(complete)]));
});

it('restores the saved position on a fresh client whose background listing has finished', async () => {
  const { page, frames, roomById, scrollMemory } = setup();
  const live = liveBench(roomById.get(ORCHARD)!);
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    fact(live.threadRootId, 'Orchard bench'),
  ]);
  await saveLocation({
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

it.each(['plain', 'in the shared index'])(
  'retains a standalone (%s) across a complete listing without restoring a fake thread',
  async (kind) => {
    const warm = setup();
    const room = warm.roomById.get(ORCHARD)!;
    let live = liveBench(room);
    if (kind === 'in the shared index') {
      const { unmount } = renderHook(useCrossRoomThreadIndex, { wrapper: controllerWrapper(warm) });
      const tag = new MatrixEvent({
        room_id: ORCHARD,
        event_id: '$tag',
        sender: ME,
        type: MINDROOM_THREAD_TAGS_EVENT,
        state_key: JSON.stringify(['$bench', 'orchard']),
        content: { set_by: ME, set_at: new Date().toISOString() },
      });
      act(() => {
        room.currentState.setStateEvents([tag]);
        warm.mx.emit(RoomStateEvent.Events, tag, room.currentState, null);
      });
      await waitFor(() =>
        expect(warm.store.get(crossRoomThreadIndexAtom).entries.has(live.key)).toBe(true)
      );
      live = warm.store.get(crossRoomThreadIndexAtom).entries.get(live.key)!;
      unmount();
    }
    expect(room.getThread('$bench')).toBeFalsy();
    const view = render(warm.page(false, [live]));
    await screen.findByText('Orchard bench');
    await waitFor(async () => expect((await savedRow())?.id).toBe('$bench'));
    expect.soft((await savedRow())?.indexed).toBe(false);
    act(() => warm.reportViewport({ scrollTop: 0, anchors: [{ key: live.key, offset: 0 }] }));
    await waitFor(async () => {
      expect(
        (await loadCachedEventsAcrossRoomScopes(SESSION, ORCHARD, ['$bench'], 'background')).has(
          '$bench'
        )
      ).toBe(true);
    });
    view.unmount();

    const cold = setup();
    const coldRoom = cold.roomById.get(ORCHARD)!;
    const previous = Thread.hasServerSideListSupport;
    Thread.hasServerSideListSupport = FeatureSupport.Stable;
    try {
      const list = new EventTimelineSet(coldRoom);
      list.getLiveTimeline().setPaginationToken(null, Direction.Backward);
      const timelineSets: EventTimelineSet[] = coldRoom.threadsTimelineSets;
      timelineSets.push(list);
      vi.spyOn(coldRoom, 'fetchRoomThreads').mockResolvedValue(undefined);
      await loadRoomThreads(coldRoom);
      expect(roomThreadListIsListed(coldRoom)).toBe(true);
      render(cold.page(false));
      await waitFor(() => expect(screen.getByRole('status').textContent).not.toBe('restoring'));
      expect.soft(screen.getByRole('status').textContent).toBe('Orchard bench');
      expect(coldRoom.getThread('$bench')).toBeFalsy();
      const roots = await loadCachedThreadRootsForRoom(SESSION, ORCHARD);
      restoreCachedRoomThreads(
        coldRoom,
        roots.map(({ rootEvent }) => ({ rootEvent: new MatrixEvent(rootEvent) }))
      );
      expect(coldRoom.getThreads()).toEqual([]);
    } finally {
      Thread.hasServerSideListSupport = previous;
    }
  }
);

it.each(['plaintext', 'encrypted title'])(
  'keeps the saved-sync root but clears omitted thread details (%s)',
  async (mode) => {
    const cold = setup();
    const room = cold.roomById.get(ORCHARD)!;
    const event = decrypted(root());
    const title = decrypted(
      reply('$title', 130, 'Removed summary', {
        msgtype: 'm.notice',
        'io.mindroom.thread_summary': { version: 1, summary: 'Removed summary' },
      })
    );
    const encrypted = mode === 'encrypted title';
    const decrypt = ({ mx, roomById }: ReturnType<typeof setup>) => {
      enableEncryption(roomById.get(ORCHARD)!);
      vi.spyOn(mx, 'getCrypto').mockReturnValue({} as NonNullable<ReturnType<typeof mx.getCrypto>>);
      vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (e) => {
        const clear = e.getId() === '$title' ? title : event;
        e['setClearData']({ clearEvent: { type: clear.getType(), content: clear.getContent() } });
      });
    };
    if (encrypted) {
      decrypt(cold);
      room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
      await saveRoomEventsToCache(SESSION, ORCHARD, [event.event, title.event]);
      await saveLocation({
        scrollTop: 0,
        anchors: [{ roomId: ORCHARD, rootId: '$root', offset: 0 }],
      });
    }
    const live = encrypted ? liveEntry(room, event) : liveBench(room);
    const row = fact(live.threadRootId, 'Orchard bench');
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
      {
        ...row,
        indexed: true,
        replyCount: 1,
        replyId: '$deleted-while-away',
        replyTs: 20,
        confirmedCount: { eventId: '$deleted-while-away', ts: 20 },
        ...(encrypted
          ? { titleId: '$title', titleTs: 130, presentation: undefined }
          : { presentation: { ...row.presentation, preview: 'Old reply' } }),
      },
    ]);
    const previous = Thread.hasServerSideListSupport;
    Thread.hasServerSideListSupport = FeatureSupport.Stable;
    try {
      const list = new EventTimelineSet(room);
      const sets: EventTimelineSet[] = room.threadsTimelineSets;
      sets.push(list);
      const view = render(cold.page(false, [live]));
      const status = await screen.findByText(encrypted ? 'Removed summary' : 'Orchard bench');
      if (!encrypted) expect(status.dataset.preview).toBe('Old reply');
      expect(room.getThread(live.threadRootId)).toBeFalsy();
      list.getLiveTimeline().setPaginationToken(null, Direction.Backward);
      vi.spyOn(room, 'fetchRoomThreads').mockResolvedValue(undefined);
      await loadRoomThreads(room);
      expect(roomThreadListIsListed(room)).toBe(true);
      act(() => cold.invalidate(ORCHARD));
      expect.soft(cold.entry(ORCHARD)?.threadRecord.status.replyCount).toBe(0);
      expect.soft(status.dataset.preview).not.toBe('Old reply');
      await waitFor(async () =>
        expect(await savedRow()).toMatchObject({
          id: live.threadRootId,
          indexed: false,
          replyCount: 0,
        })
      );
      const saved = (await savedRow())!;
      expect(saved.replyId).toBeUndefined();
      expect
        .soft([saved.titleId, saved.titleTs, saved.titleEditId])
        .toEqual([undefined, undefined, undefined]);
      view.unmount();
      const reopened = setup();
      if (encrypted) decrypt(reopened);
      render(reopened.page(false));
      const rootText = encrypted ? 'Plant the lavender' : 'Orchard bench';
      expect((await screen.findByText(rootText)).dataset.preview).not.toBe('Old reply');
    } finally {
      Thread.hasServerSideListSupport = previous;
    }
  }
);

it('updates offscreen plaintext reply text and proof without hydrating the original', async () => {
  const warm = setup().roomById.get(ORCHARD)!;
  const original = reply('$reply', 200, 'Clay pot', { 'm.mentions': { user_ids: [ME] } });
  await warm.addLiveEvents([root(), original], { addToState: false, fromCache: true });
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    captureLive(warm, liveEntry(warm)),
  ]);
  const { mx, page, roomById, entry } = setup(false, 'Rosemary');
  const stop = keepSyncedEdits(mx);
  try {
    const view = render(page(false));
    const status = screen.getByRole('status');
    await waitFor(() => expect(status.dataset.preview).toBe('Clay pot'));
    expect(entry(ORCHARD)?.isInvolved).toBe(true);
    const edit = reply('$edit', 300, '* Rosemary', {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      'm.new_content': { msgtype: 'm.text', body: 'Rosemary' },
    });
    const sync = (event: MatrixEvent) =>
      act(async () => {
        await roomById.get(ORCHARD)!.addLiveEvents([event], { addToState: false });
        mx.emit(ClientEvent.Event, event);
      });
    const other = { ...edit.event, sender: ME, event_id: '$other', origin_server_ts: 250 };
    await sync(new MatrixEvent(other));
    expect(status.dataset.preview).toBe('Clay pot');
    await sync(edit);
    expect.soft(status.dataset).toMatchObject({ localRoots: '0', preview: 'Rosemary', count: '1' });
    expect.soft(entry(ORCHARD)).toMatchObject({ isInvolved: false, isForUser: false });
    view.unmount();
    const saved = await savedRow();
    expect.soft(saved?.presentation?.replyParticipation).toBeUndefined();
    expect(saved?.replyEdit?.eventId).toBe('$edit');
  } finally {
    stop();
  }
});

it('keeps a cleared plaintext reply preview over the original after sync is gone', async () => {
  const warm = setup().roomById.get(ORCHARD)!;
  const original = reply('$reply', 200, 'Clay pot', { 'm.mentions': { user_ids: [ME] } });
  await warm.addLiveEvents([root(), original], { addToState: false, fromCache: true });
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    captureLive(warm, liveEntry(warm)),
  ]);
  const { mx, page } = setup();
  const stop = keepSyncedEdits(mx);
  try {
    const view = render(page(false));
    await waitFor(() => expect(screen.getByRole('status').dataset.preview).toBe('Clay pot'));
    const edit = reply('$clear', 300, '* ---', {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      'm.new_content': { msgtype: 'm.text', body: '---' },
    });
    act(() => {
      mx.emit(ClientEvent.Event, edit);
    });
    view.unmount();
  } finally {
    stop();
  }
  const saved = await savedRow();
  expect(saved?.replyEdit?.eventId).toBe('$clear');
  expect(saved?.presentation?.preview).toBeUndefined();
  const read = checkpointModel.createCheckpointRoomReader(setup().roomById.get(ORCHARD)!, ME);
  const row = read(saved, undefined, { reply: new MatrixEvent(original.event) }).entry!;
  expect.soft(row.threadRecord.presentation.latestReplyPreviewText).toBeUndefined();
  expect.soft(entrySearchText(row)).not.toContain('clay pot');
  expect(row.isForUser).toBe(false);
});

it('captures the revision of a reply cleared by a detached copy, not its older live text', async () => {
  const room = setup().roomById.get(ORCHARD)!;
  const original = reply('$reply', 200, 'Clay pot');
  await room.addLiveEvents([root(), original], { addToState: false, fromCache: true });
  const live = liveEntry(room);
  const detached = new MatrixEvent(original.event);
  detached.makeReplaced(
    reply('$clear', 300, '* ---', {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      'm.new_content': { msgtype: 'm.text', body: '---' },
    })
  );
  const read = checkpointModel.createCheckpointRoomReader(room, ME);
  const { entry, next } = read(captureLive(room, live), live, { reply: detached });
  const winner = entry!.threadRecord.presentation.replySource!;
  expect(winner?.edit?.eventId).toBe('$clear');
  expect(winner.text).toBeUndefined();
  expect(next?.fact.replyEdit).toEqual(winner.edit);
  expect(next?.fact.replyTs).toBe(200);
  expect(entrySearchText(read(next!.fact, live).entry!)).not.toContain('clay pot');
  expect(original.replacingEvent()).toBeFalsy();
});

it('refreshes a mounted detached reply on sync before the thread loads', async () => {
  const warm = setup().roomById.get(ORCHARD)!;
  const original = reply('$reply', 200, 'Lavender');
  await warm.addLiveEvents([root(), original], { addToState: false, fromCache: true });
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    captureLive(warm, liveEntry(warm)),
  ]);
  await saveRoomEventsToCache(SESSION, ORCHARD, [original.event]);
  await saveLocation({ scrollTop: 0, anchors: [{ roomId: ORCHARD, rootId: '$root', offset: 0 }] });
  const { mx, page, roomById, entry } = setup(false, 'Rosemary');
  const room = roomById.get(ORCHARD)!;
  const stop = keepSyncedEdits(mx);
  try {
    const view = render(page(false));
    const status = screen.getByRole('status');
    await waitFor(() => expect(status.dataset.preview).toBe('Lavender'));
    const edit = reply('$edit', 300, '* Rosemary', {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      'm.new_content': { msgtype: 'm.text', body: 'Rosemary', 'm.mentions': { user_ids: [ME] } },
    });
    await act(async () => {
      await room.addLiveEvents([edit], { addToState: false });
      mx.emit(ClientEvent.Event, edit);
    });
    expect(room.findEventById('$reply')).toBeFalsy();
    expect.soft(status.dataset).toMatchObject({ preview: 'Rosemary', count: '1' });
    expect.soft(entry(ORCHARD)?.isForUser).toBe(true);
    view.unmount();
    expect((await savedRow())?.replyEdit?.eventId).toBe('$edit');
  } finally {
    stop();
  }
});

it.each([
  [350, '$bundled'],
  [450, '$live'],
] as const)(
  'saves the newest viewport edit without changing the SDK reply (live edit at %i)',
  async (ts, newest) => {
    const { page, roomById, reportViewport } = setup();
    const room = roomById.get(ORCHARD)!;
    const event = root();
    const held = reply('$reply', 300, 'Original');
    const edit = (id: string, time: number) =>
      reply(id, time, `* ${id}`, {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
        'm.new_content': { msgtype: 'm.text', body: id },
      });
    await room.addLiveEvents([event, held], { addToState: false, fromCache: true });
    const applied = edit('$live', ts);
    held.makeReplaced(applied);
    const latest = {
      ...held.event,
      unsigned: { 'm.relations': { 'm.replace': edit('$bundled', 400).event } },
    };
    event.setUnsigned({ 'm.relations': { 'm.thread': { count: 1, latest_event: latest } } });
    const live = liveEntry(room);
    render(page(false, [live]));
    await screen.findByText('Plant the lavender');
    expect(room.findEventById('$reply')).toBe(held);
    const replaced = vi.fn();
    held.on(MatrixEventEvent.Replaced, replaced);
    act(() => reportViewport({ scrollTop: 0, anchors: [{ key: live.key, offset: 0 }] }));
    await waitFor(async () => {
      const cached = await loadCachedThreadEvent(SESSION, ORCHARD, '$root', '$reply');
      expect(cached?.unsigned?.['m.relations']?.['m.replace']?.event_id).toBe(newest);
    });
    expect(replaced).not.toHaveBeenCalled();
    expect(held.replacingEvent()).toBe(applied);
    expect(held.getUnsigned()['m.relations']?.['m.replace']).toBeUndefined();
  }
);

it('keeps a newer bundled root edit and its mention after the cached event scrolls away', async () => {
  const warm = setup().roomById.get(ORCHARD)!;
  await warm.addLiveEvents([root(), reply('$answer', 200, 'Bring a spade')], {
    addToState: false,
    fromCache: true,
  });
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    captureLive(warm, liveEntry(warm)),
  ]);
  const edit = reply('$edit', 300, '* Rosemary', {
    'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
    'm.new_content': { msgtype: 'm.text', body: 'Rosemary', 'm.mentions': { user_ids: [ME] } },
  });
  const cached = root();
  cached.setUnsigned({ 'm.relations': { 'm.replace': edit.event } });
  await saveRoomEventsToCache(SESSION, ORCHARD, [cached.event]);
  await saveLocation({ scrollTop: 0, anchors: [{ roomId: ORCHARD, rootId: '$root', offset: 0 }] });
  const { page, entry, reportViewport, roomById } = setup(false, 'Rosemary');
  const view = render(page(false));
  const status = screen.getByRole('status');
  const edited = { rootPreviewText: 'Rosemary', isInvolved: true, isForUser: true };
  await waitFor(() => expect(entry(ORCHARD)).toMatchObject(edited));
  expect(roomById.get(ORCHARD)!.findEventById('$root')).toBeFalsy();
  const show = (key: string) =>
    act(() => reportViewport({ scrollTop: 0, anchors: [{ key, offset: 0 }] }));
  show(entry(ORCHARD)!.key);
  show(getCrossRoomThreadIndexKey(GARDEN, '$offscreen'));
  view.rerender(page(false, [], 1));
  expect(status.dataset.localRoots).toBe('0');
  expect.soft(status.dataset.count).toBe('1');
  expect.soft(entry(ORCHARD)).toMatchObject(edited);
  view.unmount();
  expect(await savedRow()).toMatchObject({
    rootEdit: { eventId: '$edit', ts: 300 },
    presentation: { root: 'Rosemary', mentionsViewer: true, preview: 'Bring a spade' },
  });
});

it.each([
  ['hydrated', true, false, 'Harvest the plums'],
  ['hydrated', false, false, 'Harvest the plums'],
  ['offscreen before restore', true, false, 'Harvest the plums'],
  ['offscreen after restore', true, false, 'Harvest the plums'],
  ['offscreen after restore', true, true, 'Harvest the plums'],
  ['offscreen while away', true, true, 'Harvest the plums'],
  ['hydrated', false, true, 'Harvest the plums'],
  ['hydrated', false, false, '---'],
] as const)(
  'retains a newer synced root edit (%s, mentions viewer: %s, indexed: %s, body: %s)',
  async (mode, mentions, indexed, body) => {
    const { mx, page, roomById, entry, reportViewport } = setup(false, 'Harvest the plums');
    const room = roomById.get(ORCHARD)!;
    const rootId = '$detached-edit-root';
    const event = new MatrixEvent({ ...root().event, event_id: rootId });
    const senderId = event.getSender()!;
    const edit = (id: string, ts: number, body: string, mention: boolean) =>
      new MatrixEvent({
        ...event.event,
        event_id: id,
        origin_server_ts: ts,
        content: {
          msgtype: 'm.text',
          body: `* ${body}`,
          'm.new_content': {
            msgtype: 'm.text',
            body,
            ...(mention && { 'm.mentions': { user_ids: [ME] } }),
          },
          'm.relates_to': { rel_type: 'm.replace', event_id: rootId },
        },
      });
    const older = edit('$old-edit', 200, 'Move the lavender', !mentions);
    event.setUnsigned({ 'm.relations': { 'm.replace': older.event } });
    const hydrated = mode === 'hydrated';
    const whileAway = mode === 'offscreen while away';
    const checkReuse = whileAway || mode === 'offscreen after restore';
    if (hydrated) {
      await saveRoomEventsToCache(SESSION, ORCHARD, [event.event]);
      await saveLocation({ scrollTop: 0, anchors: [{ roomId: ORCHARD, rootId, offset: 0 }] });
    }
    const saved = fact(rootId, 'Plant the lavender');
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
      {
        ...saved,
        indexed,
        ...(indexed && { replyCount: 1, replyId: '$held-reply' }),
        senderId,
        presentation: {
          ...saved.presentation,
          mentionsViewer: !mentions,
          ...(indexed && { preview: 'Kept reply' }),
          people: [senderId],
          participants: [senderId],
        },
      },
      ...(checkReuse ? [fact('$sibling', 'Orchard bench')] : []),
    ]);
    const projected = checkReuse ? trackCheckpointProjections() : undefined;
    const stop = keepSyncedEdits(mx);
    const newer = edit('$new-edit', 300, body, mentions);
    const expectedPreview = body === '---' ? undefined : body;
    const expectedCount = expectedPreview ? '1' : '0';
    const syncEdit = async () => {
      await room.addLiveEvents([newer], { addToState: false });
      mx.emit(ClientEvent.Event, newer);
    };
    try {
      const arrivedBeforeRestore = mode === 'offscreen before restore';
      if (arrivedBeforeRestore) await syncEdit();
      let view = render(page(false));
      let status = screen.getByRole('status');
      await waitFor(() => expect(status.textContent).not.toBe('restoring'));
      expect(status.dataset.localRoots).toBe(hydrated ? '1' : '0');
      const preview = () => entry(ORCHARD)?.threadRecord.presentation.rootPreviewText;
      if (!arrivedBeforeRestore) {
        expect(preview()).toBe(hydrated ? 'Move the lavender' : 'Plant the lavender');
        expect(status.dataset.count).toBe('0');
        expect(entry(ORCHARD)?.isForUser).toBe(!mentions);
      }
      const show = (roomId: string, id: string) =>
        act(() =>
          reportViewport({
            scrollTop: 0,
            anchors: [{ key: getCrossRoomThreadIndexKey(roomId, id), offset: 0 }],
          })
        );
      if (hydrated) show(ORCHARD, rootId);
      if (projected) projected.length = 0;
      if (whileAway) view.unmount();
      if (!arrivedBeforeRestore) await act(syncEdit);
      if (whileAway) {
        view = render(page(false));
        status = screen.getByRole('status');
        await waitFor(() => expect(status.dataset.count).toBe(expectedCount));
      }
      if (projected) expect(new Set(projected)).toEqual(new Set([rootId]));
      expect.soft(preview()).toBe(expectedPreview);
      expect.soft(status.dataset.count).toBe(expectedCount);
      expect.soft(entry(ORCHARD)).toMatchObject({ isInvolved: mentions, isForUser: mentions });
      expect(room.findEventById(rootId)).toBeFalsy();
      expect(room.getThread(rootId)).toBeFalsy();
      if (hydrated) {
        show(GARDEN, '$offscreen');
        view.rerender(page(false, [], 1));
      }
      expect(status.dataset.localRoots).toBe('0');
      expect.soft(preview()).toBe(expectedPreview);
      expect.soft(status.dataset.count).toBe(expectedCount);
      await waitFor(async () =>
        expect(await savedRow()).toMatchObject({
          rootEdit: { eventId: '$new-edit', ts: 300 },
          ...(indexed && { indexed, replyCount: 1, replyId: '$held-reply' }),
          presentation: {
            root: expectedPreview,
            mentionsViewer: mentions,
            ...(indexed && { preview: 'Kept reply' }),
          },
        })
      );
      view.unmount();

      const cold = setup(false, 'Harvest the plums');
      const stopCold = keepSyncedEdits(cold.mx);
      try {
        render(cold.page(false));
        await waitFor(() => expect(screen.getByRole('status').textContent).not.toBe('restoring'));
        expect(screen.getByRole('status').dataset).toMatchObject({
          count: expectedCount,
          localRoots: '0',
        });
        expect(cold.entry(ORCHARD)?.isForUser).toBe(mentions);
        expect(cold.entry(ORCHARD)?.rootPreviewText).toBe(expectedPreview ?? '');
        if (hydrated) {
          const coldRoom = cold.roomById.get(ORCHARD)!;
          const sdkRoot = new MatrixEvent(event.event);
          sdkRoot.makeReplaced(older);
          coldRoom.getUnfilteredTimelineSet().addLiveEvent(sdkRoot, { addToState: false });
          const staleLive = liveEntry(coldRoom, sdkRoot);
          const retained = (await savedRow())!;
          const read = checkpointModel.createCheckpointRoomReader(coldRoom, ME);
          const projection = read(retained, staleLive, undefined);
          expect
            .soft(projection.entry)
            .toMatchObject({ rootSenderId: senderId, isForUser: mentions });
          expect.soft(projection.next?.fact).toMatchObject({
            rootEdit: retained.rootEdit,
            presentation: { mentionsViewer: mentions },
          });
          sdkRoot.makeReplaced(
            edit('$sdk-edit', 400, body === '---' ? body : 'Harvest the apples', !mentions)
          );
          const correctedLive = liveEntry(coldRoom, sdkRoot);
          const prior =
            body === '---'
              ? {
                  ...retained,
                  presentation: { ...retained.presentation!, root: 'Move the lavender' },
                }
              : retained;
          expect(read(prior, correctedLive, undefined).entry).toMatchObject({
            rootPreviewText: body === '---' ? '' : 'Harvest the apples',
            isForUser: !mentions,
          });
        }
      } finally {
        stopCold();
      }
    } finally {
      stop();
    }
  }
);

it.each([
  'offline root',
  'offline reply',
  'offline title',
  'missing keys',
  'unfiltered',
  'start during restore',
  'clear during restore',
] as const)(
  'opens offscreen encrypted search with the ordinary matcher on the first usable frame (%s)',
  async (mode) => {
    const start = mode === 'start during restore';
    const clear = mode === 'clear during restore';
    const { mx, page, frames, roomById, entries, reportViewport } = setup(
      false,
      start || mode === 'unfiltered' ? '' : 'lavender'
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
    await seedFacts(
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
    await saveLocation({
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
    let resume!: () => void;
    const blocked = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
      if (start || clear) await blocked;
      if (event.getId() === first || mode !== 'missing keys') giveKey(event);
    });
    const release = vi.spyOn(detached, 'releaseDetachedDecryptionsOnAbort');
    const { rerender, unmount } = render(page(false));
    if (start || clear) {
      await waitFor(() => expect(decrypt).toHaveBeenCalled());
      rerender(page(false, [], 0, start ? 'lavender' : ''));
      resume();
    }
    if (clear || mode === 'unfiltered') {
      await waitFor(() =>
        expect(screen.getByRole('status').textContent).toContain('Orchard bench')
      );
      expect(screen.getByRole('status').dataset.localRoots).toBe('1');
      if (!clear) expect(decrypt.mock.calls.map(([event]) => event.getId())).toEqual([first]);
    } else if (mode === 'missing keys') {
      await screen.findByText('empty');
      expect(screen.getByRole('status').dataset.count).toBe('0');
      const event = new MatrixEvent(root(offscreen));
      giveKey(event);
      room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
      rerender(page(false, [liveEntry(room, event)]));
      expect(screen.getByRole('status').dataset.count).toBe('1');
    } else {
      const key = getCrossRoomThreadIndexKey(ORCHARD, offscreen);
      expect((await screen.findByText(key)).dataset.count).toBe('1');
      expect(frames.find((frame) => frame !== 'restoring')).toBe(key);
      if (mode === 'offline root') {
        const sibling = entries().find(({ threadRootId }) => threadRootId === first);
        expect(sibling?.threadRecord.presentation.rootPreviewText).toBe('Orchard bench');
        rerender(page(false, [], 1));
        expect(entries().find(({ threadRootId }) => threadRootId === first)).toBe(sibling);
      }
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
    unmount();
    expect(
      release.mock.calls.some(
        ([, copies, signal]) => signal.aborted && copies.some((event) => event.getId() === first)
      )
    ).toBe(true);
  }
);

const holdNextCheckpointRead = () => {
  const load = eventRepository.loadAllThreadsCheckpoint;
  const { promise, resolve: release } = deferred<void>();
  const read = vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint');
  read.mockImplementationOnce(async (...args) => {
    await promise;
    return load(...args);
  });
  return { read, release };
};

const encryptedParticipationVisit = async (hasDetail = true) => {
  const visit = coldVisit([ORCHARD, GARDEN]);
  const { room } = visit;
  const mx = room.client;
  enableEncryption(room);
  const alice = '@alice:example.org';
  const event = decrypted(root());
  const raw = reply('$detail', 300, 'Grow mint here', { 'm.mentions': { user_ids: [ME] } }).event;
  const detail = decrypted(new MatrixEvent({ ...raw, sender: alice }));
  await saveRoomEventsToCache(SESSION, ORCHARD, [
    event.event,
    ...(hasDetail ? [detail.event] : []),
  ]);
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    {
      id: '$root',
      indexed: true,
      activity: 300,
      senderId: event.getSender(),
      rootTs: 100,
      replyId: '$detail',
      unread: false,
    },
  ]);
  vi.spyOn(mx, 'getCrypto').mockReturnValue({} as NonNullable<ReturnType<typeof mx.getCrypto>>);
  const giveKey = (event: MatrixEvent) => {
    const source = event.getId() === '$detail' ? detail : new MatrixEvent(root().event);
    event['setClearData']({
      clearEvent: { type: source.getType(), content: source.getContent() },
    });
  };
  return { ...visit, alice, mx, giveKey, detail };
};

it.each(['same wire', 'new unsigned', 'bundled edit', 'missing key', 'missing ciphertext'])(
  'refreshes the retained encrypted search while the warm catalogue waits (%s)',
  async (mode) => {
    const {
      store,
      wrapper: Wrapper,
      alice,
      mx,
      giveKey,
      detail,
    } = await encryptedParticipationVisit(mode !== 'missing ciphertext');
    const missing = mode === 'missing key' || mode === 'missing ciphertext';
    if (mode === 'new unsigned')
      await saveRoomEventsToCache(SESSION, ORCHARD, [{ ...detail.event, unsigned: { age: 0 } }]);
    store.set(roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE)), {
      ...createDefaultThreadFilterState(),
      people: [alice],
    });
    const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
      if (mode !== 'missing key' || event.getId() !== '$detail') giveKey(event);
    });
    let paused = false;
    const view = renderHook(() => useAllThreadsController(ALL_THREADS_SCOPE), {
      wrapper: ({ children }) => (
        <Wrapper>
          <PaneCollapsedContext.Provider value={paused}>{children}</PaneCollapsedContext.Provider>
        </Wrapper>
      ),
    });
    const current = () => view.result.current;
    const preview = () =>
      current().checkpoint.entries[0]?.threadRecord.presentation.latestReplyPreviewText;
    await waitFor(() => expect(current().checkpoint.restored).toBe(true));
    if (mode === 'bundled edit') expect(preview()).toBe('Grow mint here');
    expect(current().displayKeys).toHaveLength(missing ? 0 : 1);
    paused = true;
    view.rerender();
    const read = vi.spyOn(eventRepository, 'loadCachedEventsAcrossRoomScopes');
    const edit = decrypted(
      new MatrixEvent({
        ...reply('$new-edit', 400, '* New text', {
          'm.relates_to': { rel_type: 'm.replace', event_id: '$detail' },
          'm.new_content': { msgtype: 'm.text', body: 'New text' },
        }).event,
        sender: alice,
      })
    );
    if (mode === 'new unsigned' || mode === 'bundled edit' || mode === 'missing ciphertext') {
      await saveRoomEventsToCache(SESSION, ORCHARD, [
        {
          ...detail.event,
          unsigned:
            mode === 'bundled edit' ? { 'm.relations': { 'm.replace': edit.event } } : { age: 500 },
        },
      ]);
    }
    decrypt.mockClear().mockImplementation(async (event) => {
      if (event.getId() === '$new-edit') {
        event['setClearData']({ clearEvent: { type: edit.getType(), content: edit.getContent() } });
      } else giveKey(event);
    });
    const readWindow = windowReader.readCheckpointWindow;
    const background = deferred<ReturnType<typeof readWindow>>();
    const fresh = deferred<ReturnType<typeof readWindow>>();
    vi.spyOn(windowReader, 'readCheckpointWindow').mockImplementation((...args) => {
      const result = readWindow(...args);
      if (args[5]?.includeOffscreenSignals === false) background.resolve(result);
      else fresh.resolve(result);
      return result;
    });
    const { read: catalogue, release } = holdNextCheckpointRead();
    try {
      paused = false;
      view.rerender();
      expect(catalogue).toHaveBeenCalledOnce();
      const readCount = () => read.mock.calls.filter(([, , , lane]) => lane === 'background');
      await waitFor(() => expect(readCount()).toHaveLength(1));
      await act(async () => {
        await background.promise;
      });
      expect(readCount()[0]?.[2]).toEqual(['$root', '$detail']);
      expect(current().displayKeys).toHaveLength(1);
      if (mode === 'bundled edit') expect(preview()).toBe('New text');
      expect(decrypt.mock.calls.map(([event]) => event.getId()).sort()).toEqual(
        mode === 'same wire' ? [] : mode === 'bundled edit' ? ['$detail', '$new-edit'] : ['$detail']
      );
      release();
      await waitFor(() =>
        expect(read).toHaveBeenCalledWith(SESSION, ORCHARD, ['$root', '$detail'], 'interactive')
      );
      await act(async () => {
        await fresh.promise;
      });
      if (mode === 'same wire') expect(decrypt).not.toHaveBeenCalled();
    } finally {
      release();
      view.unmount();
    }
  }
);

it.each(['settled query', 'fast release'] as const)(
  'searches retained offscreen ciphertext omitted by a warm All catalogue (%s)',
  async (timing) => {
    const { store, wrapper: Wrapper, room } = coldVisit([ORCHARD], [ORCHARD], true);
    const mx = room.client;
    enableEncryption(room);
    const anchor = '$bench';
    const target = '$lavender';
    const gone = '$gone';
    const newest = '$new-0';
    const key = getCrossRoomThreadIndexKey(ORCHARD, target);
    const row = (id: string, ts: number): AllThreadsFact => ({
      id,
      indexed: false,
      activity: ts,
      rootTs: ts,
      senderId: root().getSender(),
      unread: false,
    });
    const ciphertext = (id: string, ts: number) => ({
      ...root().event,
      event_id: id,
      origin_server_ts: ts,
      type: 'm.room.encrypted',
      content: { ciphertext: id },
    });
    const lease = captureAllThreadsWriteLease(SESSION, ORCHARD);
    await seedFacts(lease, [row(anchor, 100), row(target, 101), row(gone, 102)]);
    await saveRoomEventsToCache(SESSION, ORCHARD, [
      ciphertext(anchor, 100),
      ciphertext(target, 101),
      ciphertext(gone, 102),
    ]);
    await saveLocation({ scrollTop: 0, anchors: [{ roomId: ORCHARD, rootId: anchor, offset: 0 }] });
    vi.spyOn(mx, 'getCrypto').mockReturnValue({} as NonNullable<ReturnType<typeof mx.getCrypto>>);
    const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
      event['setClearData']({
        clearEvent: {
          type: 'm.room.message',
          content: {
            msgtype: 'm.text',
            body: [target, gone].includes(event.getId()!)
              ? 'Lavender by the path'
              : 'Orchard bench',
          },
        },
      });
    });
    let paused = false;
    const view = renderHook(() => useAllThreadsController(ALL_THREADS_SCOPE), {
      wrapper: ({ children }) => (
        <Wrapper>
          <PaneCollapsedContext.Provider value={paused}>{children}</PaneCollapsedContext.Provider>
        </Wrapper>
      ),
    });
    const current = () => view.result.current;
    await waitFor(() => expect(current().checkpoint.restored).toBe(true));
    expect(current().displayKeys).toContain(key);
    expect(decrypt.mock.calls.map(([event]) => event.getId())).toEqual([anchor]);
    paused = true;
    view.rerender();

    await seedFacts(
      lease,
      Array.from({ length: THREAD_CATALOGUE_LIMIT - 1 }, (_, i) => row(`$new-${i}`, 200 + i))
    );
    await saveRoomEventsToCache(SESSION, ORCHARD, [ciphertext(newest, 200)]);
    // Another context removed a retained fact, while a stale ciphertext remains in cache.
    await updateMetaRecord(SESSION, ORCHARD, CHECKPOINT_SCOPE, (_row, meta) => {
      meta.put({ metaKey: buildRedactedRelationMetaKey(ORCHARD, gone) });
      meta.delete(factKey(ORCHARD, gone));
      return true;
    });
    expect(eventRepository.isAllThreadsEventRemoved(SESSION, ORCHARD, gone)).toBe(false);
    const fresh = (await loadAllThreadsCheckpoint(SESSION, [ORCHARD])).facts.get(ORCHARD)!;
    expect(fresh).toHaveLength(THREAD_CATALOGUE_LIMIT);
    expect(fresh.map(({ id }) => id)).not.toContain(target);
    expect(fresh[0]?.id).toBe(anchor);

    const readWindow = windowReader.readCheckpointWindow;
    const hydration = deferred<ReturnType<typeof readWindow>>();
    const windows = vi.spyOn(windowReader, 'readCheckpointWindow').mockImplementation((...args) => {
      const read = readWindow(...args);
      if (args[5]?.searchRoomIds?.has(ORCHARD)) hydration.resolve(read);
      return read;
    });
    const { read: catalogue, release } = holdNextCheckpointRead();
    const search = () =>
      store.set(roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE)), {
        ...createDefaultThreadFilterState(),
        freeText: 'Lavender by the path',
      });
    decrypt.mockClear();
    try {
      paused = false;
      view.rerender();
      expect(catalogue).toHaveBeenCalledOnce();
      if (timing === 'settled query') {
        await act(async () => search());
        expect(decrypt).not.toHaveBeenCalled();
      }
      act(() => {
        if (timing === 'fast release') search();
        release();
      });
      await act(async () => {
        expect((await hydration.promise).searched).toEqual(new Set([ORCHARD]));
      });
      expect(current().displayKeys).toEqual([key]);
      expect(eventRepository.isAllThreadsEventRemoved(SESSION, ORCHARD, gone)).toBe(true);
      expect(current().checkpoint.entries.find((entry) => entry.key === key)?.rootPreviewText).toBe(
        'Lavender by the path'
      );
      expect(windows).toHaveBeenCalledOnce();
      expect(catalogue).toHaveBeenCalledOnce();
      expect(decrypt.mock.calls.map(([event]) => event.getId()).sort()).toEqual([target, newest]);
      expect(mx.http.authedRequest).not.toHaveBeenCalled();
    } finally {
      release();
      view.unmount();
    }
  }
);

it('only accepts filtered warm search coverage from the fresh catalogue', async () => {
  const {
    store,
    wrapper: Wrapper,
    mx,
    giveKey,
    detail,
    alice,
  } = await encryptedParticipationVisit();
  store.set(roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE)), {
    ...createDefaultThreadFilterState(),
    people: [alice],
  });
  const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    if (event.getId() === '$root') giveKey(event);
  });
  const publish = vi.spyOn(windowReader, 'storeWindow');
  let paused = false;
  const view = renderHook(() => useAllThreadsController(ALL_THREADS_SCOPE), {
    wrapper: ({ children }) => (
      <Wrapper>
        <PaneCollapsedContext.Provider value={paused}>{children}</PaneCollapsedContext.Provider>
      </Wrapper>
    ),
  });
  await waitFor(() => expect(view.result.current.checkpoint.restored).toBe(true));
  const visit = publish.mock.calls[0]![0];
  expect(visit.completedSearchRooms).toEqual(new Set());
  paused = true;
  view.rerender();

  const replacement = { ...detail.event, event_id: '$new-root' };
  await saveRoomEventsToCache(SESSION, ORCHARD, [replacement]);
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    { id: '$new-root', indexed: true, activity: 200, rootTs: 200, unread: false },
  ]);
  decrypt.mockImplementation(async (event) => {
    if (event.getId() !== '$new-root') giveKey(event);
  });
  const readWindow = windowReader.readCheckpointWindow;
  const preview = deferred<Awaited<ReturnType<typeof readWindow>>>();
  const finishPreview = deferred<void>();
  const fresh = deferred<void>();
  vi.spyOn(windowReader, 'readCheckpointWindow').mockImplementation(async (...args) => {
    const result = await readWindow(...args);
    if (args[5]?.includeOffscreenSignals === false) {
      preview.resolve(result);
      await finishPreview.promise;
    } else fresh.resolve();
    return result;
  });
  const { release } = holdNextCheckpointRead();
  try {
    paused = false;
    view.rerender();
    expect((await preview.promise).searched).toEqual(new Set([ORCHARD]));
    await act(async () => {
      release();
      await fresh.promise;
    });
    expect(visit.completedSearchRooms).toEqual(new Set());
    await act(async () => finishPreview.resolve());
    expect(visit.completedSearchRooms).toEqual(new Set());
  } finally {
    release();
    finishPreview.resolve();
    view.unmount();
  }
});

it.each([
  'people',
  'from',
  'negated from',
  'for me',
  'for me behind a scan',
  'unfiltered',
] as const)('uses available keys for offscreen encrypted participation (%s)', async (mode) => {
  const { room, store, wrapper, alice, mx, giveKey } = await encryptedParticipationVisit();
  const filter = {
    ...createDefaultThreadFilterState(),
    ...(mode === 'people' && { people: [alice] }),
    ...((mode === 'from' || mode === 'negated from') && {
      fromTerms: [
        { state: mode === 'from' ? ('include' as const) : ('exclude' as const), value: 'alice' },
      ],
    }),
    ...(mode.startsWith('for me') && { forMe: true }),
  };
  const filterAtom = roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE));
  store.set(filterAtom, filter);
  const decrypt = vi
    .spyOn(mx, 'decryptEventIfNeeded')
    .mockImplementation(async (event) => giveKey(event));
  const readyFrames: number[] = [];
  const Results = () => {
    const { result, checkpoint } = useAllThreadsController(ALL_THREADS_SCOPE);
    useLayoutEffect(() => {
      if (checkpoint.ready) readyFrames.push(result.orderedKeys.length);
    });
    return (
      <output data-ready={checkpoint.ready} data-total={result.scopedTotalCount}>
        {result.orderedKeys.length}
      </output>
    );
  };
  const scan = deferred<void>();
  const blocked =
    mode === 'for me behind a scan'
      ? enqueueCacheWork(SESSION, 'background', () => scan.promise)
      : undefined;
  const view = render(<Results />, { wrapper });
  try {
    const status = screen.getByRole('status');
    await waitFor(() => expect(status.dataset).toMatchObject({ ready: 'true', total: '1' }));
    if (mode === 'unfiltered') {
      expect(decrypt).not.toHaveBeenCalled();
      act(() => store.set(filterAtom, { ...filter, people: [alice] }));
      await waitFor(() => expect(status.textContent).toBe('1'));
      expect(decrypt.mock.calls.map(([event]) => event.getId())).toContain('$detail');
    } else {
      const expected = mode === 'negated from' ? '0' : '1';
      await waitFor(() => expect(status.textContent).toBe(expected));
      expect(readyFrames[0]).toBe(Number(expected));
      if (mode === 'negated from') expect(readyFrames).not.toContain(1);
      expect(decrypt.mock.calls.map(([event]) => event.getId())).toContain('$detail');
      if (mode === 'people' || mode === 'from') {
        act(() => store.set(filterAtom, { ...filter, scope: { include: [`room:${GARDEN}`] } }));
        expect(status.textContent).toBe('0');
        act(() => store.set(filterAtom, filter));
        await waitFor(() => expect(status.textContent).toBe('1'));
      }
    }
    expect(room.getThread('$root')).toBeFalsy();
    expect(JSON.stringify(await savedRow())).not.toMatch(/Grow mint here|presentation|search/);
  } finally {
    view.unmount();
    scan.resolve();
    await blocked;
    store.set(filterAtom, null);
  }
});

const queuedEncryptedMention = (
  { mx, giveKey }: Awaited<ReturnType<typeof encryptedParticipationVisit>>,
  editReady?: Promise<void>
) => {
  const original = root();
  const replacement = new MatrixEvent({
    ...original.event,
    event_id: '$queued-edit',
    origin_server_ts: 400,
    content: {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
      'm.new_content': {
        msgtype: 'm.text',
        body: 'Mint for you',
        'm.mentions': { user_ids: [ME] },
      },
    },
  });
  // Neither the existing root nor its cached reply mentions the viewer.
  const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    if (event.getId() === '$detail') {
      event['setClearData']({
        clearEvent: {
          type: 'm.room.message',
          content: reply('$detail', 300, 'Grow mint here').getContent(),
        },
      });
    } else if (event.getId() === '$queued-edit') {
      await editReady;
      event['setClearData']({
        clearEvent: { type: replacement.getType(), content: replacement.getContent() },
      });
    } else giveKey(event);
  });
  const revised = decrypted(original);
  revised.setUnsigned({ 'm.relations': { 'm.replace': decrypted(replacement).event } });
  return { revised, replacement, decrypt };
};

it('ignores a failed chronological redaction of a listed thread until its echo', async () => {
  const { mx, roomById, page, entries } = setup();
  const room = roomById.get(ORCHARD)!;
  const engine = createSyncEngine({
    mx,
    getPrefetchConfig: () => ({ scope: 'current-room-only' }),
  });
  const { sessionId } = engine;
  vi.spyOn(engineContext, 'useOptionalSyncEngine').mockReturnValue(engine);
  const target = root();
  const listed = listRoot(room, target, reply('$answer', 200, 'Use compost'));
  await room.addLiveEvents([target], { addToState: false });
  const lease = captureAllThreadsWriteLease(sessionId, ORCHARD);
  await seedFacts(lease, [{ ...captureLive(room, listed), indexed: true }]);
  const factRow = () => readMetaRecord(sessionId, ORCHARD, `${CHECKPOINT_SCOPE}:$root`);
  const order = ['$older', '$root', '$newer'].map((threadId) => ({ roomId: ORCHARD, threadId }));
  const raw = { ...redactedCopy(target).unsigned.redacted_because, sender: ME };
  const pending = new MatrixEvent({ ...raw, event_id: '~withdraw' });
  pending.setTxnId('withdraw');
  pending.setStatus(EventStatus.SENDING);
  mx.reEmitter.reEmit(room, [RoomEvent.Timeline, RoomEvent.Redaction, RoomEvent.LocalEchoUpdated]);
  engine.start();
  mx.emit(ClientEvent.Sync, SyncState.Syncing, null, {});
  const view = render(page(false, [listed]));
  try {
    await waitFor(() =>
      expect(entries().some((entry) => entry.threadRootId === '$root')).toBe(true)
    );
    const before = (await factRow())?.fact;
    expect(before?.id).toBe('$root');
    await act(async () => {
      room.addPendingEvent(pending, 'withdraw');
      room.updatePendingEvent(pending, EventStatus.NOT_SENT);
      await room.addLiveEvents(
        [new MatrixEvent({ ...target.event, event_id: '$barrier', origin_server_ts: 300 })],
        { addToState: false }
      );
    });
    expect(room.getLiveTimeline().getEvents()).toContain(pending);
    expect(pending.status).toBe(EventStatus.NOT_SENT);
    await waitFor(async () =>
      expect((await loadCachedRoomEvent(sessionId, ORCHARD, '$barrier'))?.event_id).toBe('$barrier')
    );
    expect.soft(entries().map((entry) => entry.threadRootId)).toContain('$root');
    expect.soft(threadListNeighbor(mx, sessionId, order, 0, 1)).toEqual(order[1]);
    expect.soft(threadListNeighbor(mx, sessionId, order, 2, -1)).toEqual(order[1]);
    expect.soft((await factRow())?.fact).toEqual(before);

    const confirmed = mx.getEventMapper({ decrypt: false })({
      ...raw,
      unsigned: { transaction_id: 'withdraw' },
    });
    expect(confirmed.status).toBeNull();
    await act(async () => {
      await room.addLiveEvents([confirmed], { addToState: false });
      mx.emit(ClientEvent.Event, confirmed);
    });
    expect(pending.status).toBeNull();
    await waitFor(async () => {
      expect(entries().map((entry) => entry.threadRootId)).not.toContain('$root');
      expect((await factRow())?.fact).toBeUndefined();
    });
  } finally {
    view.unmount();
    engine.stop();
  }
});

it('does not restore offscreen previews from a committed reread after search is cleared', async () => {
  const visit = await encryptedParticipationVisit();
  const { multi, store } = visit;
  const filter = roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE));
  store.set(filter, { ...createDefaultThreadFilterState(), forMe: true });
  const editReady = deferred<void>();
  const { revised, decrypt } = queuedEncryptedMention(visit, editReady.promise);
  const question = reply('$waiting', 250, 'Which tray?');
  await saveRoomEventsToCache(SESSION, ORCHARD, [decrypted(question).event]);
  const before = (await savedRow())!;
  await saveAllThreadsFacts(
    captureAllThreadsWriteLease(SESSION, ORCHARD),
    new Map([[before.id, { before, next: { ...before, waitingIds: ['$waiting'] } }]])
  );
  const decryptPreview = decrypt.getMockImplementation()!;
  let hasWaitingKey = false;
  decrypt.mockImplementation(async (event) => {
    if (event.getId() !== '$waiting') return decryptPreview(event);
    if (hasWaitingKey)
      event['setClearData']({
        clearEvent: { type: question.getType(), content: question.getContent() },
      });
  });
  const read = vi.spyOn(windowReader, 'readCheckpointWindow');
  const view = multi('all');
  const key = getCrossRoomThreadIndexKey(ORCHARD, '$root');
  const hasPreview = () => !!view.result.current.checkpoint.roots?.get(key)?.root?.event;
  try {
    await waitFor(() => expect(hasPreview()).toBe(true));
    hasWaitingKey = true;
    await act(() => saveRoomEventsToCache(SESSION, ORCHARD, [revised.event]));
    await waitFor(() =>
      expect(decrypt.mock.calls.some(([event]) => event.getId() === '$queued-edit')).toBe(true)
    );
    const reread = read.mock.results.at(-1)!.value;
    act(() => store.set(filter, createDefaultThreadFilterState()));
    expect(hasPreview()).toBe(false);
    await act(async () => {
      editReady.resolve();
      await reread;
    });
    expect(hasPreview()).toBe(false);
    expect(
      view.result.current.checkpoint.roots?.get(key)?.waiting?.map((event) => event.getId())
    ).toEqual(['$waiting']);
  } finally {
    view.unmount();
    editReady.resolve();
  }
});

it('decrypts an encrypted viewport-only card with the hook client', async () => {
  const { multi, mx, giveKey } = await encryptedParticipationVisit();
  const decrypt = vi
    .spyOn(mx, 'decryptEventIfNeeded')
    .mockImplementation(async (event) => giveKey(event));
  const view = multi('all');
  const key = getCrossRoomThreadIndexKey(ORCHARD, '$root');
  try {
    await waitFor(() => expect(view.result.current.checkpoint.restored).toBe(true));
    expect(decrypt).not.toHaveBeenCalled();
    act(() =>
      view.result.current.checkpoint.onViewport?.({ scrollTop: 0, anchors: [{ key, offset: 0 }] })
    );
    await waitFor(() =>
      expect(view.result.current.checkpoint.roots?.get(key)?.root?.event?.getContent().body).toBe(
        'Plant the lavender'
      )
    );
    expect(decrypt.mock.calls.map(([event]) => event.getId())).toContain('$root');
  } finally {
    view.unmount();
  }
});

it('never publishes a root whose redaction is already queued', async () => {
  const { multi, space, mx, giveKey } = await encryptedParticipationVisit();
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => giveKey(event));
  await saveLocation({ scrollTop: 10, anchors: [{ roomId: ORCHARD, rootId: '$root', offset: 0 }] });
  const writes = deferred<void>();
  const blocked = enqueueCacheWork(SESSION, 'write', () => writes.promise);
  const saved = saveRoomEventsToCacheCommitted(SESSION, ORCHARD, [redactedCopy(decrypted(root()))]);
  const frames: (string | undefined)[] = [];
  const view = multi('all', space, ({ checkpoint }) => {
    if (checkpoint.restored)
      frames.push(checkpoint.entries[0]?.threadRecord.presentation.rootPreviewText);
  });
  try {
    await waitFor(() => expect(view.result.current.checkpoint.restored).toBe(true));
    expect(frames).not.toContain('Plant the lavender');
    expect(view.result.current.checkpoint.entries).toEqual([]);
    await act(async () => {
      writes.resolve();
      expect(await saved).toBe(true);
    });
    expect(await savedRow()).toBeUndefined();
  } finally {
    view.unmount();
    writes.resolve();
    await blocked;
    await saved;
  }
});

it('does not publish a queued preview redaction from the thread save batch', async () => {
  const { multi, space, mx, giveKey } = await encryptedParticipationVisit();
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => giveKey(event));
  await saveLocation({ scrollTop: 10, anchors: [{ roomId: ORCHARD, rootId: '$root', offset: 0 }] });
  const writes = deferred<void>();
  const blocked = enqueueCacheWork(SESSION, 'write', () => writes.promise);
  const saved = saveThreadEventsToCache(SESSION, ORCHARD, '$root', [
    redactedCopy(decrypted(reply('$detail', 300, 'Grow mint here'))),
  ]);
  const frames: (string | undefined)[] = [];
  const view = multi('all', space, ({ checkpoint }) => {
    if (checkpoint.restored)
      frames.push(checkpoint.entries[0]?.threadRecord.presentation.latestReplyPreviewText);
  });
  try {
    await waitFor(() => expect(view.result.current.checkpoint.restored).toBe(true));
    expect(view.result.current.checkpoint.entries).toHaveLength(1);
    expect(frames).not.toContain('Grow mint here');
    await act(async () => {
      writes.resolve();
      await saved;
    });
    expect(await savedRow()).toMatchObject({ id: '$root' });
    expect((await savedRow())?.replyId).toBeUndefined();
  } finally {
    view.unmount();
    writes.resolve();
    await blocked;
    await saved;
  }
});

it('fences a live replacement redacted during detached decryption before its save starts', async () => {
  const visit = await encryptedParticipationVisit();
  const { multi, space, room, mx } = visit;
  const decryptedEdit = deferred<void>();
  const editStarted = deferred<void>();
  const { revised, replacement, decrypt } = queuedEncryptedMention(visit, decryptedEdit.promise);
  const giveKey = decrypt.getMockImplementation()!;
  decrypt.mockImplementation((event) => {
    if (event.getId() === '$queued-edit') editStarted.resolve();
    return giveKey(event);
  });
  await saveRoomEventsToCache(SESSION, ORCHARD, [revised.event]);
  await saveLocation({ scrollTop: 10, anchors: [{ roomId: ORCHARD, rootId: '$root', offset: 0 }] });
  const writes = deferred<void>();
  let saved: Promise<boolean> | undefined;
  const writer = createEngineWriteThrough({
    sessionId: SESSION,
    persist: (_room, events) => {
      saved = writes.promise.then(() =>
        saveRoomEventsToCacheCommitted(
          SESSION,
          ORCHARD,
          events.map((event) => event.event)
        )
      );
    },
  });
  const frames: (string | undefined)[] = [];
  const view = multi('all', space, ({ checkpoint }) => {
    if (checkpoint.restored)
      frames.push(checkpoint.entries[0]?.threadRecord.presentation.rootPreviewText);
  });
  try {
    await editStarted.promise;
    const redaction = new MatrixEvent(redactedCopy(replacement).unsigned.redacted_because);
    act(() =>
      writer.handleLiveEvent(redaction, room, {
        kind: 'redaction',
        roomId: ORCHARD,
        liveEvent: true,
        toStartOfTimeline: false,
      })
    );
    expect(saved).toBeDefined();
    decryptedEdit.resolve();
    await waitFor(() => expect(view.result.current.checkpoint.restored).toBe(true));
    expect(frames).not.toContain('Mint for you');
    expect(mx.getRoom(ORCHARD)?.findEventById('$queued-edit')).toBeUndefined();
    await act(async () => {
      writes.resolve();
      expect(await saved).toBe(true);
    });
    const cached = await loadCachedRoomEvent(SESSION, ORCHARD, '$root');
    expect(cached?.unsigned?.['m.relations']?.['m.replace']).toBeUndefined();
  } finally {
    view.unmount();
    decryptedEdit.resolve();
    writes.resolve();
    await saved;
  }
});

it('drains a bundled edit that commits during the opening read only after placement', async () => {
  const visit = await encryptedParticipationVisit();
  const { multi, store, space } = visit;
  store.set(roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE)), {
    ...createDefaultThreadFilterState(),
    forMe: true,
  });
  const { revised, decrypt } = queuedEncryptedMention(visit);
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    { ...(await savedRow())!, id: '$neighbor', replyId: undefined },
  ]);
  const read = vi.spyOn(eventRepository, 'loadCachedEventsAcrossRoomScopes');
  const giveKey = decrypt.getMockImplementation()!;
  const readStarted = deferred<void>();
  const firstRead = deferred<void>();
  decrypt.mockImplementation(async (event) => {
    if (event.getId() === '$root') {
      readStarted.resolve();
      await firstRead.promise;
    }
    await giveKey(event);
  });
  const writes = deferred<void>();
  const blocked = enqueueCacheWork(SESSION, 'write', () => writes.promise);
  const saved = saveRoomEventsToCache(SESSION, ORCHARD, [revised.event]);
  const frames: number[] = [];
  const view = multi('all', space, ({ checkpoint, displayKeys }) => {
    if (checkpoint.restored) frames.push(displayKeys.length);
  });
  try {
    await readStarted.promise;
    await act(async () => {
      writes.resolve();
      await saved;
    });
    expect(decrypt.mock.calls.some(([event]) => event.getId() === '$queued-edit')).toBe(false);
    expect(view.result.current.checkpoint.restored).toBe(false);
    firstRead.resolve();
    await waitFor(() =>
      expect(view.result.current.displayKeys).toEqual([
        getCrossRoomThreadIndexKey(ORCHARD, '$root'),
      ])
    );
    expect(frames[0]).toBe(0);
    expect(read.mock.calls.map(([, , ids]) => ids)).toEqual([
      expect.arrayContaining(['$root', '$neighbor', '$detail']),
      ['$root', '$detail'],
    ]);
    expect(decrypt.mock.calls.filter(([event]) => event.getId() === '$queued-edit')).toHaveLength(
      1
    );
  } finally {
    view.unmount();
    firstRead.resolve();
    writes.resolve();
    await blocked;
    await saved;
  }
});

it('rereads an offscreen search row when its new reply pointer commits', async () => {
  const { mx, page, roomById } = setup(false, 'mint');
  const room = roomById.get(ORCHARD)!;
  enableEncryption(room);
  vi.spyOn(mx, 'getCrypto').mockReturnValue({} as NonNullable<ReturnType<typeof mx.getCrypto>>);
  const original = root();
  const first = reply('$first', 200, 'Grow lavender');
  const second = reply('$second', 300, 'Grow mint');
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    const source = [original, first, second].find((copy) => copy.getId() === event.getId());
    if (source)
      event['setClearData']({
        clearEvent: { type: source.getType(), content: source.getContent() },
      });
  });
  await saveRoomEventsToCache(SESSION, ORCHARD, [
    decrypted(original).event,
    decrypted(first).event,
  ]);
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    { id: '$root', indexed: true, activity: 200, replyId: '$first', replyTs: 200 },
  ]);
  const read = vi.spyOn(eventRepository, 'loadCachedEventsAcrossRoomScopes');
  const view = render(page(false));
  try {
    await waitFor(() => expect(screen.getByRole('status').dataset.ready).toBe('true'));
    expect(read.mock.calls.map(([, , ids]) => ids)).toEqual([['$root', '$first']]);
    const listed = listRoot(room, decrypted(original), decrypted(second));
    view.rerender(page(false, [listed]));
    await waitFor(async () => expect((await savedRow())?.replyId).toBe('$second'));
    // The retained pointer changed in a live projection, without a viewport or search reread.
    expect(read).toHaveBeenCalledOnce();
    await act(() => saveRoomEventsToCache(SESSION, ORCHARD, [decrypted(second).event]));
    await waitFor(() =>
      expect(read.mock.calls.map(([, , ids]) => ids)).toEqual([
        ['$root', '$first'],
        ['$root', '$second'],
      ])
    );
  } finally {
    view.unmount();
  }
});

it('aborts a running committed-change read and ignores later commits after unmount', async () => {
  const visit = await encryptedParticipationVisit();
  const { multi, store } = visit;
  store.set(roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE)), {
    ...createDefaultThreadFilterState(),
    forMe: true,
  });
  const editReady = deferred<void>();
  const { revised, replacement, decrypt } = queuedEncryptedMention(visit, editReady.promise);
  const read = vi.spyOn(eventRepository, 'decryptDetachedEvents');
  const view = multi('all');
  try {
    await waitFor(() => expect(view.result.current.checkpoint.restored).toBe(true));
    await act(() => saveRoomEventsToCache(SESSION, ORCHARD, [revised.event]));
    await waitFor(() =>
      expect(decrypt.mock.calls.some(([event]) => event.getId() === '$queued-edit')).toBe(true)
    );
    const i = read.mock.calls.findIndex(([, events]) =>
      events.some((event) => event.getId() === '$queued-edit')
    );
    const signal = read.mock.calls[i]![2];
    expect(signal.aborted).toBe(false);
    view.unmount();
    expect(signal.aborted).toBe(true);
    editReady.resolve();
    await read.mock.results[i]!.value;
    await saveRoomEventsToCache(SESSION, ORCHARD, [redactedCopy(decrypted(replacement))]);
    expect(read).toHaveBeenCalledTimes(i + 1);
  } finally {
    view.unmount();
    editReady.resolve();
  }
});

it('drops a waiting-only encrypted approval after its queued decision commits', async () => {
  const { mx, multi, store, alice, giveKey } = await encryptedParticipationVisit();
  store.set(roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE)), {
    ...createDefaultThreadFilterState(),
    people: [alice],
    waiting: 'include',
  });
  const approval = new MatrixEvent({
    ...root().event,
    event_id: '$approval',
    sender: '@mindroom_gardener:example.org',
    origin_server_ts: 200,
    type: MINDROOM_TOOL_APPROVAL_EVENT,
    content: {
      approval_id: 'plant-seedlings',
      tool_name: 'plant_seedlings',
      arguments: { plant: 'mint' },
      agent_name: 'gardener',
      approver_user_id: ME,
      status: 'pending',
      requested_at: new Date().toISOString(),
      expires_at: '2099-01-01T00:00:00Z',
      thread_id: '$root',
      'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
    },
  });
  const decision = new MatrixEvent({
    ...approval.event,
    event_id: '$decision',
    origin_server_ts: 400,
    content: {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$approval' },
      'm.new_content': { status: 'approved' },
    },
  });
  const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    const source = [approval, decision].find((candidate) => candidate.getId() === event.getId());
    if (source)
      event['setClearData']({
        clearEvent: { type: source.getType(), content: source.getContent() },
      });
    else giveKey(event);
  });
  await saveRoomEventsToCache(SESSION, ORCHARD, [decrypted(approval).event]);
  const row = (await savedRow())!;
  expect(row.replyId).toBe('$detail');
  expect(
    await saveAllThreadsFacts(
      captureAllThreadsWriteLease(SESSION, ORCHARD),
      new Map([[row.id, { before: row, next: { ...row, waitingIds: ['$approval'] } }]])
    )
  ).toEqual(new Map());
  const revised = decrypted(approval);
  revised.setUnsigned({ 'm.relations': { 'm.replace': decrypted(decision).event } });
  const writes = deferred<void>();
  const blocked = enqueueCacheWork(SESSION, 'write', () => writes.promise);
  const saved = saveRoomEventsToCache(SESSION, ORCHARD, [revised.event]);
  const view = multi('all');
  try {
    await waitFor(() => expect(view.result.current.checkpoint.restored).toBe(true));
    expect(view.result.current.displayKeys).toEqual([getCrossRoomThreadIndexKey(ORCHARD, '$root')]);
    expect(decrypt.mock.calls.some(([event]) => event.getId() === '$decision')).toBe(false);
    await act(async () => {
      writes.resolve();
      await saved;
    });
    await waitFor(() =>
      expect(decrypt.mock.calls.some(([event]) => event.getId() === '$decision')).toBe(true)
    );
    await waitFor(() => expect(view.result.current.displayKeys).toEqual([]));
  } finally {
    view.unmount();
    writes.resolve();
    await blocked;
    await saved;
  }
});

it('updates Space only when a save held behind a gap marker commits', async () => {
  const visit = await encryptedParticipationVisit();
  const { multi, space, store } = visit;
  store.set(roomThreadFilterAtomFamily(ME, space.roomId), {
    ...createDefaultThreadFilterState(),
    forMe: true,
  });
  const { revised } = queuedEncryptedMention(visit);
  const releaseGap = holdUnsavedRoomCacheGap(SESSION, ORCHARD);
  const saved = saveRoomEventsToCache(SESSION, ORCHARD, [revised.event]);
  const read = vi.spyOn(eventRepository, 'loadCachedEventsAcrossRoomScopes');
  const view = multi('space');
  try {
    await waitFor(() => expect(view.result.current.checkpoint.firstReadPending).toBe(false));
    expect(view.result.current.displayKeys).toEqual([]);
    expect(read).toHaveBeenCalledOnce();
    await act(async () => {
      releaseGap();
      await saved;
    });
    await waitFor(() =>
      expect(view.result.current.displayKeys).toEqual([
        getCrossRoomThreadIndexKey(ORCHARD, '$root'),
      ])
    );
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    view.unmount();
    releaseGap();
    await saved;
  }
});

it('keeps a pending read for a room that is still selected after Rooms changes', async () => {
  const visit = await encryptedParticipationVisit();
  const { multi, store } = visit;
  const filter = roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE));
  const forMe = { ...createDefaultThreadFilterState(), forMe: true };
  store.set(filter, forMe);
  const { revised } = queuedEncryptedMention(visit);
  const idle = deferred<void>();
  const started = deferred<void>();
  const waitForIdle = interactionIdle.waitForInteractionIdle;
  vi.spyOn(interactionIdle, 'waitForInteractionIdle').mockImplementation((signal, pause) => {
    if (!pause) return waitForIdle(signal);
    started.resolve();
    return idle.promise;
  });
  const scan = deferred<void>();
  const read = windowReader.readCheckpointWindow;
  vi.spyOn(windowReader, 'readCheckpointWindow').mockImplementation(async (...args) => {
    if (args[5]?.includeOffscreenSignals === false) await scan.promise;
    return read(...args);
  });
  const view = multi('all');
  try {
    await waitFor(() => expect(view.result.current.checkpoint.restored).toBe(true));
    await act(() => saveRoomEventsToCache(SESSION, ORCHARD, [revised.event]));
    await started.promise;
    act(() => store.set(filter, { ...forMe, scope: { include: [`room:${ORCHARD}`] } }));
    expect(view.result.current.displayKeys).toEqual([]);
    idle.resolve();
    await waitFor(() =>
      expect(view.result.current.displayKeys).toEqual([
        getCrossRoomThreadIndexKey(ORCHARD, '$root'),
      ])
    );
  } finally {
    view.unmount();
    idle.resolve();
    scan.resolve();
  }
});

it('keeps completed encrypted coverage on a quick second Space Back with a queued save', async () => {
  const { space, store, multi, alice, mx, giveKey } = await encryptedParticipationVisit();
  store.set(roomThreadFilterAtomFamily(ME, space.roomId), {
    ...createDefaultThreadFilterState(),
    people: [alice],
  });
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => giveKey(event));
  const gap = holdUnsavedRoomCacheGap(SESSION, ORCHARD);
  const saved = saveRoomEventsToCache(SESSION, ORCHARD, [decrypted(root()).event]);
  let view = multi('space');
  try {
    for (let i = 0; i < 2; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await waitFor(() => expect(view.result.current.checkpoint.firstReadPending).toBe(false));
      expect(view.result.current.displayKeys).toHaveLength(1);
      view.unmount();
      view = multi('space');
      expect(view.result.current.checkpoint.ready).toBe(true);
      expect(view.result.current.displayKeys).toHaveLength(1);
    }
  } finally {
    view.unmount();
    gap();
    await saved;
  }
});

it('does not reread placed encrypted rows for unrelated commits or Load more', async () => {
  const { multi, space, store, mx, alice, giveKey } = await encryptedParticipationVisit();
  store.set(roomThreadFilterAtomFamily(ME, space.roomId), {
    ...createDefaultThreadFilterState(),
    people: [alice],
  });
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => giveKey(event));
  const load = eventRepository.loadAllThreadsCheckpoint;
  vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint').mockImplementationOnce(async (...args) => ({
    ...(await load(...args)),
    next: { roomId: ORCHARD, id: '$root', activity: 300 },
  }));
  const read = vi.spyOn(eventRepository, 'loadCachedEventsAcrossRoomScopes');
  const windows = vi.spyOn(windowReader, 'readCheckpointWindow');
  const view = multi('space');
  try {
    await waitFor(() => expect(view.result.current.checkpoint.firstReadPending).toBe(false));
    expect(view.result.current.checkpoint.hasMore).toBe(true);
    expect(view.result.current.displayKeys).toHaveLength(1);
    expect(read).toHaveBeenCalledOnce();
    await act(() =>
      saveRoomEventsToCache(SESSION, ORCHARD, [
        decrypted(reply('$unrelated', 500, 'Water the pear')).event,
      ])
    );
    await act(() => view.result.current.checkpoint.loadMore());
    expect(view.result.current.checkpoint.hasMore).toBe(false);
    expect(windows).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledOnce();
  } finally {
    view.unmount();
  }
});

it('rejects interrupted or cleared Space search evidence but reuses completed coverage', async () => {
  const { room, space, store, multi, alice, mx, giveKey } = await encryptedParticipationVisit();
  const filter = roomThreadFilterAtomFamily(ME, space.roomId);
  const defaults = createDefaultThreadFilterState();
  const people = { ...defaults, people: [alice] };
  const { promise, resolve } = deferred<void>();
  const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    await promise;
    giveKey(event);
  });
  const first = multi('space');
  await waitFor(() => expect(first.result.current.checkpoint.restored).toBe(true));
  expect(first.result.current.result.scopedTotalCount).toBe(1);
  act(() => store.set(filter, people));
  await waitFor(() => expect(decrypt).toHaveBeenCalled());
  first.unmount();

  const back = multi('space');
  expect(back.result.current.checkpoint.ready).toBe(false);
  resolve();
  await waitFor(() => expect(back.result.current.displayKeys).toHaveLength(1));
  expect(room.getThread('$root')).toBeFalsy();
  expect(JSON.stringify(await savedRow())).not.toMatch(/Grow mint here|presentation|search/);
  back.unmount();

  vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint').mockReturnValue(new Promise(() => {}));
  const warm = multi('space');
  expect(warm.result.current.checkpoint.ready).toBe(true);
  expect(warm.result.current.displayKeys).toHaveLength(1);
  warm.unmount();
  store.set(filter, defaults);
  const cleared = multi('space');
  expect(cleared.result.current.checkpoint.ready).toBe(true);
  cleared.unmount();
  store.set(filter, people);
  expect(multi('space').result.current.checkpoint.ready).toBe(false);
});

it('requires a new Space search read after a missing key, then reuses readable evidence', async () => {
  const { space, store, multi, alice, mx, giveKey } = await encryptedParticipationVisit();
  store.set(roomThreadFilterAtomFamily(ME, space.roomId), {
    ...createDefaultThreadFilterState(),
    people: [alice],
  });
  const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    if (event.getId() !== '$detail') giveKey(event);
  });
  const first = multi('space');
  await waitFor(() => expect(first.result.current.checkpoint.restored).toBe(true));
  expect(decrypt.mock.calls.map(([event]) => event.getId())).toContain('$detail');
  expect(first.result.current.displayKeys).toEqual([]);
  first.unmount();
  decrypt.mockImplementation(async (event) => giveKey(event));

  const { read, release } = holdNextCheckpointRead();
  const back = multi('space');
  expect(back.result.current.checkpoint.ready).toBe(false);
  expect(back.result.current).toMatchObject({ hideEmptyState: true, emptyKey: undefined });
  release();
  await waitFor(() => expect(back.result.current.displayKeys).toHaveLength(1));
  back.unmount();
  read.mockReturnValueOnce(new Promise(() => {}));
  const warm = multi('space');
  expect(warm.result.current.checkpoint.ready).toBe(true);
  expect(warm.result.current.displayKeys).toHaveLength(1);
});

it('does not reuse encrypted search evidence after a revised page fails to hydrate', async () => {
  const { space, store, multi, alice, mx, giveKey } = await encryptedParticipationVisit();
  store.set(roomThreadFilterAtomFamily(ME, space.roomId), {
    ...createDefaultThreadFilterState(),
    people: [alice],
  });
  vi.spyOn(mx, 'decryptEventIfNeeded').mockImplementation(async (event) => giveKey(event));
  const first = multi('space');
  await waitFor(() => expect(first.result.current.displayKeys).toHaveLength(1));
  first.unmount();

  const before = (await savedRow())!;
  const next = { ...before, activity: 400, replyId: '$replacement' };
  expect(
    await saveAllThreadsFacts(
      captureAllThreadsWriteLease(SESSION, ORCHARD),
      new Map([[before.id, { before, next }]])
    )
  ).toEqual(new Map());
  const hydrate = vi
    .spyOn(eventRepository, 'loadCachedEventsAcrossRoomScopes')
    .mockRejectedValueOnce(new Error('offline'));
  const warm = multi('space');
  expect(warm.result.current.displayKeys).toHaveLength(1);
  await waitFor(() => expect(warm.result.current.displayKeys).toEqual([]));
  expect(hydrate).toHaveBeenCalledOnce();
  warm.unmount();

  vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint').mockReturnValueOnce(new Promise(() => {}));
  expect(multi('space').result.current.checkpoint.ready).toBe(false);
});

it('removes a checkpoint-only thread from Resolved when pinned before it is listed', async () => {
  const client = setup();
  const { mx, store, roomById } = client;
  const room = roomById.get(ORCHARD)!;
  vi.spyOn(room, 'fetchRoomThreads').mockImplementation(() => new Promise(() => {}));
  const state = (type: string, key: string, id: string, content: Record<string, unknown>) => {
    const event = new MatrixEvent({
      ...root().event,
      type,
      state_key: key,
      event_id: id,
      sender: ME,
      content,
    });
    room.currentState.setStateEvents([event]);
    mx.emit(RoomStateEvent.Events, event, room.currentState, null);
  };
  state(StateEvent.RoomPowerLevels, '', '$powers', { users: { [ME]: 100 } });
  state(MINDROOM_THREAD_TAGS_EVENT, JSON.stringify(['$root', RESOLVED_TAG]), '$tag', {
    set_by: ME,
    set_at: new Date().toISOString(),
  });
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    { ...fact('$root', 'Orchard bench'), indexed: true },
  ]);
  const filter = roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE));
  store.set(filter, { ...createDefaultThreadFilterState(), resolved: 'include' });
  vi.spyOn(mx, 'getStateEvent').mockResolvedValue({ pinned: [] });
  vi.spyOn(mx, 'sendStateEvent').mockResolvedValue({ event_id: '$pins' });
  const { result, unmount } = renderHook(() => useAllThreadsController(ALL_THREADS_SCOPE), {
    wrapper: controllerWrapper(client),
  });
  try {
    const key = getCrossRoomThreadIndexKey(ORCHARD, '$root');
    await waitFor(() => expect(result.current.result.orderedKeys).toEqual([key]));
    expect(room.getThread('$root')).toBeFalsy();
    await act(() => setRoomEventPinned(mx, room, '$root', true));
    expect(result.current.pinnedKeys).toEqual([key]);
    expect.soft(result.current.result.orderedKeys).toEqual([]);
    act(() => state(StateEvent.RoomPinnedEvents, '', '$pins', { pinned: ['$root'] }));
    expect(result.current.result.orderedKeys).toEqual([]);
  } finally {
    unmount();
    store.set(filter, null);
  }
});

it('starts saving a newly listed catalogue before the next timer or pagehide', async () => {
  const { page, roomById } = setup();
  const view = render(page(false));
  await screen.findByText('empty');
  const room = roomById.get(ORCHARD)!;
  const listed = listRoot(room, root(), reply('$answer', 200, 'Use compost'));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    view.rerender(page(false, [listed]));
    expect(await savedRow()).toMatchObject({ replyId: '$answer', replyCount: 1 });
  } finally {
    vi.useRealTimers();
  }
});

it.each(['unrelated event', 'proposed reply'] as const)(
  'keeps a queued discovery on cold reopen after accepting a redaction (%s)',
  async (target) => {
    const { page, roomById } = setup();
    const view = render(page(false));
    await screen.findByText('empty');
    const writes = vi.spyOn(eventRepository, 'saveAllThreadsFacts');
    const started = deferred<void>();
    const background = deferred<void>();
    const blocked = enqueueCacheWork(SESSION, 'background', () => {
      started.resolve();
      return background.promise;
    });
    await started.promise;
    const gap = holdUnsavedRoomCacheGap(SESSION, ORCHARD);
    const answer = reply('$answer', 200, 'Use compost');
    let redaction: Promise<boolean> | undefined;
    try {
      const listed = listRoot(roomById.get(ORCHARD)!, root(), answer);
      view.rerender(page(false, [listed]));
      const proposal = writes.mock.calls[0]?.[1].get('$root')?.next;
      expect(proposal?.replyId).toBe('$answer');
      const checkpoint = writes.mock.results[0]!.value;
      const removed =
        target === 'proposed reply' ? answer : reply('$unrelated', 50, 'Water the mint');
      const committed = vi.fn();
      act(() => {
        redaction = saveRoomEventsToCacheCommitted(SESSION, ORCHARD, [redactedCopy(removed)]);
      });
      void redaction?.then(committed);
      expect(eventRepository.isAllThreadsEventRemoved(SESSION, ORCHARD, removed.getId()!)).toBe(
        true
      );
      view.unmount();
      background.resolve();
      await checkpoint;
      expect(committed).not.toHaveBeenCalled();

      const cold = setup();
      const reopened = render(cold.page(false));
      await waitFor(() => expect(reopened.getByRole('status').dataset.ready).toBe('true'));
      expect(cold.entries().map(({ threadRootId }) => threadRootId)).toEqual(['$root']);
      const stored = (await readMetaRecord(SESSION, ORCHARD, `${CHECKPOINT_SCOPE}:$root`))?.fact;
      expect(stored?.replyId).toBe(target === 'proposed reply' ? undefined : '$answer');
      expect(stored?.presentation?.preview).toBe(
        target === 'proposed reply' ? undefined : 'Use compost'
      );
      reopened.unmount();
    } finally {
      view.unmount();
      background.resolve();
      gap();
      await blocked;
      await redaction;
    }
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
    expect((await facts())?.map(({ id }) => id)).toEqual(['$one', '$three', '$two']);
    act(() => rerender(page(false, [liveBench(room, '$last', 'Last')])));
    unmount();
    expect((await facts())?.map(({ id }) => id)).toEqual(['$last', '$one', '$three', '$two']);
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

it.each([false, true])(
  'does not restore a cleared room from an in-flight warm All checkpoint (republished: %s)',
  async (republished) => {
    await save(ORCHARD, 'Old orchard bench');
    await save(GARDEN, 'Old garden gate');
    await saveLocation({
      scrollTop: 20,
      anchors: [ORCHARD, GARDEN].map((roomId) => ({ roomId, rootId: '$root', offset: 0 })),
    });
    const { page, frames, entry, localBodies, roomById } = setup();
    const first = render(page(false));
    await screen.findByText('Old orchard bench,Old garden gate');
    first.unmount();
    await seedFacts(captureAllThreadsWriteLease(SESSION, GARDEN), [
      fact('$new-gate', 'New garden gate'),
    ]);
    const cached = root();
    const edit = reply('$edit', 300, '* Cached edit', {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
      'm.new_content': { msgtype: 'm.text', body: 'Cached edit' },
    });
    cached.setUnsigned({ 'm.relations': { 'm.replace': edit.event } });
    await saveRoomEventsToCache(SESSION, ORCHARD, [cached.event]);
    await saveRoomEventsToCache(SESSION, GARDEN, [
      { ...root().event, room_id: GARDEN, content: { msgtype: 'm.text', body: 'Old garden gate' } },
    ]);

    const started = deferred<void>();
    const release = deferred<void>();
    const read = eventRepository.loadCachedEventsAcrossRoomScopes;
    vi.spyOn(eventRepository, 'loadCachedEventsAcrossRoomScopes').mockImplementation(
      async (...args) => {
        if (args[1] === (republished ? GARDEN : ORCHARD)) {
          started.resolve();
          await release.promise;
        }
        return read(...args);
      }
    );
    const decrypt = vi.spyOn(eventRepository, 'decryptDetachedEvents');
    const warm = render(page(false));
    try {
      await started.promise;
      if (republished) {
        await waitFor(() =>
          expect(
            decrypt.mock.calls.some(([, events]) =>
              events.some((event) => event.getContent().body === 'Cached edit')
            )
          ).toBe(true)
        );
      }
      expect(screen.getByRole('status').textContent).toBe('Old orchard bench,Old garden gate');
      await act(() => clearRoomCachedContent(SESSION, ORCHARD));
      expect(screen.getByRole('status').textContent).toBe('Old garden gate');
      if (republished) {
        const room = roomById.get(ORCHARD)!;
        const original = root();
        room.getUnfilteredTimelineSet().addLiveEvent(original, { addToState: false });
        warm.rerender(page(false, [liveEntry(room, original)]));
        expect(entry(ORCHARD)?.rootPreviewText).toBe('Plant the lavender');
      }
      frames.length = 0;
      await act(async () => release.resolve());
      await waitFor(() =>
        expect(screen.getByRole('status').textContent).toContain('New garden gate')
      );
      expect(localBodies.at(-1)).toContain('Old garden gate');
      expect(frames.join('\n')).not.toContain('Old orchard bench');
      expect(entry(ORCHARD)?.rootPreviewText).toBe(republished ? 'Plant the lavender' : undefined);
    } finally {
      release.resolve();
      warm.unmount();
    }
  }
);

it.each([false, true])('drops forgotten room checkpoints (immediate stop: %s)', async (stop) => {
  const { mx } = setup();
  const engine = createSyncEngine({ mx });
  const lease = captureAllThreadsWriteLease(engine.sessionId, ORCHARD);
  const facts = [fact('$older', 'Old orchard bench')];
  const load = async () => (await loadAllThreadsCheckpoint(engine.sessionId, [ORCHARD])).facts;
  engine.start();
  try {
    await seedFacts(lease, facts);
    expect((await load()).get(ORCHARD)).toEqual(facts);
    mx.store.removeRoom(ORCHARD);
    mx.emit(ClientEvent.DeleteRoom, ORCHARD);
    if (stop) engine.stop(); // Revoking pending writes must not cancel the queued removal.
    expect.soft((await load()).has(ORCHARD)).toBe(false);
    expect(await seedFacts(lease, facts)).toBe(false);
  } finally {
    engine.stop();
  }
});

it.each(['replaces', 'restarts'])(
  'restores checkpoint-only cards when the same client %s its engine',
  async (mode) => {
    const { mx, page, roomById, frames } = setup();
    const engine = createSyncEngine({ mx });
    const replacement = createSyncEngine({ mx });
    const useEngine = vi.spyOn(engineContext, 'useOptionalSyncEngine').mockReturnValue(engine);
    const room = roomById.get(ORCHARD)!;
    const lease = captureAllThreadsWriteLease(engine.sessionId, ORCHARD);
    await seedFacts(lease, [fact('$older', 'Old orchard bench')]);
    engine.start();
    try {
      let view = render(page(false));
      await screen.findByText('Old orchard bench');
      frames.length = 0;
      const live = liveBench(room);
      if (mode === 'restarts') {
        view.unmount();
        engine.stop();
        engine.start();
        view = render(page(false, [live]));
      } else {
        act(() => {
          replacement.start();
          useEngine.mockReturnValue(replacement);
          view.rerender(page(false, [live]));
        });
      }
      await screen.findByText('Orchard bench,Old orchard bench');
      expect(frames).not.toContain('Orchard bench');
      view.unmount();
      const { facts } = await loadAllThreadsCheckpoint(engine.sessionId, [ORCHARD]);
      const ids = facts.get(ORCHARD)?.map(({ id }) => id);
      expect(ids?.sort()).toEqual(['$bench', '$older']);
    } finally {
      engine.stop();
      replacement.stop();
    }
  }
);

it('does not capture or persist a departing viewport after stopping the mounted engine', async () => {
  const { mx, page, roomById, reportViewport } = setup();
  const engine = createSyncEngine({ mx });
  vi.spyOn(engineContext, 'useOptionalSyncEngine').mockReturnValue(engine);
  const persist = vi.spyOn(engine.persist, 'forRoom');
  const live = liveBench(roomById.get(ORCHARD)!);
  const { sessionId } = engine;
  await seedFacts(captureAllThreadsWriteLease(sessionId, ORCHARD), [
    fact('$older', 'Old orchard bench'),
  ]);
  engine.start();
  try {
    const view = render(page(false));
    await screen.findByText('Old orchard bench');
    act(() => stopSyncEngineForClient(mx));
    view.rerender(page(false, [live]));
    act(() => reportViewport({ scrollTop: 20, anchors: [{ key: live.key, offset: 0 }] }, true));
    view.unmount();
    const { facts, location } = await loadAllThreadsCheckpoint(sessionId, [ORCHARD]);
    expect.soft(facts.get(ORCHARD)?.map(({ id }) => id)).toEqual(['$older']);
    expect.soft(location).toBeUndefined();
    expect(persist).not.toHaveBeenCalled();
  } finally {
    engine.stop();
  }
});

it.each(['clear room', 'leave and rejoin', 'clear session'] as const)(
  'resumes capture with the same SDK room after %s',
  async (mode) => {
    await save(ORCHARD, 'Old orchard bench');
    const { page, roomById, reportViewport } = setup();
    const room = roomById.get(ORCHARD)!;
    const { rerender, unmount } = render(page(false));
    await screen.findByText('Old orchard bench');
    await act(async () => {
      if (mode === 'clear room') await clearRoomCachedContent(SESSION, ORCHARD);
      else if (mode === 'clear session') await deleteCacheStoreDb(SESSION);
      else {
        room.updateMyMembership(KnownMembership.Leave);
        await discardAllThreadsRoom(SESSION, ORCHARD);
        room.updateMyMembership(KnownMembership.Join);
      }
    });
    expect(screen.getByRole('status').textContent).toBe('empty');
    const live = liveBench(room, '$new', 'New orchard bench');
    rerender(page(false, [live]));
    act(() => reportViewport({ scrollTop: 20, anchors: [{ key: live.key, offset: 0 }] }));
    unmount();
    expect(await savedIds(ORCHARD)).toEqual(['$new']);
    expect((await loadAllThreadsCheckpoint(SESSION, [])).location?.scrollTop).toBe(20);
  }
);

it.each(['saved-sync root', 'offscreen waiting root'])(
  'hydrates an overlapping viewport read with a %s',
  async (source) => {
    const { page, roomById, reportViewport } = setup();
    const room = roomById.get(ORCHARD)!;
    const event = new MatrixEvent({ ...root().event, room_id: ORCHARD });
    const detail = new MatrixEvent({
      ...reply('$reply', 300, 'Use the clay pot').event,
      room_id: ORCHARD,
    });
    await saveRoomEventsToCache(SESSION, ORCHARD, [event.event, detail.event]);
    if (source === 'saved-sync root')
      room.getUnfilteredTimelineSet().addLiveEvent(event, { addToState: false });
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
      {
        ...fact('$root', 'Plant the lavender'),
        indexed: true,
        replyCount: 1,
        replyId: '$reply',
        waitingIds: source === 'offscreen waiting root' ? ['$reply'] : undefined,
      },
    ]);
    render(page(false));
    await screen.findByText('Plant the lavender');
    expect(screen.getByRole('status').dataset.preview).toBeUndefined();
    const readEvents = eventRepository.loadCachedEventsAcrossRoomScopes;
    let release!: () => void;
    const delay = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = vi
      .spyOn(eventRepository, 'loadCachedEventsAcrossRoomScopes')
      .mockImplementation(async (...args) => {
        await delay;
        return readEvents(...args);
      });
    const key = getCrossRoomThreadIndexKey(ORCHARD, '$root');
    act(() => {
      reportViewport({ scrollTop: 20, anchors: [{ key, offset: 0 }] });
      reportViewport({ scrollTop: 21, anchors: [{ key, offset: -1 }] });
    });
    expect(read).toHaveBeenCalledOnce();
    release();
    await waitFor(() =>
      expect(screen.getByRole('status').dataset.preview).toBe('Use the clay pot')
    );
  }
);

it('updates and clears current tags on a mounted checkpoint-only card', async () => {
  await save(ORCHARD, 'Orchard bench');
  const { mx, page, roomById } = setup();
  const room = roomById.get(ORCHARD)!;
  render(page(false));
  await screen.findByText('Orchard bench');
  expect(room.findEventById('$root')).toBeFalsy();
  const tag = (content: Record<string, unknown>, ts: number) =>
    act(() => {
      const event = new MatrixEvent({
        room_id: ORCHARD,
        event_id: `$tag${ts}`,
        sender: ME,
        origin_server_ts: ts,
        type: 'com.mindroom.thread.tags',
        state_key: JSON.stringify(['$root', 'planting']),
        content,
      });
      room.currentState.setStateEvents([event]);
      mx.emit(RoomStateEvent.Events, event, room.currentState, null);
    });
  tag({ set_by: ME, set_at: new Date().toISOString() }, 10);
  await waitFor(() => expect(screen.getByRole('status').dataset.tags).toBe('planting'));
  tag({}, 20);
  await waitFor(() => expect(screen.getByRole('status').dataset.tags).toBe(''));
});

it('keeps hydrated rows on an equal refresh but still honors removals during the read', async () => {
  const room = setup().roomById.get(ORCHARD)!;
  const lease = captureAllThreadsWriteLease(SESSION, ORCHARD);
  const initial = fact('$root', 'Before');
  await seedFacts(lease, [initial]);
  const snapshot = createAllThreadsRoomSnapshot(room, lease, new Set(), [initial]);
  const local = { root: root() };
  const replies = { timeline: room.getLiveTimeline(), count: 0 };
  snapshot.commit(initial.id, { fact: initial, local, replies });
  const page = [(await savedRow())!];
  snapshot.include(page, 'refresh');
  expect.soft(snapshot.read().get(initial.id)?.fact).toBe(initial);
  expect.soft(snapshot.read().get(initial.id)?.local).toBe(local);
  expect.soft(snapshot.read().get(initial.id)?.replies).toBe(replies);
  await deleteRoomEventsFromCache(SESSION, ORCHARD, [initial.id]);
  expect(snapshot.read().has(initial.id)).toBe(false);
  snapshot.include(page, 'refresh');
  expect(snapshot.read().has(initial.id)).toBe(false);
});

it('keeps the held waiting event for equal, older, or invalid approval edits', () => {
  const room = setup().roomById.get(ORCHARD)!;
  const lease = captureAllThreadsWriteLease(SESSION, ORCHARD);
  const initial = { ...fact('$root', 'Plant the mint'), waitingIds: ['$approval'] };
  const snapshot = createAllThreadsRoomSnapshot(room, lease, new Set(), [initial]);
  const copy = (ts: number, sender = '@mindroom_gardener:example.org') => {
    const event = new MatrixEvent({
      ...reply('$approval', 200, '').event,
      sender,
      type: MINDROOM_TOOL_APPROVAL_EVENT,
    });
    event.makeReplaced(
      new MatrixEvent({
        ...event.event,
        event_id: `$decision${ts}`,
        origin_server_ts: ts,
        content: {
          'm.relates_to': { rel_type: 'm.replace', event_id: '$approval' },
          'm.new_content': { status: 'approved' },
        },
      })
    );
    return event;
  };
  expect(snapshot.hydrate('$root', { waiting: [copy(400)] })).toBe(true);
  const held = snapshot.read().get('$root')?.local;
  room.redactedBundledEdits.add('$decision600');
  for (const event of [copy(400), copy(300), copy(500, '@someone:example.org'), copy(600)]) {
    expect(snapshot.hydrate('$root', { waiting: [event] })).toBe(false);
    expect(snapshot.read().get('$root')?.local).toBe(held);
  }
});

it.each(['during', 'after'])('flushes a newer offscreen edit %s a failed save', async (when) => {
  const { mx, roomById } = setup();
  const lease = captureAllThreadsWriteLease(SESSION, ORCHARD);
  const initial = { ...fact('$root', 'Before'), senderId: root().getSender() };
  await seedFacts(lease, [initial]);
  const snapshot = createAllThreadsRoomSnapshot(roomById.get(ORCHARD)!, lease, new Set(), [
    initial,
  ]);
  const stop = keepSyncedEdits(mx);
  const update = (body: string, ts: number) => {
    const edit = reply(`$edit${ts}`, ts, `* ${body}`, {
      'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
      'm.new_content': { msgtype: 'm.text', body },
    });
    mx.emit(ClientEvent.Event, edit);
    snapshot.retainEdit('$root');
  };
  try {
    update('Intermediate', 200);
    vi.spyOn(eventRepository, 'saveAllThreadsFacts').mockResolvedValueOnce(false);
    const pending = snapshot.save(() => true);
    update('Newest', 300);
    expect(snapshot.read().get('$root')?.fact.presentation?.root).toBe('Newest');
    if (when === 'after') await pending;
    await snapshot.save(() => true);
    expect((await savedRow())?.presentation?.root).toBe('Newest');
  } finally {
    stop();
  }
});

it('adopts the stored winner of a competing root update without rewriting neighbors', async () => {
  const room = setup().roomById.get(ORCHARD)!;
  const anchor = fact('$root', 'before');
  const neighbor = fact('$neighbor', 'unseen');
  const lease = captureAllThreadsWriteLease(SESSION, ORCHARD);
  await seedFacts(lease, [anchor, neighbor]);
  const snapshot = () => createAllThreadsRoomSnapshot(room, lease, new Set(), [anchor, neighbor]);
  const first = snapshot(),
    second = snapshot();
  const writes = vi.spyOn(eventRepository, 'saveAllThreadsFacts');
  const updated = (id: string, ts: number) => ({
    ...fact('$root', id),
    rootEdit: { eventId: id, ts },
  });
  const winner = updated('$newer', 200);
  first.commit(anchor.id, { fact: winner });
  second.commit(anchor.id, { fact: updated('$older', 100) });
  await first.save(() => true);
  await second.save(() => true);
  expect(writes).toHaveBeenCalledTimes(2);
  for (const [, changes] of writes.mock.calls) expect([...changes.keys()]).toEqual([anchor.id]);
  expect(second.read().get(anchor.id)?.fact).toEqual(winner);
  expect(second.read().get(neighbor.id)?.fact).toBe(neighbor);
});

it.each([
  ['all', 'live'],
  ['space', 'live'],
  ['all', 'listed'],
  ['space', 'listed'],
])('stops retrying a stale SDK root once durable removal wins (%s, %s)', async (scope, source) => {
  await saveRoomEventsToCache(SESSION, ORCHARD, [
    {
      room_id: ORCHARD,
      event_id: '$redaction',
      origin_server_ts: 25,
      type: 'm.room.redaction',
      sender: ME,
      redacts: '$root',
      content: {},
    },
  ]);
  resetCacheStoreForTesting();
  const { mx, roomById, scrollMemory } = setup();
  const room = roomById.get(ORCHARD)!;
  const live = [liveBench(room)];
  if (source === 'live') live.push(liveBench(room, '$root', 'Stale root'));
  else {
    listRoot(room, root(), reply('$answer', 200, 'Stale reply'));
    vi.spyOn(room, 'fetchRoomThreads').mockResolvedValue(undefined);
    await loadRoomThreads(room);
  }
  const writes = vi.spyOn(eventRepository, 'saveAllThreadsFacts');
  const view = renderHook(() =>
    useAllThreadsCheckpoint({
      mx,
      roomById,
      live,
      paused: false,
      global: scope === 'all',
      scrollMemory,
      scopeKey: scope,
      roomsVersion: { metadata: 0 },
    })
  );
  await waitFor(async () => expect(await savedIds(ORCHARD)).toEqual(['$bench']));
  expect(writes.mock.calls[0]?.[1].has('$root')).toBe(true);
  act(() => view.result.current.refresh?.());
  expect.soft(view.result.current.entries.map((entry) => entry.threadRootId)).toEqual(['$bench']);
  view.unmount(); // Flush any queued retry without waiting for the checkpoint timer.
  expect(writes).toHaveBeenCalledOnce();
});

// Mount the actual list consumers, without any card or viewport. A fresh client has
// no saved SDK sync. Leave both the room listing and /messages outstanding.
const coldVisit = (children = [ORCHARD], roomIds?: string[], continuousDiscovery = false) => {
  const client = setup(false, '', false, false, roomIds, continuousDiscovery);
  const { store, roomById, mx } = client;
  vi.mocked(mx.http.authedRequest).mockReturnValue(new Promise(() => {}));
  const room = roomById.get(ORCHARD)!;
  const space = new Room('!plants:example.org', mx, ME);
  space.updateMyMembership(KnownMembership.Join);
  mx.store.storeRoom(space);
  store.set(roomToParentsAtom, {
    type: 'PUT',
    parent: space.roomId,
    children,
    chatRoom: false,
  });
  for (const r of roomById.values())
    vi.spyOn(r, 'fetchRoomThreads').mockReturnValue(new Promise(() => {}));
  const wrapper = controllerWrapper(client);
  const multi = (
    scope: 'space' | 'all',
    target = space,
    onCommit?: (view: ReturnType<typeof useAllThreadsController>) => void
  ) =>
    renderHook(
      (outside: boolean) => {
        const view = useAllThreadsController(
          scope === 'all' ? ALL_THREADS_SCOPE : { kind: 'space', space: target },
          outside ? target.roomId : undefined
        );
        useLayoutEffect(() => {
          if (!outside) onCommit?.(view);
        });
        return view;
      },
      { wrapper, initialProps: false }
    );
  const compact = (events: MatrixEvent[] = [], ignoredUsersSet = new Set<string>()) => {
    const options = {
      mx,
      room,
      threadId: undefined,
      eventId: undefined,
      focusedRoomOverviewRequested: false,
      compactViewRequested: true,
      effectiveViewMode: 'compact',
      linkedTimelines: [],
      renderableEventEntries: events.map((event, absoluteIndex) => ({ event, absoluteIndex })),
      ignoredUsersSet,
      hideMembershipEvents: false,
      hideNickAvatarEvents: false,
      showHiddenEvents: false,
      currentUserId: ME,
      requestedThreadFilterState: createDefaultThreadFilterState(),
      threadSortFreezeState: null,
      sessionId: SESSION,
    } satisfies Partial<UseThreadIndexOptions>;
    return renderHook(
      () => {
        const { summaryMap, storeThreadSummary } = useRoomThreadSummaryState({
          roomId: ORCHARD,
          sessionId: SESSION,
        });
        return useThreadIndex({
          ...options,
          ...useThreadOverviewRefreshCounter(room, undefined),
          threadResolutionMap: useRoomThreadResolutionMap(room),
          summaryMap,
          onStoreThreadSummary: storeThreadSummary,
        });
      },
      { wrapper }
    );
  };
  return { room, space, multi, compact, store, wrapper };
};

it.each(['all', 'space'] as const)(
  'keeps a card in %s read after its cached reply leaves the viewport',
  async (scope) => {
    await saveRoomEventsToCache(SESSION, ORCHARD, [root().event]);
    await saveThreadEventsToCache(SESSION, ORCHARD, '$root', [
      reply('$reply', 200, 'Use compost').event,
    ]);
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
      {
        ...fact('$root', 'Orchard bench'),
        indexed: true,
        replyCount: 1,
        unreadReply: { eventId: '$reply', ts: 200 },
        replyTs: 200,
        replyId: '$reply',
      },
    ]);
    const { room, multi } = coldVisit();
    onTestFinished(keepUnthreadedReceiptEvents(room.client));
    // Read on another device: this one has the receipt, but not the reply it names.
    const receipt = new MatrixEvent({
      type: 'm.receipt',
      content: { $reply: { 'm.read': { [ME]: { thread_id: '$root', ts: 300 } } } },
    });
    room.client.emit(RoomEvent.Receipt, receipt, room);
    const view = multi(scope);
    const checkpoint = () => view.result.current.checkpoint;
    const show = (id: string) =>
      act(() =>
        checkpoint().onViewport?.({
          scrollTop: 0,
          anchors: [{ key: getCrossRoomThreadIndexKey(ORCHARD, id), offset: 0 }],
        })
      );
    await waitFor(() => expect(checkpoint().restored).toBe(true));
    expect(checkpoint().entries[0]?.isUnread).toBe(true);
    show('$root');
    await waitFor(() => expect(checkpoint().entries[0]?.isUnread).toBe(false));
    // Reading can fold the card into Quiet. The next thread list page must not bring it back.
    show('$other');
    act(() => checkpoint().refresh?.());
    expect(checkpoint().roots?.size).toBe(0);
    expect(checkpoint().entries[0]?.isUnread).toBe(false);
    await waitFor(async () => {
      const row = await savedRow();
      expect(row?.indexed).toBe(true);
      expect(row?.unreadReply).toBeUndefined();
    });
  }
);

it('keeps an unread reply until the receipt that hides it can be placed', async () => {
  await saveRoomEventsToCache(SESSION, ORCHARD, [root().event]);
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    {
      ...fact('$root', 'Orchard bench'),
      indexed: true,
      unreadReply: { eventId: '$reply', ts: 200 },
    },
  ]);
  const { room, multi } = coldVisit();
  onTestFinished(keepUnthreadedReceiptEvents(room.client));
  // Sent after the reply, but it can name an earlier message that has not loaded.
  const receipt = new MatrixEvent({
    type: 'm.receipt',
    content: { $earlier: { 'm.read': { [ME]: { ts: 300 } } } },
  });
  room.client.emit(RoomEvent.Receipt, receipt, room);
  const { result } = multi('all');
  await waitFor(() => expect(result.current.checkpoint.restored).toBe(true));
  expect(result.current.checkpoint.entries[0]?.isUnread).toBe(false);
  const earlier = new MatrixEvent({
    ...root().event,
    event_id: '$earlier',
    origin_server_ts: 150,
  });
  await act(() => room.addLiveEvents([earlier], { addToState: false }));
  act(() => result.current.checkpoint.refresh?.());
  expect(
    result.current.checkpoint.entries.find((entry) => entry.threadRootId === '$root')?.isUnread
  ).toBe(true);
});

it('keeps an unread reply when marking its room read never reaches the server', async () => {
  await saveRoomEventsToCache(SESSION, ORCHARD, [root().event]);
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    {
      ...fact('$root', 'Orchard bench'),
      indexed: true,
      unreadReply: { eventId: '$reply', ts: 200 },
    },
  ]);
  const { room, multi } = coldVisit();
  onTestFinished(keepUnthreadedReceiptEvents(room.client));
  const latest = new MatrixEvent({ ...root().event, event_id: '$latest', origin_server_ts: 300 });
  await room.addLiveEvents([latest], { addToState: false });
  const isUnread = ({ result }: ReturnType<typeof multi>) =>
    result.current.checkpoint.entries.find((entry) => entry.threadRootId === '$root')?.isUnread;
  const view = multi('all');
  await waitFor(() => expect(view.result.current.checkpoint.restored).toBe(true));
  expect(isUnread(view)).toBe(true);
  const echo = new MatrixEvent({
    type: 'm.receipt',
    content: { $latest: { 'm.read.private': { [ME]: { ts: 400 } } } },
  });
  room.client.emit(RoomEvent.Receipt, echo, room, true);
  room.addReceipt(echo, true);
  act(() => view.result.current.checkpoint.refresh?.());
  expect(isUnread(view)).toBe(false);
  view.unmount();
  const reopened = coldVisit().multi('all');
  await waitFor(() => expect(reopened.result.current.checkpoint.restored).toBe(true));
  expect(isUnread(reopened)).toBe(true);
});

it.each([true, false])(
  'keeps a listed unread reply when its read receipt fails (all: %s)',
  async (global) => {
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
      {
        ...fact('$root', 'Orchard bench'),
        indexed: true,
        replyCount: 2,
        unreadReply: { eventId: '$answer', ts: 200 },
        replyTs: 200,
        replyId: '$answer',
      },
    ]);
    const { mx, roomById, scrollMemory } = setup();
    const room = roomById.get(ORCHARD)!;
    const answer = reply('$answer', 200, 'Use compost');
    listRoot(room, root(), answer);
    vi.spyOn(room, 'fetchRoomThreads').mockResolvedValue(undefined);
    await loadRoomThreads(room);
    const { result } = renderHook(() =>
      useAllThreadsCheckpoint({
        mx,
        roomById,
        live: [],
        paused: false,
        global,
        scrollMemory,
        scopeKey: String(global),
        roomsVersion: { metadata: 0 },
      })
    );
    await waitFor(() => expect(result.current.restored).toBe(true));
    expect(result.current.entries[0]?.isUnread).toBe(true);
    room.addLocalEchoReceipt(ME, answer, ReceiptType.ReadPrivate);
    act(() => result.current.refresh?.());
    expect(result.current.entries[0]?.isUnread).toBe(false);
    setThreadReceiptFailed(mx, room, '$answer', true);
    act(() => result.current.refresh?.());
    expect(result.current.entries[0]?.isUnread).toBe(true);
  }
);

it.each([true, false])(
  'keeps the listed reply count after saving that a reply was read (all: %s)',
  async (global) => {
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
      {
        ...fact('$root', 'Orchard bench'),
        indexed: true,
        replyCount: 1,
        confirmedCount: { eventId: '$first', ts: 150 },
        unreadReply: { eventId: '$first', ts: 150 },
        replyTs: 150,
        replyId: '$first',
      },
    ]);
    const { mx, roomById, scrollMemory } = setup();
    const room = roomById.get(ORCHARD)!;
    const answer = reply('$answer', 200, 'Use compost');
    listRoot(room, root(), answer, 5);
    vi.spyOn(room, 'fetchRoomThreads').mockResolvedValue(undefined);
    await loadRoomThreads(room);
    // Another device read all five replies before this one listed the thread.
    onTestFinished(keepUnthreadedReceiptEvents(room.client));
    const receipt = new MatrixEvent({
      type: 'm.receipt',
      content: { $answer: { 'm.read': { [ME]: { thread_id: '$root', ts: 300 } } } },
    });
    room.client.emit(RoomEvent.Receipt, receipt, room);
    const { result } = renderHook(() =>
      useAllThreadsCheckpoint({
        mx,
        roomById,
        live: [],
        paused: false,
        global,
        scrollMemory,
        scopeKey: String(global),
        roomsVersion: { metadata: 0 },
      })
    );
    const card = () => {
      const entry = result.current.entries[0];
      return { count: entry?.threadRecord.presentation.messageCount, isUnread: entry?.isUnread };
    };
    await waitFor(() => expect(result.current.restored).toBe(true));
    act(() => result.current.refresh?.());
    expect(card()).toEqual({ count: 5, isUnread: false });
    await waitFor(async () => {
      const row = await savedRow();
      expect(row?.indexed).toBe(true);
      expect(row?.unreadReply).toBeUndefined();
    });
    act(() => result.current.onListed?.(room));
    expect(card()).toEqual({ count: 5, isUnread: false });
  }
);

it('keeps the mounted All checkpoint when Space links change without changing its rooms', async () => {
  const { room, multi, store, space } = coldVisit();
  await save(ORCHARD, 'Orchard bench');
  const restore = vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint');
  const view = multi('all');
  await waitFor(() => expect(view.result.current.checkpoint.entries).toHaveLength(1));
  const { entries, roots } = view.result.current.checkpoint;
  restore.mockClear();

  act(() => {
    store.set(roomToParentsAtom, {
      type: 'PUT',
      parent: space.roomId,
      children: [ORCHARD, '!unjoined:example.org'],
      chatRoom: false,
    });
  });
  expect.soft(restore).not.toHaveBeenCalled();
  expect.soft(view.result.current.checkpoint.entries).toBe(entries);
  expect(view.result.current.checkpoint.roots).toBe(roots);

  const replacement = new Room(ORCHARD, room.client, ME);
  replacement.updateMyMembership(KnownMembership.Join);
  room.client.store.storeRoom(replacement);
  act(() => {
    store.set(roomToParentsAtom, {
      type: 'PUT',
      parent: space.roomId,
      children: [ORCHARD],
      chatRoom: false,
    });
  });
  expect(restore).toHaveBeenCalledOnce();
  expect(view.result.current.roomsById.get(ORCHARD)?.room).toBe(replacement);
  await waitFor(() => expect(view.result.current.checkpoint.entries).toHaveLength(1));
});

it('ignores cache removals outside the mounted All checkpoint but honors removals inside it', async () => {
  const { multi, space } = coldVisit();
  await save(ORCHARD, 'Orchard bench');
  await save(GARDEN, 'Garden gate');
  const view = multi('all');
  await waitFor(() => expect(view.result.current.checkpoint.entries).toHaveLength(2));
  const { checkpoint, result } = view.result.current;

  await act(async () => deleteRoomEventsFromCache(SESSION, space.roomId, ['$root']));
  expect.soft(view.result.current.checkpoint.entries).toBe(checkpoint.entries);
  expect.soft(view.result.current.checkpoint.roots).toBe(checkpoint.roots);
  expect.soft(view.result.current.result).toBe(result);

  await act(async () => deleteRoomEventsFromCache(SESSION, ORCHARD, ['$root']));
  expect(view.result.current.result.orderedKeys).toEqual([
    getCrossRoomThreadIndexKey(GARDEN, '$root'),
  ]);
  expect(view.result.current.checkpoint.entries[0]).toBe(
    checkpoint.entries.find(({ roomId }) => roomId === GARDEN)
  );
});

it('promotes a Compact standalone once, without overwriting an edit or a confirmed thread', async () => {
  const event = root();
  const edit = reply('$edit', 250, '* Grow sage', {
    'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
    'm.new_content': { msgtype: 'm.text', body: 'Grow sage' },
  });
  event.makeReplaced(edit);
  const standalone = coldVisit().compact([event]);
  await waitFor(async () =>
    expect(await savedRow()).toMatchObject({ indexed: false, rootEdit: { eventId: '$edit' } })
  );
  standalone.unmount();
  const list = (answer: MatrixEvent) => {
    const visit = coldVisit();
    listRoot(visit.room, root(), answer);
    const compact = visit.compact();
    compact.unmount();
  };
  list(reply('$first', 300, 'Use compost'));
  await waitFor(async () =>
    expect(await savedRow()).toMatchObject({
      indexed: true,
      replyId: '$first',
      presentation: { root: 'Grow sage', preview: 'Use compost' },
    })
  );
  list(reply('$later', 400, 'Bring a spade'));
  for (const scope of ['space', 'all'] as const) {
    const view = coldVisit().multi(scope);
    // eslint-disable-next-line no-await-in-loop
    await waitFor(() => expect(view.result.current.displayKeys).toHaveLength(1));
    const entry = view.result.current.result.entryByKey.get(
      getCrossRoomThreadIndexKey(ORCHARD, '$root')
    )!;
    expect(entry.threadRecord.presentation).toMatchObject({
      rootPreviewText: 'Grow sage',
      latestReplyPreviewText: 'Use compost',
    });
    view.unmount();
  }
});

it('keeps a newer bundled download in Compact without revising the shared listing', async () => {
  const warm = setup();
  const event = root();
  const live = listRoot(warm.roomById.get(ORCHARD)!, event, reply('$old', 200, 'Use compost'));
  const view = render(warm.page(false, [live]));
  await waitFor(async () => expect((await savedRow())?.replyCount).toBe(1));
  view.unmount();
  await saveRoomEventsToCache(SESSION, ORCHARD, [event.event]);
  await saveThreadEventsToCache(SESSION, ORCHARD, '$root', [reply('$new', 300, 'Grow mint').event]);
  const read = vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint');
  const compact = coldVisit().compact();
  const record = () => compact.result.current.compactThreadRecordMap.get('$root');
  await waitFor(() => expect(record()?.eventBounds?.newestTs).toBe(300));
  expect(record()?.presentation).toMatchObject({
    latestReplyPreviewText: 'Grow mint',
    messageCount: 2,
  });
  compact.unmount();
  expect(read).not.toHaveBeenCalled();
  expect(await savedRow()).toMatchObject({ replyId: '$old', replyCount: 1, activity: 200 });
});

it.each(['unread', 'read', 'newer local reply'])(
  'shares only the listed encrypted unread reply from Compact (%s)',
  async (state) => {
    const source = coldVisit();
    const { room } = source;
    enableEncryption(room);
    const event = decrypted(root());
    const answer = decrypted(reply('$answer', 200, 'Use compost'));
    const events = [event, answer];
    if (state === 'newer local reply') events.push(decrypted(reply('$newer', 300, 'Grow mint')));
    await room.addLiveEvents(events, { addToState: false });
    const read = (id: string, threadId: string) =>
      room.addReceipt(
        new MatrixEvent({
          type: 'm.receipt',
          content: { [id]: { 'm.read': { [ME]: { thread_id: threadId, ts: 400 } } } },
        })
      );
    read('$root', 'main');
    if (state !== 'unread') read('$answer', '$root');
    event.setUnsigned({ 'm.relations': { 'm.thread': { count: 1, latest_event: answer.event } } });
    room.processListedThreadRoots([event], true, [event.event]);
    const compact = source.compact();
    await waitFor(async () => expect(await savedRow()).toBeDefined());
    expect(compact.result.current.compactThreadRecordMap.get('$root')?.status.isUnread).toBe(
      state !== 'read'
    );
    compact.unmount();
    const row = await savedRow();
    expect(row).toMatchObject({ unread: false, replyId: '$answer' });
    expect(row?.presentation).toBeUndefined();
    expect(row?.unreadReply).toEqual(
      state === 'unread' ? { eventId: '$answer', ts: 200 } : undefined
    );
    const cold = coldVisit();
    enableEncryption(cold.room);
    const view = cold.multi('all');
    await waitFor(() => expect(view.result.current.displayKeys).toHaveLength(1));
    expect(cold.room.getThreads()).toEqual([]);
    expect(view.result.current.checkpoint.entries[0]?.isUnread).toBe(state === 'unread');
    view.unmount();
  }
);

it('shares a Compact listing and standalone, not the cached tail or its writer', async () => {
  const cached = reply('$cached', 300, 'Which tray?');
  cached.event.sender = ME;
  await saveRoomEventsToCache(SESSION, ORCHARD, [root().event]);
  await saveThreadEventsToCache(SESSION, ORCHARD, '$root', [cached.event]);
  const source = coldVisit();
  const { room } = source;
  const alone = new MatrixEvent({
    ...root().event,
    event_id: '$standalone',
    origin_server_ts: 150,
  });
  const { hasServerSideSupport, hasServerSideListSupport } = Thread;
  Thread.hasServerSideSupport = Thread.hasServerSideListSupport = FeatureSupport.Stable;
  const stop = keepThreadReplyCounts(room.client);
  try {
    const page = root();
    const listed = reply('$listed', 200, 'Use compost');
    page.setUnsigned({ 'm.relations': { 'm.thread': { count: 1, latest_event: listed.event } } });
    vi.mocked(room.fetchRoomThreads).mockRestore();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.mocked(room.client.http.authedRequest).mockImplementation(async (_method, path, query) => {
      if (!path.endsWith('/threads')) return new Promise(() => {});
      await gate;
      return { chunk: query?.include === 'participated' ? [] : [structuredClone(page.event)] };
    });
    const compact = source.compact([alone]);
    const record = () => compact.result.current.compactThreadRecordMap.get('$root');
    await waitFor(() => expect(record()?.eventBounds?.newestTs).toBe(300));
    expect(room.getThread('$root')?.serverThreadSummary).toBeUndefined();
    await act(async () => {
      release();
      await loadRoomThreads(room);
    });
    await waitFor(() => expect(roomThreadListIsListed(room)).toBe(true));
    expect(record()?.presentation.messageCount).toBe(1);
    compact.unmount();
    await waitFor(async () => expect(await savedIds(ORCHARD)).toEqual(['$root', '$standalone']));
    const row = (await savedRow())!;
    expect(row).toMatchObject({
      replyCount: 1,
      replyId: '$listed',
      activity: 200,
      presentation: { preview: 'Use compost' },
    });
    expect(row.presentation?.people).not.toContain(ME);
    expect(row.presentation?.participants).not.toContain(ME);
    expect(row.ownReplyId).toBeUndefined();
    for (const scope of ['space', 'all'] as const) {
      const target = coldVisit();
      const view = target.multi(scope);
      // eslint-disable-next-line no-await-in-loop
      await waitFor(() => expect(view.result.current.displayKeys).toHaveLength(2));
      const card = view.result.current.result.entryByKey.get(
        getCrossRoomThreadIndexKey(ORCHARD, '$root')
      )!;
      expect(card.threadRecord.presentation.latestReplyPreviewText).toBe('Use compost');
      expect(viewerMatches(target.room, card)).toEqual([false, false, false]);
      expect(target.room.getThreads()).toEqual([]);
      view.unmount();
    }
  } finally {
    stop();
    Object.assign(Thread, { hasServerSideSupport, hasServerSideListSupport });
  }
});

it.each(['unopened', 'opened', 'opened with zero count'])(
  'publishes a cached standalone discovery as a root only (%s)',
  async (state) => {
    await saveRoomEventsToCache(SESSION, ORCHARD, [root().event]);
    const source = coldVisit();
    if (state !== 'unopened') {
      const cached = new MatrixEvent(await loadCachedRoomEvent(SESSION, ORCHARD, '$root'));
      source.room.addKnownEvent(cached);
      const thread = createInitializedThreadForRoot(source.room, cached);
      if (state === 'opened with zero count') {
        const event = root();
        event.setUnsigned({ 'm.relations': { 'm.thread': { count: 0 } } });
        thread.setServerThreadSummary(event.event);
      }
    }
    const compact = source.compact();
    await waitFor(() =>
      expect(compact.result.current.compactThreadRecordMap.has('$root')).toBe(true)
    );
    expect(!!source.room.getThread('$root')).toBe(state !== 'unopened');
    expect(compact.result.current.overviewThreadRootIds).toContain('$root');
    compact.unmount();
    expect(await savedRow()).toMatchObject({
      id: '$root',
      indexed: false,
      replyCount: 0,
      presentation: { root: 'Plant the lavender' },
    });
    for (const scope of ['all', 'space'] as const) {
      const target = coldVisit().multi(scope);
      // eslint-disable-next-line no-await-in-loop
      await waitFor(() =>
        expect(target.result.current.displayKeys).toEqual([
          getCrossRoomThreadIndexKey(ORCHARD, '$root'),
        ])
      );
      target.unmount();
    }
  }
);

it('keeps the adjusted count on first listing after a live redaction', async () => {
  const source = coldVisit();
  const { room } = source;
  const event = root();
  const latest = reply('$latest', 300, 'Use a wooden pot');
  const redaction = new MatrixEvent({
    ...latest.event,
    type: 'm.room.redaction',
    event_id: '$withdraw',
    origin_server_ts: 400,
    redacts: '$latest',
    content: {},
  });
  await room.addLiveEvents([event, reply('$older', 200, 'Use clay'), latest], {
    addToState: false,
  });
  event.setUnsigned({
    'm.relations': { 'm.thread': { count: 2, latest_event: structuredClone(latest.event) } },
  });
  room.processListedThreadRoots([event], true, [event.event]);
  const stop = keepThreadReplyCounts(room.client);
  try {
    await room.addLiveEvents([redaction], { addToState: false });
    await saveRoomEventsToCache(SESSION, ORCHARD, [redaction.event]);
    expect(room.getThread('$root')?.serverThreadSummary).toMatchObject({
      count: 1,
      latest_event: { event_id: '$latest' },
    });
    const compact = source.compact();
    await waitFor(async () => expect(await savedRow()).toBeDefined());
    compact.unmount();
    expect(await savedRow()).toMatchObject({ replyCount: 1, confirmedCount: { ts: 300 } });
    const cold = coldVisit().multi('all');
    await waitFor(() =>
      expect(cold.result.current.checkpoint.entries[0]?.threadRecord.status.replyCount).toBe(1)
    );
  } finally {
    stop();
  }
});

it('does not turn a complete Space omission into a shared deletion', async () => {
  const visit = coldVisit();
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    { ...fact('$root', 'Seedlings'), indexed: true },
  ]);
  const previous = Thread.hasServerSideListSupport;
  Thread.hasServerSideListSupport = FeatureSupport.Stable;
  try {
    const list = new EventTimelineSet(visit.room);
    list.getLiveTimeline().setPaginationToken(null, Direction.Backward);
    const sets: EventTimelineSet[] = visit.room.threadsTimelineSets;
    sets.push(list);
    vi.mocked(visit.room.fetchRoomThreads).mockResolvedValue(undefined);
    const space = visit.multi('space');
    await waitFor(() =>
      expect(roomThreadListIsListed(visit.room) && space.result.current.checkpoint.restored).toBe(
        true
      )
    );
    space.unmount();
    expect((await savedRow())?.id).toBe('$root');
  } finally {
    Thread.hasServerSideListSupport = previous;
  }
});

it('keeps Space hydration local and drops its signals when the live stub arrives', async () => {
  const event = root();
  const edit = reply('$edit', 300, '* Rosemary', {
    'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
    'm.new_content': { msgtype: 'm.text', body: 'Rosemary' },
  });
  event.setUnsigned({ 'm.relations': { 'm.replace': edit.event } });
  await saveRoomEventsToCache(SESSION, ORCHARD, [event.event]);
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    { ...fact('$root', 'Lavender'), senderId: event.getSender() },
  ]);
  const visit = coldVisit();
  const space = visit.multi('space');
  const key = getCrossRoomThreadIndexKey(ORCHARD, '$root');
  const checkpoint = () => space.result.current.checkpoint;
  await waitFor(() => expect(space.result.current.displayKeys).toContain(key));
  act(() => checkpoint().onViewport?.({ scrollTop: 0, anchors: [{ key, offset: 0 }] }));
  await waitFor(() => expect(checkpoint().entries[0]?.rootPreviewText).toBe('Rosemary'));
  const hydrated = checkpoint().entries[0];
  act(() => checkpoint().refresh?.());
  expect(checkpoint().entries[0]).toBe(hydrated);
  visit.room.createThread('$root', undefined, [], false);
  const stub = liveEntry(visit.room);
  act(() =>
    visit.store.set(crossRoomThreadIndexAtom, {
      ...visit.store.get(crossRoomThreadIndexAtom),
      entries: new Map([[key, stub]]),
    })
  );
  expect.soft(checkpoint().entries[0] === stub).toBe(true);
  expect.soft(checkpoint().roots?.has(key)).toBe(false);
  space.unmount();
  expect((await savedRow())?.presentation?.root).toBe('Lavender');
});

it.each(['bare', 'bundled'])('keeps a %s cache replay in Space out of cold All', async (kind) => {
  const bare = kind === 'bare';
  const cached = reply('$cached', 300, 'Bring the tray', { 'm.mentions': { user_ids: [ME] } });
  const event = root();
  if (bare) {
    const first = coldVisit();
    listRoot(first.room, root(), reply('$listed', 200, 'Use compost'));
    const compact = first.compact();
    await waitFor(async () => expect((await savedRow())?.replyId).toBe('$listed'));
    compact.unmount();
  } else
    event.setUnsigned({ 'm.relations': { 'm.thread': { count: 2, latest_event: cached.event } } });
  await saveRoomEventsToCache(SESSION, ORCHARD, [event.event]);
  await saveThreadEventsToCache(SESSION, ORCHARD, '$root', [
    bare ? cached.event : reply('$listed', 200, 'Use compost').event,
  ]);
  const visit = coldVisit();
  const index = renderHook(useCrossRoomThreadIndex, { wrapper: visit.wrapper });
  const compact = visit.compact();
  const key = getCrossRoomThreadIndexKey(ORCHARD, '$root');
  await waitFor(() =>
    expect(visit.store.get(crossRoomThreadIndexAtom).entries.has(key)).toBe(true)
  );
  compact.unmount();
  if (!bare) expect(await savedRow()).toBeUndefined();
  const space = visit.multi('space');
  await waitFor(() => expect(space.result.current.displayKeys).toContain(key));
  expect(visit.room.getThread('$root')?.serverThreadSummary).toBeUndefined();
  expect(
    space.result.current.checkpoint.entries[0] ===
      visit.store.get(crossRoomThreadIndexAtom).entries.get(key)
  ).toBe(true);
  space.unmount();
  index.unmount();
  const row = await savedRow();
  if (!bare) expect(row).toBeUndefined();
  else {
    expect(row).toMatchObject({
      replyCount: 1,
      replyId: '$listed',
      confirmedCount: { eventId: '$listed' },
    });
    const cold = coldVisit();
    const all = cold.multi('all');
    await waitFor(() => expect(all.result.current.displayKeys).toContain(key));
    expect(viewerMatches(cold.room, all.result.current.result.entryByKey.get(key)!)[0]).toBe(false);
  }
});

it.each(['space', 'all'] as const)(
  'reopens %s discoveries in the other multi-room list',
  async (scope) => {
    const source = coldVisit();
    const entry = listRoot(source.room, root(), reply('$answer', 300, 'Use compost'));
    source.store.set(crossRoomThreadIndexAtom, {
      ...source.store.get(crossRoomThreadIndexAtom),
      entries: new Map([[entry.key, entry]]),
    });
    const view = source.multi(scope);
    await waitFor(async () =>
      expect((await savedRow())?.presentation?.preview).toBe('Use compost')
    );
    view.unmount();
    const sibling = coldVisit().multi(scope === 'space' ? 'all' : 'space');
    await waitFor(() => expect(sibling.result.current.displayKeys).toEqual([entry.key]));
  }
);

const trackCheckpointProjections = () => {
  const read = checkpointModel.createCheckpointRoomReader;
  const projected: string[] = [];
  vi.spyOn(checkpointModel, 'createCheckpointRoomReader').mockImplementation((...args) => {
    const reader = read(...args);
    return (...[fact, live, ...rest]) => {
      projected.push(fact?.id ?? live!.threadRootId);
      return reader(fact, live, ...rest);
    };
  });
  return projected;
};

const sectionAgentMember = (room: Room) => {
  const agent = '@mindroom_gardener:example.org';
  const member = new MatrixEvent({
    type: StateEvent.RoomMember,
    room_id: room.roomId,
    sender: agent,
    state_key: agent,
    content: { membership: KnownMembership.Join },
  });
  room.currentState.setStateEvents([member]);
  return member;
};

it.each([false, true])(
  'moves a cached zero-reply Space card into Working on the first live sync (early mount: %s)',
  async (early) => {
    const { room, multi, store, wrapper } = coldVisit();
    const mx = room.client;
    const sync = vi.spyOn(mx, 'getSyncStateData').mockReturnValue(null);
    observeActiveRunsSync(mx);
    const agent = sectionAgentMember(room).getStateKey()!;
    const { key, threadRootId } = liveBench(room);
    const ts = Date.now();
    const run = new MatrixEvent({
      type: MINDROOM_ACTIVE_RUNS_EVENT,
      event_id: '$cached-zero-reply-run',
      room_id: room.roomId,
      sender: agent,
      state_key: agent,
      origin_server_ts: ts,
      content: {
        version: 1,
        updated_at: ts,
        ttl_ms: 30_000,
        threads: [{ thread_id: threadRootId }],
      },
    });
    const replay = () => {
      const cached = { fromCache: true };
      sync.mockReturnValue(cached);
      room.currentState.setStateEvents([run]);
      mx.emit(RoomStateEvent.Events, run, room.currentState, null);
      mx.emit(ClientEvent.Sync, SyncState.Prepared, null, cached);
    };
    store.set(getCompactRoomSectionsAtom(ME), { type: 'SET_LAYOUT', layout: 'group' });
    if (!early) replay();

    const space = multi('space');
    const status = () => space.result.current.result.entryByKey.get(key)?.threadRecord.status;
    const section = () =>
      space.result.current.result.sections.find(({ rootIds }) => rootIds.includes(key))?.id;
    await waitFor(() => expect(space.result.current.checkpoint.restored).toBe(true));
    expect(room.getThread(threadRootId)).toBeNull();
    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(0);
    vi.useFakeTimers();
    try {
      if (early) {
        act(() => {
          replay();
          // Let cache-state invalidation finish before the event-free live delta.
          vi.advanceTimersByTime(150);
        });
      }
      const composer = renderHook(() => useThreadStreamingState(room, threadRootId), { wrapper });
      expect(composer.result.current).toBe(false);
      expect(status()).toMatchObject({ replyCount: 0, isStreaming: false });
      expect(section()).not.toBe('working');

      // The first live delta need not repeat the state event or deliver any room events.
      act(() => {
        const live = { fromCache: false };
        sync.mockReturnValue(live);
        mx.emit(ClientEvent.Sync, SyncState.Prepared, SyncState.Prepared, live);
        vi.advanceTimersByTime(150);
      });
      expect(composer.result.current).toBe(true);
      expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(0);
      expect(status()).toMatchObject({ replyCount: 0, isStreaming: true });
      expect(section()).toBe('working');
    } finally {
      vi.useRealTimers();
    }
  }
);

it.each(['thread update', 'sync reset'])(
  'moves a read All Threads card into Quiet when only its SDK highlight count clears (%s)',
  async (source) => {
    const { room, multi, store } = coldVisit();
    const member = sectionAgentMember(room);
    store.set(getCompactRoomSectionsAtom(ME), { type: 'SET_LAYOUT', layout: 'group' });
    const row = fact('$root', 'Old orchard notes');
    row.activity = Date.now() - QUIET_AFTER_MS - 60_000;
    row.presentation.mentionsViewer = false;
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [row]);
    room.setThreadUnreadNotificationCount(row.id, NotificationCountType.Highlight, 1);

    const view = multi('all');
    await waitFor(() => expect(view.result.current.checkpoint.restored).toBe(true));
    const current = () => view.result.current;
    const key = getCrossRoomThreadIndexKey(ORCHARD, row.id);
    const sectionOf = () =>
      current().result.sections.find(({ rootIds }) => rootIds.includes(key))?.id;
    const { entries, roots } = current().checkpoint;
    expect(current().result.effectiveFilterState.waiting).toBeUndefined();
    expect(entries[0]?.isUnread).toBe(false);
    expect(sectionOf()).toBe('needsYou');

    const highlighted = current().result;
    act(() => {
      room.setThreadUnreadNotificationCount(row.id, NotificationCountType.Total, 1);
      room.setThreadUnreadNotificationCount(row.id, NotificationCountType.Highlight, 2);
      room.setThreadUnreadNotificationCount('$not-listed', NotificationCountType.Highlight, 1);
      room.resetThreadUnreadNotificationCountFromSync([row.id]);
    });
    expect(current().result).toBe(highlighted);
    act(() => {
      if (source === 'thread update')
        room.setThreadUnreadNotificationCount(row.id, NotificationCountType.Highlight, 0);
      else room.resetThreadUnreadNotificationCountFromSync();
    });
    expect.soft(sectionOf()).toBe('quiet');
    const { metaVersion, result } = current();
    act(() => {
      room.client.emit(
        RoomStateEvent.Members,
        member,
        room.currentState,
        room.getMember(member.getStateKey()!)!
      );
    });
    await waitFor(() => expect(current().metaVersion).toBeGreaterThan(metaVersion));
    expect(sectionOf()).toBe('quiet');
    expect(current().result).toBe(result);
    expect(current().checkpoint.entries).toBe(entries);
    expect(current().checkpoint.roots).toBe(roots);
  }
);

it('keeps Sections highlights current as roots, rooms and visibility change', async () => {
  const { room, space, store, wrapper: Wrapper } = coldVisit();
  const sections = getCompactRoomSectionsAtom(ME);
  store.set(sections, { type: 'SET_LAYOUT', layout: 'group' });
  sectionAgentMember(room);
  const key = getCrossRoomThreadIndexKey(ORCHARD, '$root');
  const card = () => new MatrixEvent({ ...root().event, sender: ME });
  liveBench(room.client.getRoom(GARDEN)!, '$existing');
  room.client.reEmitter.reEmit(room, [RoomEvent.Receipt]);
  let paused = false;
  const view = renderHook(() => useAllThreadsController(ALL_THREADS_SCOPE), {
    wrapper: ({ children }) => (
      <Wrapper>
        <PaneCollapsedContext.Provider value={paused}>{children}</PaneCollapsedContext.Provider>
      </Wrapper>
    ),
  });
  const current = () => view.result.current;
  const bucket = () => current().result.sections.find(({ rootIds }) => rootIds.includes(key))?.id;
  const highlight = (target: Room, count: number) =>
    target.setThreadUnreadNotificationCount('$root', NotificationCountType.Highlight, count);
  await waitFor(() => expect(current().checkpoint.restored).toBe(true));
  const originalListener = room.listeners(RoomEvent.UnreadNotifications);
  expect(originalListener).toHaveLength(1);
  expect(current().roomLatestActivityTs.has(ORCHARD)).toBe(false);
  const beforeReceipt = current().result;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    act(() =>
      room.addReceipt(
        new MatrixEvent({
          type: 'm.receipt',
          room_id: ORCHARD,
          content: { '$not-listed': { 'm.read': { [ME]: { ts: Date.now() } } } },
        })
      )
    );
    await act(() => vi.advanceTimersByTimeAsync(300));
  } finally {
    vi.useRealTimers();
  }
  expect.soft(current().result).toBe(beforeReceipt);
  act(() => highlight(room, 1)); // The root's first visible projection must see the existing count.
  await act(async () => {
    const event = card();
    await room.addLiveEvents([event], { addToState: false });
    room.client.emit(RoomEvent.Timeline, event, room, false, false, {
      liveEvent: true,
      timeline: room.getLiveTimeline(),
    });
  });
  await waitFor(() => expect(bucket()).toBe('needsYou'));
  expect(room.listeners(RoomEvent.UnreadNotifications)).toEqual(originalListener);
  act(() => highlight(room, 0));
  expect(bucket()).toBe('quiet');

  paused = true;
  view.rerender();
  expect(room.listenerCount(RoomEvent.UnreadNotifications)).toBe(0);
  act(() => highlight(room, 1));
  paused = false;
  view.rerender();
  expect(bucket()).toBe('needsYou');

  const replacement = new Room(ORCHARD, room.client, ME);
  replacement.updateMyMembership(KnownMembership.Join);
  sectionAgentMember(replacement);
  await replacement.addLiveEvents([card()], { addToState: false });
  await act(async () => {
    room.client.store.storeRoom(replacement);
    store.set(roomToParentsAtom, {
      type: 'PUT',
      parent: space.roomId,
      children: [ORCHARD, GARDEN],
      chatRoom: false,
    });
  });
  await waitFor(() => expect(bucket()).toBe('quiet'));
  expect(room.listenerCount(RoomEvent.UnreadNotifications)).toBe(0);
  expect(replacement.listenerCount(RoomEvent.UnreadNotifications)).toBe(1);
  act(() => highlight(replacement, 1));
  expect(bucket()).toBe('needsYou');
  act(() => store.set(sections, { type: 'SET_LAYOUT', layout: 'list' }));
  expect(replacement.listenerCount(RoomEvent.UnreadNotifications)).toBe(0);
  const list = current().result;
  act(() => replacement.resetThreadUnreadNotificationCountFromSync());
  expect(current().result).toBe(list);
  act(() => store.set(sections, { type: 'SET_LAYOUT', layout: 'group' }));
  expect(bucket()).toBe('quiet');
});

it('updates All Threads sections when an old question is answered with Waiting unfiltered', async () => {
  const { room, multi, store } = coldVisit();
  const { root, question } = await saveQuestion(Date.now() - QUIET_AFTER_MS - 60_000);
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: StateEvent.RoomMember,
      room_id: ORCHARD,
      sender: question.sender,
      state_key: question.sender,
      content: { membership: KnownMembership.Join },
    }),
  ]);
  store.set(getCompactRoomSectionsAtom(ME), { type: 'SET_LAYOUT', layout: 'group' });
  const view = multi('all');
  const key = getCrossRoomThreadIndexKey(ORCHARD, '$root');
  const sectionOf = () =>
    view.result.current.result.sections.find(({ rootIds }) => rootIds.includes(key))?.id;
  await waitFor(() => expect(sectionOf()).toBe('needsYou'));

  const filter = roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE));
  act(() => store.set(filter, { ...createDefaultThreadFilterState(), waiting: 'exclude' }));
  expect(view.result.current.displayKeys).not.toContain(key);
  const filtered = view.result.current.result;
  act(() => room.setThreadUnreadNotificationCount('$root', NotificationCountType.Highlight, 1));
  expect.soft(view.result.current.result).toBe(filtered);
  act(() => {
    room.resetThreadUnreadNotificationCountFromSync();
    store.set(filter, createDefaultThreadFilterState());
  });
  expect(sectionOf()).toBe('needsYou');

  const answer = new MatrixEvent({
    ...root.event,
    event_id: '$answer',
    type: 'm.reaction',
    content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$question', key: '🪵' } },
  });
  act(() => {
    room.getUnfilteredTimelineSet().relations.aggregateChildEvent(answer);
    room.client.emit(ClientEvent.Event, answer);
  });
  await waitFor(() => expect(sectionOf()).toBe('quiet'));
});

it('bounds live All Threads work with 6000 rows across 200 rooms', async () => {
  const ids = [ORCHARD, GARDEN, ...Array.from({ length: 198 }, (_, i) => `!room${i}:example.org`)];
  const { room, multi, store, wrapper } = coldVisit([ORCHARD], ids, true);
  const mx = room.client;
  const { root: ownRoot, question, now } = await saveQuestion();
  const original = new MatrixEvent(question);
  await room.addLiveEvents([ownRoot, original], { addToState: false });
  const member = new MatrixEvent({
    ...ownRoot.event,
    event_id: '$member',
    type: StateEvent.RoomMember,
    state_key: ME,
    content: { membership: KnownMembership.Join },
  });
  room.currentState.setStateEvents([member]);
  const live = liveEntry(room);
  const stop = [keepUnthreadedReceiptEvents(mx), keepSyncedEdits(mx)];
  onTestFinished(() => stop.forEach((dispose) => dispose()));
  const filter = roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE));
  const waitingFilter = { ...createDefaultThreadFilterState(), waiting: 'include' as const };
  const sections = getCompactRoomSectionsAtom(ME);
  store.set(sections, { type: 'SET_LAYOUT', layout: 'group' });
  sectionAgentMember(room);
  await Promise.all(
    ids.map((id) => {
      const sdk = mx.getRoom(id)!;
      vi.mocked(sdk.fetchRoomThreads).mockResolvedValue(undefined);
      for (let i = 0; i < 5; i++) liveBench(sdk, `$live${i}`, `Standalone ${i}`);
      return seedFacts(
        captureAllThreadsWriteLease(SESSION, id),
        Array.from({ length: id === ORCHARD ? 24 : 25 }, (_, i) =>
          fact(`$cached${i}`, `Cached ${i}`)
        )
      );
    })
  );
  await saveRoomEventsToCache(SESSION, GARDEN, [
    { ...root().event, room_id: GARDEN, event_id: '$cached0', sender: ME },
  ]);
  const detachedKey = getCrossRoomThreadIndexKey(GARDEN, '$cached0');
  await saveLocation({
    scrollTop: 0,
    anchors: [{ roomId: GARDEN, rootId: '$cached0', offset: 0 }],
  });

  // Sync forwards the Room's receipt to the MatrixClient; the index listens on the Room.
  mx.reEmitter.reEmit(room, [RoomEvent.Receipt]);
  renderHook(useCrossRoomThreadIndex, { wrapper });
  const projected = trackCheckpointProjections();
  const filters = vi.spyOn(allThreadsModel, 'filterAndSortMultiRoomThreads');
  const create = checkpointProjections.createCheckpointProjections;
  let validating = false;
  const reads = new Map<string, [number, number]>();
  let fullRefresh = false;
  vi.spyOn(checkpointProjections, 'createCheckpointProjections').mockImplementation(() => {
    const projections = create();

    return {
      ...projections,
      forRoom(...args) {
        const reader = (fullRefresh ? create() : projections).forRoom(...args);
        return {
          ...reader,
          read(...inputs) {
            validating = true;
            try {
              return reader.read(...inputs);
            } finally {
              validating = false;
            }
          },
        };
      },
    };
  });
  const sectionWork = ids.map((id) => {
    const sdk = mx.getRoom(id)!;
    const count =
      <T,>(read: (eventId: string) => T, i: 0 | 1) =>
      (eventId: string) => {
        if (validating) {
          const total: [number, number] = reads.get(id) ?? [0, 0];
          total[i]++;
          reads.set(id, total);
        }
        return read(eventId);
      };
    const getThread = count(sdk.getThread.bind(sdk), 0);
    const findEvent = count(sdk.findEventById.bind(sdk), 1);
    vi.spyOn(sdk, 'getThread').mockImplementation(getThread);
    vi.spyOn(sdk, 'findEventById').mockImplementation(findEvent);
    return {
      read: vi.spyOn(sdk, 'getThreadUnreadNotificationCount'),
      add: vi.spyOn(sdk, 'on'),
      remove: vi.spyOn(sdk, 'removeListener'),
    };
  });
  type View = ReturnType<typeof useAllThreadsController>;
  const frames: View['checkpoint'][] = [];
  const writes = vi.spyOn(eventRepository, 'saveAllThreadsFacts');
  const settleWrites = async () => {
    await Promise.all(writes.mock.results.map(({ value }) => value));
    writes.mockClear();
  };
  const view = multi('all', undefined, ({ checkpoint }) => frames.push(checkpoint));
  const current = () => view.result.current;
  const card = () => current().result.entryByKey.get(live.key)!;
  await waitFor(
    () => {
      expect(current().isSettled).toBe(true);
      expect(current().checkpoint.entries).toHaveLength(6000);
      expect(current().checkpoint.roots?.get(detachedKey)?.root?.event?.getId()).toBe('$cached0');
      expect(store.get(crossRoomThreadIndexAtom).entries.get(live.key)?.isUnread).toBe(true);
    },
    { timeout: 10000 }
  );
  await act(async () => {
    window.dispatchEvent(new Event('pagehide'));
    await settleWrites();
  });
  const untouched = () => current().checkpoint.entries.find(({ key }) => key === detachedKey);
  const originalSibling = untouched();
  expect(card().isUnread).toBe(true);
  expect(current().displayKeys).toHaveLength(6000);
  expect(current().sectionsEnabled).toBe(true);
  const profile = async (name: string, change: () => void) => {
    const before = current().checkpoint;
    projected.length = frames.length = 0;
    filters.mockClear();
    reads.clear();
    sectionWork.forEach(({ read, add, remove }) => {
      read.mockClear();
      add.mockClear();
      remove.mockClear();
    });
    const start = performance.now();
    act(change);
    for (const ms of [150, 150, 250]) {
      // Separate each existing coalescing and persistence timer to observe every publication.
      // eslint-disable-next-line no-await-in-loop
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
        await settleWrites();
      });
    }
    const changes = (field: 'entries' | 'roots') =>
      frames.filter((frame, i) => frame[field] !== (frames[i - 1] ?? before)[field]).length;
    const total = (i: number) => [...reads.values()].reduce((n, pair) => n + pair[i]!, 0);
    const counts = {
      rooms: reads.size,
      getThread: total(0),
      findEventById: total(1),
      projected: projected.length,
      entries: changes('entries'),
      roots: changes('roots'),
      filterSort: filters.mock.calls.length,
      highlightReads: sectionWork.reduce(
        (n, { read }) =>
          n + read.mock.calls.filter(([, type]) => type === NotificationCountType.Highlight).length,
        0
      ),
      subscribed: sectionWork.reduce(
        (n, { add }) =>
          n + add.mock.calls.filter(([type]) => type === RoomEvent.UnreadNotifications).length,
        0
      ),
      unsubscribed: sectionWork.reduce(
        (n, { remove }) =>
          n + remove.mock.calls.filter(([type]) => type === RoomEvent.UnreadNotifications).length,
        0
      ),
    };
    console.info(
      'All Threads profile',
      name,
      counts,
      `${Math.round(performance.now() - start)} ms`
    );
    expect(untouched() === originalSibling, name).toBe(true);
    return counts;
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  try {
    const receipt = await profile('receipt', () => {
      const event = new MatrixEvent({
        type: 'm.receipt',
        room_id: ORCHARD,
        content: { $question: { 'm.read': { [ME]: { thread_id: '$root', ts: now } } } },
      });
      room.addReceipt(event);
    });
    expect(card().isUnread).toBe(false);
    expect(store.get(crossRoomThreadIndexAtom).entries.get(live.key)?.isUnread).toBe(false);
    const edit = await profile('edit and repeated member state', () => {
      const text = 'Pick a cedar tray';
      const replacement = new MatrixEvent({
        ...reply('$edit', now, `* ${text}`, {
          'm.relates_to': { rel_type: 'm.replace', event_id: '$question' },
          'm.new_content': { ...question.content, body: text },
        }).event,
        sender: question.sender,
      });
      original.makeReplaced(replacement);
      mx.emit(ClientEvent.Event, replacement);
      mx.emit(RoomStateEvent.Members, member, room.currentState, room.getMember(ME)!);
    });
    expect(card().threadRecord.presentation.latestReplyPreviewText).toBe('Pick a cedar tray');
    expect(current().displayKeys).toHaveLength(6000);
    act(() => {
      store.set(sections, { type: 'SET_LAYOUT', layout: 'list' });
      store.set(filter, waitingFilter);
    });
    expect(current().displayKeys).toEqual([live.key]);
    const waiting = await profile('waiting answer', () => {
      const answer = new MatrixEvent({
        ...ownRoot.event,
        event_id: '$reaction',
        type: 'm.reaction',
        content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$question', key: '🪵' } },
      });
      room.getUnfilteredTimelineSet().relations.aggregateChildEvent(answer);
      mx.emit(ClientEvent.Event, answer);
    });
    expect(current().displayKeys).toEqual([]);
    const rescan = await profile('equivalent standalone scan', () => {
      const topic = new MatrixEvent({
        ...ownRoot.event,
        event_id: '$topic',
        type: 'm.room.topic',
        state_key: '',
        content: { topic: 'Plants' },
      });
      mx.emit(RoomEvent.Timeline, topic, room, false, false, {
        liveEvent: true,
        timeline: room.getLiveTimeline(),
      });
    });
    const skipped = await profile('skipped index publication', () => {
      store.set(crossRoomThreadIndexAtom, (snapshot) => {
        const entry = snapshot.entries.get(live.key)!;
        const intermediate = applyCrossRoomThreadIndexBatch(snapshot, {
          upserts: [{ ...entry, summaryText: 'Intermediate' }],
        });
        // Only the last batch reaches React, so its coverage cannot justify scoped reads.
        return applyCrossRoomThreadIndexBatch(intermediate, { upserts: [entry] });
      });
    });
    act(() => store.set(filter, { ...createDefaultThreadFilterState(), freeText: 'cedar' }));
    expect(current().displayKeys).toEqual([live.key]);
    act(() => store.set(filter, createDefaultThreadFilterState()));
    expect(current().displayKeys[0]).toBe(live.key);
    const before = current();
    fullRefresh = true;
    act(() => before.checkpoint.refresh?.());
    const visibleRows = (view: View) =>
      view.checkpoint.entries.map((entry) => [
        entry.key,
        entry.summaryText,
        entry.isUnread,
        entry.lastActivityTs,
        entry.threadRecord.presentation.latestReplyPreviewText,
      ]);
    expect(visibleRows(current())).toEqual(visibleRows(before));
    expect(current().displayKeys).toEqual(before.displayKeys);
    expect.soft(receipt).toMatchObject({ rooms: 1, entries: 1, roots: 1, filterSort: 1 });
    expect.soft(receipt.getThread + receipt.findEventById).toBeLessThan(600);
    expect.soft(edit.filterSort).toBe(1);
    for (const change of [receipt, edit]) {
      expect.soft(change).toMatchObject({ subscribed: 0, unsubscribed: 0 });
      expect.soft(change.highlightReads).toBeLessThan(6100);
    }
    expect.soft(waiting.filterSort).toBe(1);
    expect.soft(rescan).toMatchObject({ projected: 0, entries: 0, roots: 0, filterSort: 0 });
    expect.soft(skipped.rooms).toBe(ids.length);
    fullRefresh = false;
    // The active update exercise starts before the initial listings. Establish a complete,
    // settled reference for the unchanged return after those sources have all advanced.
    view.unmount();
    const settled = multi('all');
    const reference = settled.result.current.displayKeys;
    expect(reference).toHaveLength(6000);
    settled.unmount();
    const scannedRooms: string[] = [];
    let scanning = false;
    for (const id of ids) {
      const events = mx.getRoom(id)!.getLiveTimeline().getEvents();
      const iterate = events.forEach.bind(events);
      vi.spyOn(events, 'forEach').mockImplementation((...args) => {
        scannedRooms.push(id);
        scanning = true;
        try {
          iterate(...args);
        } finally {
          scanning = false;
        }
      });
    }
    const durable = vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint');
    const build = crossRoomIndex.buildCrossRoomThreadIndexEntry;
    let rediscoveryBuilds = 0;
    vi.spyOn(crossRoomIndex, 'buildCrossRoomThreadIndexEntry').mockImplementation((args) => {
      if (scanning) rediscoveryBuilds++;
      return build(args);
    });
    const inputPhase = vi.spyOn(discovery, 'mergeMultiRoomThreadEntries');
    const commits: View[] = [];
    let back = multi('all', undefined, (frame) => commits.push(frame));
    expect(scannedRooms).toEqual([]);
    expect(rediscoveryBuilds).toBe(0);
    expect(durable.mock.calls.length).toBeGreaterThan(0);
    expect(inputPhase).toHaveBeenCalledOnce();
    expect(inputPhase.mock.calls.every(([, roots]) => roots.size === ids.length)).toBe(true);
    expect(commits[0]?.showLoading).toBe(false);
    expect(commits[0]?.displayKeys).toEqual(reference);
    back.unmount();

    const changedRoom = mx.getRoom(ids.at(-1))!;
    const added = liveBench(changedRoom, '$not-stored', 'Discovered while away', Date.now());
    scannedRooms.length = 0;
    commits.length = 0;
    inputPhase.mockClear();
    back = multi('all', undefined, (frame) => commits.push(frame));
    expect(scannedRooms).toEqual([changedRoom.roomId]);
    expect(inputPhase.mock.calls.every(([, roots]) => roots.size === ids.length)).toBe(true);
    expect(commits.find((frame) => !frame.countPending)?.displayKeys).toEqual([
      added.key,
      ...reference,
    ]);
    expect(back.result.current.displayKeys).toHaveLength(6001);
    back.unmount();
  } finally {
    vi.useRealTimers();
  }
}, 20000);

it('expires active runs and detached waiting signals without another SDK notification', async () => {
  const { room, multi, store } = coldVisit();
  const { question } = await saveQuestion(Date.now() - QUESTION_WAITS_MS + 60_000);
  const view = multi('all');
  const streaming = () =>
    view.result.current.checkpoint.entries[0]?.threadRecord.status.isStreaming;
  await waitFor(() => expect(streaming()).toBe(false));
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    act(() =>
      store.set(roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE)), {
        ...createDefaultThreadFilterState(),
        waiting: 'include',
      })
    );
    expect(view.result.current.displayKeys).toHaveLength(1);
    const now = Date.now();
    const agent = '@mindroom_gardener:example.org';
    const active = new MatrixEvent({
      ...root().event,
      sender: agent,
      state_key: agent,
      type: MINDROOM_ACTIVE_RUNS_EVENT,
      origin_server_ts: now,
      event_id: '$active',
      content: { version: 1, updated_at: now, ttl_ms: 30_000, threads: [{ thread_id: '$root' }] },
    });
    act(() => {
      room.currentState.setStateEvents([active]);
      room.client.emit(RoomStateEvent.Events, active, room.currentState, null);
    });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(streaming()).toBe(true);
    act(() => {
      vi.advanceTimersByTime(30_001 - 150);
    });
    expect(streaming()).toBe(false);
    expect(view.result.current.displayKeys).toHaveLength(1);
    act(() => {
      vi.advanceTimersByTime(question.origin_server_ts + QUESTION_WAITS_MS - Date.now());
    });
    expect(view.result.current.displayKeys).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it('reuses earlier All rows across partial listing pages', async () => {
  const { mx, roomById, page, entries } = setup();
  const room = roomById.get(ORCHARD)!;
  const known = new MatrixEvent({ ...root().event, event_id: '$next' });
  await room.addLiveEvents([known], { addToState: false });
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    { ...fact('$missing', 'Old orchard thread'), indexed: true },
  ]);
  const wire = (event: MatrixEvent, id: string, text: string) => ({
    ...event.event,
    unsigned: {
      'm.relations': {
        'm.thread': {
          count: 1,
          latest_event: reply(id, 200, text, {
            'm.relates_to': { rel_type: 'm.thread', event_id: event.getId() },
          }).event,
        },
      },
    },
  });
  const pages = new Map<string, () => void>();
  vi.mocked(mx.http.authedRequest).mockImplementation(async (_method, path, query) => {
    if (!path.endsWith('/threads') || query?.include === 'participated') return { chunk: [] };
    const from = String(query?.from ?? '');
    if (!from) return { chunk: [wire(root(), '$first-reply', 'Plant thyme')], next_batch: 'older' };
    await new Promise<void>((resolve) => pages.set(from, resolve));
    return from === 'older'
      ? { chunk: [wire(known, '$next-reply', 'Use compost')], next_batch: 'end' }
      : { chunk: [] };
  });
  const { hasServerSideSupport, hasServerSideListSupport } = Thread;
  Thread.hasServerSideSupport = Thread.hasServerSideListSupport = FeatureSupport.Stable;
  const abort = new AbortController();
  try {
    const view = render(page(false));
    const card = (id: string) => entries().find(({ threadRootId }) => threadRootId === id);
    let version = 0;
    void loadRoomThreads(room, () => view.rerender(page(false, [], ++version)), abort.signal);
    await waitFor(() => expect(pages.has('older') && card('$root')).toBeTruthy());
    const earlier = card('$root');
    expect(card('$missing')).toBeDefined();

    await act(async () => pages.get('older')!());
    await waitFor(() => expect(pages.has('end')).toBe(true));
    expect(room.findEventById('$next')).toBe(known);
    expect(card('$next')?.threadRecord.presentation.latestReplyPreviewText).toBe('Use compost');
    expect(card('$root')).toBe(earlier);
    expect(card('$missing')).toBeDefined();

    await act(async () => pages.get('end')!());
    await waitFor(() => expect(card('$missing')).toBeUndefined());
    expect(
      entries()
        .map(({ threadRootId }) => threadRootId)
        .sort()
    ).toEqual(['$next', '$root']);
  } finally {
    abort.abort();
    pages.forEach((release) => release());
    Object.assign(Thread, { hasServerSideSupport, hasServerSideListSupport });
  }
});

it('reconciles a synced edit without reprojecting unaffected All cards, including on Back', async () => {
  const { room, store, multi } = coldVisit();
  const { client: mx } = room;
  const original = reply('$answer', 200, 'Water the lavender');
  await room.addLiveEvents([root(), original], { addToState: false });
  const live = liveEntry(room);
  const memberEvent = new MatrixEvent({
    ...root().event,
    type: StateEvent.RoomMember,
    event_id: '$member',
    state_key: ME,
    sender: ME,
    content: { membership: KnownMembership.Join },
  });
  room.currentState.setStateEvents([memberEvent]);
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    captureLive(room, live),
    fact('$orchard-sibling', 'Orchard gate'),
  ]);
  await seedFacts(captureAllThreadsWriteLease(SESSION, GARDEN), [
    fact('$garden-sibling', 'Garden gate'),
  ]);
  store.set(crossRoomThreadIndexAtom, {
    ...store.get(crossRoomThreadIndexAtom),
    entries: new Map([[live.key, live]]),
  });
  store.set(roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE)), {
    ...createDefaultThreadFilterState(),
    waiting: 'include',
  });
  const stop = keepSyncedEdits(mx);
  const projected = trackCheckpointProjections();
  const edit = (id: string, ts: number, text: string) => {
    const event = reply(id, ts, `* ${text}`, {
      'm.relates_to': { rel_type: 'm.replace', event_id: original.getId() },
      'm.new_content': { msgtype: 'm.text', body: text },
    });
    original.makeReplaced(event);
    mx.emit(ClientEvent.Event, event);
  };
  const entries = (view: ReturnType<typeof multi>) => view.result.current.checkpoint.entries;
  const preview = (view: ReturnType<typeof multi>) =>
    entries(view).find(({ key }) => key === live.key)?.threadRecord.presentation
      .latestReplyPreviewText;
  try {
    const view = multi('all');
    await waitFor(() => expect(entries(view)).toHaveLength(3));
    expect(preview(view)).toBe('Water the lavender');
    projected.length = 0;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      act(() => {
        edit('$edit', 300, 'Move the lavender');
        // A sync can repeat the lazy member state alongside an edit without changing it.
        mx.emit(RoomStateEvent.Members, memberEvent, room.currentState, room.getMember(ME)!);
      });
      act(() => {
        vi.advanceTimersByTime(150);
      });
      expect(preview(view)).toBe('Move the lavender');
      expect.soft(new Set(projected)).toEqual(new Set(['$root']));
    } finally {
      vi.useRealTimers();
    }
    view.unmount();

    await seedFacts(captureAllThreadsWriteLease(SESSION, GARDEN), [fact('$new', 'New discovery')]);
    edit('$offscreen-edit', 400, 'Prune the lavender');
    projected.length = 0;
    const back = multi('all');
    await waitFor(() => expect(entries(back)).toHaveLength(4));
    expect(preview(back)).toBe('Prune the lavender');
    expect(new Set(projected)).toEqual(new Set(['$root', '$new']));
  } finally {
    stop();
  }
});

it('refreshes a standalone learned off-timeline by Compact on Back without reprojecting its sibling', async () => {
  const { room, multi, compact } = coldVisit();
  const event = root();
  const before = 'Plant the lavender';
  const after = 'Grow the sage';
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    { ...fact('$root', before), senderId: event.getSender(), rootTs: event.getTs() },
    fact('$sibling', 'Orchard gate'),
  ]);
  const entry = (view: ReturnType<typeof multi>) =>
    view.result.current.checkpoint.entries.find(({ threadRootId }) => threadRootId === '$root');
  const view = multi('all');
  await waitFor(() => expect(entry(view)?.threadRecord.presentation.rootPreviewText).toBe(before));
  expect(room.findEventById('$root')).toBeUndefined();
  view.unmount();

  const edit = reply('$compact-edit', 300, `* ${after}`, {
    'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
    'm.new_content': { msgtype: 'm.text', body: after },
  });
  event.setUnsigned({ 'm.relations': { 'm.replace': edit.event } });
  room.getLiveTimeline().setPaginationToken('older', Direction.Backward);
  vi.spyOn(room.client, 'createMessagesRequest').mockResolvedValueOnce({
    start: 'older',
    chunk: [
      {
        type: event.getType(),
        event_id: event.getId()!,
        room_id: room.roomId,
        sender: event.getSender()!,
        origin_server_ts: event.getTs(),
        content: event.getContent(),
        unsigned: event.getUnsigned(),
      },
    ],
  });
  const visit = compact();
  await waitFor(() =>
    expect(
      visit.result.current.compactThreadRecordMap.get('$root')?.presentation.rootPreviewText
    ).toBe(after)
  );
  visit.unmount();
  expect(room.findEventById('$root')).toBeDefined();
  expect(room.getUnfilteredTimelineSet().findEventById('$root')).toBeUndefined();
  const stored = await loadAllThreadsCheckpoint(SESSION, [ORCHARD]);
  expect(stored.facts.get(ORCHARD)?.find(({ id }) => id === '$root')?.presentation?.root).toBe(
    before
  );

  const projected = trackCheckpointProjections();
  const back = multi('all');
  expect.soft(entry(back)?.threadRecord.presentation.rootPreviewText).toBe(after);
  expect.soft(entrySearchText(entry(back)!)).toContain('grow the sage');
  expect(back.result.current.checkpoint.entries).toHaveLength(2);
  expect(new Set(projected)).toEqual(new Set(['$root']));
});

const redactedCopy = (event: MatrixEvent) => ({
  ...event.event,
  content: {},
  unsigned: {
    redacted_because: {
      event_id: '$redact',
      type: 'm.room.redaction',
      room_id: event.getRoomId(),
      sender: event.getSender()!,
      redacts: event.getId(),
      content: {},
      unsigned: {},
      origin_server_ts: 300,
    },
  },
});

it('reuses the checkpoint-only sibling on Back after the first page replaces ordinary replies', async () => {
  const { room, multi } = coldVisit();
  const support = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  onTestFinished(() => {
    Thread.hasServerSideSupport = support;
  });
  const event = root();
  const answer = reply('$answer', 200, 'Water the lavender');
  const { client } = room;
  vi.spyOn(client, 'fetchRoomEvent').mockResolvedValue(event.event);
  vi.mocked(client.http.authedRequest).mockImplementation((_method, path) =>
    path.includes('/relations/')
      ? Promise.resolve({ chunk: [answer.event], next_batch: 'older' })
      : new Promise(() => {})
  );
  await room.addLiveEvents([event, answer], { addToState: false });
  room.addReceipt(
    new MatrixEvent({
      type: 'm.receipt',
      content: {
        $root: { 'm.read': { [ME]: { ts: 100 } } },
        $answer: { 'm.read': { [ME]: { thread_id: '$root', ts: 200 } } },
      },
    })
  );
  room.addKnownEvent(new MatrixEvent(redactedCopy(reply('$unrelated', 150, 'Old text'))));
  const thread = room.getThread('$root')!;
  const timeline = thread.liveTimeline;
  expect(thread.findEventById('$answer')).toBe(answer);
  expect(thread.initialEventsFetched).toBe(false);
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    { ...fact('$root', 'Plant the lavender'), indexed: true, replyCount: 1 },
    fact('$sibling', 'Orchard gate'),
  ]);

  const projected = trackCheckpointProjections();
  const view = multi('space');
  const entries = () => view.result.current.checkpoint.entries;
  await waitFor(() => expect(entries()).toHaveLength(2));
  expect(entries().find(({ threadRootId }) => threadRootId === '$root')?.isUnread).toBe(false);
  expect(projected).toContain('$sibling');
  view.rerender(true);
  projected.length = 0;

  const version = room.redactionVersion;
  expect(version).toBeGreaterThan(0);
  await act(async () => thread.initialize());
  expect(thread.initialEventsFetched).toBe(true);
  expect(thread.liveTimeline).not.toBe(timeline);
  expect(thread.findEventById('$answer')?.getContent().body).toBe('Water the lavender');
  view.rerender(false);
  expect(entries()).toHaveLength(2);
  expect.soft(projected).not.toContain('$sibling');
  expect(room.redactionVersion).toBe(version);
});

it('drops a placed reply preview on warm Back after cached history redacts it in place', async () => {
  const { mx, roomById, page, entries } = setup(false, 'lavender');
  const room = roomById.get(ORCHARD)!;
  const event = root();
  event.event.content = { msgtype: 'm.text', body: 'Orchard tools' };
  const answer = reply('$answer', 200, 'Water the lavender');
  const title = reply('$title', 250, 'Garden plan', {
    msgtype: 'm.notice',
    'io.mindroom.thread_summary': { version: 1, summary: 'Garden plan' },
  });
  event.setUnsigned({
    'm.relations': {
      'm.thread': { count: 2, latest_event: title.event, 'io.mindroom.latest_reply': answer.event },
    },
  });
  // A prior launch persisted the tombstone, but the saved SDK sync still has the older reply.
  await saveThreadEventsToCache(SESSION, ORCHARD, '$root', [redactedCopy(answer)]);
  resetCacheStoreForTesting();
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    {
      ...fact('$root', 'Orchard tools'),
      indexed: true,
      replyCount: 2,
      senderId: event.getSender(),
    },
  ]);
  await seedFacts(captureAllThreadsWriteLease(SESSION, GARDEN), [fact('$sibling', 'Garden gate')]);

  const stopCounts = keepThreadReplyCounts(mx);
  const onRedaction = vi.fn();
  room.on(RoomEvent.Redaction, onRedaction);
  const preview = () => entries().find(({ threadRootId }) => threadRootId === '$root');
  const placed = () => room.getThread('$root')?.findEventById('$answer');
  const open = () => render(page(false));
  try {
    await room.addLiveEvents([event, answer], { addToState: false, fromCache: true });
    expect(placed()).toBe(answer);
    expect(room.getKnownEvent('$answer')).toBeUndefined();
    const first = open();
    await waitFor(() => expect(first.getByRole('status').dataset.count).toBe('1'));
    expect(preview()?.threadRecord.presentation.latestReplyPreviewText).toBe('Water the lavender');
    first.unmount();

    const projected = trackCheckpointProjections();
    const unchanged = open();
    expect(unchanged.getByRole('status').dataset.count).toBe('1');
    unchanged.unmount();
    expect(projected).toEqual([]);

    await keepCachedHistoryReplies({
      timeline: room.getLiveTimeline(),
      mx,
      sessionId: SESSION,
      room,
      from: { eventId: '$root', ts: event.getTs() },
    });
    expect(placed()).toBe(answer);
    expect(answer.isRedacted()).toBe(true);
    expect(onRedaction).not.toHaveBeenCalled();

    const back = open();
    expect.soft(preview()?.threadRecord.presentation.latestReplyPreviewText).toBeUndefined();
    expect.soft(entrySearchText(preview()!)).not.toContain('water the lavender');
    expect.soft(back.getByRole('status').dataset.count).toBe('0');
    expect(new Set(projected)).toEqual(new Set(['$root']));
  } finally {
    room.off(RoomEvent.Redaction, onRedaction);
    stopCounts();
  }
});

it.each(['root', 'saved reply', 'listed reply'] as const)(
  'scrubs a pinned %s redacted by Compact on Back without reprojecting another room',
  async (target) => {
    const { room, store, multi, compact } = coldVisit();
    const rootEvent = root();
    const answer = reply('$answer', 200, 'Water the lavender');
    const pinned = target === 'root' ? rootEvent : answer;
    const raw = pinned.event;
    if (target === 'listed reply') {
      rootEvent.event.content = { msgtype: 'm.text', body: 'Orchard tools' };
      const title = reply('$title', 250, 'Garden plan', {
        msgtype: 'm.notice',
        'io.mindroom.thread_summary': { version: 1, summary: 'Garden plan' },
      });
      rootEvent.setUnsigned({
        'm.relations': {
          'm.thread': { count: 2, latest_event: title.event, 'io.mindroom.latest_reply': raw },
        },
      });
      room.processListedThreadRoots([rootEvent], true, [rootEvent.event]);
    }
    const id = pinned.getId()!;
    const held =
      target === 'root'
        ? room.addKnownEvent(room.client.getEventMapper({ decrypt: false })(raw))
        : undefined;
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...rootEvent.event,
        event_id: '$pins',
        type: StateEvent.RoomPinnedEvents,
        state_key: '',
        content: { pinned: [id] },
      }),
    ]);
    const saved = {
      ...fact('$root', target === 'root' ? 'Plant the lavender' : 'Orchard tools'),
      senderId: rootEvent.getSender(),
      rootTs: rootEvent.getTs(),
    };
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
      target === 'root'
        ? saved
        : {
            ...saved,
            indexed: true,
            activity: answer.getTs(),
            replyCount: target === 'listed reply' ? 2 : 1,
            ...(target === 'saved reply' && {
              replyId: id,
              replyTs: answer.getTs(),
              presentation: { ...saved.presentation, preview: 'Water the lavender' },
            }),
          },
    ]);
    await seedFacts(captureAllThreadsWriteLease(SESSION, GARDEN), [
      fact('$sibling', 'Garden gate'),
    ]);
    store.set(roomThreadFilterAtomFamily(ME, getAllThreadsScopeKey(ALL_THREADS_SCOPE)), {
      ...createDefaultThreadFilterState(),
      freeText: 'lavender',
    });
    const key = getCrossRoomThreadIndexKey(ORCHARD, '$root');
    const view = multi('all');
    await waitFor(() => expect(view.result.current.displayKeys).toEqual([key]));
    expect(view.result.current.checkpoint.entries).toHaveLength(2);
    if (target === 'listed reply')
      expect(
        view.result.current.checkpoint.entries.find(({ key: k }) => k === key)?.threadRecord
          .presentation.latestReplyPreviewText
      ).toBe('Water the lavender');
    view.unmount();
    expect(room.findEventById(id)).toBe(held);

    vi.spyOn(room.client, 'fetchRoomEvent').mockResolvedValue(redactedCopy(pinned));
    const visit = compact();
    await waitFor(() => expect(room.findEventById(id)?.isRedacted()).toBe(true));
    visit.unmount();
    if (held) expect(room.findEventById(id)).toBe(held);
    expect(room.getUnfilteredTimelineSet().findEventById(id)).toBeUndefined();
    expect(await savedIds(ORCHARD)).toEqual(['$root']);
    if (target === 'listed reply') expect((await savedRow())?.replyId).toBeUndefined();

    const projected = trackCheckpointProjections();
    const back = multi('all');
    const entry = back.result.current.checkpoint.entries.find(({ key: k }) => k === key);
    if (target === 'root') expect.soft(entry).toBeUndefined();
    else {
      expect.soft(entry?.threadRecord.presentation.rootPreviewText).toBe('Orchard tools');
      expect.soft(entry?.threadRecord.presentation.latestReplyPreviewText).toBeUndefined();
    }
    expect.soft(back.result.current.displayKeys).toEqual([]);
    expect(new Set(projected)).toEqual(new Set(['$root']));
    back.unmount();
    if (target === 'root')
      await waitFor(async () => expect((await savedIds(ORCHARD)) ?? []).toEqual([]));
  }
);

it('accepts the durable winner of two competing edits during a warm opening', async () => {
  await save(ORCHARD, 'Original preview');
  const before = (await savedRow())!;
  const { multi } = coldVisit([ORCHARD], [ORCHARD], true);
  const first = multi('all');
  await waitFor(() =>
    expect(first.result.current.checkpoint.entries[0]?.summaryText).toBe('Original preview')
  );
  first.unmount();
  const { read, release } = holdNextCheckpointRead();
  const frames: string[][] = [];
  const back = multi('all', undefined, ({ checkpoint }) =>
    frames.push(checkpoint.entries.map(({ summaryText }) => summaryText))
  );
  expect(read).toHaveBeenCalledOnce();
  expect(frames[0]).toEqual(['Original preview']);
  const revision = (eventId: string, ts: number, text: string) => ({
    ...fact('$root', text),
    rootEdit: { eventId, ts },
  });
  const newer = captureAllThreadsWriteLease(SESSION, ORCHARD);
  const older = captureAllThreadsWriteLease(SESSION, ORCHARD);
  try {
    const winner = revision('$newer', 300, 'Newer preview');
    expect(
      await saveAllThreadsFacts(newer, new Map([['$root', { before, next: winner }]]))
    ).toEqual(new Map());
    const olderProposal = revision('$older', 200, 'Older preview');
    expect(
      await saveAllThreadsFacts(older, new Map([['$root', { before, next: olderProposal }]]))
    ).toEqual(new Map([['$root', winner]]));
    release();
    await waitFor(() =>
      expect(back.result.current.checkpoint.entries[0]?.summaryText).toBe('Newer preview')
    );
    expect(frames.flat()).not.toContain('Older preview');
    expect((await savedRow())?.rootEdit?.eventId).toBe('$newer');
  } finally {
    release();
  }
});

it.each(['anchor', 'offscreen', 'live'] as const)(
  'honors a cross-context tombstone after its fact has been physically removed (%s)',
  async (kind) => {
    const { room, multi } = coldVisit([ORCHARD], [ORCHARD], true);
    const id = '$gone';
    const key = getCrossRoomThreadIndexKey(ORCHARD, id);
    const survivor = getCrossRoomThreadIndexKey(ORCHARD, '$kept');
    if (kind === 'live') liveBench(room, id, 'Stale SDK root');
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
      fact(id, 'Removed root'),
      fact('$kept', 'Other root'),
    ]);
    if (kind === 'anchor')
      await saveLocation({
        scrollTop: 50,
        anchors: [{ roomId: ORCHARD, rootId: id, offset: 0 }],
      });
    const first = multi('all');
    await waitFor(() => expect(first.result.current.displayKeys).toHaveLength(2));
    first.unmount();

    // The other context commits the same marker and fact deletion as a scrub, but has its own fence.
    await updateMetaRecord(SESSION, ORCHARD, CHECKPOINT_SCOPE, (_row, meta) => {
      meta.put({ metaKey: buildRedactedRelationMetaKey(ORCHARD, id) });
      meta.delete(factKey(ORCHARD, id));
      return true;
    });
    expect(eventRepository.isAllThreadsEventRemoved(SESSION, ORCHARD, id)).toBe(false);
    const { read, release } = holdNextCheckpointRead();
    const back = multi('all');
    try {
      expect(read).toHaveBeenCalledOnce();
      expect(back.result.current.displayKeys).toContain(key);
      release();
      await waitFor(() => expect(back.result.current.displayKeys).toEqual([survivor]));
      expect(eventRepository.isAllThreadsEventRemoved(SESSION, ORCHARD, id)).toBe(true);
      expect(await savedIds(ORCHARD)).toEqual(['$kept']);
    } finally {
      release();
      back.unmount();
    }
  }
);

it.each([
  ['all', 'saved'],
  ['space', 'saved'],
  ['all', 'tagged saved'],
  ['space', 'tagged saved'],
  ['all', 'tagged live only'],
  ['space', 'tagged live only'],
] as const)(
  'hides and reveals a saved standalone without removing its fact (%s, %s)',
  async (scope, source) => {
    const { room, multi, store, wrapper } = coldVisit([ORCHARD], [ORCHARD], true);
    const saved = source !== 'tagged live only';
    if (!saved) vi.spyOn(engineContext, 'useOptionalSyncEngine').mockReturnValue(undefined);
    const key = getCrossRoomThreadIndexKey(ORCHARD, '$root');
    const target = new MatrixEvent({ ...root().event, sender: ME });
    await room.addLiveEvents([target], { addToState: false });
    room.currentState.setStateEvents([
      new MatrixEvent({
        room_id: ORCHARD,
        sender: ME,
        event_id: '$create',
        type: 'm.room.create',
        state_key: '',
        content: { room_version: '11' },
      }),
      new MatrixEvent({
        room_id: ORCHARD,
        sender: ME,
        event_id: '$self',
        type: 'm.room.member',
        state_key: ME,
        content: { membership: 'join' },
      }),
      new MatrixEvent({
        room_id: ORCHARD,
        sender: ME,
        event_id: '$power',
        type: 'm.room.power_levels',
        state_key: '',
        content: { users: { [ME]: 100 } },
      }),
    ]);
    const setVisibility = (visible: boolean, ts: number) =>
      room.addLiveEvents(
        [
          new MatrixEvent({
            room_id: ORCHARD,
            sender: ME,
            event_id: `$visibility${ts}`,
            type: 'm.visibility',
            origin_server_ts: ts,
            content: {
              visible,
              'm.relates_to': { rel_type: 'm.reference', event_id: '$root' },
            },
          }),
        ],
        { addToState: false }
      );
    if (source !== 'saved') {
      const index = renderHook(useCrossRoomThreadIndex, { wrapper });
      const tag = new MatrixEvent({
        room_id: ORCHARD,
        event_id: '$tag',
        sender: ME,
        type: MINDROOM_THREAD_TAGS_EVENT,
        state_key: JSON.stringify(['$root', 'orchard']),
        content: { set_by: ME, set_at: new Date().toISOString() },
      });
      act(() => {
        room.currentState.setStateEvents([tag]);
        room.client.emit(RoomStateEvent.Events, tag, room.currentState, null);
      });
      await waitFor(() => expect(store.get(crossRoomThreadIndexAtom).entries.has(key)).toBe(true));
      index.unmount(); // Hold the last genuine tagged index row, as with a quiet SDK change.
      expect(room.getThread('$root')).toBeFalsy();
    }
    if (saved) await save(ORCHARD, 'Saved standalone');
    const first = multi(scope);
    await waitFor(() => expect(first.result.current.displayKeys).toEqual([key]));
    first.unmount();

    await setVisibility(false, 200);
    expect(target.messageVisibility().visible).toBe(false);
    const shown: (readonly string[])[] = [];
    const hidden = multi(scope, undefined, ({ displayKeys }) => shown.push(displayKeys));
    await waitFor(() => expect(hidden.result.current.checkpoint.ready).toBe(true));
    expect(hidden.result.current.displayKeys).toEqual([]);
    expect(shown.flat()).not.toContain(key);
    hidden.unmount();
    if (saved) expect(await savedIds(ORCHARD)).toEqual(['$root']);
    expect(eventRepository.isAllThreadsEventRemoved(SESSION, ORCHARD, '$root')).toBe(false);

    await setVisibility(true, 300);
    expect(target.messageVisibility().visible).toBe(true);
    const back = multi(scope);
    await waitFor(() => expect(back.result.current.displayKeys).toEqual([key]));
  }
);

it.each([
  ['all', 'live'],
  ['space', 'saved'],
  ['space', 'live'],
] as const)(
  'vetoes a durable reply edit held by the SDK on warm return (%s, %s)',
  async (scope, source) => {
    const { room, multi, store } = coldVisit([ORCHARD], [ORCHARD], true);
    const original = root();
    const answer = reply('$reply', 200, 'Use the original planter');
    const edit = new MatrixEvent({
      ...answer.event,
      event_id: '$edit',
      origin_server_ts: 300,
      content: {
        msgtype: 'm.text',
        body: '* Use the removed planter',
        'm.new_content': { msgtype: 'm.text', body: 'Use the removed planter' },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
      },
    });
    listRoot(room, original, answer);
    answer.makeReplaced(edit);
    const live = liveEntry(room, original);
    expect(live.threadRecord.presentation.latestReplyPreviewText).toBe('Use the removed planter');
    if (source === 'live')
      store.set(crossRoomThreadIndexAtom, {
        ...store.get(crossRoomThreadIndexAtom),
        entries: new Map([[live.key, live]]),
      });
    const captured = captureLive(room, live);
    expect(captured.replyEdit?.eventId).toBe('$edit');
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [captured]);
    const first = multi(scope);
    const current = (view: ReturnType<typeof multi>) => view.result.current.checkpoint.entries[0];
    await waitFor(() => expect(first.result.current.checkpoint.restored).toBe(true));
    expect(current(first)?.threadRecord.presentation.latestReplyPreviewText).toBe(
      'Use the removed planter'
    );
    first.unmount();

    // Another context's durable scrub changed the saved fact, not this SDK's winning edit.
    await updateMetaRecord(SESSION, ORCHARD, CHECKPOINT_SCOPE, (_row, meta) => {
      const read = meta.get(factKey(ORCHARD, '$root'));
      read.onsuccess = () => {
        const row = read.result as { fact: AllThreadsFact };
        row.fact = eventRepository.scrubAllThreadsFact(row.fact, (id) => id === '$edit')!;
        meta.put(row);
      };
      meta.put({ metaKey: buildRedactedRelationMetaKey(ORCHARD, '$edit') });
      return true;
    });
    expect(eventRepository.isAllThreadsEventRemoved(SESSION, ORCHARD, '$edit')).toBe(false);
    const writes = vi.spyOn(eventRepository, 'saveAllThreadsFacts');
    const { release } = holdNextCheckpointRead();
    const back = multi(scope);
    try {
      release();
      await waitFor(() =>
        expect(eventRepository.isAllThreadsEventRemoved(SESSION, ORCHARD, '$edit')).toBe(true)
      );
      expect(answer.replacingEvent()).toBe(edit);
      const entry = current(back)!;
      expect(entry.threadRecord.presentation.latestReplyPreviewText).toBe(
        'Use the original planter'
      );
      expect(entrySearchText(entry)).toContain('original planter');
      expect(entrySearchText(entry)).not.toContain('removed planter');
      back.unmount();
      expect(
        writes.mock.calls
          .flatMap(([, rows]) => [...rows.values()])
          .some(
            ({ next }) =>
              next?.replyEdit?.eventId === '$edit' ||
              next?.presentation?.preview?.includes('removed planter')
          )
      ).toBe(false);
      expect((await savedRow())?.replyEdit).toBeUndefined();
    } finally {
      release();
      back.unmount();
    }
  }
);

it.each([
  ['reply', 'quiet', 'none'],
  ['reply edit', 'quiet', 'none'],
  ['title', 'quiet', 'none'],
  ['reply', 'dirty', 'none'],
  ['reply', 'changed peek', 'none'],
  ['reply', 'quiet', 'new reply'],
  ['reply edit', 'quiet', 'edit'],
  ['reply edit', 'quiet', 'edit and original'],
  ['reply', 'quiet', 'new and independent reply'],
  ['reply', 'quiet', 'viewer reply'],
  ['reply', 'quiet', 'viewer reply and approval'],
] as const)(
  'rejects a durably removed live-only Space source without rewriting the older fact (%s, %s, participation: %s)',
  async (source, discoveryState, mentions) => {
    const { room, multi, store } = coldVisit([ORCHARD], [ORCHARD], true);
    const event = root();
    const directMention = { 'm.mentions': { user_ids: [ME] } };
    const older = reply(
      '$older',
      200,
      'Plant the older seed',
      mentions === 'new and independent reply' ? directMention : {}
    );
    const old = captureLive(room, listRoot(room, event, older));
    expect(old.replyId).toBe('$older');
    await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [old]);
    const forbidden = 'Removed seed plan';
    const sdkReply = reply(
      '$newer',
      300,
      source === 'reply' ? forbidden : 'Plant the newer seed',
      source === 'title'
        ? { msgtype: 'm.notice', 'io.mindroom.thread_summary': { version: 1, summary: forbidden } }
        : mentions === 'new reply' ||
            mentions === 'new and independent reply' ||
            mentions === 'edit and original'
          ? directMention
          : {}
    );
    const ownReply = mentions === 'viewer reply' || mentions === 'viewer reply and approval';
    const approval = mentions === 'viewer reply and approval';
    const newer = ownReply ? new MatrixEvent({ ...sdkReply.event, sender: ME }) : sdkReply;
    expect(newer.getSender() === ME).toBe(ownReply);
    const thread = room.getThread('$root')!;
    if (ownReply) {
      // Back-pagination reached the root before the newer live reply arrived.
      thread.initialEventsFetched = true;
      const timelines = thread.getUnfilteredTimelineSet();
      timelines.addEventsToTimeline([event], true, false, timelines.getLiveTimeline(), null);
    }
    if (approval) {
      const decision = new MatrixEvent({
        ...older.event,
        event_id: '$decision',
        origin_server_ts: 250,
        sender: ME,
        type: MINDROOM_TOOL_APPROVAL_RESPONSE_EVENT,
        content: {
          status: 'approved',
          'm.relates_to': {
            rel_type: 'm.thread',
            event_id: '$root',
            is_falling_back: true,
            'm.in_reply_to': { event_id: '$older' },
          },
        },
      });
      await room.addLiveEvents([decision], { addToState: false, fromCache: true });
    }
    await room.addLiveEvents([newer], { addToState: false, fromCache: true });
    const edit = new MatrixEvent({
      ...newer.event,
      event_id: '$newer-edit',
      origin_server_ts: 400,
      content: {
        msgtype: 'm.text',
        body: `* ${forbidden}`,
        'm.new_content': {
          msgtype: 'm.text',
          body: forbidden,
          ...((mentions === 'edit' || mentions === 'edit and original') && directMention),
        },
        'm.relates_to': { rel_type: 'm.replace', event_id: '$newer' },
      },
    });
    if (source === 'reply edit') newer.makeReplaced(edit);
    if (ownReply) expect(hasLoadedEveryThreadReply(thread)).toBe(true);
    expect(thread.findEventById('$newer')).toBe(newer);
    const current = liveEntry(room, event);
    const live = { ...current, indexedEventIds: [...current.indexedEventIds, '$historical'] };
    store.set(crossRoomThreadIndexAtom, {
      ...store.get(crossRoomThreadIndexAtom),
      entries: new Map([[live.key, live]]),
    });
    const card = (view: ReturnType<typeof multi>) =>
      view.result.current.checkpoint.entries.find((entry) => entry.threadRootId === '$root')!;
    const oldFact = async () =>
      (await loadAllThreadsCheckpoint(SESSION, [ORCHARD])).facts
        .get(ORCHARD)
        ?.find((fact) => fact.id === '$root');
    const first = multi('space');
    await waitFor(() => expect(first.result.current.checkpoint.restored).toBe(true));
    expect(card(first)).toBe(live);
    expect(entrySearchText(card(first))).toContain(forbidden.toLowerCase());
    expect(viewerMatches(room, card(first))[0]).toBe(mentions !== 'none');
    first.unmount();
    const saved = (await oldFact())!;
    expect(saved.replyId).toBe('$older');
    expect(saved.replyEdit).toBeUndefined();
    expect(saved.titleId).toBeUndefined();

    // Simulate another context's atomic event scrub, without publishing to this reader's fence.
    // The older fact does not refer to the removed event and therefore stays intact.
    const removed = source === 'reply edit' ? edit : newer;
    const removedId = removed.getId()!;
    await saveRoomEventsToCache(SESSION, ORCHARD, [removed.event]);
    const db = (await openCacheStore(SESSION))!;
    const scrub = db.transaction([EVENTS_STORE, META_STORE], 'readwrite');
    scrub
      .objectStore(META_STORE)
      .put({ metaKey: buildRedactedRelationMetaKey(ORCHARD, removedId) });
    scrub.objectStore(EVENTS_STORE).delete(buildEventCacheKey(ORCHARD, ROOM_SCOPE, removedId));
    await transactionComplete(scrub);
    expect(eventRepository.isAllThreadsEventRemoved(SESSION, ORCHARD, removedId)).toBe(false);

    const addedId = '$added-while-away';
    const add = () => liveBench(room, addedId, 'A new standalone while away');
    const changed = discoveryState !== 'quiet';
    if (discoveryState === 'dirty') add();
    if (discoveryState === 'changed peek') {
      const peek = discovery.peekStandaloneRoom;
      vi.spyOn(discovery, 'peekStandaloneRoom').mockImplementationOnce((...args) => {
        const result = peek(...args);
        expect(result).toBeDefined();
        add();
        return result;
      });
    }
    const saves = vi.spyOn(eventRepository, 'saveAllThreadsFacts');
    const scan = vi.spyOn(room.getLiveTimeline().getEvents(), 'forEach');
    const { read, release } = holdNextCheckpointRead();
    const commits: boolean[][] = [];
    const back = multi('space', undefined, (view) =>
      commits.push([view.countPending, view.isDiscoveryCurrent()])
    );
    try {
      if (changed) {
        expect(commits[0]).toEqual([discoveryState === 'dirty', false]);
        expect(back.result.current.displayKeys).toContain(
          getCrossRoomThreadIndexKey(ORCHARD, addedId)
        );
      } else expect(card(back)).toBe(live);
      release();
      await waitFor(() =>
        expect(entrySearchText(card(back))).not.toContain(forbidden.toLowerCase())
      );
      expect(thread.findEventById('$newer')).toBe(newer);
      if (source === 'reply edit') expect(newer.replacingEvent()).toBe(edit);
      expect(card(back).threadRecord.presentation.latestReplyPreviewText).toBe(
        source === 'reply edit' ? 'Plant the newer seed' : 'Plant the older seed'
      );
      const matches = viewerMatches(room, card(back));
      expect
        .soft(matches[0])
        .toBe(
          mentions === 'edit and original' || mentions === 'new and independent reply' || approval
        );
      if (ownReply) {
        expect(card(back).isInvolved).toBe(false);
        expect.soft(matches.slice(1)).toEqual([approval, approval]);
      }
      expect(eventRepository.isAllThreadsEventRemoved(SESSION, ORCHARD, removedId)).toBe(true);
      expect(read).toHaveBeenCalledOnce();
      const known = read.mock.calls[0]?.[2]?.known?.(ORCHARD);
      expect(new Set(known?.liveIds)).toEqual(
        new Set([
          '$root',
          '$newer',
          ...(changed ? [addedId] : []),
          ...(source === 'reply edit' ? ['$newer-edit'] : source === 'title' ? ['$older'] : []),
        ])
      );
      if (changed) expect(scan).toHaveBeenCalledOnce();
      else expect(scan).not.toHaveBeenCalled();
      back.unmount();
      if (changed) {
        expect(saves).toHaveBeenCalledOnce();
        expect([...saves.mock.calls[0]![1].keys()]).toEqual([addedId]);
      } else expect(saves).not.toHaveBeenCalled();
      expect(await oldFact()).toEqual(saved);
    } finally {
      release();
      back.unmount();
    }
  }
);

it('ignores a delayed catalogue after its client has been replaced', async () => {
  const oldClient = coldVisit([ORCHARD], [ORCHARD], true);
  const newClient = coldVisit([ORCHARD], [ORCHARD], true);
  const oldRoot = liveBench(oldClient.room, '$old-client', 'Old client');
  const newRoot = liveBench(newClient.room, '$new-client', 'New client');
  const oldRead = deferred<Awaited<ReturnType<typeof loadAllThreadsCheckpoint>>>();
  const read = vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint');
  read.mockReturnValueOnce(oldRead.promise);
  const writes = vi.spyOn(eventRepository, 'saveAllThreadsFacts');
  const frames: (readonly string[])[] = [];
  const queryClient = new QueryClient();
  let client = oldClient;
  const view = renderHook(
    () => {
      const { displayKeys } = useAllThreadsController(ALL_THREADS_SCOPE);
      useLayoutEffect(() => {
        frames.push(displayKeys);
      });
      return displayKeys;
    },
    {
      wrapper: ({ children }) => (
        <Provider store={client.store}>
          <MemoryRouter>
            <QueryClientProvider client={queryClient}>
              <ClientConfigProvider value={{}}>
                <MatrixClientProvider value={client.room.client}>{children}</MatrixClientProvider>
              </ClientConfigProvider>
            </QueryClientProvider>
          </MemoryRouter>
        </Provider>
      ),
    }
  );
  expect(read).toHaveBeenCalledOnce();
  client = newClient;
  frames.length = 0;
  view.rerender();
  await waitFor(() => expect(view.result.current).toEqual([newRoot.key]));
  await act(async () =>
    oldRead.resolve({
      facts: new Map([[ORCHARD, [fact('$old-client', 'Old client')]]]),
      location: undefined,
      next: undefined,
    })
  );
  expect(frames.flat()).not.toContain(oldRoot.key);
  expect(writes.mock.calls.some(([, rows]) => rows.has('$old-client'))).toBe(false);
});

it('does not flash the list activation gate or depart when a room joins or leaves a live list', async () => {
  const { room, store, wrapper } = coldVisit([ORCHARD], [ORCHARD], true);
  const live = liveBench(room);
  const listAttr = 'data-space-threads-list';
  stubCompactLayout({ viewAttr: listAttr });
  const frames: boolean[] = [];
  const List = () => {
    const { listActivationPending } = useAllThreadsRooms(ALL_THREADS_SCOPE);
    useLayoutEffect(() => {
      frames.push(listActivationPending);
    });
    return <AllThreadsView scope={ALL_THREADS_SCOPE} />;
  };
  const view = render(<List />, { wrapper });
  await screen.findByText('Orchard bench');
  const list = view.container.querySelector<HTMLElement>(`[${listAttr}]`)!;
  list.scrollTop = 35;
  const reports = vi.spyOn(windowReader, 'reportCheckpointViewport');
  const next = new Room(GARDEN, room.client, ME);
  next.updateMyMembership(KnownMembership.Join);
  room.client.store.storeRoom(next);
  liveBench(next, '$new', 'Garden bench');
  frames.length = 0;
  act(() => store.set(allRoomsAtom, { type: 'PUT', roomId: GARDEN }));
  await screen.findByText('Garden bench');
  act(() => store.set(allRoomsAtom, { type: 'DELETE', roomId: GARDEN }));
  await waitFor(() => expect(screen.queryByText('Garden bench')).toBeNull());
  expect.soft(frames).not.toContain(true);
  expect(reports.mock.calls.filter(([, , , , departing]) => departing)).toHaveLength(0);
  expect(list.querySelector(`[data-scroll-anchor="${live.threadRootId}"]`)).not.toBeNull();
});

it('replaces a confirmed-removed root edit when All returns with a retained fact', async () => {
  const { room, multi } = coldVisit([ORCHARD], [ORCHARD], true);
  const live = liveBench(room, '$root', 'Original bench');
  const event = room.findEventById(live.threadRootId)!;
  const edit = new MatrixEvent({
    ...event.event,
    event_id: '$edit',
    origin_server_ts: 20,
    content: {
      msgtype: 'm.text',
      body: '* Removed edit',
      'm.new_content': { msgtype: 'm.text', body: 'Removed edit' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$root' },
    },
  });
  event.makeReplaced(edit);
  await save(ORCHARD, 'Original bench');
  const preview = (view: ReturnType<typeof multi>) =>
    view.result.current.checkpoint.entries[0]?.rootPreviewText;
  const first = multi('all');
  await waitFor(() => expect(preview(first)).toBe('Removed edit'));
  first.unmount();
  recordAllThreadsRemovals(captureCacheStoreWriteLease(SESSION, ORCHARD), new Set(['$edit']));
  expect(event.replacingEvent()).toBe(edit);

  const back = multi('all');
  await waitFor(() => expect(preview(back)).toBe('Original bench'));
});

it('removes a durably redacted standalone from mounted Space without another SDK event', async () => {
  const { room, multi } = coldVisit([ORCHARD], [ORCHARD], true);
  const engine = createSyncEngine({ mx: room.client });
  const { sessionId } = engine;
  vi.spyOn(engineContext, 'useOptionalSyncEngine').mockReturnValue(engine);
  const gone = liveBench(room, '$gone', 'Removed bench');
  const kept = liveBench(room, '$kept', 'Other bench');
  await seedFacts(captureAllThreadsWriteLease(sessionId, ORCHARD), [
    fact('$gone', 'Removed bench'),
  ]);
  engine.start();
  try {
    const view = multi('space');
    await waitFor(() => expect(view.result.current.checkpoint.restored).toBe(true));
    expect(view.result.current.displayKeys).toContain(gone.key);
    await updateMetaRecord(sessionId, ORCHARD, 'redaction-test', (_row, meta) => {
      meta.put({ metaKey: buildRedactedRelationMetaKey(ORCHARD, '$gone') });
      return true;
    });
    await act(async () => {
      await loadAllThreadsCheckpoint(sessionId, [ORCHARD]);
    });
    expect(room.findEventById('$gone')).not.toBeNull();
    expect(view.result.current.displayKeys).toEqual([kept.key]);
    expect(view.result.current.listActivationPending).toBe(false);
    view.unmount();
  } finally {
    engine.stop();
  }
});

it('reopens a saved target repeatedly without rescanning its empty live timeline', async () => {
  await save(ORCHARD, 'Saved target');
  const { room, multi } = coldVisit([ORCHARD], [ORCHARD], true);
  const held = root();
  const thread = createInitializedThreadForRoot(room, held);
  const target = getCrossRoomThreadIndexKey(ORCHARD, '$root');
  const first = multi('all');
  await waitFor(() => expect(first.result.current.displayKeys).toEqual([target]));
  first.unmount();
  const events = room.getLiveTimeline().getEvents();
  expect(events).toHaveLength(0);
  const iterate = vi.spyOn(events, 'forEach');
  const load = vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint');
  for (let i = 0; i < 3; i++) {
    held.setUnsigned({
      'm.relations': { 'm.thread': { count: 1, current_user_participated: false } },
    });
    thread.setServerThreadSummary(held.event);
    const back = multi('all');
    expect(back.result.current.displayKeys).toEqual([target]);
    back.unmount();
  }
  expect(load).toHaveBeenCalledTimes(3);
  expect(iterate).not.toHaveBeenCalled();
});

it('never commits an already displayed standalone from a replaced same-ID Room', async () => {
  const { room, multi } = coldVisit([ORCHARD], [ORCHARD], true);
  const old = liveBench(room, '$old-instance', 'Old room');
  const frames: (readonly string[])[] = [];
  const view = multi('all', undefined, ({ displayKeys }) => frames.push(displayKeys));
  await waitFor(() => expect(view.result.current.displayKeys).toEqual([old.key]));
  frames.length = 0;
  const mx = room.client;
  const next = new Room(room.roomId, mx, ME);
  const replacement = liveBench(next, '$new-instance', 'Replacement room');
  act(() => {
    next.updateMyMembership(KnownMembership.Join);
    mx.store.storeRoom(next);
    mx.emit(ClientEvent.Room, next);
  });
  await waitFor(() => expect(view.result.current.displayKeys).toEqual([replacement.key]));
  expect(frames.flat()).not.toContain(old.key);
});

it.each(['lose lease', 'leave and rejoin'] as const)(
  'does not restore or write a delayed old room window after %s',
  async (revocation) => {
    await save(ORCHARD, 'Revoked preview');
    const { room, multi, store } = coldVisit([ORCHARD], [ORCHARD], true);
    const open = windowReader.readCheckpointWindow;
    const held = deferred<Awaited<ReturnType<typeof open>>>();
    const firstRead = vi
      .spyOn(windowReader, 'readCheckpointWindow')
      .mockReturnValueOnce(held.promise);
    const writes = vi.spyOn(eventRepository, 'saveAllThreadsFacts');
    const frames: string[][] = [];
    const view = multi('all', undefined, ({ checkpoint }) =>
      frames.push(checkpoint.entries.map(({ summaryText }) => summaryText))
    );
    await waitFor(() => expect(firstRead).toHaveBeenCalled());
    const stale = await open(...firstRead.mock.calls[0]!);
    await act(async () => {
      if (revocation === 'leave and rejoin') {
        room.updateMyMembership(KnownMembership.Leave);
        await discardAllThreadsRoom(SESSION, ORCHARD);
        const next = new Room(ORCHARD, room.client, ME);
        next.updateMyMembership(KnownMembership.Join);
        room.client.store.storeRoom(next);
        room.client.emit(ClientEvent.Room, next);
        store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [ORCHARD] });
      } else await clearRoomCachedContent(SESSION, ORCHARD);
      held.resolve(stale);
    });
    await waitFor(() => expect(view.result.current.checkpoint.restored).toBe(true));
    expect(frames.flat()).not.toContain('Revoked preview');
    expect(writes.mock.calls.some(([, rows]) => rows.has('$root'))).toBe(false);
  }
);

it('picks up another visit on a warm All return without sharing position with Space', async () => {
  await save(ORCHARD, 'First');
  const target = coldVisit();
  const warm = target.multi('all');
  await waitFor(() => expect(warm.result.current.displayKeys).toHaveLength(1));
  warm.unmount();
  const position = { scrollTop: 456, anchors: [{ roomId: ORCHARD, rootId: '$root', offset: 1 }] };
  await saveLocation(position);
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [fact('$more', 'Second')]);
  const view = target.multi('all');
  expect(view.result.current.displayKeys).toHaveLength(1);
  await waitFor(() => expect(view.result.current.displayKeys).toHaveLength(2));
  view.unmount();
  const space = target.multi('space');
  await waitFor(() => expect(space.result.current.displayKeys).toHaveLength(2));
  expect(space.result.current.scrollMemory.get(target.space.roomId)).toBeUndefined();
  space.result.current.checkpoint.onViewport?.(
    { scrollTop: 12, anchors: [{ key: getCrossRoomThreadIndexKey(ORCHARD, '$more'), offset: 0 }] },
    true
  );
  space.unmount();
  expect((await loadAllThreadsCheckpoint(SESSION, [ORCHARD])).location).toEqual(position);
});

it('cold-opens mixed-height Columns at the saved panel ordinal after cards move', async () => {
  const count = 600;
  const index = 400;
  const height = (i: number) => (i % 2 === 0 ? 84 : 116);
  const offset = -17;
  const saved = {
    scrollTop: 0,
    anchors: [
      { roomId: ORCHARD, rootId: '$mover', offset: 8 },
      { roomId: ORCHARD, rootId: '$row-400', offset },
    ],
    columns: {
      left: 0,
      panels: [
        { id: 'needsYou', top: 0 },
        { id: 'quiet', top: 41_625, row: { index, offset } },
      ],
    },
  };
  const stale = Date.now() - 7 * 86_400_000;
  const quiet = (id: string, activity: number) => {
    const row = fact(id, `Thread ${id}`);
    return { ...row, activity, presentation: { ...row.presentation, mentionsViewer: false } };
  };
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [
    // While closed, the Needs You anchor aged into Quiet and Quiet's anchor moved up.
    quiet('$mover', stale + 2_000),
    ...Array.from({ length: count }, (_, i) =>
      quiet(`$row-${i}`, stale + (i === index ? 1_000 : -i * 1_000))
    ),
  ]);
  expect(await saveLocation(saved)).toBe(true);
  expect((await loadAllThreadsCheckpoint(SESSION, [ORCHARD])).location).toEqual(saved);

  const { room, store, wrapper } = coldVisit();
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: StateEvent.RoomMember,
      room_id: ORCHARD,
      sender: '@mindroom_gardener:example.org',
      state_key: '@mindroom_gardener:example.org',
      content: { membership: KnownMembership.Join },
    }),
  ]);
  store.set(getCompactRoomSectionsAtom(ME), { type: 'SET_LAYOUT', layout: 'columns' });
  store.set(getCompactRoomSectionsAtom(ME), { type: 'TOGGLE_FOLD', id: 'quiet' });
  vi.spyOn(compactColumnsAvailable, 'useCompactColumnsAvailable').mockReturnValue(true);
  onTestFinished(stubColumnLayout());
  stubResizeObserver();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    const body = this.closest<HTMLElement>('[data-compact-column-body]');
    const tile = this.closest<HTMLElement>('[data-index]');
    const row = tile?.querySelector('[data-scroll-anchor]') ?? this;
    const id = row.getAttribute('data-scroll-anchor');
    if (!body || !tile || !id) return new DOMRect(0, 0, 320, 500);
    const i = Number(id.slice(5));
    const top = Number.parseFloat(tile.style.top);
    return new DOMRect(0, top - body.scrollTop, 320, height(i));
  });

  const { container } = render(<AllThreadsView scope={ALL_THREADS_SCOPE} />, { wrapper });
  const body = () => container.querySelector<HTMLElement>('[data-compact-column-body="quiet"]')!;
  await waitFor(() => expect(body()?.querySelector('[data-scroll-anchor]')).toBeTruthy());
  fireEvent.scroll(body());
  const firstVisible = () =>
    [...body().querySelectorAll('[data-scroll-anchor]')].find(
      (row) => row.getBoundingClientRect().bottom > 0
    );
  expect(firstVisible()?.getAttribute('data-scroll-anchor')).toBe('$row-398');
  expect(firstVisible()?.getBoundingClientRect().top).toBeCloseTo(offset, 0);

  body().scrollTop = 0;
  fireEvent.scroll(body());
  expect(firstVisible()?.getAttribute('data-scroll-anchor')).toBe('$mover');
});

it('restores older scoped facts without paging and never drops live roots', async () => {
  const rows = Array.from({ length: 620 }, (_, i) => ({
    ...fact(`$row${i}`, `Row ${i}`),
    activity: 1000 + i,
  }));
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), rows);
  const compact = coldVisit().compact([root()]);
  await waitFor(async () => expect(await savedIds(ORCHARD)).toHaveLength(621));
  expect(compact.result.current.totalThreadCount).toBe(1);
  compact.unmount();
  const visit = coldVisit();
  const live = liveBench(visit.room, '$root');
  visit.store.set(crossRoomThreadIndexAtom, {
    ...visit.store.get(crossRoomThreadIndexAtom),
    entries: new Map([[live.key, live]]),
  });
  const space = visit.multi('space');
  expect(space.result.current.checkpoint.ready).toBe(false);
  expect(space.result.current.displayKeys).toEqual([live.key]);
  await waitFor(() => expect(space.result.current.displayKeys).toHaveLength(621));
  expect(space.result.current.result.entryByKey.get(live.key)).toBe(live);
  const read = vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint');
  const filter = roomThreadFilterAtomFamily(ME, visit.space.roomId);
  act(() => visit.store.set(filter, { ...createDefaultThreadFilterState(), freeText: 'Row 0' }));
  expect(space.result.current.displayKeys).toContain(getCrossRoomThreadIndexKey(ORCHARD, '$row0'));
  expect(space.result.current.checkpoint.hasMore).toBe(false);
  expect(read).not.toHaveBeenCalled();
  act(() => visit.store.set(filter, null));
  space.unmount();
  read.mockReturnValueOnce(new Promise(() => {}));
  const warm = visit.multi('space');
  expect(warm.result.current.displayKeys).toHaveLength(621);
  expect(warm.result.current.result.entryByKey.get(live.key)).toBe(live);
});

it('restores a bounded Space catalogue across rooms before applying the room filter', async () => {
  const rows = (length: number, activity: number) =>
    Array.from({ length }, (_, i) => ({ ...fact(`$row${i}`, `Row ${i}`), activity }));
  await seedFacts(
    captureAllThreadsWriteLease(SESSION, ORCHARD),
    rows(THREAD_CATALOGUE_LIMIT - 1, 20)
  );
  await seedFacts(captureAllThreadsWriteLease(SESSION, GARDEN), rows(514, 10));
  const visit = coldVisit([ORCHARD, GARDEN]);
  const filter = roomThreadFilterAtomFamily(ME, visit.space.roomId);
  visit.store.set(filter, {
    ...createDefaultThreadFilterState(),
    scope: { include: [`room:${GARDEN}`] },
  });
  const space = visit.multi('space');
  const count = () => space.result.current.displayKeys.length;
  const checkpoint = () => space.result.current.checkpoint;
  const anchor = getCrossRoomThreadIndexKey(GARDEN, '$row99');
  await waitFor(() => expect(count()).toBe(1), { timeout: 5000 });
  expect(space.result.current.displayKeys).not.toContain(anchor);
  expect(space.result.current.result.roomCounts.get(ORCHARD)).toBe(THREAD_CATALOGUE_LIMIT - 1);
  expect(checkpoint().hasMore).toBe(true);
  await act(() => checkpoint().loadMore());
  expect(count()).toBe(513);
  expect(checkpoint().hasMore).toBe(true);
  await act(() => checkpoint().loadMore());
  expect(count()).toBe(514);
  expect(checkpoint().hasMore).toBe(false);
  act(() => space.result.current.resetFilters());
  expect(count()).toBe(THREAD_CATALOGUE_LIMIT + 513);
  space.result.current.scrollMemory.set(visit.space.roomId, {
    scrollTop: 10,
    anchors: [{ key: anchor, offset: 0 }],
  });
  space.unmount();
  const back = visit.multi('space');
  expect(back.result.current.checkpoint.ready).toBe(false);
  await waitFor(
    () => expect(back.result.current.displayKeys).toHaveLength(THREAD_CATALOGUE_LIMIT),
    {
      timeout: 5000,
    }
  );
  expect(back.result.current.displayKeys).toContain(anchor);
  expect(back.result.current.checkpoint.hasMore).toBe(true);
}, 15000);

it.each(['scope', 'Space object', 'room object', 'room set', 'room lease'] as const)(
  'does not borrow a completed Space catalogue after a change of %s',
  async (change) => {
    await save(ORCHARD, 'Cached orchard notes');
    const { room, space, store, multi } = coldVisit([ORCHARD], undefined, true);
    const mx = room.client;
    const first = multi('space');
    await waitFor(() => expect(first.result.current.displayKeys).toHaveLength(1));
    first.unmount();

    let target = space;
    if (change === 'scope' || change === 'Space object') {
      target = new Room(change === 'scope' ? '!other:example.org' : space.roomId, mx, ME);
      target.updateMyMembership(KnownMembership.Join);
      mx.store.storeRoom(target);
    }
    if (change === 'scope' || change === 'room set')
      store.set(roomToParentsAtom, {
        type: 'PUT',
        parent: target.roomId,
        children: change === 'room set' ? [ORCHARD, GARDEN] : [ORCHARD],
        chatRoom: false,
      });
    if (change === 'room object') {
      const replacement = new Room(ORCHARD, mx, ME);
      replacement.updateMyMembership(KnownMembership.Join);
      mx.store.storeRoom(replacement);
    }
    if (change === 'room lease') await clearRoomCachedContent(SESSION, ORCHARD);

    vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint').mockReturnValue(new Promise(() => {}));
    const back = multi('space', target);
    expect(back.result.current.checkpoint.ready).toBe(false);
    expect(back.result.current.displayKeys).toEqual([]);
  }
);

it('keeps cached Space cards in every commit when an eligible room is added', async () => {
  await save(ORCHARD, 'Cached orchard notes');
  const { space, store, multi } = coldVisit([ORCHARD], undefined, true);
  const key = getCrossRoomThreadIndexKey(ORCHARD, '$root');
  const frames: (readonly string[])[] = [];
  const view = multi('space', space, ({ displayKeys }) => frames.push(displayKeys));
  await waitFor(() => expect(view.result.current.displayKeys).toEqual([key]));

  const read = vi
    .spyOn(eventRepository, 'loadAllThreadsCheckpoint')
    .mockReturnValueOnce(new Promise(() => {}));
  frames.length = 0;
  act(() =>
    store.set(roomToParentsAtom, {
      type: 'PUT',
      parent: space.roomId,
      children: [ORCHARD, GARDEN],
      chatRoom: false,
    })
  );
  expect(read).toHaveBeenCalledOnce();
  expect(frames.length).toBeGreaterThan(0);
  expect(frames).toEqual(frames.map(() => [key]));
});

it.each(['remount', 'Outside'] as const)(
  'counts newly synced standalones in the first ready frame after %s',
  async (path) => {
    await save(ORCHARD, 'Stored orchard notes');
    const { room, space, store, multi } = coldVisit();
    store.set(roomThreadFilterAtomFamily(ME, space.roomId), {
      ...createDefaultThreadFilterState(),
      freeText: 'Orchard bench',
    });
    const readyCounts: number[] = [];
    const onCommit = ({
      countPending,
      displayKeys,
    }: ReturnType<typeof useAllThreadsController>) => {
      if (!countPending) readyCounts.push(displayKeys.length);
    };
    const first = multi('space', space, onCommit);
    await waitFor(() => expect(first.result.current.checkpoint.restored).toBe(true));
    expect(first.result.current.result.scopedTotalCount).toBe(1);
    expect(first.result.current.displayKeys).toEqual([]);
    if (path === 'Outside') first.rerender(true);
    else first.unmount();

    const live = liveBench(room);
    const standalone = liveBench(room, '$standalone', 'Second orchard bench');
    act(() =>
      store.set(crossRoomThreadIndexAtom, {
        ...store.get(crossRoomThreadIndexAtom),
        entries: new Map([[live.key, live]]),
      })
    );
    const read = vi
      .spyOn(eventRepository, 'loadAllThreadsCheckpoint')
      .mockReturnValueOnce(new Promise(() => {}));
    readyCounts.length = 0;
    const warm = path === 'Outside' ? first : multi('space', space, onCommit);
    if (path === 'Outside') warm.rerender(false);
    expect(read).toHaveBeenCalledOnce();
    expect(readyCounts[0]).toBe(2);
    expect(new Set(warm.result.current.displayKeys)).toEqual(new Set([live.key, standalone.key]));
  }
);

it('discovers a standalone Space message once, then promotes it when it is listed with replies', async () => {
  const { room, store, multi } = coldVisit([ORCHARD], undefined, true);
  const live = liveBench(room, '$root');
  store.set(crossRoomThreadIndexAtom, {
    ...store.get(crossRoomThreadIndexAtom),
    entries: new Map([[live.key, live]]),
  });
  const discover = vi.spyOn(checkpointModel, 'createThreadDiscoveryReader');
  const view = multi('space');
  await waitFor(async () => expect(await savedRow()).toMatchObject({ indexed: false }));
  expect(discover).toHaveBeenCalled();
  discover.mockClear();
  const { checkpoint } = view.result.current;
  act(() => checkpoint.refresh?.());
  act(() => checkpoint.refresh?.());
  expect(discover).not.toHaveBeenCalled();

  const answer = reply('$answer', 200, 'Use cedar');
  listRoot(room, room.findEventById('$root')!, answer);
  act(() => checkpoint.refresh?.());
  await waitFor(async () =>
    expect(await savedRow()).toMatchObject({ indexed: true, replyId: '$answer' })
  );
});

const spaceListing = () => {
  const visit = coldVisit([ORCHARD], [ORCHARD]);
  const { room } = visit;
  vi.mocked(room.fetchRoomThreads).mockRestore();
  room.currentState.setStateEvents([
    new MatrixEvent({
      room_id: ORCHARD,
      event_id: '$create',
      type: StateEvent.RoomCreate,
      state_key: '',
      sender: ME,
      origin_server_ts: 100,
      content: { creator: ME, room_version: '10' },
    }),
  ]);
  const response: IRoomEvent = {
    room_id: ORCHARD,
    event_id: '$root',
    sender: '@writer:example.org',
    type: 'm.room.message',
    origin_server_ts: 100,
    content: { msgtype: 'm.text', body: 'Plant the lavender' },
    unsigned: {
      'm.relations': {
        'm.thread': {
          count: 1,
          current_user_participated: false,
          latest_event: reply('$answer', 200, 'Use cedar').event,
        },
      },
    },
  };
  const listing = vi
    .spyOn(room.client, 'createThreadListMessagesRequest')
    .mockResolvedValue({ chunk: [response] });
  const support = Thread.hasServerSideListSupport;
  Thread.hasServerSideListSupport = FeatureSupport.Stable;
  onTestFinished(() => {
    Thread.hasServerSideListSupport = support;
  });
  visit.store.set(crossRoomThreadIndexAtom, (snapshot) => ({ ...snapshot, bootstrapped: true }));
  return { ...visit, listing, response };
};

it('reuses a covered Space listing without invalidating its off-index card on remount', async () => {
  const { room, multi, listing } = spaceListing();
  const first = multi('space');
  const key = getCrossRoomThreadIndexKey(ORCHARD, '$root');
  await waitFor(() => expect(first.result.current.displayKeys).toEqual([key]));
  await waitFor(async () => expect(await savedRow()).toMatchObject({ indexed: true }));
  expect(roomThreadListIsListed(room)).toBe(true);
  first.unmount();

  const projected = trackCheckpointProjections();
  const fetch = vi.spyOn(room, 'fetchRoomThreads');
  const back = multi('space');
  await waitFor(() => expect(back.result.current.checkpoint.firstReadPending).toBe(false));
  expect(back.result.current.displayKeys).toEqual([key]);
  expect(listing).toHaveBeenCalledOnce();
  expect.soft(fetch).not.toHaveBeenCalled();
  expect(projected).toEqual([]);
});

it.each(['on reconnect', 'while disconnected'] as const)(
  'adds off-index Space roots after a refused listing when the page arrives %s',
  async (arrival) => {
    const { room, space, wrapper, listing, response } = spaceListing();
    listing.mockRejectedValueOnce(new MatrixError({ errcode: 'M_FORBIDDEN' }, 403));
    const retry = arrival === 'on reconnect' ? deferred<{ chunk: IRoomEvent[] }>() : undefined;
    if (retry) listing.mockReturnValueOnce(retry.promise);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const create = checkpointProjections.createCheckpointProjections;
    const invalidated: Room[] = [];
    vi.spyOn(checkpointProjections, 'createCheckpointProjections').mockImplementation(() => {
      const projections = create();
      return {
        ...projections,
        invalidateRoom: (snapshot) => {
          invalidated.push(snapshot.room);
          return projections.invalidateRoom(snapshot);
        },
      };
    });
    const List = () => {
      const { displayKeys, isSettled, showLoading } = useAllThreadsController({
        kind: 'space',
        space,
      });
      return (
        <output data-settled={isSettled} data-loading={showLoading}>
          {displayKeys.join(',')}
        </output>
      );
    };
    const page = (visible: boolean, paused = false) => (
      <PaneCollapsedContext.Provider value={paused}>
        <Activity mode={visible ? 'visible' : 'hidden'}>
          <List />
        </Activity>
      </PaneCollapsedContext.Provider>
    );
    const view = render(page(true), { wrapper });
    const status = () => screen.getByRole('status');
    await waitFor(() => expect(status().dataset.settled).toBe('true'));
    expect(status().textContent).toBe('');
    expect(roomThreadListIsListed(room)).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      '[threadList] fetchRoomThreads failed:',
      expect.any(MatrixError)
    );

    view.rerender(page(true, true));
    await act(async () => view.rerender(page(true)));
    expect(listing).toHaveBeenCalledOnce();

    view.rerender(page(false));
    const fetch = vi.spyOn(room, 'fetchRoomThreads');
    if (arrival === 'while disconnected') {
      await act(() => loadRoomThreads(room));
      expect(invalidated).toEqual([]);
    }
    view.rerender(page(true));
    if (retry) {
      await waitFor(() => expect(listing).toHaveBeenCalledTimes(2));
      expect.soft(status().dataset.settled).toBe('true');
      expect.soft(status().dataset.loading).toBe('false');
      expect(status().textContent).toBe('');
      await act(async () => retry.resolve({ chunk: [response] }));
    }
    await waitFor(() => {
      expect(status().textContent).toBe(getCrossRoomThreadIndexKey(ORCHARD, '$root'));
    });
    expect(listing).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledOnce();
    expect(invalidated).toEqual([room]);
    expect(roomThreadListIsListed(room)).toBe(true);
  }
);

const stubResizeObserver = () =>
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );

it.each(['all', 'space'] as const)(
  'seeds both insets before measuring a warm %s return',
  async (kind) => {
    const { room, space, store, wrapper } = coldVisit();
    const live = liveBench(room, '$bench', 'Orchard bench', Date.now());
    store.set(crossRoomThreadIndexAtom, (snapshot) => ({
      ...snapshot,
      entries: new Map([[live.key, live]]),
    }));
    const scope = kind === 'all' ? ALL_THREADS_SCOPE : { kind, space };
    const page = <AllThreadsView scope={scope} />;
    const listAttr = 'data-space-threads-list';
    const listLayout = stubCompactLayout({ viewAttr: listAttr });
    const footer = '--room-footer-height';
    const readInsets = (owner: HTMLElement | null) =>
      [ROOM_OVERVIEW_HEIGHT, footer].map((property) => owner?.style.getPropertyValue(property));
    const writes = vi.spyOn(CSSStyleDeclaration.prototype, 'setProperty');
    let area: HTMLElement | null = null;
    let heights: [number, number] = [44, 72];
    type Insets = ReturnType<typeof readInsets>;
    let firstReads: Partial<Record<'toolbar' | 'dock' | 'list', Insets>> = {};
    let atListDeparture: Insets | undefined;
    let departing = false;
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.hasAttribute('data-space-composer')) {
        firstReads.dock ??= readInsets(this.parentElement);
        return heights[1];
      }
      if (!this.querySelector(':scope > [data-room-thread-overview]')) return 0;
      area = this.parentElement;
      if (!firstReads.toolbar) {
        firstReads.toolbar = readInsets(area);
        writes.mockClear();
      }
      return heights[0];
    });
    const rect = vi.mocked(HTMLElement.prototype.getBoundingClientRect).getMockImplementation()!;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      if (this.hasAttribute(listAttr)) {
        firstReads.list ??= readInsets(this.parentElement?.parentElement ?? null);
      }
      if (departing && this.hasAttribute('data-scroll-anchor')) {
        atListDeparture ??= readInsets(area);
      }
      return rect.call(this);
    });

    const view = render(page, { wrapper });
    const renderFresh = (next = page) => {
      firstReads = {};
      view.rerender(next);
    };
    expect(firstReads.toolbar).toEqual(['', '']);
    expect(firstReads.dock).toEqual(['44px', '']);
    expect(firstReads.list).toEqual(['44px', '72px']);
    await screen.findByText('Orchard bench');

    heights = [56, 92];
    act(listLayout.resize);
    expect(readInsets(area)).toEqual(['56px', '92px']);
    const list = () => view.container.querySelector<HTMLElement>(`[${listAttr}]`)!;
    list().scrollTop = 35;
    departing = true;
    view.rerender(null);
    departing = false;
    renderFresh();
    expect(firstReads.toolbar).toEqual(['56px', '92px']);
    expect(atListDeparture).toEqual(['56px', '92px']);
    expect(firstReads.list).toEqual(['56px', '92px']);
    const insetWrites = writes.mock.calls.filter((_, i) => writes.mock.contexts[i] === area?.style);
    expect(insetWrites).toEqual([]);
    await waitFor(() => expect(list().scrollTop).toBe(35));

    heights = [60, 100];
    act(listLayout.resize);
    view.rerender(<AllThreadsView scope={scope} />);
    expect(readInsets(area)).toEqual(['60px', '100px']);
    const roomIds = store.get(allRoomsAtom);
    act(() => store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [] }));
    expect(readInsets(area)).toEqual(['', '']);
    act(() => store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: roomIds }));
    expect(readInsets(area)).toEqual(['60px', '100px']);

    view.rerender(null);
    heights = [64, 108];
    renderFresh();
    expect(firstReads.toolbar).toEqual(['60px', '100px']);
    expect(firstReads.dock).toEqual(['64px', '100px']);
    expect(firstReads.list).toEqual(['64px', '108px']);
    renderFresh(
      <AllThreadsView scope={kind === 'space' ? ALL_THREADS_SCOPE : { kind: 'space', space }} />
    );
    expect(firstReads.toolbar).toEqual(['', '']);
    expect(firstReads.list).toEqual(['64px', '108px']);
  }
);

const removeWarmRoot = (room: Room, id: string) => {
  expect(discovery.peekStandaloneRoom(room, ME, Date.now())).toBeDefined();
  expect(room.removeEvent(id)).toBe(true);
  recordAllThreadsRemovals(captureCacheStoreWriteLease(SESSION, room.roomId), new Set([id]));
};

it.each(['remove anchor', 'clean'] as const)(
  'places a warm All viewport only against accepted rows (%s)',
  async (change) => {
    const { room, wrapper } = coldVisit([ORCHARD], [ORCHARD], true);
    const anchor = liveBench(room, '$anchor', 'Saved anchor', 200);
    liveBench(room, '$survivor', 'Remaining card', 100);
    const listAttr = 'data-space-threads-list';
    stubCompactLayout({ viewAttr: listAttr });
    const applyTop = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!.set!;
    const writes: { top: number; anchor: boolean }[] = [];
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (
      this: HTMLElement,
      top: number
    ) {
      if (this.hasAttribute(listAttr)) {
        const keys = [...this.querySelectorAll<HTMLElement>('[data-scroll-anchor]')];
        writes.push({
          top,
          anchor: keys.some((row) => row.dataset.scrollAnchor === anchor.threadRootId),
        });
      }
      applyTop.call(this, top);
    });
    const Race = () => {
      useLayoutEffect(() => {
        if (change !== 'remove anchor') return;
        removeWarmRoot(room, '$anchor');
      }, []);
      return null;
    };
    const page = <AllThreadsView scope={ALL_THREADS_SCOPE} />;
    const view = render(page, { wrapper });
    await screen.findByText('Saved anchor');
    const list = () => view.container.querySelector<HTMLElement>(`[${listAttr}]`)!;
    list().scrollTop = 35;
    view.rerender(null);
    writes.length = 0;
    const scanned = vi.spyOn(room.getLiveTimeline().getEvents(), 'forEach');
    view.rerender(
      <>
        <Race />
        {page}
      </>
    );
    await screen.findByText('Remaining card');
    if (change === 'remove anchor') {
      await waitFor(() => expect(screen.queryByText('Saved anchor')).toBeNull());
      expect(scanned).toHaveBeenCalledOnce();
      await waitFor(() => expect(writes.some(({ anchor }) => !anchor)).toBe(true));
      expect(writes.filter(({ anchor }) => anchor)).toEqual([]);
    } else {
      await waitFor(() => expect(list().scrollTop).toBe(35));
      expect(scanned).not.toHaveBeenCalled();
      expect(writes).toContainEqual({ top: 35, anchor: true });
    }
  }
);

it.each(['remount', 'Activity', 'quiet Activity'] as const)(
  'places Columns only after accepting the current batch on %s',
  async (opening) => {
    const activity = opening !== 'remount';
    const quiet = opening === 'quiet Activity';
    const { room, store, multi, wrapper } = coldVisit([ORCHARD], [ORCHARD], true);
    sectionAgentMember(room);
    const ts = Date.now() - 14 * DAY_MS;
    for (let i = 0; i < 8; i++) liveBench(room, `$row-${i}`, `Card ${i}`, ts - i);
    store.set(getCompactRoomSectionsAtom(ME), { type: 'SET_LAYOUT', layout: 'columns' });
    store.set(getCompactRoomSectionsAtom(ME), { type: 'TOGGLE_FOLD', id: 'quiet' });
    vi.spyOn(compactColumnsAvailable, 'useCompactColumnsAvailable').mockReturnValue(true);
    onTestFinished(stubColumnLayout(150));
    stubResizeObserver();
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement
    ) {
      const body = this.closest<HTMLElement>('[data-compact-column-body]');
      const tile = this.closest<HTMLElement>('[data-index]');
      return body && tile
        ? new DOMRect(0, Number.parseFloat(tile.style.top) - body.scrollTop, 320, 86)
        : new DOMRect(0, 0, 320, 150);
    });
    const first = multi('all');
    await waitFor(() => expect(first.result.current.checkpoint.restored).toBe(true));
    const { scrollMemory, scopeKey } = first.result.current;
    first.unmount();
    expect(
      seedCompactColumnsPosition(scrollMemory, scopeKey, {
        left: 48,
        panels: [{ id: 'quiet', top: 180, row: { index: 1, offset: -7 } }],
      })
    ).toBe(true);
    const body = () =>
      view.container.querySelector<HTMLElement>('[data-compact-column-body="quiet"]')!;
    const board = () => view.container.querySelector<HTMLElement>('[data-compact-columns-board]')!;
    const oldAnchor = () => body()?.querySelector('[data-scroll-anchor="$row-0"]');
    const staleWrites: string[] = [];
    let race = false;
    for (const axis of ['scrollLeft', 'scrollTop'] as const) {
      const apply = Object.getOwnPropertyDescriptor(Element.prototype, axis)!.set!;
      vi.spyOn(HTMLElement.prototype, axis, 'set').mockImplementation(function (
        this: HTMLElement,
        value: number
      ) {
        if (race && (this === body() || this === board()) && oldAnchor()) staleWrites.push(axis);
        apply.call(this, value);
      });
    }
    const Race = ({ show }: { show: boolean }) => {
      useLayoutEffect(() => {
        if (!show || !race) return;
        removeWarmRoot(room, '$row-0');
      }, [show]);
      return null;
    };
    const list = <AllThreadsView scope={ALL_THREADS_SCOPE} />;
    const page = (show: boolean) => (
      <>
        <Race show={show} />
        {activity ? <Activity mode={show ? 'visible' : 'hidden'}>{list}</Activity> : show && list}
      </>
    );
    const view = render(page(activity), { wrapper });
    let held: HTMLElement | undefined;
    let heldCard: HTMLElement | undefined;
    const collect = vi.spyOn(discovery, 'mergeMultiRoomThreadEntries');
    if (activity) {
      await waitFor(() => expect(board()?.scrollLeft).toBe(48));
      heldCard = await screen.findByText('Card 2');
      held = body();
      collect.mockClear();
      view.rerender(page(false));
    }
    const iterate = vi.spyOn(room.getLiveTimeline().getEvents(), 'forEach');
    race = !quiet;
    view.rerender(page(true));
    if (quiet) {
      expect(iterate).not.toHaveBeenCalled();
      expect(collect).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(oldAnchor()).toBeNull());
      expect(iterate).toHaveBeenCalledOnce();
    }
    await waitFor(() => expect(board().scrollLeft).toBe(48));
    expect.soft(staleWrites).toEqual([]);
    if (activity) {
      expect(body()).toBe(held);
      expect(screen.getByText('Card 2')).toBe(heldCard);
    } else {
      const ordinal = body().querySelector('[data-scroll-anchor="$row-2"]')!;
      expect(ordinal.getBoundingClientRect().top).toBeCloseTo(-7);
    }
  }
);

it.each(['list', 'group', 'columns'] as const)(
  'offers live Space %s cards on cold entry and immediate Back without partial counts',
  async (layout) => {
    stubResizeObserver();
    await save(ORCHARD, 'Cached orchard notes');
    const { room, space, store, wrapper } = coldVisit([ORCHARD, GARDEN]);
    const live = liveBench(room);
    const other = liveBench(room.client.getRoom(GARDEN)!, '$garden', 'Garden gate');
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...root().event,
        type: MINDROOM_THREAD_TAGS_EVENT,
        event_id: '$done-tag',
        sender: ME,
        state_key: JSON.stringify(['$done', RESOLVED_TAG]),
        content: { set_by: ME, set_at: new Date().toISOString() },
      }),
      new MatrixEvent({
        type: StateEvent.RoomMember,
        room_id: ORCHARD,
        sender: '@mindroom_gardener:example.org',
        state_key: '@mindroom_gardener:example.org',
        content: { membership: KnownMembership.Join },
      }),
    ]);
    const done = liveBench(room, '$done', 'Done orchard notes');
    vi.spyOn(compactColumnsAvailable, 'useCompactColumnsAvailable').mockReturnValue(true);
    onTestFinished(stubColumnLayout());
    store.set(getCompactRoomSectionsAtom(ME), { type: 'SET_LAYOUT', layout });
    store.set(getCompactRoomSectionsAtom(ME), { type: 'TOGGLE_FOLD', id: 'quiet' });
    store.set(crossRoomThreadIndexAtom, {
      ...store.get(crossRoomThreadIndexAtom),
      entries: new Map([
        [live.key, live],
        [done.key, done],
        [other.key, other],
      ]),
    });
    store.set(roomThreadFilterAtomFamily(ME, space.roomId), {
      ...createDefaultThreadFilterState(),
      scope: { include: [`room:${ORCHARD}`] },
    });
    const cached = await loadAllThreadsCheckpoint(SESSION, [ORCHARD, GARDEN], { global: false });
    let release!: () => void;
    const pending = new Promise<typeof cached>((resolve) => {
      release = () => resolve(cached);
    });
    vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint').mockReturnValue(pending);
    const page = <AllThreadsView scope={{ kind: 'space', space }} />;
    const view = render(page, { wrapper });
    const count = () => view.container.querySelector('[data-thread-count]')?.textContent;
    const expectEarly = () => {
      expect.soft(screen.queryByText('Orchard bench')).not.toBeNull();
      expect(screen.queryByText('Garden gate')).toBeNull();
      expect(screen.queryByText('Cached orchard notes')).toBeNull();
      expect.soft(view.container.querySelector('[data-space-threads-loading]')).toBeNull();
      expect(count()).toBe('…');
      const buckets = [...view.container.querySelectorAll('[data-workflow-count]')];
      if (layout !== 'list') {
        expect.soft(view.container.querySelector('[data-workflow-count="done"]')).not.toBeNull();
        expect(screen.queryByText('Done orchard notes')).toBeNull();
      }
      for (const bucket of buckets) expect.soft(bucket.textContent).toBe('…');
    };
    expectEarly();
    view.rerender(null); // Leave before the first local restore finishes, then go Back.
    view.rerender(page);
    expectEarly();
    const before = screen.queryByText('Orchard bench');
    // The room picker remains usable, but has no partial per-room totals.
    fireEvent.click(view.container.querySelector('[data-filters-button]')!);
    fireEvent.click(screen.getByRole('tab', { name: /^Rooms/ }));
    const pickedRoom = () => document.querySelector(`[data-room-option="${ORCHARD}"]`);
    const roomName = room.name || room.roomId;
    expect(pickedRoom()?.textContent).toBe(roomName);
    release();
    await screen.findByText('Cached orchard notes');
    expect(screen.getByText('Orchard bench')).toBe(before);
    expect(count()).toBe('3');
    expect(pickedRoom()?.textContent).toBe(`${roomName}3`);
  }
);

it.each([
  ['ios', undefined, true],
  ['ios', { kind: 'olderThan', days: 14 }, false],
  ['web', { kind: 'within', days: 14 }, false],
  ['android', { kind: 'within', days: 14 }, false],
] as const)('filters provisional Space cards on %s with Time %j', async (platform, time, early) => {
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue(platform);
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(platform !== 'web');
  stubResizeObserver();
  const { room, space, store, wrapper } = coldVisit();
  const now = Date.now();
  const live = [
    liveBench(room, '$recent', 'Recent orchard notes', now),
    liveBench(room, '$old', 'Old orchard notes', now - 20 * DAY_MS),
  ];
  store.set(crossRoomThreadIndexAtom, (snapshot) => ({
    ...snapshot,
    entries: new Map(live.map((entry) => [entry.key, entry])),
  }));
  if (time) {
    store.set(roomThreadFilterAtomFamily(ME, space.roomId), {
      ...createDefaultThreadFilterState(),
      time,
    });
  }
  const pending = deferred<Awaited<ReturnType<typeof loadAllThreadsCheckpoint>>>();
  const load = vi
    .spyOn(eventRepository, 'loadAllThreadsCheckpoint')
    .mockReturnValue(pending.promise);
  const { container } = render(<AllThreadsView scope={{ kind: 'space', space }} />, { wrapper });
  await waitFor(() => expect(load).toHaveBeenCalled());
  expect.soft(!!screen.queryByText('Recent orchard notes')).toBe(early);
  expect(screen.queryByText('Old orchard notes')).toBeNull();
  expect(!!container.querySelector('[data-space-threads-loading]')).toBe(!early);
});

it.each(['group', 'columns'] as const)(
  'keeps Space %s pending while all provisional cards are folded',
  async (layout) => {
    stubResizeObserver();
    await save(ORCHARD, 'Cached orchard notes');
    const { room, space, store, wrapper } = coldVisit();
    const live = liveBench(room);
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: StateEvent.RoomMember,
        room_id: ORCHARD,
        sender: '@mindroom_gardener:example.org',
        state_key: '@mindroom_gardener:example.org',
        content: { membership: KnownMembership.Join },
      }),
    ]);
    vi.spyOn(compactColumnsAvailable, 'useCompactColumnsAvailable').mockReturnValue(true);
    onTestFinished(stubColumnLayout());
    store.set(getCompactRoomSectionsAtom(ME), { type: 'SET_LAYOUT', layout });
    store.set(crossRoomThreadIndexAtom, {
      ...store.get(crossRoomThreadIndexAtom),
      entries: new Map([[live.key, live]]),
    });
    vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint').mockReturnValue(new Promise(() => {}));
    const { container } = render(<AllThreadsView scope={{ kind: 'space', space }} />, { wrapper });
    const loading = () => container.querySelector('[data-space-threads-loading]');
    const count = () => container.querySelector('[data-thread-count]')?.textContent;
    expect.soft(screen.queryByText('Orchard bench')).toBeNull();
    expect.soft(loading()).not.toBeNull();
    expect(count()).toBe('…');
    if (layout === 'columns')
      expect(container.querySelector('[data-compact-column-rail="quiet"]')).not.toBeNull();

    act(() => store.set(getCompactRoomSectionsAtom(ME), { type: 'TOGGLE_FOLD', id: 'quiet' }));
    expect(screen.getByText('Orchard bench')).toBeDefined();
    expect(loading()).toBeNull();
    expect(count()).toBe('…');
  }
);

it('holds a pressed cached Space card while warm counts include a new discovery', async () => {
  stubResizeObserver();
  await save(GARDEN, 'Cached garden notes');
  const { room, space, store, wrapper } = coldVisit([ORCHARD, GARDEN], undefined, true);
  const children = [room, room.client.getRoom(GARDEN)!];
  for (const child of children) vi.mocked(child.fetchRoomThreads).mockResolvedValue(undefined);
  const live = liveBench(room);
  store.set(crossRoomThreadIndexAtom, {
    ...store.get(crossRoomThreadIndexAtom),
    entries: new Map([[live.key, live]]),
    bootstrapped: true,
  });
  store.set(roomThreadFilterAtomFamily(ME, space.roomId), {
    ...createDefaultThreadFilterState(),
    scope: { include: [`room:${GARDEN}`] },
  });
  const OpenedThread = () => (
    <output>{new URLSearchParams(useLocation().search).get('threadId')}</output>
  );
  store.set(getCompactRoomSectionsAtom(ME), { type: 'SET_LAYOUT', layout: 'list' });
  const page = (
    <>
      <AllThreadsView scope={{ kind: 'space', space }} />
      <OpenedThread />
    </>
  );
  const view = render(page, { wrapper });
  await screen.findByText('Cached garden notes');
  await waitFor(() => expect(children.every(roomThreadListIsListed)).toBe(true));
  view.rerender(null);

  await seedFacts(captureAllThreadsWriteLease(SESSION, GARDEN), [
    { ...fact('$gate', 'New garden notes'), activity: 100 },
  ]);
  const cached = await loadAllThreadsCheckpoint(SESSION, [ORCHARD, GARDEN], { global: false });
  let release!: () => void;
  const pending = new Promise<typeof cached>((resolve) => {
    release = () => resolve(cached);
  });
  vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint').mockReturnValueOnce(pending);
  view.rerender(page);
  const count = () => view.container.querySelector('[data-thread-count]')?.textContent;
  expect.soft(count()).toBe('1');
  expect.soft(view.container.querySelector('[data-space-threads-loading]')).toBeNull();
  const card = screen.getByRole('button', { name: /Cached garden notes/ });
  const roots = () =>
    Array.from(view.container.querySelectorAll<HTMLElement>('[data-thread-root-id]'), (node) =>
      node.getAttribute('data-thread-root-id')
    );
  const pointer = { pointerType: 'mouse', pointerId: 1, isPrimary: true };
  expect(roots()).toEqual(['$root']);
  fireEvent.pointerDown(card, pointer);
  release();
  await waitFor(() => expect(count()).toBe('2'));
  expect(roots()).toEqual(['$root']);
  expect(screen.getByRole('button', { name: /Cached garden notes/ })).toBe(card);
  fireEvent.pointerUp(card, pointer);
  fireEvent.click(card);
  expect(screen.getByRole('status').textContent).toBe('$root');
  fireEvent.pointerLeave(card, pointer);
  expect(roots()).toEqual(['$gate', '$root']);
});

it.each(['columns', 'group'] as const)('keeps Space %s warm on return', async (layout) => {
  const stored = fact('$root', 'Stored orchard notes');
  stored.presentation.mentionsViewer = false;
  await seedFacts(captureAllThreadsWriteLease(SESSION, ORCHARD), [stored]);
  const { room, space, store, wrapper } = coldVisit();
  const agent = '@mindroom_gardener:example.org';
  room.currentState.setStateEvents([
    new MatrixEvent({
      type: StateEvent.RoomMember,
      room_id: ORCHARD,
      sender: agent,
      state_key: agent,
      content: { membership: KnownMembership.Join },
    }),
  ]);
  store.set(getCompactRoomSectionsAtom(ME), { type: 'SET_LAYOUT', layout });
  if (layout === 'columns')
    store.set(getCompactRoomSectionsAtom(ME), { type: 'TOGGLE_FOLD', id: 'quiet' });
  vi.spyOn(compactColumnsAvailable, 'useCompactColumnsAvailable').mockReturnValue(true);
  onTestFinished(stubColumnLayout());
  stubResizeObserver();
  const live = liveBench(room);
  store.set(crossRoomThreadIndexAtom, {
    ...store.get(crossRoomThreadIndexAtom),
    entries: new Map([[live.key, live]]),
  });

  const page = <AllThreadsView scope={{ kind: 'space', space }} />;
  const view = render(page, { wrapper });
  const count = () => view.container.querySelector('[data-thread-count]')?.textContent;
  const expectOverview = () => {
    if (layout === 'columns') {
      expect(view.container.querySelector('[data-compact-columns-board]')).not.toBeNull();
      expect(screen.getByText('Orchard bench')).toBeTruthy();
    } else {
      const quiet = view.container.querySelector('[data-compact-section="quiet"] button');
      expect(quiet?.getAttribute('aria-expanded')).toBe('false');
      expect(view.container.querySelector('[data-thread-root-id]')).toBeNull();
    }
  };
  expect(count()).toBe('…');
  expectOverview();
  await waitFor(() => expect(count()).toBe('2'));
  expectOverview();

  view.rerender(null);
  const { read, release } = holdNextCheckpointRead();
  view.rerender(page);
  expect(read).toHaveBeenCalledOnce();
  expect(count()).toBe('2');
  const quiet = view.container.querySelector('[data-workflow-count="quiet"]');
  expect(quiet?.textContent).toBe('2');
  expectOverview();
  fireEvent.click(view.container.querySelector('[data-filters-button]')!);
  fireEvent.click(screen.getByRole('tab', { name: /^Rooms/ }));
  const roomName = room.name || room.roomId;
  expect(document.querySelector(`[data-room-option="${ORCHARD}"]`)?.textContent).toBe(
    `${roomName}2`
  );
  await act(async () => {
    release();
    await read.mock.results[0]?.value;
  });
  expect(count()).toBe('2'); // A changed count after refresh is covered by the pressed-card case.
});

it.each(['available', 'unavailable'])(
  'includes SDK listing discoveries outside the sidebar with cache %s',
  async (cache) => {
    const source = coldVisit();
    const entry = listRoot(source.room, root(), reply('$answer', 450, 'From the listing'));
    vi.mocked(source.room.fetchRoomThreads).mockResolvedValue(undefined);
    if (cache === 'unavailable')
      vi.spyOn(eventRepository, 'loadAllThreadsCheckpoint').mockRejectedValueOnce(
        new Error('offline')
      );
    const space = source.multi('space');
    await waitFor(() => expect(roomThreadListIsListed(source.room)).toBe(true));
    expect(source.store.get(crossRoomThreadIndexAtom).entries.size).toBe(0);
    await waitFor(() => expect(space.result.current.displayKeys).toEqual([entry.key]));
    expect(space.result.current.checkpoint.ready).toBe(true);
    space.unmount();
    if (cache === 'unavailable') expect(await savedRow()).toBeUndefined();
    else expect((await savedRow())?.presentation?.preview).toBe('From the listing');
  }
);

it.each([true, false])(
  'never republishes cleared Compact history or titles in the same SDK room (remount: %s)',
  async (remount) => {
    const source = coldVisit();
    await saveThreadEventsToCache(SESSION, ORCHARD, '$root', [
      reply('$cached', 200, 'Downloaded answer').event,
      reply('$title', 300, 'Downloaded title', {
        msgtype: 'm.notice',
        'io.mindroom.thread_summary': true,
      }).event,
    ]);
    const events = [root()];
    const first = source.compact(events);
    await waitFor(() =>
      expect(first.result.current.threadRecordMap.get('$root')?.presentation).toMatchObject({
        latestReplyPreviewText: 'Downloaded answer',
        summaryInfo: { summaryText: 'Downloaded title' },
      })
    );
    if (remount) first.unmount();
    expect(source.room.getThreads()).toEqual([]);
    await act(async () => {
      await clearRoomCachedContent(SESSION, ORCHARD);
    });
    expect(await savedRow()).toBeUndefined();
    const next = remount ? source.compact(events) : first;
    if (!remount)
      act(() =>
        next.result.current.applyThreadOverviewRelationEvents({
          room: source.room,
          rootId: '$root',
          rootEvent: events[0],
          events: [],
        })
      );
    await waitFor(() => expect(next.result.current.threadRecordMap.get('$root')).toBeDefined());
    const card = next.result.current.threadRecordMap.get('$root')!.presentation;
    expect.soft(card.latestReplyPreviewText).toBeUndefined();
    expect.soft(card.summaryInfo).toBeUndefined();
    const saved = await savedRow();
    expect.soft(saved?.replyId).toBeUndefined();
    expect(saved?.titleId).toBeUndefined();
  }
);
