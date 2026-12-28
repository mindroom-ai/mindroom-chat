import 'fake-indexeddb/auto';
import { useLayoutEffect, useMemo } from 'react';
import {
  ClientEvent,
  ConnectionError,
  createClient,
  Direction,
  KnownMembership,
  MatrixError,
  MatrixEvent,
  RelationType,
  Room,
  RoomEvent,
  SyncState,
  type IEvent,
} from 'matrix-js-sdk';
import { DecryptionError } from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { DecryptionFailureCode } from 'matrix-js-sdk/lib/crypto-api';
import { FeatureSupport, Thread } from 'matrix-js-sdk/lib/models/thread';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useThreadPagination } from './useThreadPagination';
import { useThreadGapRecovery, type ThreadGapRecoveryOptions } from './useThreadGapRecovery';
import { useThreadSession } from './useThreadSession';
import { useThreadTimelineState } from '../../timeline/useThreadTimelineState';
import { showThreadLoadOlderMessages } from '../../timeline/roomTimelineWindowController';
import { useRoomLiveRenderController } from '../../timeline/roomLiveRenderController';
import type { ThreadOpenRuntime } from './threadSessionTypes';
import {
  loadCachedEventsAcrossRoomScopes,
  loadThreadCachedSnapshot,
  persistRoomChunkWithPreferLive,
} from '../../event-store/cache/eventRepository';
import { loadCachedThreadEvent as readCachedThreadEvent } from '../../event-store/cache/db/cacheStoreThreadReads';
import {
  saveRoomEventsToCache,
  saveThreadEventsToCache,
} from '../../event-store/cache/db/cacheStoreSaves';
import { openCacheStore } from '../../event-store/cache/db/cacheStoreDb';
import { loadCachedRoomEvent } from '../../event-store/cache/db';
import { requestResult, transactionComplete } from '../../event-store/cache/db/cacheStorePages';
import {
  buildRedactedRelationMetaKey,
  EMBEDDED_EVENTS_STORE,
  META_STORE,
  PRE_V10_ROWS_KEY,
} from '../../event-store/cache/db/cacheStoreSchema';
import { getCacheHealth, resetCacheHealthForTesting } from '../../event-store/cache/cacheHealth';
import * as detachedCache from '../../event-store/cache/detachedCachedEvent';
import * as recallCache from '../../event-store/cache/recallRepository';
import { getSameSenderBundledEdit } from '../../matrix/editEvent';
import { getEditedEvent, getLatestMessageContent } from '../../matrix/room';
import { createSyncEngine } from '../../event-store/engine/syncEngine';
import { createSessionId } from '../../matrix/session/sessions';
import {
  getThreadOpenSeedSnapshot,
  saveThreadOpenSeedSnapshot,
} from '../../event-store/cache/threadOpenSeedCache';
import { SILENT_SCHEDULE_RUN_EVENT_TYPE } from '../../matrix/protocol/silentScheduleRun';
import { getLongTextSource, hydrateLongTextSource } from '../../matrix/protocol/longText';
import { holdUnsavedRoomCacheGap } from '../../event-store/cache/db/cacheStoreGap';
import { hydrateCachedLongText } from '../../event-store/cache/attachmentRepository';
import { THREAD_FIRST_PAINT_CAP_MS } from './threadOpenFirstPaint';
import { deferred } from './test-utils/deferred';
import * as deepTrace from '../../diagnostics/deepTrace';
import * as nativeBridge from '../../diagnostics/nativeDiagnosticsBridge';
import { createRendererCleanup, threadMessage } from './test-utils/threadOpenFixtures';

const rendererCleanup = createRendererCleanup();

vi.mock('../../event-store/cache/eventRepository', async (original) => {
  const repository = await original<typeof import('../../event-store/cache/eventRepository')>();
  return {
    ...repository,
    loadThreadCachedSnapshot: vi.fn(() => new Promise(() => {})),
    loadCachedEventsAcrossRoomScopes: vi.fn(repository.loadCachedEventsAcrossRoomScopes),
  };
});
vi.mock('../../event-store/cache/attachmentRepository', async (original) => ({
  ...(await original<typeof import('../../event-store/cache/attachmentRepository')>()),
  hydrateCachedLongText: vi.fn(async () => ({})),
}));
// Vitest 4's restoreAllMocks restores spies only; resetAllMocks clears the mocks' calls too.
afterEach(() => {
  rendererCleanup.unmountAll();
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetCacheHealthForTesting();
});

const beginUntrackedCacheWrite = () => vi.fn();
const sessionFor = (mx: ThreadOpenRuntime['mx']) =>
  createSessionId(mx.getHomeserverUrl(), mx.getUserId() ?? '@reader:example.org');
const waitForView = (check: () => void) =>
  vi.waitFor(async () => {
    await act(async () => undefined);
    check();
  });
type OpenWorkOptions = {
  deferWork?: boolean;
  readGestureGeneration?: () => number;
  subscribeRoomRecovery?: ThreadOpenRuntime['subscribeRoomRecovery'];
};

const useRenderedThreadSession = ({
  mx,
  room,
  threadId,
  eventId,
  beginCacheWrite = beginUntrackedCacheWrite,
  publishSyncGapRecovery = false,
  deferWork,
  readGestureGeneration,
  subscribeRoomRecovery,
}: Pick<ThreadOpenRuntime, 'mx' | 'room'> &
  OpenWorkOptions & {
    threadId: string;
    eventId?: string;
    beginCacheWrite?: ThreadOpenRuntime['beginCacheWrite'];
    publishSyncGapRecovery?: boolean;
  }) => {
  const route = { roomId: room.roomId, threadId, eventId };
  const session = useThreadSession(route);
  const timeline = useThreadTimelineState({
    onSyncGapRecovered: publishSyncGapRecovery
      ? session.commands.confirmBackwardRecovery
      : undefined,
    room,
    threadId,
    threadInitialCacheHydrated: session.snapshot.open.initialCacheHydrated,
    threadInitialSdkLoaded: session.snapshot.open.sdkReady,
    threadFirstPaintHeld: session.snapshot.open.firstPaintHeld,
    timelineRevision: session.snapshot.timelineRevision,
    detachedTarget: session.snapshot.open.detachedTarget,
  });
  const runtime = useMemo<ThreadOpenRuntime>(
    () => ({
      mx,
      room,
      sessionId: sessionFor(mx),
      readGestureGeneration,
      subscribeRoomRecovery,
      beginCacheWrite,
      reconcile: vi.fn(async () => ({
        repaired: false,
        fetchedCount: 0,
        iterations: 0,
        aborted: false,
      })),
      render: {
        reset: timeline.resetThreadRenderState,
        append: timeline.setSupplementalThreadEvents,
        getEvents: timeline.getThreadRenderEvents,
      },
    }),
    [
      mx,
      room,
      beginCacheWrite,
      readGestureGeneration,
      subscribeRoomRecovery,
      timeline.resetThreadRenderState,
      timeline.setSupplementalThreadEvents,
      timeline.getThreadRenderEvents,
    ]
  );
  useLayoutEffect(
    () => session.commands.startOpen(runtime, deferWork),
    [session.commands, runtime, threadId, eventId, deferWork]
  );
  return { route, session, timeline, runtime };
};

const renderBodies = (events: MatrixEvent[]) =>
  events.map((event) => <span key={event.getId()}>{event.getContent().body}</span>);
const readBodies = (renderer: ReactTestRenderer) =>
  renderer.root.findAllByType('span').map((node) => node.children.join(''));

const MountedGapRecovery = (options: ThreadGapRecoveryOptions) => {
  useThreadGapRecovery(options);
  return null;
};

const mountThreadSession = async ({
  mx,
  room,
  eventId,
  recoveryEngine,
  ...workOptions
}: {
  mx: ReturnType<typeof createClient>;
  room: Room;
  eventId?: string;
  recoveryEngine?: ThreadGapRecoveryOptions['engine'];
} & OpenWorkOptions) => {
  let renderer!: ReactTestRenderer;
  let paginateBack!: () => Promise<void>;
  let firstTargetIndex: number | undefined | null = null;
  let paginateOnePage: () => Promise<boolean>;
  function Harness({ threadId, eventId }: { threadId: string; eventId?: string }) {
    const { route, session, timeline, runtime } = useRenderedThreadSession({
      mx,
      room,
      threadId,
      eventId,
      publishSyncGapRecovery: true,
      ...workOptions,
      subscribeRoomRecovery: recoveryEngine?.subscribeRoomRecovery,
    });
    const { history } = session.snapshot;
    const pagination = useThreadPagination(session.commands, route, {
      mx,
      room,
      sessionId: runtime.sessionId,
      beginThreadCacheWrite: runtime.beginCacheWrite,
      thread: timeline.thread,
      threadEvents: timeline.ownThreadEvents,
      loadError: history.loadError,
      retryableLoadError: history.retryableLoadError,
      viewport: { onAccepted: () => {}, waitForQuiescence: async () => undefined },
    });
    paginateBack = pagination.paginateBack;
    paginateOnePage = pagination.paginateBackForFind;
    const showOlder = showThreadLoadOlderMessages({
      token: timeline.threadBackwardPaginationToken,
      history: session.snapshot.history,
      thread: timeline.thread,
      liveRoot: timeline.thread?.rootEvent,
      loadedReplyCount: timeline.loadedReplyCount,
      targetedOpen: !!eventId,
    });
    useRoomLiveRenderController({
      mx,
      room,
      threadId,
      atBottomRef: { current: false },
      atLiveEndRef: { current: false },
      hideActivity: false,
      hideMembershipEvents: false,
      hideNickAvatarEvents: false,
      ignoredUsersSet: new Set(),
      markLiveExpansionCandidate: () => {},
      onStoreThreadSummary: () => {},
      scrollRef: { current: null },
      scrollToBottomRef: { current: { count: 0, smooth: false } },
      setTimeline: () => {},
      setSupplementalThreadEvents: timeline.setSupplementalThreadEvents,
      notifyThreadEventsChanged: session.commands.notifyEventsChanged,
      threadEventIndexMapRef: timeline.ownThreadEventIndexMapRef,
      showHiddenEvents: false,
    });
    const target = session.targets.getPending();
    useLayoutEffect(() => {
      // Capture the first available row, even if its committed ref is missing the index.
      if (firstTargetIndex === null && target && timeline.threadEventIndexMap.has(target.eventId)) {
        firstTargetIndex = timeline.threadEventIndexMapRef.current.get(target.eventId);
      }
    });
    return (
      <div
        data-open-settled={session.snapshot.open.settled}
        data-target-revision={session.snapshot.targetRevision}
        data-sdk-ready={session.snapshot.open.sdkReady}
        data-first-paint-held={session.snapshot.open.firstPaintHeld}
        data-tail-loaded={session.snapshot.history.tailLoaded}
        data-sync-gap={session.snapshot.history.cacheCoverage?.hasSyncGap}
        data-backward-boundary-confirmed={session.snapshot.history.backwardBoundaryConfirmed}
        data-backward-token={timeline.threadBackwardPaginationToken}
        data-show-older={showOlder}
        data-load-error={session.snapshot.open.loadError}
        data-retryable-load-error={history.retryableLoadError}
        data-highlight={
          target?.highlight && timeline.threadEventIndexMap.has(target.eventId) && target.eventId
        }
        data-history={timeline.ownThreadEvents.map((event) => event.getId()).join(' ')}
      >
        {recoveryEngine && (
          <MountedGapRecovery
            engine={recoveryEngine}
            room={room}
            threadId={threadId}
            append={runtime.render.append}
            getLoadedEvents={() => timeline.ownThreadEvents}
          />
        )}
        {renderBodies(timeline.threadEvents)}
      </div>
    );
  }
  await act(async () => {
    renderer = create(<Harness threadId="$root" eventId={eventId} />);
  });
  return {
    bodies: () => readBodies(renderer),
    openSettled: () => renderer.root.findByType('div').props['data-open-settled'] === true,
    targetRevision: () => renderer.root.findByType('div').props['data-target-revision'] as number,
    firstPaintHeld: () => renderer.root.findByType('div').props['data-first-paint-held'] === true,
    sdkReady: () => renderer.root.findByType('div').props['data-sdk-ready'] === true,
    history: () => renderer.root.findByType('div').props['data-history'] as string,
    highlight: () => renderer.root.findByType('div').props['data-highlight'] as string | undefined,
    firstTargetIndex: () => firstTargetIndex,
    tailLoaded: () => renderer.root.findByType('div').props['data-tail-loaded'] === true,
    syncGap: () => renderer.root.findByType('div').props['data-sync-gap'] as boolean | undefined,
    backwardBoundaryConfirmed: () =>
      renderer.root.findByType('div').props['data-backward-boundary-confirmed'] === true,
    backwardToken: () => renderer.root.findByType('div').props['data-backward-token'],
    hasLoadError: () => renderer.root.findByType('div').props['data-load-error'] === true,
    canRetryLoad: () => renderer.root.findByType('div').props['data-retryable-load-error'] === true,
    showsOlder: () => renderer.root.findByType('div').props['data-show-older'] === true,
    paginateBack: () => paginateBack(),
    paginateOnePage: () => paginateOnePage(),
    switchTo: (threadId: string, targetId = eventId) =>
      act(() => renderer.update(<Harness threadId={threadId} eventId={targetId} />)),
    unmount: rendererCleanup.track(renderer),
  };
};

const placeholderRoot = (room: Room, count: number, latestEvent?: Partial<IEvent>) =>
  threadMessage(room.roomId, '$root', 1, {
    sender: room.myUserId,
    body: 'Placeholder root',
    unsigned: {
      'm.relations': { 'm.thread': { count, ...(latestEvent && { latest_event: latestEvent }) } },
    },
  });

const makeReaderRoom = (timelineSupport = false, roomId = '!room:example.org') => {
  const userId = '@reader:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId, timelineSupport });
  const room = new Room(roomId, mx, userId, { timelineSupport: true });
  mx.store.storeRoom(room);
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  return { mx, room };
};

const joinReaderRoom = (mx: ThreadOpenRuntime['mx'], room: Room, memberId: string) => {
  const user = mx.getSafeUserId();
  room.currentState.setStateEvents([
    new MatrixEvent({
      event_id: memberId,
      room_id: room.roomId,
      origin_server_ts: 1,
      state_key: user,
      sender: user,
      type: 'm.room.member',
      content: { membership: 'join' },
    }),
  ]);
  room.updateMyMembership(KnownMembership.Join);
};

const savedReplyFixture = async (roomId?: string) => {
  const { mx, room } = makeReaderRoom(false, roomId);
  joinReaderRoom(mx, room, '$first-join');
  const event = threadMessage(room.roomId, '$saved', 2, { threadId: '$root', body: 'Saved reply' });
  const reply = { ...event.event, event_id: '$saved', origin_server_ts: 2 };
  vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(undefined);
  return { mx, room, reply };
};

it('cold-opens a saved standalone reply edit from another cache scope before Recall runs', async () => {
  const roomId = '!cold-reply:example.org';
  const writer = makeReaderRoom(false, roomId);
  joinReaderRoom(writer.mx, writer.room, '$join');
  const sessionId = sessionFor(writer.mx);
  const reply = {
    ...threadMessage(roomId, '$old-reply', 2, { threadId: '$root', body: 'Original reply' }).event,
    event_id: '$old-reply',
  };
  const edit = {
    ...reply,
    event_id: '$reply-edit',
    origin_server_ts: 3,
    content: {
      'm.relates_to': { rel_type: 'm.replace', event_id: reply.event_id },
      'm.new_content': { ...reply.content, body: 'Revised reply' },
    },
  };
  await saveThreadEventsToCache(sessionId, roomId, '$root', [reply]);
  await saveRoomEventsToCache(sessionId, roomId, [edit]);
  vi.stubGlobal('navigator', { onLine: false });
  const { mx, room } = makeReaderRoom(false, roomId);
  joinReaderRoom(mx, room, '$join');
  const fetch = vi.spyOn(mx, 'fetchRoomEvent');
  vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
  const view = await mountThreadSession({ mx, room, eventId: reply.event_id });
  await waitForView(() => expect(view.highlight()).toBe(reply.event_id));
  expect(view.bodies()).toEqual(['Revised reply']);
  expect(fetch).not.toHaveBeenCalled();
  expect(room.findTimelineEventById(reply.event_id)).toBeUndefined();
});

it('opens a bundled saved reply when legacy replacement listing runs out of storage', async () => {
  vi.stubGlobal('navigator', { onLine: false });
  const { mx, room, reply } = await savedReplyFixture('!full-cache:example.org');
  const { roomId } = room;
  const sessionId = sessionFor(mx);
  const body = 'Bundled edit';
  const edit = {
    ...reply,
    event_id: '$bundled-edit',
    origin_server_ts: 3,
    content: {
      'm.relates_to': { rel_type: RelationType.Replace, event_id: reply.event_id },
      'm.new_content': { msgtype: 'm.text', body },
    },
  };
  const hidden = { ...reply, event_id: '$redacted-reply' };
  await saveThreadEventsToCache(sessionId, roomId, '$root', [
    { ...reply, unsigned: { 'm.relations': { 'm.replace': edit } } },
    hidden,
  ]);
  const db = (await openCacheStore(sessionId))!;
  const txn = db.transaction([EMBEDDED_EVENTS_STORE, META_STORE], 'readwrite');
  txn.objectStore(EMBEDDED_EVENTS_STORE).put(1, PRE_V10_ROWS_KEY);
  // Keep a stale payload alongside the tombstone to exercise the redaction read on open.
  txn
    .objectStore(META_STORE)
    .put({ metaKey: buildRedactedRelationMetaKey(roomId, hidden.event_id) });
  await transactionComplete(txn);

  const put = IDBObjectStore.prototype.put;
  const listingWrite = vi.fn();
  const listed = [roomId, '__replacements'];
  vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    value,
    key
  ) {
    if (this.name !== EMBEDDED_EVENTS_STORE || !key || indexedDB.cmp(key, listed) !== 0)
      return put.call(this, value, key);
    listingWrite();
    // Simulate quota on commit after the put has run, including transaction rollback.
    const request = put.call(this, value, key);
    request.addEventListener('success', () => {
      this.transaction.abort();
      Object.defineProperty(this.transaction, 'error', {
        value: new DOMException('Storage full', 'QuotaExceededError'),
      });
    });
    return request;
  });

  const first = await mountThreadSession({ mx, room, eventId: reply.event_id });
  await waitForView(() => expect(listingWrite).toHaveBeenCalledTimes(1));
  await waitForView(() => expect(first.bodies()).toEqual([body]));
  expect(first.highlight()).toBe(reply.event_id);
  expect(getCacheHealth().state).toBe('read-only');
  await expect(
    requestResult(
      db.transaction(EMBEDDED_EVENTS_STORE).objectStore(EMBEDDED_EVENTS_STORE).getKey(listed)
    )
  ).resolves.toBeUndefined();
  first.unmount();

  vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
  const reopened = await mountThreadSession({ mx, room, eventId: reply.event_id });
  await waitForView(() => expect(reopened.bodies()).toEqual([body]));
  reopened.unmount();

  const redacted = await mountThreadSession({ mx, room, eventId: hidden.event_id });
  await waitForView(() => expect(redacted.openSettled()).toBe(true));
  expect(redacted.bodies()).toEqual([]);
  expect(redacted.highlight()).toBeUndefined();
  expect(listingWrite).toHaveBeenCalledTimes(1);
});

it.each([
  'exact',
  'older standalone',
  'multiple standalone with missing keys',
  'two readable standalone',
] as const)('opens the newest readable encrypted reply revision (%s)', async (source) => {
  const online = source === 'exact';
  const twoStandalone = source.startsWith('two');
  const missingKeys = source === 'multiple standalone with missing keys';
  const newestReadable = source === 'two readable standalone';
  vi.stubGlobal('navigator', { onLine: online });
  const { mx, room, reply } = await savedReplyFixture(
    `!${source.replaceAll(' ', '-')}:example.org`
  );
  const relation = { rel_type: RelationType.Replace, event_id: reply.event_id };
  const encrypted = {
    ...reply,
    type: 'm.room.encrypted',
    content: { ciphertext: 'sealed', 'm.relates_to': reply.content?.['m.relates_to'] },
  };
  const newer = {
    ...encrypted,
    event_id: '$newest-edit',
    origin_server_ts: 4,
    content: { ciphertext: 'newest', session_id: 'edit-key', 'm.relates_to': relation },
  };
  const older = { ...newer, event_id: '$older-edit', origin_server_ts: 3 };
  const latest = { ...newer, event_id: '$latest-edit', origin_server_ts: 5 };
  const raw = { ...encrypted, unsigned: { 'm.relations': { 'm.replace': newer } } };
  const pending = new Set<MatrixEvent>();
  const removeEventFromPendingList = vi.fn((event: MatrixEvent) => pending.delete(event));
  const eventDecryptor = {
    getEventsPendingRoomKey: (roomId: string, sessionId: string) =>
      [...pending].filter(
        (event) => event.getRoomId() === roomId && event.getWireContent().session_id === sessionId
      ),
    removeEventFromPendingList,
  };
  const decryptEvent = vi.fn(async (event: MatrixEvent) => {
    if (
      (event.getId() === newer.event_id && !newestReadable) ||
      event.getId() === latest.event_id
    ) {
      pending.add(event);
      throw new DecryptionError(DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID, 'No key');
    }
    pending.delete(event);
    const content =
      event.getId() === older.event_id
        ? { 'm.relates_to': relation, 'm.new_content': { msgtype: 'm.text', body: 'Older edit' } }
        : event.getId() === newer.event_id
          ? {
              'm.relates_to': relation,
              'm.new_content': { msgtype: 'm.text', body: 'Newest edit' },
            }
          : reply.content;
    return { clearEvent: { type: 'm.room.message', content } };
  });
  vi.spyOn(mx, 'getCrypto').mockReturnValue({ decryptEvent, eventDecryptor } as never);
  const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(raw);
  const readReplacements = vi.spyOn(recallCache, 'readRecallReplacementPages');
  const readRedactions = vi.spyOn(recallCache, 'readCachedRedactedEventIds');
  const sessionId = sessionFor(mx);
  if (twoStandalone || missingKeys) {
    await saveRoomEventsToCache(sessionId, room.roomId, [encrypted]);
    await saveRoomEventsToCache(
      sessionId,
      room.roomId,
      missingKeys ? [older, newer, latest] : [older, newer]
    );
    expect(await loadCachedRoomEvent(sessionId, room.roomId, older.event_id)).toMatchObject(older);
    expect(await loadCachedRoomEvent(sessionId, room.roomId, newer.event_id)).toMatchObject(newer);
  } else if (!online) await saveRoomEventsToCache(sessionId, room.roomId, [raw, older]);
  const view = await mountThreadSession({ mx, room, eventId: reply.event_id });
  const body = online ? 'Saved reply' : newestReadable ? 'Newest edit' : 'Older edit';
  await waitForView(() => expect(view.bodies()).toEqual([body]));
  expect(view.highlight()).toBe(reply.event_id);
  const decryptedIds = decryptEvent.mock.calls.map(([event]) => event.getId());
  expect(decryptedIds).toContain(newer.event_id);
  if (newestReadable) expect(decryptedIds).not.toContain(older.event_id);
  else if (!online) expect(decryptedIds).toContain(older.event_id);
  if (online) {
    expect(fetch).toHaveBeenCalledExactlyOnceWith(room.roomId, reply.event_id);
    expect(readReplacements).not.toHaveBeenCalled();
    expect(readRedactions).not.toHaveBeenCalled();
    expect(loadCachedEventsAcrossRoomScopes).not.toHaveBeenCalled();
  } else expect(fetch).not.toHaveBeenCalled();
  if (missingKeys) {
    expect(decryptedIds).toContain(latest.event_id);
    expect.soft([...pending].map((event) => event.getId())).toEqual([]);
    view.unmount();
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(undefined);
    const reopened = await mountThreadSession({ mx, room, eventId: reply.event_id });
    await waitForView(() => expect(reopened.bodies()).toEqual([body]));
    expect(reopened.highlight()).toBe(reply.event_id);
    expect.soft([...pending].map((event) => event.getId())).toEqual([]);
    expect(removeEventFromPendingList.mock.calls.map(([event]) => event.getId())).toEqual([
      latest.event_id,
      newer.event_id,
      latest.event_id,
      newer.event_id,
    ]);
  }
});

it.each(['denied', 'missing', 'unreachable', 'server', 'unplaced'] as const)(
  'uses the explicit server target before disk (%s)',
  async (outcome) => {
    vi.stubGlobal('navigator', { onLine: true });
    const { mx, room, reply } = await savedReplyFixture();
    const context = vi.spyOn(mx, 'getEventTimeline');
    if (outcome === 'unplaced') {
      const root = placeholderRoot(room, 0);
      room.addKnownEvent(root);
      const thread = room.createThread('$root', root, [], false);
      vi.spyOn(thread, 'initialize').mockReturnValue(undefined);
      context.mockResolvedValue(null);
    } else context.mockRejectedValue(new ConnectionError('Root unreachable'));
    const fetch = vi.spyOn(mx, 'fetchRoomEvent');
    if (outcome === 'server' || outcome === 'unplaced')
      fetch.mockResolvedValue({ ...reply, content: { ...reply.content, body: 'Current reply' } });
    else
      fetch.mockRejectedValue(
        outcome === 'unreachable'
          ? new ConnectionError('Offline')
          : new MatrixError(
              { errcode: outcome === 'denied' ? 'M_FORBIDDEN' : 'M_NOT_FOUND' },
              outcome === 'denied' ? 403 : 404
            )
      );
    vi.mocked(loadCachedEventsAcrossRoomScopes).mockResolvedValue(
      new Map([[reply.event_id, reply]])
    );
    const view = await mountThreadSession({ mx, room, eventId: '$saved' });
    await act(async () =>
      vi.waitFor(() => expect(fetch).toHaveBeenCalledExactlyOnceWith(room.roomId, '$saved'))
    );
    const bodies =
      outcome === 'unreachable'
        ? ['Saved reply']
        : outcome === 'server'
          ? ['Current reply']
          : outcome === 'unplaced'
            ? ['Placeholder root', 'Current reply']
            : [];
    await waitForView(() => expect(view.openSettled()).toBe(true));
    expect(view.bodies()).toEqual(bodies);
    expect(loadCachedEventsAcrossRoomScopes).toHaveBeenCalledTimes(
      outcome === 'unreachable' ? 1 : 0
    );
    view.unmount();
  }
);

it.each(['mounted', 'pending'] as const)(
  'withdraws a %s detached reply on cache clear',
  async (phase) => {
    vi.stubGlobal('navigator', { onLine: false });
    const { mx, room, reply } = await savedReplyFixture();
    vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue(new Error('offline'));
    const loading = deferred<Awaited<ReturnType<typeof loadCachedEventsAcrossRoomScopes>>>();
    vi.mocked(loadCachedEventsAcrossRoomScopes).mockReturnValue(loading.promise);
    const engine = createSyncEngine({
      mx,
      getPrefetchConfig: () => ({ scope: 'current-room-only' }),
    });
    engine.start();
    const view = await mountThreadSession({ mx, room, eventId: '$saved' });
    try {
      await waitForView(() => expect(loadCachedEventsAcrossRoomScopes).toHaveBeenCalled());
      const resolve = () => act(async () => loading.resolve(new Map([[reply.event_id, reply]])));
      if (phase === 'mounted') {
        await resolve();
        await waitForView(() => expect(view.bodies()).toContain('Saved reply'));
        expect(view.highlight()).toBe('$saved');
      }
      await act(async () => engine.offline.clear(room.roomId));
      if (phase === 'pending') await resolve();
      expect(view.bodies()).not.toContain('Saved reply');
      expect(view.highlight()).toBeFalsy();
      expect(room.getKnownEvent('$saved')).toBeUndefined();
    } finally {
      view.unmount();
      engine.stop();
    }
  }
);

it('keeps a fresh open deferred but commits a same-thread reset before returning to the browser', async () => {
  const { mx, room } = makeReaderRoom();
  const sdkReply = threadMessage(room.roomId, '$sdk', 2, { threadId: '$root' });
  const cacheReply = threadMessage(room.roomId, '$cache', 3, { threadId: '$root' });
  const root = placeholderRoot(room, 1, sdkReply.event);
  const thread = room.createThread('$root', root, [], false);
  thread.initialEventsFetched = true;
  thread.replayEvents = null;
  thread.timelineSet.addEventsToTimeline([sdkReply, root], true, false, thread.liveTimeline, null);
  vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
  vi.mocked(loadThreadCachedSnapshot).mockImplementation(() => new Promise(() => {}));

  type SyncRenderer = ReactTestRenderer & { unstable_flushSync(callback: () => void): void };
  let renderer!: SyncRenderer;
  let append!: ThreadOpenRuntime['render']['append'];
  function Harness({ eventId }: { eventId?: string }) {
    const { session, timeline } = useRenderedThreadSession({
      mx,
      room,
      threadId: '$root',
      eventId,
      deferWork: true,
    });
    useLayoutEffect(() => {
      append = timeline.setSupplementalThreadEvents;
    }, [timeline.setSupplementalThreadEvents]);
    return (
      <div data-reset={session.snapshot.open.editResetEpoch}>
        {renderBodies(timeline.threadEvents)}
      </div>
    );
  }
  const resetEpoch = () => renderer.root.findByType('div').props['data-reset'];
  await act(async () => {
    const target = <Harness eventId="$sdk" />;
    renderer = create(target) as SyncRenderer;
    rendererCleanup.track(renderer);
    renderer.unstable_flushSync(() => renderer.update(target));
    // The urgent mount has committed, but its fresh-open transition has not.
    expect(resetEpoch()).toBe(0);
  });
  expect(resetEpoch()).toBe(1);
  await act(async () => append('$root', [cacheReply]));
  expect(readBodies(renderer)).toEqual(['Placeholder root', '$sdk', '$cache']);

  await act(async () => {
    renderer.unstable_flushSync(() => renderer.update(<Harness />));
    // Check before act drains the transition or another browser task could measure the old DOM.
    expect(readBodies(renderer)).toEqual(['Placeholder root', '$sdk']);
    expect(resetEpoch()).toBe(2);
  });
});

const mockCursorConversion = (mx: ReturnType<typeof createClient>, held = true) => {
  const { promise, resolve } = deferred<void>();
  if (!held) resolve();
  vi.spyOn(mx, 'createMessagesRequest').mockImplementation(async (_roomId, token) => {
    await promise;
    return { chunk: [], start: `converted:${token}`, end: `converted:${token}` };
  });
  return resolve;
};

it.each([
  ['exhausted', false],
  ['failed offline', false],
  ['normal reconnect', false],
  ['normal reconnect', true],
  ['direct fallback drains', false],
  ['direct fallback exhausts', false],
] as const)(
  'reconciles the history boundary after %s (forward gap: %s)',
  async (mode, hasForwardGap) => {
    const failed = mode === 'failed offline' || mode === 'normal reconnect';
    const drains = mode === 'direct fallback drains';
    const singlePage = mode === 'direct fallback exhausts';
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const { mx, room } = makeReaderRoom();
    const relations = vi.spyOn(mx, 'fetchRelations');
    if (failed) {
      relations.mockRejectedValue(new Error('Offline placeholder'));
      vi.spyOn(mx, 'paginateEventTimeline').mockRejectedValue(new Error('Offline placeholder'));
      vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(undefined);
    } else relations.mockResolvedValue({ chunk: [] });
    const message = {
      room_id: room.roomId,
      sender: '@reader:example.org',
      type: 'm.room.message',
    };
    const replyEvent: IEvent = {
      ...message,
      event_id: '$reply',
      origin_server_ts: 3,
      unsigned: {},
      content: {
        body: 'Placeholder reply',
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    };
    const reply = new MatrixEvent(replyEvent);
    const root = placeholderRoot(room, failed || drains || singlePage ? 2 : 1, replyEvent);
    const thread = room.createThread('$root', root, [], false);
    thread.initialEventsFetched = !failed && !drains && !singlePage;
    thread.replayEvents = null;
    const initialize = !thread.initialEventsFetched
      ? vi.spyOn(thread, 'initialize').mockRejectedValue(new Error('First page unavailable'))
      : undefined;
    const exhausted = thread.liveTimeline;
    thread.timelineSet.addEventsToTimeline([reply, root], true, false, exhausted, null);
    const finishConversion = mockCursorConversion(mx, failed);
    const { promise: drain, resolve: finishDrain } = deferred<void>();
    if (singlePage) {
      relations.mockResolvedValue({
        chunk: [
          replyEvent,
          {
            ...replyEvent,
            event_id: '$older',
            origin_server_ts: 2,
            content: { ...replyEvent.content, body: 'Older reply' },
          },
        ],
      });
      vi.spyOn(mx, 'paginateEventTimeline');
    } else if (drains) {
      vi.spyOn(mx, 'paginateEventTimeline').mockImplementation(async (timeline) => {
        if (!timeline.getPaginationToken(Direction.Backward)) {
          timeline.setPaginationToken('older-server-cursor', Direction.Backward);
          return true;
        }
        await drain;
        timeline.setPaginationToken(null, Direction.Backward);
        return false;
      });
    }
    const view = await mountThreadSession({ mx, room });
    try {
      if (singlePage) {
        const paginate = vi.mocked(mx.paginateEventTimeline);
        expect(paginate).toHaveBeenCalledExactlyOnceWith(exhausted, { backwards: true });
        await expect(paginate.mock.results[0]!.value).resolves.toBe(false);
        expect(thread.initialEventsFetched).toBe(false);
        expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBeNull();
        expect(view.bodies()).toContain('Older reply');
        expect(view.backwardBoundaryConfirmed()).toBe(true);
        expect(view.showsOlder()).toBe(false);
        return;
      }
      if (drains) {
        expect(initialize).toHaveBeenCalledBefore(vi.mocked(mx.paginateEventTimeline));
        expect(thread.initialEventsFetched).toBe(false);
        expect(view.backwardToken()).toBe('older-server-cursor');
        expect(view.showsOlder()).toBe(true);
        await act(async () => finishDrain());
        expect(thread.initialEventsFetched).toBe(false);
        expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBeNull();
        expect(view.showsOlder()).toBe(false);
        return;
      }
      expect(view.hasLoadError()).toBe(failed);
      if (mode === 'normal reconnect') {
        expect(view.sdkReady()).toBe(false);
        expect(view.tailLoaded()).toBe(false);
        initialize?.mockRestore();
        vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(root.event);
        vi.mocked(mx.paginateEventTimeline).mockImplementation(async (timeline) => {
          timeline.setPaginationToken('executable-server-cursor', Direction.Backward);
          if (hasForwardGap) timeline.setPaginationToken('forward-cursor', Direction.Forward);
          return true;
        });
        await act(async () => {
          await thread.initialize();
        });
        expect(thread.initialEventsFetched).toBe(true);
        expect(view.sdkReady()).toBe(true);
        expect(view.tailLoaded()).toBe(!hasForwardGap);
        expect(view.backwardToken()).toBe('executable-server-cursor');
        expect(view.hasLoadError()).toBe(false);
        expect(view.showsOlder()).toBe(true);
        return;
      }
      expect(view.showsOlder()).toBe(false);
      exhausted.setPaginationToken('restored-cursor', Direction.Backward);
      view.switchTo('$root');
      expect(view.showsOlder()).toBe(!failed);

      await act(async () => room.resetLiveTimeline('limited-sync-back', 'limited-sync-forward'));
      if (failed) {
        // The raw sync token on the replacement window is not yet usable for relations.
        expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBe(
          'limited-sync-back'
        );
        expect(view.hasLoadError()).toBe(true);
        expect(view.showsOlder()).toBe(false);
        await act(async () => finishConversion());
      }

      expect(thread.liveTimeline.getNeighbouringTimeline(Direction.Backward)).toBeNull();
      expect(thread.liveTimeline.getPaginationToken(Direction.Backward)).toBe(
        'converted:limited-sync-back'
      );
      expect(view.hasLoadError()).toBe(false);
      expect(view.showsOlder()).toBe(true);
    } finally {
      finishConversion();
      finishDrain();
      view.unmount();
      Thread.hasServerSideSupport = support;
    }
  }
);

it('keeps late settlement with the original open when the same thread retargets', async () => {
  vi.spyOn(deepTrace, 'getDeepTraceRuntimeStatus').mockReturnValue('recording');
  const native = vi.spyOn(nativeBridge, 'recordNativeThreadMilestone').mockImplementation(() => {});
  const support = Thread.hasServerSideSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  const { mx, room } = makeReaderRoom();
  const first = deferred<boolean>();
  const second = deferred<boolean>();
  const paginate = vi
    .spyOn(mx, 'paginateEventTimeline')
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const thread = room.createThread('$root', placeholderRoot(room, 2), [], false);
  thread.initialEventsFetched = true;
  thread.replayEvents = null;
  thread.liveTimeline.setPaginationToken('older', Direction.Backward);
  const view = await mountThreadSession({ mx, room, eventId: '$first' });
  try {
    await view.switchTo('$root', '$second');
    expect(paginate).toHaveBeenCalledTimes(2);
    const starts = native.mock.calls.filter(([, phase]) => phase === 'thread.open.start');
    expect(starts).toHaveLength(2);
    const firstOpen = starts[0]![0];
    const secondOpen = starts[1]![0];
    expect(secondOpen).not.toBe(firstOpen);
    const terminalSteps = () =>
      native.mock.calls
        .filter(([, phase]) =>
          ['thread.open.close', 'thread.open.error', 'thread.open.settled'].includes(phase)
        )
        .map(([open, phase]) => [open, phase]);

    await act(async () => first.reject(new Error('Old visit')));
    expect(terminalSteps()).toEqual([
      [firstOpen, 'thread.open.close'],
      [firstOpen, 'thread.open.settled'],
    ]);
    await act(async () => second.reject(new Error('Current visit')));
    expect(view.hasLoadError()).toBe(true);
    expect(terminalSteps()).toEqual([
      [firstOpen, 'thread.open.close'],
      [firstOpen, 'thread.open.settled'],
      [secondOpen, 'thread.open.error'],
      [secondOpen, 'thread.open.settled'],
    ]);
  } finally {
    first.resolve(false);
    second.resolve(false);
    view.unmount();
    Thread.hasServerSideSupport = support;
  }
});

it.each([
  ['same window', false],
  ['same window', true],
  ['replacement window', false],
] as const)(
  'exposes only a verified retry cursor after an initialized open fails (%s, forward gap: %s)',
  async (scenario, hasForwardGap) => {
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const { mx, room } = makeReaderRoom();
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(undefined);
    const paginate = vi
      .spyOn(mx, 'paginateEventTimeline')
      .mockRejectedValueOnce(new Error('Offline'));
    const root = placeholderRoot(room, 0);
    const thread = room.createThread('$root', root, [], false);
    thread.initialEventsFetched = true;
    thread.replayEvents = null;
    const live = thread.liveTimeline;
    live.setPaginationToken('converted:older', Direction.Backward);
    if (hasForwardGap) live.setPaginationToken('newer', Direction.Forward);
    const finishConversion = mockCursorConversion(mx);

    const view = await mountThreadSession({ mx, room });
    try {
      expect(paginate).toHaveBeenCalledExactlyOnceWith(live, { backwards: true });
      expect(view.hasLoadError()).toBe(true);
      expect(view.canRetryLoad()).toBe(true);
      expect(view.showsOlder()).toBe(true);
      expect(view.sdkReady()).toBe(false);

      if (scenario === 'replacement window') {
        await act(async () => room.resetLiveTimeline('limited-sync-back', 'limited-sync-forward'));
        expect(thread.liveTimeline).not.toBe(live);
        expect(view.backwardToken()).toBe('limited-sync-back');
        expect(view.hasLoadError()).toBe(true);
        expect(view.canRetryLoad()).toBe(false);
        expect(view.showsOlder()).toBe(false);

        await act(async () => finishConversion());
        // The forward cursor belongs to the old segment, not the replacement live tail.
        expect(live.getPaginationToken(Direction.Forward)).toBe('converted:limited-sync-forward');
        expect(thread.liveTimeline.getPaginationToken(Direction.Forward)).toBeNull();
        expect(view.backwardToken()).toBe('converted:limited-sync-back');
        expect(view.tailLoaded()).toBe(true);
        expect(view.hasLoadError()).toBe(false);
        expect(view.showsOlder()).toBe(true);
        expect(paginate).toHaveBeenCalledOnce();
      } else {
        // Initialization is already complete, so a manual page must recover the same window.
        expect(thread.initialize()).toBeUndefined();
        paginate.mockImplementationOnce(async (timeline) => {
          timeline.setPaginationToken(null, Direction.Backward);
          return false;
        });
        await act(async () => view.paginateBack());

        expect(paginate).toHaveBeenNthCalledWith(
          2,
          live,
          expect.objectContaining({ backwards: true })
        );
        expect(thread.liveTimeline).toBe(live);
        expect(view.hasLoadError()).toBe(false);
        expect(view.canRetryLoad()).toBe(false);
        expect(view.tailLoaded()).toBe(!hasForwardGap);
        expect(view.backwardBoundaryConfirmed()).toBe(true);
        expect(view.showsOlder()).toBe(false);
      }
      expect(view.sdkReady()).toBe(true);
    } finally {
      finishConversion();
      view.unmount();
      Thread.hasServerSideSupport = support;
    }
  }
);

it.each([true, false])(
  'counts a loaded silent reply that has no projected row (first page loaded: %s)',
  async (initialized) => {
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    const { mx, room } = makeReaderRoom();
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    const message = { room_id: room.roomId, sender: room.myUserId, type: 'm.room.message' };
    const reply = new MatrixEvent({
      ...message,
      event_id: '$reply',
      origin_server_ts: 2,
      content: {
        msgtype: 'm.text',
        body: 'Placeholder reply',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    });
    const silent = new MatrixEvent({
      ...message,
      event_id: '$silent',
      origin_server_ts: 3,
      type: SILENT_SCHEDULE_RUN_EVENT_TYPE,
      content: {
        body: 'Placeholder silent run',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    });
    const root = placeholderRoot(room, 2, reply.event);
    const thread = room.createThread('$root', root, [], false);
    thread.initialEventsFetched = initialized;
    // Leave SDK initialization in flight while the complete sync seed is already on screen.
    const firstPage = initialized ? undefined : deferred<void>();
    if (firstPage) vi.spyOn(thread, 'initialize').mockReturnValue(firstPage.promise);
    thread.replayEvents = null;
    thread.timelineSet.addEventsToTimeline(
      [silent, reply, root],
      true,
      false,
      thread.liveTimeline,
      null
    );

    const view = await mountThreadSession({ mx, room });
    try {
      expect(thread.initialEventsFetched).toBe(initialized);
      expect(thread.liveTimeline.getEvents()).toContain(silent);
      expect(root.getUnsigned()['m.relations']?.['m.thread']?.count).toBe(2);
      expect(view.bodies()).toEqual(['Placeholder root', 'Placeholder reply']);
      expect(view.hasLoadError()).toBe(false);
      expect(view.showsOlder()).toBe(false);
    } finally {
      view.unmount();
      firstPage?.resolve();
      Thread.hasServerSideSupport = support;
    }
  }
);

const startContextRedactionRecovery = async (
  mx: ThreadOpenRuntime['mx'],
  room: Room,
  target: IEvent
) => {
  const roomId = room.roomId;
  const engine = createSyncEngine({
    mx,
    getPrefetchConfig: () => ({ scope: 'current-room-only' }),
  });
  const redaction: IEvent = {
    event_id: '$missed-edit-redaction',
    room_id: roomId,
    sender: target.sender,
    type: 'm.room.redaction',
    origin_server_ts: 5,
    unsigned: {},
    content: { redacts: target.event_id },
  };
  const page = deferred<Awaited<ReturnType<typeof mx.createMessagesRequest>>>();
  const messages = vi.spyOn(mx, 'createMessagesRequest').mockReturnValue(page.promise);
  const recovered = vi.fn();
  const unsubscribe = engine.subscribeRoomRecovery(roomId, recovered);
  mx.reEmitter.reEmit(room, [RoomEvent.Timeline, RoomEvent.TimelineReset]);
  const stop = () => {
    unsubscribe();
    engine.stop();
  };
  try {
    engine.start();
    engine.noteRoomFocused(roomId);
    mx.emit(ClientEvent.Sync, SyncState.Syncing, null, {});
    room.resetLiveTimeline('limited');
    await room.addLiveEvents(
      [threadMessage(roomId, '$after-gap', 6, { body: 'New room message' })],
      { addToState: false }
    );
    await vi.waitFor(() =>
      expect(messages).toHaveBeenCalledWith(
        roomId,
        'limited',
        expect.any(Number),
        Direction.Backward
      )
    );
    return {
      engine,
      stop,
      commit: async () => {
        page.resolve({ start: 'limited', chunk: [redaction] });
        await vi.waitFor(() =>
          expect(recovered).toHaveBeenCalledWith(
            expect.arrayContaining([
              expect.objectContaining({
                event: expect.objectContaining({ event_id: redaction.event_id }),
              }),
            ])
          )
        );
        const db = await openCacheStore(sessionFor(mx));
        if (!db) throw new Error('Expected a durable cache');
        const key = buildRedactedRelationMetaKey(roomId, target.event_id);
        expect(
          await requestResult(db.transaction(META_STORE).objectStore(META_STORE).getKey(key))
        ).toBe(key);
      },
    };
  } catch (error) {
    stop();
    throw error;
  }
};

it.each([
  'current',
  'denied',
  'reset',
  'gesture',
  'saved reopen',
  'edited reopen',
  'new standalone offline reopen',
  'new standalone online reopen',
  'new standalone with newer exact edit online reopen',
  'retained edit online reopen',
  'new bundle offline reopen',
  'new compacted bundle online reopen',
  'redacted edit reopen',
  'redacted edit with saved bundle reopen',
  'redacted edit online reopen',
  'redacted edit with saved bundle online reopen',
  'redacted edit with exact stale bundle online reopen',
  'redacted edit with exact earlier bundle online reopen',
  'redacted original with exact response online reopen',
  'unavailable cache online reopen',
  'redacted edit with unavailable cache online reopen',
  'redacted edit with saved bundle stays mounted',
  'redacted original scoped known stays mounted',
  'withdrawn with exact denial online reopen',
  'leave during exact online reopen',
  'linked reopen',
] as const)('only highlights an authorized SDK context target (%s)', async (mode) => {
  const { mx, room } = makeReaderRoom(true, `!context-${mode.replaceAll(' ', '-')}:example.org`);
  const connectivity = { onLine: true };
  vi.stubGlobal('navigator', connectivity);
  const reopen = mode.endsWith(' reopen');
  const staysMounted = mode.endsWith('stays mounted');
  const scopedKnown = mode.includes('scoped known');
  const onlineReopen = mode.includes('online');
  const standalone = mode.includes('standalone');
  const compacted = mode.startsWith('new compacted bundle');
  const newSaved = standalone || compacted || mode.startsWith('new bundle');
  const edited = mode === 'edited reopen' || mode === 'retained edit online reopen';
  const survivingBundle = mode.includes('with saved bundle');
  const scrubbedEdit = mode.startsWith('redacted edit');
  const scrubbedOriginal = mode.startsWith('redacted original');
  const exactEarlierBundle = mode.includes('exact earlier bundle');
  const exactNewerBundle = mode.includes('newer exact edit');
  const hiddenReopen = mode.startsWith('withdrawn') || mode.startsWith('leave') || scrubbedOriginal;
  const support = Thread.hasServerSideSupport;
  const forwardSupport = Thread.hasServerSideFwdPaginationSupport;
  Thread.hasServerSideSupport = FeatureSupport.Stable;
  Thread.hasServerSideFwdPaginationSupport = FeatureSupport.Stable;
  let view: Awaited<ReturnType<typeof mountThreadSession>> | undefined;
  let recovery: Awaited<ReturnType<typeof startContextRedactionRecovery>> | undefined;
  try {
    const newer = threadMessage(room.roomId, '$newer', 3, {
      threadId: '$root',
      body: 'Live reply',
    });
    const older: IEvent = {
      event_id: '$older',
      room_id: room.roomId,
      sender: room.myUserId,
      type: 'm.room.message',
      origin_server_ts: 2,
      unsigned: {},
      content: {
        body: 'Context reply',
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    };
    const edit: IEvent = {
      ...older,
      event_id: scrubbedEdit ? `$edit-${mode.replaceAll(' ', '-')}` : '$edit',
      origin_server_ts: 4,
      content: {
        'm.relates_to': { rel_type: 'm.replace', event_id: '$older' },
        'm.new_content': { ...older.content, body: 'Edited context reply' },
      },
    };
    const olderEdit: IEvent = {
      ...edit,
      event_id: '$earlier-context-edit',
      origin_server_ts: 3,
      content: {
        ...edit.content,
        'm.new_content': { ...older.content, body: 'Earlier saved edit' },
      },
    };
    const serverText = 'Newer server edit';
    const serverRevision: IEvent = {
      ...edit,
      event_id: '$server-edit',
      origin_server_ts: 5,
      content: { ...edit.content, 'm.new_content': { ...older.content, body: serverText } },
    };
    const withEdit = (revision: IEvent) => ({
      ...older,
      unsigned: { 'm.relations': { 'm.replace': revision } },
    });
    const contextEvent = scrubbedEdit ? withEdit(edit) : older;
    const cached = survivingBundle || mode === 'edited reopen' ? withEdit(olderEdit) : contextEvent;
    const sessionId = sessionFor(mx);
    if (reopen || staysMounted) {
      joinReaderRoom(mx, room, `$join-${mode.replaceAll(' ', '-')}`);
      await saveThreadEventsToCache(sessionId, room.roomId, '$root', [cached]);
      expect(await readCachedThreadEvent(sessionId, room.roomId, '$root', '$older')).toMatchObject({
        event_id: '$older',
        content: { body: 'Context reply' },
      });
    }
    // A limited sync starts the gap fill before the reader opens this context.
    if (scrubbedEdit || scrubbedOriginal)
      recovery = await startContextRedactionRecovery(mx, room, scrubbedEdit ? edit : older);
    const root = placeholderRoot(room, 2);
    const thread = room.createThread('$root', root, [], false);
    thread.initialEventsFetched = true;
    thread.replayEvents = null;
    const timelines = thread.getUnfilteredTimelineSet();
    const live = timelines.getLiveTimeline();
    timelines.addEventsToTimeline([newer, root], true, false, live, 'live-back');
    vi.spyOn(mx, 'fetchRelations').mockImplementation(async () => {
      if (!connectivity.onLine) throw new ConnectionError('Offline');
      return { chunk: [], next_batch: 'context-gap' };
    });
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
    const fetch = vi
      .spyOn(mx, 'fetchRoomEvent')
      .mockRejectedValue(new MatrixError({ errcode: 'M_NOT_FOUND' }, 404));
    if (scopedKnown) fetch.mockResolvedValue(older);
    const context = deferred<void>();
    let gesture = 0;
    const response = context.promise.then(() => {
      if (mode === 'denied') throw new MatrixError({ errcode: 'M_FORBIDDEN' }, 403);
      if (scopedKnown) throw new ConnectionError('Context unreachable');
      return {
        event: contextEvent,
        events_before: [],
        events_after: [],
        state: [],
        start: 'before',
        end: 'after',
      };
    });
    const request = vi.spyOn(mx, 'getEventContext').mockReturnValue(response);
    const sdk = mx.getEventTimeline.bind(mx);
    const timelineRequest = vi.spyOn(mx, 'getEventTimeline').mockImplementation(async (set, id) => {
      const resolved = await sdk(set, id);
      if (mode === 'reset') {
        timelines.resetLiveTimeline('live-back');
        timelines.addEventsToTimeline(
          [newer, root],
          true,
          false,
          timelines.getLiveTimeline(),
          'live-back'
        );
      }
      return resolved;
    });
    view = await mountThreadSession({
      mx,
      room,
      eventId: '$older',
      recoveryEngine: staysMounted ? recovery?.engine : undefined,
      readGestureGeneration: () => gesture,
    });
    expect(view.bodies()).toEqual(['Placeholder root', 'Live reply']);
    expect(view.highlight()).toBeFalsy();
    const history = view.history();
    const backward = view.backwardToken();
    const targetRevision = view.targetRevision();
    if (mode === 'gesture') gesture += 1;
    await act(async () => context.resolve());
    expect(request).toHaveBeenCalledExactlyOnceWith(room.roomId, '$older');
    if (mode === 'reset' || scopedKnown)
      expect(fetch).toHaveBeenCalledExactlyOnceWith(room.roomId, '$older');
    else expect(fetch).not.toHaveBeenCalled();
    expect(loadCachedEventsAcrossRoomScopes).not.toHaveBeenCalled();
    expect(view.history()).toBe(history);
    expect(view.backwardToken()).toBe(backward);
    const indexed = timelines.getTimelineForEvent('$older');
    const displayed = timelines.findEventById('$older');
    if (mode === 'current' || mode === 'gesture' || reopen || (staysMounted && !scopedKnown)) {
      expect(indexed).toBeDefined();
      expect(indexed).not.toBe(live);
      expect(live.getNeighbouringTimeline(Direction.Backward)).toBeNull();
      expect(live.getEvents()).not.toContain(displayed);
      expect(room.getKnownEvent('$older')).toBeUndefined();
    }
    if (scopedKnown) await waitForView(() => expect(view?.highlight()).toBe('$older'));
    if (mode === 'current' || reopen || staysMounted) {
      expect(view.bodies()).toEqual([
        'Placeholder root',
        scrubbedEdit ? 'Edited context reply' : 'Context reply',
        'Live reply',
      ]);
      expect(view.highlight()).toBe('$older');
      expect(view.targetRevision()).toBe(targetRevision + 1);
    }
    if (staysMounted && recovery) {
      const held = scopedKnown ? room.getKnownEvent('$older') : displayed;
      expect(held?.getId()).toBe('$older');
      expect(history.split(' ')).not.toContain('$older');
      if (scopedKnown) expect(indexed).toBeFalsy();
      const cacheReads = vi.mocked(loadThreadCachedSnapshot).mock.calls.length;
      const timelineRequests = timelineRequest.mock.calls.length;
      const exactRequests = fetch.mock.calls.length;
      gesture += 1;
      await act(async () => recovery?.commit());
      expect(vi.mocked(loadThreadCachedSnapshot).mock.calls.length).toBeGreaterThan(cacheReads);
      await waitForView(() =>
        expect(view?.bodies()).toEqual(
          survivingBundle
            ? ['Placeholder root', 'Earlier saved edit', 'Live reply']
            : ['Placeholder root', 'Live reply']
        )
      );
      expect(view.highlight()).toBeFalsy();
      expect(view.history()).toBe(history);
      expect(view.backwardToken()).toBe(backward);
      expect(timelineRequest).toHaveBeenCalledTimes(timelineRequests);
      expect(fetch).toHaveBeenCalledTimes(exactRequests);
      expect(room.getKnownEvent('$older')).toBeUndefined();
      if (!scopedKnown) expect(timelines.findEventById('$older')).toBe(held);
      return;
    }
    if (reopen) {
      if (!indexed || !displayed) throw new Error('Expected the SDK to index the context reply');
      expect(history.split(' ')).not.toContain('$older');
      const attempts = timelineRequest.mock.calls.length;
      const savedRead = vi.spyOn(detachedCache, 'readDetachedCachedEvent');
      // Back disposes the rendered row, but not this tab's room, thread or SDK index.
      await view.unmount();
      if (newSaved) {
        if (standalone) {
          await saveThreadEventsToCache(sessionId, room.roomId, '$root', [edit]);
          const original = await readCachedThreadEvent(sessionId, room.roomId, '$root', '$older');
          expect(original && getSameSenderBundledEdit(original)).toBeUndefined();
          expect(
            await readCachedThreadEvent(sessionId, room.roomId, '$root', edit.event_id)
          ).toMatchObject(edit);
        } else if (compacted) {
          // A history page written by another client tab cannot update this SDK instance.
          const writer = makeReaderRoom(true, room.roomId);
          await persistRoomChunkWithPreferLive({ ...writer, sessionId, chunk: [older, edit] });
          expect(await loadCachedRoomEvent(sessionId, room.roomId, edit.event_id)).toBeUndefined();
          const saved = await readCachedThreadEvent(sessionId, room.roomId, '$root', '$older');
          expect(saved && getSameSenderBundledEdit(saved)?.event_id).toBe(edit.event_id);
          expect(
            await readCachedThreadEvent(sessionId, room.roomId, '$root', edit.event_id)
          ).toBeUndefined();
        } else {
          await saveRoomEventsToCache(sessionId, room.roomId, [withEdit(edit)]);
        }
        expect(displayed.getContent().body).toBe('Context reply');
        expect(timelines.findEventById(edit.event_id)).toBeUndefined();
      }
      if (recovery && scrubbedEdit) {
        const replacement = displayed.replacingEvent();
        expect(replacement?.getId()).toBe(edit.event_id);
        const before = await readCachedThreadEvent(sessionId, room.roomId, '$root', '$older');
        expect(before && getSameSenderBundledEdit(before)?.event_id).toBe(
          survivingBundle ? olderEdit.event_id : edit.event_id
        );
        await recovery.commit();
        recovery.stop();
        const after = await readCachedThreadEvent(sessionId, room.roomId, '$root', '$older');
        expect(after?.content?.body).toBe('Context reply');
        expect(after && getSameSenderBundledEdit(after)?.event_id).toBe(
          survivingBundle ? olderEdit.event_id : undefined
        );
        expect(displayed.replacingEvent()).toBe(replacement);
        expect(displayed.getContent().body).toBe('Edited context reply');
        expect(timelines.getTimelineForEvent('$older') === indexed).toBe(true);
        expect(live.getNeighbouringTimeline(Direction.Backward)).toBeNull();
      } else if (recovery) {
        await recovery.commit();
        recovery.stop();
        expect(displayed.isRedacted()).toBe(false);
      }
      if (mode.includes('unavailable cache')) {
        vi.mocked(loadCachedEventsAcrossRoomScopes).mockRejectedValue(
          new Error('Cache unavailable')
        );
        vi.spyOn(recallCache, 'readCachedRedactedEventIds').mockRejectedValue(
          new Error('Cache unavailable')
        );
        if (scrubbedEdit) room.redactedBundledEdits.add(edit.event_id);
      }
      connectivity.onLine = onlineReopen;
      expect(room.findTimelineEventById('$older')).toBe(displayed);
      if (mode === 'withdrawn with exact denial online reopen') {
        fetch.mockRejectedValue(new MatrixError({ errcode: 'M_FORBIDDEN' }, 403));
      } else if (mode === 'leave during exact online reopen') {
        fetch.mockImplementation(async () => {
          room.updateMyMembership(KnownMembership.Leave);
          return older;
        });
      } else if (mode === 'redacted edit with saved bundle online reopen') {
        fetch.mockRejectedValue(new ConnectionError('Offline despite navigator.onLine'));
      } else if (onlineReopen) {
        const serverEdit = exactNewerBundle
          ? serverRevision
          : exactEarlierBundle
            ? olderEdit
            : scrubbedEdit
              ? edit
              : undefined;
        fetch.mockResolvedValue(serverEdit ? withEdit(serverEdit) : older);
      }
      if (edited) {
        displayed.makeReplaced(new MatrixEvent(edit));
      }
      if (mode === 'linked reopen') {
        indexed.setNeighbouringTimeline(live, Direction.Forward);
        live.setNeighbouringTimeline(indexed, Direction.Backward);
        indexed.setPaginationToken('linked-back', Direction.Backward);
      }
      view = await mountThreadSession({ mx, room, eventId: '$older' });
      await waitForView(() => expect(view?.openSettled()).toBe(true));
      if (!onlineReopen && mode !== 'linked reopen') {
        // Wait for the access check before asserting that an unauthorized row stayed hidden.
        await waitForView(() => expect(savedRead.mock.settledResults[0]?.type).toBe('fulfilled'));
      }
      const body = exactNewerBundle
        ? serverText
        : survivingBundle || exactEarlierBundle
          ? 'Earlier saved edit'
          : edited || newSaved
            ? 'Edited context reply'
            : 'Context reply';
      if (hiddenReopen) {
        expect(view.bodies()).toEqual(['Placeholder root', 'Live reply']);
        expect(view.highlight()).toBeFalsy();
      } else {
        await waitForView(() => expect(view?.highlight()).toBe('$older'));
        expect(view.bodies()).toEqual(['Placeholder root', body, 'Live reply']);
        if (mode !== 'linked reopen' && (!onlineReopen || survivingBundle)) {
          const reads = vi.mocked(loadCachedEventsAcrossRoomScopes).mock.calls;
          expect(reads[0]).toEqual([
            sessionId,
            room.roomId,
            ['$older'],
            'interactive',
            undefined,
            true,
          ]);
          const replacementRead = [
            [sessionId, room.roomId, [edit.event_id], 'interactive', undefined, true],
          ];
          if (standalone || reads.length > 1) expect(reads.slice(1)).toEqual(replacementRead);
        }
      }
      if (mode === 'linked reopen') {
        expect(view.history().split(' ')).toContain('$older');
        expect(view.backwardToken()).toBe('linked-back');
        expect(loadCachedEventsAcrossRoomScopes).not.toHaveBeenCalled();
      } else {
        expect(view.history()).toBe(history);
        expect(view.backwardToken()).toBe(backward);
        expect(live.getNeighbouringTimeline(Direction.Backward)).toBeNull();
      }
      expect(request).toHaveBeenCalledExactlyOnceWith(room.roomId, '$older');
      expect(timelineRequest).toHaveBeenCalledTimes(attempts + Number(onlineReopen));
      // A committed original redaction rules out the retained target without an exact fetch.
      if (onlineReopen && !scrubbedOriginal)
        expect(fetch).toHaveBeenCalledExactlyOnceWith(room.roomId, '$older');
      else expect(fetch).not.toHaveBeenCalled();
      expect(room.getKnownEvent('$older')).toBeUndefined();
      expect(room.findTimelineEventById('$older')).toBe(displayed);
      if (scrubbedEdit || (newSaved && !hiddenReopen)) {
        expect(
          getLatestMessageContent(displayed, getEditedEvent('$older', displayed, timelines)).body
        ).toBe(body);
        const redact = new MatrixEvent({
          event_id: '$original-redaction',
          room_id: room.roomId,
          sender: older.sender,
          type: 'm.room.redaction',
          content: { redacts: '$older' },
          origin_server_ts: 7,
          redacts: '$older',
        });
        await act(async () => room.addLiveEvents([redact], { addToState: false }));
        expect(displayed.isRedacted()).toBe(true);
        expect(view.bodies()).toEqual(['Placeholder root', 'Live reply']);
        expect(view.highlight()).toBeFalsy();
      }
      return;
    }
    if (mode === 'current') {
      const redact = new MatrixEvent({
        event_id: '$redaction',
        room_id: room.roomId,
        sender: older.sender,
        type: 'm.room.redaction',
        content: {},
        origin_server_ts: 4,
        redacts: '$older',
      });
      await act(async () => room.addLiveEvents([redact], { addToState: false }));
      expect(displayed?.isRedacted()).toBe(true);
      expect(view.bodies()).not.toContain('Context reply');
    } else {
      expect(view.bodies()).toEqual(['Placeholder root', 'Live reply']);
      expect(view.highlight()).toBeFalsy();
    }
  } finally {
    recovery?.stop();
    view?.unmount();
    Thread.hasServerSideSupport = support;
    Thread.hasServerSideFwdPaginationSupport = forwardSupport;
  }
});

const hiddenRootCases = [
  ['no model', 404],
  ['empty model', 404],
  ['newer reply in sync', 404],
  ['SDK page available', 404],
  ['no model', 403],
  ['empty model', 403],
  ['newer reply in sync', 403],
] as const;

it.each(hiddenRootCases)(
  'shows a readable permalink to a hidden root with %s (history HTTP %i)',
  async (mode, historyStatus) => {
    const sdkPageAvailable = mode === 'SDK page available';
    const newerInSync = mode === 'newer reply in sync' || sdkPageAvailable;
    const sender = '@alice:example.org';
    const roomId = '!room:example.org';
    const older = {
      event_id: '$reply',
      room_id: roomId,
      sender,
      type: 'm.room.message',
      origin_server_ts: 1,
      content: {
        body: 'Readable reply',
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    };
    const newer = {
      ...older,
      event_id: '$newer',
      origin_server_ts: 2,
      content: { ...older.content, body: 'Newer reply' },
    };
    const requestPaths: string[] = [];
    const mx = createClient({
      baseUrl: 'https://example.org',
      userId: '@reader:example.org',
      timelineSupport: true,
      fetchFn: async (input) => {
        const path = decodeURIComponent(new URL(String(input)).pathname);
        requestPaths.push(path);
        const body = path.endsWith('/event/$reply')
          ? older
          : path.endsWith('/context/$reply')
            ? {
                event: older,
                events_before: [],
                events_after: [],
                state: [],
                start: 'before',
                end: 'after',
              }
            : sdkPageAvailable && path.endsWith('/relations/$root')
              ? { chunk: [newer, older] }
              : undefined;
        const errcode = historyStatus === 403 ? 'M_FORBIDDEN' : 'M_NOT_FOUND';
        const response = new Response(JSON.stringify(body ?? { errcode }), {
          status: body ? 200 : historyStatus,
          headers: { 'Content-Type': 'application/json' },
        });
        // fetch() supplies the endpoint URL that the SDK keeps on MatrixError.
        Object.defineProperty(response, 'url', { value: String(input) });
        return response;
      },
    });
    const room = new Room(roomId, mx, '@reader:example.org', { timelineSupport: true });
    mx.store.storeRoom(room);
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    if (sdkPageAvailable) {
      vi.mocked(loadThreadCachedSnapshot).mockRejectedValue(new Error('Cache unavailable'));
    } else vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
    const support = Thread.hasServerSideSupport;
    const forwardSupport = Thread.hasServerSideFwdPaginationSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    Thread.hasServerSideFwdPaginationSupport = FeatureSupport.Stable;
    let view: Awaited<ReturnType<typeof mountThreadSession>> | undefined;
    try {
      if (newerInSync) {
        await room.addLiveEvents([new MatrixEvent(structuredClone(newer))], { addToState: false });
      } else if (mode === 'empty model') {
        room.createThread('$root', undefined, [], false, true);
      }
      const thread = room.getThread('$root');
      expect(thread?.events.map((event) => event.getId()) ?? []).toEqual(
        newerInSync ? ['$newer'] : []
      );
      expect(thread?.rootEvent).toBeUndefined();
      view = await mountThreadSession({ mx, room, eventId: '$reply' });
      if (thread) {
        expect(requestPaths.some((path) => path.endsWith('/relations/$root'))).toBe(true);
      }
      expect(view.bodies()).toEqual(
        newerInSync ? ['Readable reply', 'Newer reply'] : ['Readable reply']
      );
      expect(view.highlight()).toBe('$reply');
      expect(room.getThread('$root')).toBe(thread);
      expect(view.tailLoaded()).toBe(newerInSync);
      if (sdkPageAvailable) {
        expect(loadThreadCachedSnapshot).toHaveBeenCalled();
        expect(view.firstTargetIndex()).toBe(0);
        expect(thread?.events.map((event) => event.getId())).toEqual(['$reply', '$newer']);
        expect(view.history()).toBe('$reply $newer');
        expect(requestPaths.some((path) => path.endsWith('/event/$reply'))).toBe(false);
        return;
      }
      if (newerInSync) {
        expect(requestPaths.some((path) => path.endsWith('/context/$reply'))).toBe(true);
      }
      expect(view.history()).toBe(newerInSync ? '$newer' : '');
      expect(requestPaths.some((path) => path.endsWith('/event/$reply'))).toBe(true);
      expect(room.getTimelineForEvent('$reply')).toBeNull();
      expect(thread?.findEventById('$reply')).toBeUndefined();

      if (newerInSync) {
        await act(() =>
          room.addLiveEvents([new MatrixEvent(structuredClone(older))], { addToState: false })
        );
        expect(thread?.findEventById('$reply')).toBeDefined();
        expect(view.history()).toBe('$reply $newer');
        expect(view.bodies()).toEqual(['Readable reply', 'Newer reply']);
      }

      const redaction = mx.getEventMapper()({
        event_id: '$redaction',
        room_id: room.roomId,
        sender,
        type: 'm.room.redaction',
        origin_server_ts: 3,
        redacts: '$reply',
        content: {},
      });
      await act(() => room.addLiveEvents([redaction], { addToState: false }));

      expect(view.bodies()).not.toContain('Readable reply');
      expect(room.findEventById('$reply')?.isRedacted()).toBe(true);
      expect(room.findEventById('$root')).toBeUndefined();
      if (mode !== 'empty model') expect(room.getThread('$root')).toBe(thread);
      expect(view.tailLoaded()).toBe(newerInSync);
    } finally {
      await view?.unmount();
      Thread.hasServerSideSupport = support;
      Thread.hasServerSideFwdPaginationSupport = forwardSupport;
    }
    expect(room.getKnownEvent('$reply')).toBeUndefined();
  }
);

it.each(['pending', 'missed'] as const)(
  "renders SDK-loaded replies while the open's history refresh stalls and storage is %s",
  async (storage) => {
    const support = Thread.hasServerSideSupport;
    const forwardSupport = Thread.hasServerSideFwdPaginationSupport;
    Thread.hasServerSideSupport = FeatureSupport.Stable;
    Thread.hasServerSideFwdPaginationSupport = FeatureSupport.Stable;
    let view: Awaited<ReturnType<typeof mountThreadSession>> | undefined;
    try {
      const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
      const room = new Room('!room:example.org', mx, '@alice:example.org', {
        timelineSupport: true,
      });
      mx.store.storeRoom(room);
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
      const rawRoot = {
        unsigned: {},
        event_id: '$root',
        room_id: room.roomId,
        sender: '@alice:example.org',
        type: 'm.room.message',
        origin_server_ts: 1,
        content: { body: 'Root', msgtype: 'm.text' },
      };
      const sidecar = (name: string) => ({
        url: `mxc://example.org/${name}`,
        'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
      });
      const rawReplies = [2, 3].map((index) => ({
        ...rawRoot,
        event_id: `$reply-${index}`,
        origin_server_ts: index * 10,
        content: {
          body: `Reply ${index}`,
          msgtype: 'm.text',
          'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
          ...(index === 3 ? sidecar('recent') : {}),
        },
      }));
      const olderReply = {
        ...rawReplies[0]!,
        event_id: '$older',
        origin_server_ts: 15,
        content: { ...rawReplies[0]!.content, ...sidecar('older'), body: 'Older reply' },
      };
      rawRoot.unsigned = {
        'm.relations': {
          'm.thread': { count: 2, current_user_participated: true, latest_event: rawReplies[1] },
        },
      };
      const root = new MatrixEvent(rawRoot);
      vi.spyOn(room, 'findEventById').mockImplementation((id) =>
        id === '$root' ? root : undefined
      );
      const thread = room.createThread('$root', root, [], false);
      thread.initialEventsFetched = true;
      thread.replayEvents = null;
      thread.timelineSet.addEventsToTimeline([root], true, false, thread.liveTimeline, null);
      // Cold start on iOS: the reply page arrives late, the SDK then indexes every reply,
      // and the open's next history page stays queued behind background thread fetches.
      const replyPage = deferred<object>();
      const historyPage = deferred<object>();
      vi.spyOn(mx, 'fetchRelations').mockImplementation(((
        _roomId: string,
        _eventId: string,
        rel: RelationType | null,
        _type: unknown,
        opts?: { dir?: Direction; from?: string }
      ) =>
        rel === RelationType.Reference
          ? Promise.resolve({ chunk: [] })
          : opts?.dir === Direction.Backward && !opts.from
            ? replyPage.promise
            : opts?.from === 'older'
              ? historyPage.promise
              : new Promise(() => {})) as never);
      if (storage === 'missed')
        vi.mocked(loadThreadCachedSnapshot).mockResolvedValueOnce(undefined);

      view = await mountThreadSession({ mx, room });
      expect(view.bodies()).not.toContain('Reply 2');
      expect(view.tailLoaded()).toBe(false);
      await act(async () =>
        replyPage.resolve({ chunk: [...rawReplies].reverse(), next_batch: 'older' })
      );

      expect(thread.events.map((event) => event.getId()).sort()).toEqual([
        '$reply-2',
        '$reply-3',
        '$root',
      ]);
      expect(mx.fetchRelations).toHaveBeenCalledWith(
        room.roomId,
        '$root',
        null,
        null,
        expect.objectContaining({ dir: Direction.Backward, from: 'older' })
      );
      expect(view.bodies()).toEqual(['Root', 'Reply 2', 'Reply 3']);
      expect(view.tailLoaded()).toBe(true);

      const warmed = () =>
        vi
          .mocked(hydrateCachedLongText)
          .mock.calls.flatMap(([, source, signal]) => (signal ? [source.mxcUri] : []));
      await vi.waitFor(() => expect(warmed()).toContain('mxc://example.org/recent'));
      expect(warmed()).not.toContain('mxc://example.org/older');
      await act(async () => historyPage.resolve({ chunk: [olderReply] }));
      expect(view.bodies()).toEqual(['Root', 'Older reply', 'Reply 2', 'Reply 3']);
      await vi.waitFor(() => expect(warmed()).toContain('mxc://example.org/older'));
    } finally {
      await view?.unmount();
      Thread.hasServerSideSupport = support;
      Thread.hasServerSideFwdPaginationSupport = forwardSupport;
    }
  }
);

it.each(['reply', 'root', 'first-page-reply', 'pending-bootstrap'] as const)(
  'renders the available %s through the real render hook while storage stays pending',
  async (mode) => {
    const support = Thread.hasServerSideSupport;
    Thread.hasServerSideSupport =
      mode === 'first-page-reply' || mode === 'pending-bootstrap'
        ? FeatureSupport.Stable
        : FeatureSupport.None;
    const mx = createClient({
      baseUrl: 'https://example.org',
      userId: '@alice:example.org',
    });
    const room = new Room('!room:example.org', mx, '@alice:example.org', { timelineSupport: true });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const rawRoot = {
      unsigned: {},
      event_id: '$root',
      room_id: room.roomId,
      sender: '@alice:example.org',
      type: 'm.room.message',
      origin_server_ts: 1,
      content: { body: 'Root', msgtype: 'm.text' },
    };
    const root = new MatrixEvent(rawRoot);
    const rawReply = {
      ...rawRoot,
      event_id: '$reply',
      origin_server_ts: 2,
      content: {
        body: 'Fetched reply',
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
      },
    };
    const reply = new MatrixEvent(rawReply);
    vi.spyOn(mx, 'fetchRoomEvent').mockImplementation(() =>
      mode === 'pending-bootstrap' ? new Promise(() => {}) : Promise.resolve(rawRoot)
    );
    // The fallback page never answers, so a rendered reply comes from the SDK's timeline.
    const relations = vi
      .spyOn(mx, 'fetchRelations')
      .mockImplementation((_roomId, _eventId, rel) =>
        rel === RelationType.Reference ? Promise.resolve({ chunk: [] }) : new Promise(() => {})
      );
    vi.spyOn(room, 'findEventById').mockImplementation((id) => (id === '$root' ? root : undefined));
    const thread =
      mode === 'reply' || mode === 'pending-bootstrap'
        ? room.createThread('$root', root, [], false)
        : undefined;
    vi.spyOn(mx, 'paginateEventTimeline').mockImplementation(async (timeline) => {
      if (mode === 'first-page-reply') {
        // The open's first page goes into the live timeline of the thread it created, root first.
        timeline.getTimelineSet().addEventsToTimeline([reply, root], true, false, timeline, null);
        return false;
      }
      if (!thread) return new Promise<boolean>(() => {});
      // The first page fills the timeline directly, without Thread.NewReply.
      thread.timelineSet.addEventsToTimeline([reply], true, false, thread.liveTimeline, null);
      return false;
    });
    vi.spyOn(mx, 'getEventTimeline').mockResolvedValue(room.getLiveTimeline());
    const persist = vi.fn();
    const beginCacheWrite = () => persist;
    let renderer!: ReactTestRenderer;
    let sdkReady = false;
    let cacheHydrated = false;
    function Harness() {
      const { session, timeline } = useRenderedThreadSession({
        mx,
        room,
        threadId: '$root',
        eventId: mode !== 'root' ? '$reply' : undefined,
        beginCacheWrite,
      });
      sdkReady = session.snapshot.open.sdkReady;
      cacheHydrated = session.snapshot.open.initialCacheHydrated;
      return <>{renderBodies(timeline.threadEvents)}</>;
    }
    try {
      await act(async () => {
        renderer = create(<Harness />);
      });
      expect(vi.mocked(loadThreadCachedSnapshot)).toHaveBeenCalled();
      if (mode === 'first-page-reply') {
        expect(room.getThread('$root')!.events).toEqual([root, reply]);
        // The live timeline holds a reply, so no fallback page is needed.
        expect(
          relations.mock.calls.filter(([, , relation]) => relation !== RelationType.Reference)
        ).toEqual([]);
      }
      if (mode === 'pending-bootstrap') {
        // The open waits for the SDK's own initialization, whose root request never returns.
        expect(mx.paginateEventTimeline).not.toHaveBeenCalled();
        await act(async () => {
          thread!.timelineSet.addEventsToTimeline([reply], true, false, thread!.liveTimeline, null);
        });
        expect(sdkReady).toBe(false);
        expect(cacheHydrated).toBe(false);
      }
      if (thread) expect(thread.events).toContain(reply);
      expect(readBodies(renderer)).toContain(mode !== 'root' ? 'Fetched reply' : 'Root');
    } finally {
      if (renderer) act(() => renderer.unmount());
      Thread.hasServerSideSupport = support;
    }
  }
);

describe('the first paint of a thread', () => {
  const tick = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });

  // Roots the client knows only from their cards: two replies each on the server, none here. As
  // notices they are no standalone roots, so the SDK bootstrap renders the relations fallback.
  const setup = (mode: 'gap' | 'sdk' | 'seed' | 'seed with silent replies' = 'gap') => {
    const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
    const room = new Room('!room:example.org', mx, '@alice:example.org', { timelineSupport: true });
    mx.store.storeRoom(room);
    const silentReplyCount = mode === 'seed with silent replies' ? 10 : 0;
    const makeRoot = (id: string) =>
      threadMessage(room.roomId, id, 1, {
        sender: '@alice:example.org',
        body: `Root ${id}`,
        msgtype: 'm.notice',
        unsigned: {
          'm.relations': { 'm.thread': { count: id === '$root' ? 2 + silentReplyCount : 2 } },
        },
      });
    const roots = new Map(['$root', '$other'].map((id) => [id, makeRoot(id)]));
    vi.spyOn(room, 'findEventById').mockImplementation((id) => roots.get(id));
    vi.spyOn(mx, 'getEventTimeline').mockResolvedValue(room.getLiveTimeline());
    const replies = [3, 2].map((ts) => ({
      event_id: `$reply-${ts}`,
      room_id: room.roomId,
      sender: '@mindroom_dev:example.org',
      type: 'm.room.message',
      origin_server_ts: ts,
      unsigned: {},
      content: {
        body: `Reply ${ts}`,
        msgtype: 'm.text',
        'm.relates_to': { rel_type: 'm.thread', event_id: '$root' },
        ...(ts === 2
          ? {
              url: 'mxc://example.org/long',
              info: { mimetype: 'application/json' },
              'io.mindroom.long_text': { version: 2, encoding: 'matrix_event_content_json' },
            }
          : {}),
      },
    }));
    const page = deferred<Awaited<ReturnType<typeof mx.fetchRelations>>>();
    const answer = () => page.resolve({ chunk: replies });
    const relations = vi
      .spyOn(mx, 'fetchRelations')
      .mockImplementation((_roomId, eventId, rel) =>
        rel === RelationType.Reference
          ? Promise.resolve({ chunk: [] })
          : eventId === '$root'
            ? page.promise
            : new Promise(() => {})
      );
    if (mode === 'gap') vi.mocked(loadThreadCachedSnapshot).mockResolvedValue(undefined);
    else {
      const root = roots.get('$root')!;
      const newest = new MatrixEvent(replies[0]);
      const long = replies[1]!;
      if (mode === 'sdk') {
        vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
        const thread = room.createThread('$root', root, [], false, true);
        thread.initialEventsFetched = true;
        // The server's count proves these replies whole, so the paint does not wait for the cache.
        thread.serverThreadSummary = { count: 2, latest_event: newest.event as IEvent };
        const plain = threadMessage(room.roomId, long.event_id, 2, {
          threadId: '$root',
          sender: long.sender,
          body: 'Reply 2',
        });
        thread.timelineSet.addEventsToTimeline(
          [newest, plain, root],
          true,
          false,
          thread.liveTimeline,
          null
        );
        thread.liveTimeline.setPaginationToken('older', Direction.Backward);
        const roomSet = room.getUnfilteredTimelineSet();
        roomSet.relations.aggregateChildEvent(
          new MatrixEvent({
            ...long,
            event_id: '$edit',
            origin_server_ts: 4,
            content: {
              'm.new_content': long.content,
              'm.relates_to': { rel_type: 'm.replace', event_id: plain.getId() },
            },
          }),
          roomSet
        );
      } else {
        room
          .getUnfilteredTimelineSet()
          .addEventsToTimeline([newest, root], true, false, room.getLiveTimeline(), null);
        // The server counts these replies, but the renderer hides the trusted agent's wakes.
        const silentReplies = Array.from(
          { length: silentReplyCount },
          (_, index) =>
            new MatrixEvent({
              ...newest.event,
              event_id: `$silent-${index}`,
              origin_server_ts: newest.getTs() + index + 1,
              content: { ...newest.getContent(), 'io.mindroom.silent_scheduled': true },
            })
        );
        saveThreadOpenSeedSnapshot(room, '$root', [new MatrixEvent(long), ...silentReplies]);
      }
    }
    const sidecar = deferred<Record<string, unknown>>();
    const finishSidecar = () => sidecar.resolve({});
    vi.mocked(hydrateCachedLongText).mockReturnValue(sidecar.promise);
    return {
      mx,
      room,
      answer,
      finishSidecar,
      sidecar,
      relations,
      source: getLongTextSource(replies[1]!.content)!,
    };
  };

  const deferUntilAfterFrame = () => {
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) =>
      setTimeout(() => frame(16), 16)
    );
    vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  };

  const addPrewarmedReply = (room: Room) => {
    const seed = getThreadOpenSeedSnapshot(room, '$root');
    saveThreadOpenSeedSnapshot(room, '$root', [
      ...seed,
      threadMessage(room.roomId, '$prewarmed', 1.5, { threadId: '$root', body: 'Prewarmed' }),
    ]);
  };

  it('reads a longer seed that arrives in the deferred open frame', async () => {
    vi.useFakeTimers();
    deferUntilAfterFrame();
    const { mx, room, source } = setup('seed');
    await hydrateLongTextSource(
      source,
      async () => JSON.stringify({ msgtype: 'm.text', body: 'Full reply' }),
      mx
    );
    const view = await mountThreadSession({ mx, room, deferWork: true });
    await tick(16);
    expect(loadThreadCachedSnapshot).not.toHaveBeenCalled();
    expect(view.bodies()).not.toContain('Prewarmed');
    addPrewarmedReply(room);
    await tick(1);
    expect(view.bodies()).toEqual(['Root $root', 'Prewarmed', 'Reply 2', 'Reply 3']);
  });

  it('holds the paint until the relations page is in and its long reply has loaded', async () => {
    const { mx, room, answer, finishSidecar } = setup();
    const view = await mountThreadSession({ mx, room });
    expect(view.bodies()).toEqual([]);
    await act(async () => answer());
    expect(view.bodies()).toEqual([]);
    expect(vi.mocked(hydrateCachedLongText).mock.calls[0]?.[1].mxcUri).toBe(
      'mxc://example.org/long'
    );
    await act(async () => finishSidecar());
    expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
  });

  it.each([
    ['sdk', false],
    ['seed', false],
    ['seed', true],
    ['seed with silent replies', true],
  ] as const)(
    'holds a gap-free %s paint for its cold tail (deferred: %s)',
    async (mode, deferWork) => {
      const { mx, room, finishSidecar, relations } = setup(mode);
      vi.useFakeTimers();
      if (deferWork) deferUntilAfterFrame();
      const view = await mountThreadSession({ mx, room, deferWork });
      expect(view.firstPaintHeld()).toBe(true);
      expect(view.bodies()).toEqual([]);
      if (deferWork) {
        await tick(16);
        expect(hydrateCachedLongText).not.toHaveBeenCalled();
        expect(view.bodies()).toEqual([]);
        addPrewarmedReply(room);
        await tick(1);
      }
      expect(loadThreadCachedSnapshot).toHaveBeenCalled();
      expect(
        relations.mock.calls.some(([, id, rel]) => id === '$root' && rel !== RelationType.Reference)
      ).toBe(true);
      expect(hydrateCachedLongText).toHaveBeenCalledExactlyOnceWith(
        mx,
        expect.objectContaining({
          mxcUri: 'mxc://example.org/long',
          owner: expect.objectContaining({ revisionId: mode === 'sdk' ? '$edit' : '' }),
        })
      );
      expect(view.bodies()).toEqual([]);
      await act(async () => finishSidecar());
      expect(view.firstPaintHeld()).toBe(false);
      expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
    }
  );

  it('ends the hold with a cache read that finds no page, before the server answers', async () => {
    const { mx, room, finishSidecar } = setup('sdk');
    room.getThread('$root')!.serverThreadSummary = undefined;
    const cacheRead = deferred<undefined>();
    vi.mocked(loadThreadCachedSnapshot).mockReturnValue(cacheRead.promise);
    vi.useFakeTimers();
    const view = await mountThreadSession({ mx, room });
    finishSidecar();
    await tick(0);
    expect(view.firstPaintHeld()).toBe(true);
    await act(async () => cacheRead.resolve(undefined));
    expect(view.firstPaintHeld()).toBe(false);
    expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
  });

  it("closes the sync gap once the open's history has loaded", async () => {
    const { mx, room, answer, finishSidecar } = setup('sdk');
    room.getThread('$root')!.serverThreadSummary = undefined;
    const old = threadMessage(room.roomId, '$old', 1.5, { threadId: '$root', body: 'Old' });
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue({
      events: [old],
      cachedPage: { events: [old.event], hasMoreBefore: false, tailLoaded: true },
    } as unknown as Awaited<ReturnType<typeof loadThreadCachedSnapshot>>);
    const release = holdUnsavedRoomCacheGap(sessionFor(mx), room.roomId);
    try {
      const view = await mountThreadSession({ mx, room });
      finishSidecar();
      expect(view.syncGap()).toBe(true);
      expect(view.showsOlder()).toBe(true);
      await act(async () => answer());
      await vi.waitFor(() => expect(view.syncGap()).toBe(false));
    } finally {
      release();
    }
  });

  it('joins the cached tail on retry before reaching the root', async () => {
    const { mx, room, finishSidecar } = setup('sdk');
    const thread = room.getThread('$root')!;
    thread.serverThreadSummary = undefined;
    const cached = threadMessage(room.roomId, '$old', 1.5, { threadId: '$root', body: 'Old' });
    const between = threadMessage(room.roomId, '$between', 1.75, { threadId: '$root' });
    vi.mocked(loadThreadCachedSnapshot).mockResolvedValue({
      events: [cached],
      cachedPage: { events: [cached.event], hasMoreBefore: true, tailLoaded: true },
    } as unknown as Awaited<ReturnType<typeof loadThreadCachedSnapshot>>);
    const paginate = vi
      .spyOn(mx, 'paginateEventTimeline')
      .mockRejectedValueOnce(new Error('Offline'));
    const release = holdUnsavedRoomCacheGap(sessionFor(mx), room.roomId);
    try {
      const view = await mountThreadSession({ mx, room });
      finishSidecar();
      expect(view.openSettled()).toBe(true);
      expect(view.syncGap()).toBe(true);

      const addPage = (event: MatrixEvent, token: string) =>
        paginate.mockImplementationOnce(async (timeline) => {
          thread.timelineSet.addEventsToTimeline([event], true, false, timeline, token);
          return true;
        });
      addPage(between, 'next');
      await act(async () => expect(await view.paginateOnePage()).toBe(true));
      expect(view.syncGap()).toBe(true);

      addPage(cached, 'older-still');
      await act(async () => expect(await view.paginateOnePage()).toBe(true));
      expect(view.syncGap()).toBe(false);
      expect(view.tailLoaded()).toBe(true);
      expect(view.backwardBoundaryConfirmed()).toBe(false);
      expect(view.showsOlder()).toBe(true);
      expect(view.backwardToken()).toBe('older-still');
    } finally {
      release();
    }
  });

  it('paints a gap-free seed immediately when the parsed tail is warm', async () => {
    const { mx, room, source } = setup('seed');
    await hydrateLongTextSource(
      source,
      async () => JSON.stringify({ msgtype: 'm.text', body: 'Full reply' }),
      mx
    );
    const view = await mountThreadSession({ mx, room });
    expect(view.firstPaintHeld()).toBe(false);
    expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
    expect(hydrateCachedLongText).not.toHaveBeenCalled();
  });

  it.each(['fails', 'hangs'] as const)(
    'paints a gap-free seed if the sidecar %s',
    async (failure) => {
      vi.useFakeTimers();
      const { mx, room, sidecar } = setup('seed');
      const view = await mountThreadSession({ mx, room });
      await tick(THREAD_FIRST_PAINT_CAP_MS - 1);
      expect(view.bodies()).toEqual([]);
      if (failure === 'fails')
        await act(async () => sidecar.reject(new Error('Sidecar unavailable')));
      else await tick(1);
      expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
      expect(hydrateCachedLongText).toHaveBeenCalledTimes(1);
    }
  );

  it('warms loaded rows without holding a targeted paint and aborts when leaving', async () => {
    const { mx, room, answer, finishSidecar } = setup();
    const view = await mountThreadSession({ mx, room, eventId: '$root' });
    try {
      await act(async () => answer());
      expect(view.bodies()).toEqual(['Root $root', 'Reply 2', 'Reply 3']);
      await vi.waitFor(() => expect(hydrateCachedLongText).toHaveBeenCalled());
      const signal = vi.mocked(hydrateCachedLongText).mock.calls[0]?.[2];
      expect(signal?.aborted).toBe(false);
      await view.switchTo('$other');
      expect(signal?.aborted).toBe(true);
    } finally {
      await view.unmount();
      finishSidecar();
    }
  });

  it.each(['gap', 'seed'] as const)(
    'does not let the thread it left release the hold of the thread it switched to (%s)',
    async (mode) => {
      vi.useFakeTimers();
      const { mx, room, answer, finishSidecar } = setup(mode);
      const view = await mountThreadSession({ mx, room });
      if (mode === 'gap') await act(async () => answer());
      expect(vi.mocked(hydrateCachedLongText)).toHaveBeenCalledTimes(1);
      expect(view.bodies()).toEqual([]);
      await view.switchTo('$other');
      await act(async () => finishSidecar());
      expect(view.bodies()).toEqual([]);
      // Its own cap lets it paint what it has.
      await tick(THREAD_FIRST_PAINT_CAP_MS);
      expect(view.bodies()).toEqual(['Root $other']);
    }
  );

  it.each(['gap', 'seed'] as const)(
    'publishes nothing when the view unmounts while the long reply loads (%s)',
    async (mode) => {
      vi.useFakeTimers();
      const { mx, room, answer, finishSidecar } = setup(mode);
      const errors = vi.spyOn(console, 'error');
      const view = await mountThreadSession({ mx, room });
      if (mode === 'gap') await act(async () => answer());
      expect(vi.mocked(hydrateCachedLongText)).toHaveBeenCalledTimes(1);
      expect(view.bodies()).toEqual([]);
      await view.unmount();
      await act(async () => finishSidecar());
      await tick(THREAD_FIRST_PAINT_CAP_MS);
      expect(errors).not.toHaveBeenCalled();
    }
  );
});
