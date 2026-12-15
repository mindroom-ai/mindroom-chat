// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import {
  ClientEvent,
  Direction,
  MatrixEvent,
  RoomEvent,
  ThreadEvent,
  type IEvent,
} from 'matrix-js-sdk';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  clearRoomCachedContent,
  loadCachedRoomEvent,
  loadLatestCachedThreadEventsBatch,
  saveThreadEventsToCache,
  saveRoomEventsToCache,
} from '../../event-store/cache/db';
import * as cacheStoreDb from '../../event-store/cache/db/cacheStoreDb';
import { revokeRoomCacheStoreWrites } from '../../event-store/cache/db/cacheStoreDb';
import { MAX_STANDALONE_ROOTS } from '../../event-store/cache/db/cacheStoreStandaloneRoots';
import { updateRoomOfflineProgress } from '../../event-store/cache/db/cacheStoreMeta';
import { persistRoomEventCacheSnapshot } from '../../event-store/cache/eventRepository';
import { createBackfillScheduler } from '../../event-store/engine/backfillScheduler';
import { createGapFillExecutor } from '../../event-store/engine/gapFillExecutor';
import {
  getRoomStandaloneRoots,
  getRoomStandaloneRootsStatus,
  loadRoomStandaloneRoots,
  subscribeRoomStandaloneRoots,
} from '../../event-store/threads/roomStandaloneRoots';
import { recordThreadLinkHistory } from '../../event-store/thread-links/threadLinkHistory';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { buildThreadRecord } from '../../event-store/threads/threadRecord';
import * as clientClose from '../../matrix/client/closeClient';
import { getThreadSummaryEventInfo } from '../../matrix/protocol/threadSummary';
import { threadRecordSearchText } from '../../event-store/threads/threadFreeText';
import {
  useThreadOverviewRelationUpdates,
  resolveCachedOverviewUpdate,
  resolveFetchedRelationOverviewUpdate,
} from './threadOverviewCacheHydration';
import { mapCachedPagesForOverview } from './threadOverviewCachedReplay';
import {
  applyThreadOverviewCachedMetadataUpdates,
  useThreadOverviewCachedMetadata,
} from './threadOverviewCacheMetadata';
import { useRoomStandaloneRoots } from './useRoomStandaloneRoots';
import { fetchAndPersistThreadContent } from '../open/threadContentPrefetch';
import { withStandaloneThreadRoots } from './useThreadIndex';
import {
  buildStandaloneIndexRecord,
  deferred,
  edit,
  openThread,
  redaction,
  tombstone,
  messages,
  roomId,
  sessionId,
  setup,
  startSyncEngine,
  text,
  userId,
  waitFor,
} from './useRoomStandaloneRoots.test.shared';

it('notifies mounted readers when the room lease is already revoked', async () => {
  const { room, request, wrapper } = setup();
  const removeListener = vi.spyOn(room, 'removeListener');
  const on = vi.spyOn(room, 'on');
  await saveRoomEventsToCache(sessionId, roomId, [text('$past', 100)], null);
  const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(result.current.standaloneRoots).toHaveLength(1));
  const onThreadDelete = on.mock.calls.filter(([name]) => name === ThreadEvent.Delete).at(-1)?.[1];
  const listener = vi.fn();
  const unsubscribe = subscribeRoomStandaloneRoots(room, listener);
  act(() => revokeRoomCacheStoreWrites(sessionId, roomId));
  await clearRoomCachedContent(sessionId, roomId);
  expect(room.getKnownEvent('$past')).toBeUndefined();
  expect(onThreadDelete).toBeDefined();
  expect(removeListener).toHaveBeenCalledWith(ThreadEvent.Delete, onThreadDelete);
  expect(listener).toHaveBeenCalledOnce();
  expect(result.current.standaloneRoots).toEqual([]);
  unsubscribe();
  expect(request).not.toHaveBeenCalled();
});

it('disposes a forgotten room catalog and unsubscribes before later cache revocation', async () => {
  const { mx, room, options } = setup();
  const unregister = vi.fn();
  const register = clientClose.onClientClose;
  vi.spyOn(clientClose, 'onClientClose').mockImplementation((client, stop) => {
    const unsubscribeClose = register(client, stop);
    return () => {
      unregister();
      unsubscribeClose();
    };
  });
  await saveRoomEventsToCache(sessionId, roomId, [text('$past', 100)], null);
  const pin = room.addKnownEvent(new MatrixEvent(text('$pin', 101)));
  await loadRoomStandaloneRoots(options);
  const listener = vi.fn();
  const unsubscribe = subscribeRoomStandaloneRoots(room, listener);
  const remove = vi.spyOn(mx, 'removeListener');
  mx.emit(ClientEvent.DeleteRoom, roomId);
  expect(room.findEventById('$past')).toBeUndefined();
  expect(room.getKnownEvent('$pin')).toBe(pin);
  expect(getRoomStandaloneRoots(room)).toEqual([]);
  expect(unregister).toHaveBeenCalledOnce();
  expect(remove).toHaveBeenCalledWith(ClientEvent.DeleteRoom, expect.any(Function));
  revokeRoomCacheStoreWrites(sessionId, roomId);
  expect(listener).toHaveBeenCalledOnce();
  unsubscribe();
});

it('disposes a closed client’s catalog without subscribing again on a late load', async () => {
  const { mx, room, options } = setup();
  const onRevoke = vi.fn<(id?: string) => void>();
  const subscribe = cacheStoreDb.subscribeCacheStoreRevocation;
  const subscriptions = vi.spyOn(cacheStoreDb, 'subscribeCacheStoreRevocation');
  subscriptions.mockImplementation((id, dispose) =>
    subscribe(id, onRevoke.mockImplementation(dispose))
  );
  await saveRoomEventsToCache(sessionId, roomId, [text('$past', 100)], null);
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRoots(room)).toHaveLength(1);

  clientClose.closeClient(mx);
  expect(getRoomStandaloneRoots(room)).toEqual([]);
  expect(room.getKnownEvent('$past')).toBeUndefined();
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRoots(room)).toEqual([]);
  expect(subscriptions).toHaveBeenCalledOnce();
  revokeRoomCacheStoreWrites(sessionId, roomId);
  expect(onRevoke).not.toHaveBeenCalled();
});

it.each(['matching', 'different', 'cached replacement'] as const)(
  'indexes only the witnessed body of a reused cached root (%s)',
  async (source) => {
    const { mx, room, request, options } = setup();
    mx.store.storeRoom(room);
    room.updateMyMembership('join');
    onTestFinished(recordThreadLinkHistory(mx));
    mx.emit(ClientEvent.Event, new MatrixEvent(text('$target', 90)));
    const root = text('$cached', 100);
    const citation = `See https://matrix.to/#/${roomId}/$target`;
    root.content.body = source === 'cached replacement' ? 'No reference' : citation;
    const cached =
      source === 'cached replacement'
        ? { ...root, unsigned: { 'm.relations': { 'm.replace': edit(root.event_id, citation) } } }
        : root;
    await saveRoomEventsToCache(sessionId, roomId, [cached], 'edge');
    room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
    const links = () => threadLinkIndex(mx).connections({ roomId, threadId: '$target' });
    let restored: MatrixEvent | undefined;
    request.mockImplementationOnce(async () => {
      restored = room.getKnownEvent(root.event_id);
      expect(restored?.getContent().body).toBe(citation);
      expect(links()).toEqual([]);
      const remote = structuredClone(root);
      if (source === 'different') remote.content.body += ' (different)';
      return { start: 'edge', chunk: [remote] };
    });
    await loadRoomStandaloneRoots(options);
    expect(request).toHaveBeenCalledOnce();
    expect(restored).toBeDefined();
    expect(room.getKnownEvent(root.event_id)).toBe(restored);
    expect(links()).toHaveLength(source === 'matching' ? 1 : 0);
  }
);

it('merges a remote edit and drops held roots on tombstones or thread summaries', async () => {
  const { room, options, request, commit } = setup();
  const root = text('$root', 100);
  const threaded = text('$threaded', 90);
  await saveRoomEventsToCache(sessionId, roomId, [root], 'edge');
  let bodyBeforeTombstone: unknown;
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  request
    .mockResolvedValueOnce({ start: 'edge', end: 'edit', chunk: [root, threaded] })
    .mockResolvedValueOnce({
      start: 'edit',
      end: 'tombstone',
      chunk: [{ ...root, unsigned: { 'm.relations': { 'm.replace': edit('$root', 'Edited') } } }],
    })
    .mockImplementationOnce(async () => {
      bodyBeforeTombstone = room.getKnownEvent('$root')?.getContent().body;
      return {
        start: 'tombstone',
        chunk: [
          tombstone(root),
          { ...threaded, unsigned: { 'm.relations': { 'm.thread': { count: 1 } } } },
        ],
      };
    });
  await loadRoomStandaloneRoots(options);
  expect(bodyBeforeTombstone).toBe('Edited');
  expect(getRoomStandaloneRoots(room)).toEqual([]);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');

  commit();
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRoots(room)).toEqual([]);
  expect(request).toHaveBeenCalledTimes(3);
});

it.each(['server tombstone', 'held root'] as const)(
  'preserves surviving replies when discovery maps a %s',
  async (mode) => {
    const { room, request, options } = setup();
    const rootId = '$redacted-root';
    const reply = {
      ...text('$reply', 130),
      content: {
        msgtype: 'm.text',
        body: 'surviving reply',
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      },
    };
    const bundle = { count: 1, latest_event: reply };
    const original = text(rootId, 100);
    if (mode === 'held root') await saveRoomEventsToCache(sessionId, roomId, [original], 'edge');
    const removed = tombstone(original);
    const raw = {
      ...removed,
      unsigned: { ...removed.unsigned, 'm.relations': { 'm.thread': bundle } },
    };
    room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
    let before: MatrixEvent | undefined;
    request.mockImplementationOnce(async () => {
      before = room.getKnownEvent(rootId);
      if (mode === 'held root') expect(before?.isRedacted()).toBe(false);
      return { start: 'edge', chunk: [raw] };
    });
    await loadRoomStandaloneRoots(options);
    const held = room.getKnownEvent(rootId)!;
    if (mode === 'held root') expect(held).toBe(before);
    expect(held.isRedacted()).toBe(true);
    expect(held.getUnsigned()['m.relations']?.['m.thread']).toEqual(bundle);
    await persistRoomEventCacheSnapshot({ sessionId, room, events: [held] }).write;
    const saved = await loadCachedRoomEvent(sessionId, roomId, rootId);
    expect(saved?.unsigned?.['m.relations']?.['m.thread']).toEqual(bundle);
  }
);

it.each(['one page', 'automatic pages', 'manual pages', 'already discovered root'] as const)(
  'applies an unbundled edit found on %s without placing or caching it',
  async (paging) => {
    const { mx, room, request, options } = setup();
    mx.store.storeRoom(room);
    room.updateMyMembership('join');
    onTestFinished(recordThreadLinkHistory(mx));
    mx.emit(ClientEvent.Event, new MatrixEvent(text('$target', 90)));
    const root = { ...text('$question', 100), content: { msgtype: 'm.text', body: 'Monday' } };
    const body = `See https://matrix.to/#/${roomId}/$target`;
    const replacement = edit(root.event_id, body);
    room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
    let existing: MatrixEvent | undefined;
    if (paging === 'already discovered root') {
      request
        .mockResolvedValueOnce({ start: 'edge', end: 'edit', chunk: [root] })
        .mockResolvedValueOnce({ start: 'edit', chunk: [replacement] });
      const rendered = vi.fn();
      const stop = subscribeRoomStandaloneRoots(room, rendered);
      onTestFinished(() => {
        stop();
      });
      await loadRoomStandaloneRoots(options, true);
      await waitFor(() => expect(rendered).toHaveBeenCalled());
      existing = room.getKnownEvent(root.event_id);
      expect(existing).toBeDefined();
      expect(threadLinkIndex(mx).connections({ roomId, threadId: '$target' })).toEqual([]);
      await loadRoomStandaloneRoots(options, true);
    } else if (paging === 'one page')
      request.mockResolvedValueOnce({ start: 'edge', chunk: [replacement, root] });
    else
      request
        .mockResolvedValueOnce({ start: 'edge', end: 'older', chunk: [replacement] })
        .mockResolvedValueOnce({ start: 'older', chunk: [root] });
    if (paging === 'manual pages') {
      await loadRoomStandaloneRoots(options, true);
      expect(request).toHaveBeenCalledTimes(1);
      expect(getRoomStandaloneRootsStatus(room)).toBe('partial');
      expect(getRoomStandaloneRoots(room)).toEqual([]);
      await loadRoomStandaloneRoots(options, true);
      expect(request.mock.calls.map(([, from]) => from)).toEqual(['edge', 'older']);
    } else if (paging !== 'already discovered root') await loadRoomStandaloneRoots(options);
    const cards = withStandaloneThreadRoots([], room, [], getRoomStandaloneRoots(room), () => true);
    expect(cards.map(({ event }) => [event.getId(), event.getContent().body])).toEqual([
      [root.event_id, body],
    ]);
    if (existing) expect(cards[0]?.event).toBe(existing);
    expect(threadLinkIndex(mx).connections({ roomId, threadId: '$target' })).toMatchObject([
      { evidence: [{ kind: 'reference', there: root.event_id }] },
    ]);
    for (const id of [root.event_id, replacement.event_id]) {
      expect(room.findTimelineEventById(id)).toBeUndefined();
      expect(await loadCachedRoomEvent(sessionId, roomId, id)).toBeUndefined();
    }
    expect(room.getLiveTimeline().getEvents()).toEqual([]);
  }
);

it('reconciles edits and redactions in committed gap pages for a remote-only root', async () => {
  const { room, mx, options, request, commit } = setup();
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  request.mockResolvedValueOnce({ start: 'edge', chunk: [text('$detached', 100)] });
  await loadRoomStandaloneRoots(options);
  const executor = createGapFillExecutor({
    mx,
    sessionId,
    scheduler: createBackfillScheduler({ mx }),
    canSavePage: async () => true,
    pageAllowance: () => 200,
    reservePage: () => ({ limit: 200, settle: () => undefined }),
    onRoomRecovered: (_roomId, events) => commit(events),
  });
  const roomRedaction = vi.fn();
  room.on(RoomEvent.Redaction, roomRedaction);
  const recover = (token: string, event: IEvent) => {
    request.mockResolvedValueOnce({ start: token, chunk: [event] });
    executor.enqueue({
      roomId,
      reason: 'limited-sync',
      markedAt: event.origin_server_ts,
      prevBatch: token,
    });
  };
  try {
    recover('edit-gap', edit('$detached', 'Recovered edit'));
    await waitFor(() =>
      expect(room.getKnownEvent('$detached')?.getContent().body).toBe('Recovered edit')
    );
    recover('redaction-gap', redaction('$detached'));
    await waitFor(() => expect(getRoomStandaloneRoots(room)).toEqual([]));
    expect(room.findEventById('$detached')?.isRedacted()).toBe(true);
    expect(room.getTimelineForEvent('$detached')).toBeNull();
    expect(roomRedaction).not.toHaveBeenCalled();
  } finally {
    executor.stop();
  }
});

it('does not retain a pending redaction after the SDK reverses it', () => {
  const { room } = setup();
  const rootId = '$root';
  const rootEvent = new MatrixEvent(text(rootId, 100));
  rootEvent.markLocallyRedacted(new MatrixEvent(redaction(rootId)));
  const pending = resolveFetchedRelationOverviewUpdate({ room, rootId, rootEvent, events: [] });
  rootEvent.unmarkLocallyRedacted();
  const record = buildThreadRecord({
    room,
    threadRootId: rootId,
    threadRootEvent: rootEvent,
    history: pending,
  });
  expect(record.presentation.rootPreviewText).toBe('Sample question');
});

const readOverview = async (
  room: ReturnType<typeof setup>['room'],
  rootId: string,
  events: IEvent[],
  question: IEvent,
  heldRootEditId?: string
) => {
  await saveThreadEventsToCache(sessionId, roomId, rootId, events, question);
  const held = heldRootEditId ? new Map([[rootId, heldRootEditId]]) : undefined;
  const pages = await loadLatestCachedThreadEventsBatch(sessionId, roomId, [rootId], 32, held);
  const cachedPage = pages.get(rootId)!;
  const mapper = await mapCachedPagesForOverview(
    room.client,
    room,
    new Map([[rootId, cachedPage]]),
    new AbortController().signal
  );
  return resolveCachedOverviewUpdate({ room, rootId, cachedPage, mapper, heldRootEditId })!;
};

it.each(['notice', 'replacement'])(
  'filters a removed title %s before ranking or publishing alternatives',
  async (kind) => {
    const { room, mx } = setup();
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const rootId = '$root';
    const notice = (id: string, body: string, ts: number) =>
      new MatrixEvent({
        ...text(id, ts),
        content: {
          msgtype: 'm.notice',
          body,
          'io.mindroom.thread_summary': true,
          'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
        },
      });
    const retired = notice('$title', 'Retired title', 120);
    const other = notice('$other', 'Retained title', 110);
    const root = text(rootId, 100);
    await room.addLiveEvents([new MatrixEvent(root), retired], {
      addToState: false,
      fromCache: true,
    });
    const change: IEvent = edit('$title', 'Retired title');
    change.content['m.new_content'] = retired.getContent();
    if (kind === 'replacement') retired.makeReplaced(new MatrixEvent(change));
    expect(room.findEventById('$title')).toBe(retired);
    const update = await readOverview(
      room,
      rootId,
      [tombstone(kind === 'notice' ? (retired.event as IEvent) : change), other.event as IEvent],
      root
    );
    const writer = vi.fn();
    const { result } = renderHook(() => {
      const cachedMetadata = useThreadOverviewCachedMetadata(room, sessionId);
      const apply = useThreadOverviewRelationUpdates({
        sessionId,
        cachedMetadata,
        onStoreThreadSummary: writer,
      });
      return { cachedMetadata, apply };
    });
    act(() => result.current.cachedMetadata.applyUpdates([update]));
    const history = result.current.cachedMetadata.rows.get(rootId);
    const summaryInfo = getThreadSummaryEventInfo(retired);
    const record = buildThreadRecord({
      room,
      threadRootId: rootId,
      history,
      summaryInfo,
      fallbackSummaryInfo: getThreadSummaryEventInfo(other),
    });
    expect.soft(threadRecordSearchText(record)).not.toContain('Retired title');
    expect.soft(record.presentation.summaryText).toBe('Retained title');
    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({
      chunk: [other.event as IEvent, retired.event as IEvent],
    });
    await act(async () => {
      await fetchAndPersistThreadContent({
        room,
        mx,
        threadId: rootId,
        scheduler: createBackfillScheduler({ mx }),
        priority: 2,
        beginThreadCacheWrite: () => vi.fn(),
        onApplyThreadRelations: result.current.apply,
      });
    });
    expect(writer).toHaveBeenCalledWith(rootId, getThreadSummaryEventInfo(other));
    expect(writer).toHaveBeenCalledOnce();
  }
);

it.each(['root', 'edit'])('keeps a warm %s after SDK rejection', async (target) => {
  const { room } = setup();
  const rootId = '$root';
  const root = text(rootId, 100);
  const replacement = edit(rootId, 'Valid edited title');
  const edited = { ...root, unsigned: { 'm.relations': { 'm.replace': replacement } } };
  const targetId = target === 'root' ? rootId : replacement.event_id;
  const rejected = redaction(targetId, '@other:elsewhere.org');
  const held = new MatrixEvent(structuredClone(rejected));
  await room.addLiveEvents([new MatrixEvent(root), new MatrixEvent(replacement), held], {
    addToState: false,
    fromCache: false,
  });
  expect(held.getAssociatedId()).toBeUndefined();
  const warm = await readOverview(room, rootId, [], edited);
  expect(warm.root?.edit?.eventId).toBe(replacement.event_id);
  const update = await readOverview(room, rootId, [rejected], root, replacement.event_id);
  expect.soft(update.removed).toBeUndefined();
  const rows = applyThreadOverviewCachedMetadataUpdates(room, new Map(), [warm, update]);
  expect(rows.get(rootId)?.root?.text).toBe('Valid edited title');
});

it('does not promote unconfirmed cache redactions or pending echoes to removals', () => {
  const { room } = setup();
  const rootId = '$root';
  const unconfirmed = resolveCachedOverviewUpdate({
    room,
    rootId,
    mapper: room.client.getEventMapper(),
    cachedPage: { events: [redaction('$unmarked')], hasMoreBefore: false },
  });
  expect(unconfirmed?.removed).toBeUndefined();
  const pending = new MatrixEvent({ ...redaction(rootId), event_id: '~pending' });
  expect(
    resolveFetchedRelationOverviewUpdate({ room, rootId, events: [pending] }).removed
  ).toBeUndefined();
});

it.each(['$root', '$reply', '$edit-$root', '$edit-$reply', 'compacted', 'v11'])(
  'keeps the offline tombstone for %s ahead of stale SDK and history copies without installing it',
  async (source) => {
    const removed = source.startsWith('$') ? source : '$edit-$reply';
    const { room, mx } = setup();
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const rootId = '$root';
    const question = text(rootId, 100);
    const answer = {
      ...text('$reply', 110),
      content: {
        msgtype: 'm.text',
        body: 'Sample answer',
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      },
    };
    const root = new MatrixEvent(question);
    const reply = new MatrixEvent(answer);
    await room.addLiveEvents([root, reply], { addToState: false, fromCache: true });
    const target = removed.endsWith(rootId) ? root : reply;
    const change = edit(target.getId()!, 'Withdrawn');
    target.makeReplaced(new MatrixEvent(change));
    const before = buildThreadRecord({ room, threadRootId: rootId });
    expect(threadRecordSearchText(before)).toContain('Withdrawn');
    const stale = resolveFetchedRelationOverviewUpdate({
      room,
      rootId,
      rootEvent: root,
      events: [reply],
    });
    const events = [removed === '$reply' ? tombstone(answer) : answer];
    if (source === 'compacted') events.push(redaction(removed));
    else if (source === 'v11')
      events.push({ ...redaction(removed), redacts: undefined, content: { redacts: removed } });
    else if (removed === change.event_id) events.push(tombstone(change));
    const update = await readOverview(
      room,
      rootId,
      events,
      removed === rootId ? tombstone(question) : question
    );
    const rows = applyThreadOverviewCachedMetadataUpdates(room, new Map(), [stale, update, stale]);
    const history = rows.get(rootId)!;
    expect.soft(history.removed).toEqual([removed]);
    expect.soft(history.reply?.text).not.toBe('Withdrawn');
    expect(history.root?.text).not.toBe('Withdrawn');
    const record = buildThreadRecord({ room, threadRootId: rootId, history });
    expect(threadRecordSearchText(record)).not.toContain('Withdrawn');
    expect(record.presentation.rootPreviewText).toBe(
      removed === rootId ? undefined : 'Sample question'
    );
    expect(record.presentation.latestReplyPreviewText).toBe(
      removed === '$reply' ? undefined : 'Sample answer'
    );
    expect(target.isRedacted()).toBe(false);
    expect(target.getContent().body).toBe('Withdrawn');
  }
);

it('re-reads updated cache rows and drops tombstones without dropping older scanned roots', async () => {
  const { room, request, wrapper, commit } = setup();
  const cached = text('$cached', 100);
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  await saveRoomEventsToCache(sessionId, roomId, [cached], 'edge');
  request.mockResolvedValueOnce({ start: 'edge', chunk: [text('$older', 50)] });
  const { result } = renderHook(() => useRoomStandaloneRoots(room, true), { wrapper });
  await waitFor(() => expect(result.current.standaloneRoots).toHaveLength(2));
  await saveRoomEventsToCache(sessionId, roomId, [
    {
      ...cached,
      unsigned: { 'm.relations': { 'm.replace': edit('$cached', 'Revised cache body') } },
    },
  ]);
  act(() => commit([]));
  await waitFor(() =>
    expect(result.current.standaloneRoots[0]?.getContent().body).toBe('Revised cache body')
  );
  await saveRoomEventsToCache(sessionId, roomId, [
    { ...cached, content: {}, unsigned: { redacted_because: redaction('$cached') } },
  ]);
  act(() => commit([]));
  await waitFor(() =>
    expect(result.current.standaloneRoots.map((event) => event.getId())).toEqual(['$older'])
  );
});

it('reconciles SDK edits, detached redactions, and thread replies without a mounted reader', async () => {
  const { mx, room, request, options } = setup();
  const engine = startSyncEngine(mx, room);
  try {
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const target = text('$target', 100);
    const deleted = text('$deleted', 110);
    room.getLiveTimeline().setPaginationToken('live-edge', Direction.Backward);
    request.mockResolvedValueOnce({ start: 'live-edge', chunk: [target, deleted] });
    await loadRoomStandaloneRoots(options);
    expect(room.getTimelineForEvent('$deleted')).toBeNull();
    expect(room.findEventById('$deleted')).toBe(room.getKnownEvent('$deleted'));
    expect(room.getKnownEvent('$deleted')).toBeDefined();

    const roomRedaction = vi.fn();
    room.on(RoomEvent.Redaction, roomRedaction);
    const deliver = async (event: MatrixEvent) => {
      await room.addLiveEvents([event], { addToState: false });
      // SyncApi emits ClientEvent.Event after Room.addLiveEvents has routed the sync chunk.
      mx.emit(ClientEvent.Event, event);
    };
    const other = '@visitor:elsewhere.org';
    room.currentState.setStateEvents([
      new MatrixEvent({
        ...text('$member', 1),
        type: 'm.room.member',
        state_key: other,
        sender: other,
        content: { membership: 'join' },
      }),
      new MatrixEvent({
        ...text('$power', 2),
        type: 'm.room.power_levels',
        state_key: '',
        content: { redact: 50, users_default: 0 },
      }),
    ]);
    const unauthorized = new MatrixEvent(redaction('$deleted', other));
    await deliver(unauthorized);
    expect(unauthorized.getAssociatedId()).toBeUndefined();
    expect(room.getKnownEvent('$deleted')).toBeDefined();
    const pin = new MatrixEvent(structuredClone(deleted));
    const pinnedEntries = () => withStandaloneThreadRoots([], room, [pin], [], () => true);
    expect(pinnedEntries().map(({ event }) => event.getId())).toEqual(['$deleted']);
    await deliver(new MatrixEvent(redaction('$deleted')));
    expect(pin.isRedacted()).toBe(false);
    expect(pinnedEntries()).toEqual([]);
    expect(roomRedaction).toHaveBeenCalledOnce();
    expect(getRoomStandaloneRoots(room).map((event) => event.getId())).toEqual(['$target']);
    expect(room.getKnownEvent('$deleted')?.isRedacted()).toBe(true);

    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(target);
    const content = { msgtype: 'm.text', body: 'Revised sample' };
    await deliver(
      new MatrixEvent({
        ...text('$edit', 125),
        content: {
          ...content,
          'm.new_content': content,
          'm.relates_to': { rel_type: 'm.replace', event_id: '$target' },
        },
      })
    );
    expect(room.getKnownEvent('$target')?.getContent().body).toBe('Revised sample');
    await deliver(
      new MatrixEvent({
        ...text('$reply', 130),
        content: { ...content, 'm.relates_to': { rel_type: 'm.thread', event_id: '$target' } },
      })
    );
    expect(room.getThread('$target')).toBeDefined();
    expect(getRoomStandaloneRoots(room)).toEqual([]);
  } finally {
    engine.stop();
  }
});

it('keeps a tombstone received by an empty catalog without spending the active root budget', async () => {
  const { room, options, request } = setup();
  const root = text('$deleted', 10);
  await saveRoomEventsToCache(sessionId, roomId, messages(MAX_STANDALONE_ROOTS - 1), 'edge');
  room.getLiveTimeline().setPaginationToken('edge', Direction.Backward);
  request
    .mockResolvedValueOnce({
      start: 'edge',
      end: 'last',
      chunk: [{ ...root, content: {}, unsigned: { redacted_because: redaction(root.event_id) } }],
    })
    .mockResolvedValueOnce({ start: 'last', chunk: [root, text('$undiscovered', 5)] });
  await loadRoomStandaloneRoots(options);
  expect(room.getKnownEvent(root.event_id)?.isRedacted()).toBe(true);
  expect(getRoomStandaloneRootsStatus(room)).toBe('complete');
  expect(getRoomStandaloneRoots(room)).toHaveLength(MAX_STANDALONE_ROOTS);
  expect(getRoomStandaloneRoots(room).at(-1)?.getId()).toBe('$undiscovered');
});

const replier = '@replier:example.org';

it('retains cached reply metadata for an answered room-scope root before threads load', async () => {
  const { room, options } = setup();
  const rootId = '$answered';
  const replyTs = 40;
  await saveRoomEventsToCache(sessionId, roomId, [text(rootId, 30)], null);
  await loadRoomStandaloneRoots(options);
  const roots = getRoomStandaloneRoots(room);
  expect(roots.map((root) => root.getId())).toEqual([rootId]);
  expect(roots[0]?.getUnsigned()['m.relations']?.['m.thread']).toBeUndefined();
  expect(room.getThread(rootId)).toBeNull();

  const record = buildStandaloneIndexRecord(rootId, roots, {
    room,
    cachedMetadata: {
      rows: new Map([
        [
          rootId,
          {
            messageCount: 1,
            activity: replyTs,
            reply: { eventId: '$reply', senderId: replier, ts: replyTs, text: 'Cached reply' },
          },
        ],
      ]),
    },
    fallbackParticipantMap: new Map([[rootId, [replier]]]),
  });
  expect(record?.status).toMatchObject({ replyCount: 1, lastActivityTs: replyTs });
  expect(record?.presentation).toMatchObject({
    latestReplyPreviewText: 'Cached reply',
    latestReplyTs: replyTs,
    lastSenderId: replier,
    replyParticipantIds: [replier],
    participantIds: [replier, userId],
  });
});

it.each(['mounted', 'unmounted'])(
  'adopts a thread after last-reply redaction with Compact %s, including after a cache reread',
  async (compact) => {
    const { mx, room, request, wrapper, options, commit } = setup();
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    const rootId = '$older';
    const reply = (id: string, ts: number, body = 'Sample reply') =>
      new MatrixEvent({
        ...text(id, ts),
        sender: replier,
        content: {
          msgtype: 'm.text',
          body,
          'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
        },
      });
    const lastReply = reply('$last-reply', 40);
    const root = {
      ...text(rootId, 30),
      unsigned: {
        'm.relations': {
          'm.thread': {
            count: 1,
            latest_event: lastReply.event,
            'io.mindroom.latest_reply': lastReply.event,
          },
        },
      },
    };
    await saveRoomEventsToCache(sessionId, roomId, [root], null);
    await updateRoomOfflineProgress(sessionId, roomId, { exhausted: true });
    vi.spyOn(mx, 'fetchRoomEvent').mockResolvedValue(root);
    vi.spyOn(mx, 'getOrCreateFilter').mockResolvedValue('thread-filter');
    request.mockResolvedValueOnce({ start: '', chunk: [structuredClone(root)] });
    await room.fetchRoomThreads();
    request.mockClear();
    const thread = room.getThread(rootId)!;
    thread.addEvents([mx.getEventMapper()({ ...lastReply.event })], false);
    expect(thread.length).toBe(1);
    expect(room.findEventById('$last-reply')?.threadRootId).toBe(rootId);
    const onDelete = vi.fn();
    room.on(ThreadEvent.Delete, onDelete);
    const mountCompact = () =>
      renderHook(
        () => ({
          ...useRoomStandaloneRoots(room, true),
          cachedMetadata: useThreadOverviewCachedMetadata(room, sessionId),
        }),
        { wrapper }
      );
    const first = mountCompact();
    await waitFor(() => expect(first.result.current.settled).toBe(true));
    expect(first.result.current.standaloneRoots).toEqual([]);
    expect(room.getUnfilteredTimelineSet().findEventById(rootId)).toBeUndefined();
    const before = thread.rootEvent?.getUnsigned()['m.relations'];
    expect(before?.['m.thread']).toBeDefined();
    act(() =>
      first.result.current.cachedMetadata.applyUpdates([
        {
          rootId,
          reply: {
            eventId: '$last-reply',
            text: 'Sample reply',
            ts: lastReply.getTs(),
            senderId: replier,
          },
          activity: lastReply.getTs(),
          messageCount: 1,
        },
      ])
    );
    if (compact === 'unmounted') first.unmount();

    const redactLastReply = redaction('$last-reply', replier);
    await act(async () => {
      await room.addLiveEvents([new MatrixEvent(redactLastReply)], { addToState: false });
    });
    expect(onDelete.mock.calls[0]?.[0]).toBe(thread);
    expect(room.getThread(rootId)).toBeNull();
    expect(before?.['m.thread']).toBeDefined();
    expect(thread.rootEvent?.getUnsigned()['m.relations']?.['m.thread']).toBeUndefined();
    const { result } = compact === 'unmounted' ? mountCompact() : first;
    const checkRecord = () => {
      const { cachedMetadata, standaloneRoots } = result.current;
      expect(standaloneRoots).toEqual([thread.rootEvent]);
      expect(cachedMetadata.rows.get(rootId)?.reply?.text).toBe('Sample reply');
      const record = buildStandaloneIndexRecord(rootId, standaloneRoots, {
        room,
        fallbackReplyCountMap: new Map([[rootId, 1]]),
        cachedMetadata,
        fallbackParticipantMap: new Map([[rootId, [replier]]]),
      });
      expect(record?.status).toMatchObject({
        isKnownThreadRoot: true,
        replyCount: 0,
        lastActivityTs: root.origin_server_ts,
      });
      expect(record?.presentation.messageCount).toBe(0);
      expect(record?.presentation.latestReplyPreviewText).toBeUndefined();
      expect(record?.presentation.latestReplyTs).toBeUndefined();
      expect(record?.presentation.lastSenderId).not.toBe(replier);
      expect(record?.presentation.participantIds).not.toContain(replier);
      expect(record?.presentation.peopleIds).not.toContain(replier);
    };
    await waitFor(checkRecord);

    await saveRoomEventsToCache(sessionId, roomId, [redactLastReply]);
    expect(
      (await loadCachedRoomEvent(sessionId, roomId, rootId))?.unsigned?.['m.relations']?.[
        'm.thread'
      ]?.count
    ).toBe(0);
    await act(async () => {
      commit();
      await loadRoomStandaloneRoots(options);
    });
    await waitFor(checkRecord);
    expect(request).not.toHaveBeenCalled();

    vi.spyOn(mx, 'fetchRelations').mockResolvedValue({ chunk: [] });
    await act(async () => {
      await openThread(room, mx, rootId);
    });
    expect(room.getThread(rootId)?.length).toBe(0);
    expect(room.getThread(rootId)?.replyToEvent).toBeFalsy();
    checkRecord();

    await act(async () => {
      await room.addLiveEvents([reply('$new-reply', 150, 'New reply')], { addToState: false });
    });
    await waitFor(() => expect(room.getThread(rootId)?.length).toBeGreaterThan(0));
    await waitFor(() => expect(result.current.standaloneRoots).toEqual([]));
    const answered = buildThreadRecord({ room, threadRootId: rootId });
    expect(answered.status.replyCount).toBe(1);
    expect(answered.presentation.latestReplyPreviewText).toBe('New reply');
  }
);

it('discards a stranded preview from a zero-count cached thread bundle on cold load', async () => {
  const { room, request, options } = setup();
  const rootId = '$older';
  const stale = text('$deleted-reply', 40);
  stale.content = {
    msgtype: 'm.text',
    body: 'Deleted preview',
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
  };
  await saveRoomEventsToCache(
    sessionId,
    roomId,
    [
      {
        ...text(rootId, 30),
        unsigned: {
          'm.relations': { 'm.thread': { count: 0, 'io.mindroom.latest_reply': stale } },
        },
      },
    ],
    null
  );
  await loadRoomStandaloneRoots(options);
  const root = room.getKnownEvent(rootId);
  expect(root?.getId()).toBe(rootId);
  expect(root?.getUnsigned()['m.relations']?.['m.thread']).toBeUndefined();
  const record = buildThreadRecord({ room, threadRootId: rootId, threadRootEvent: root! });
  expect(record.presentation.messageCount).toBe(0);
  expect(record.presentation.latestReplyPreviewText ?? '').not.toContain('Deleted preview');
  expect(request).not.toHaveBeenCalled();
});

it('retains a deferred edit when the last reader aborts during decryption', async () => {
  const { mx, room, request, options } = setup();
  const controller = new AbortController();
  const original = text('$older', 100);
  const replacement = edit(original.event_id, 'Edited before discovery');
  const ciphertext = {
    ...replacement,
    type: 'm.room.encrypted',
    content: { ciphertext: 'sample', 'm.relates_to': replacement.content['m.relates_to'] },
  };
  const started = deferred<void>();
  const resume = deferred<void>();
  const decrypt = async (event: MatrixEvent) => {
    event['setClearData']({ clearEvent: { type: replacement.type, content: replacement.content } });
  };
  vi.spyOn(mx, 'decryptEventIfNeeded')
    .mockImplementationOnce(async (event) => {
      started.resolve();
      await resume.promise;
      await decrypt(event);
    })
    .mockImplementation(decrypt);
  room.getLiveTimeline().setPaginationToken('edits', Direction.Backward);
  request
    .mockResolvedValueOnce({ start: 'edits', end: 'target', chunk: [ciphertext] })
    .mockResolvedValue({ start: 'target', chunk: [original] });
  const scan = loadRoomStandaloneRoots({ ...options, signal: controller.signal });
  await started.promise;
  controller.abort();
  resume.resolve();
  await scan;
  expect(room.getKnownEvent(original.event_id)?.getContent().body).toBe(original.content.body);
  await loadRoomStandaloneRoots(options);
  expect(request.mock.calls.map(([, from]) => from)).toEqual(['edits', 'target', 'target']);
  await waitFor(() =>
    expect(room.getKnownEvent(original.event_id)?.getContent().body).toBe('Edited before discovery')
  );
});

it('drops a deferred edit once its target is observed to be a thread reply', async () => {
  const { mx, room, request, options } = setup();
  const target = text('$reply', 100);
  const replacement = edit(target.event_id, 'Reply edit');
  const encryptedEdit = {
    ...replacement,
    type: 'm.room.encrypted',
    content: { ciphertext: 'sample', 'm.relates_to': replacement.content['m.relates_to'] },
  };
  const decrypt = vi.spyOn(mx, 'decryptEventIfNeeded').mockResolvedValue(undefined);
  room.getLiveTimeline().setPaginationToken('edits', Direction.Backward);
  request
    .mockResolvedValueOnce({ start: 'edits', end: 'reply', chunk: [encryptedEdit] })
    .mockResolvedValueOnce({
      start: 'reply',
      end: 'stale',
      chunk: [
        {
          ...target,
          content: {
            ...target.content,
            'm.relates_to': { rel_type: 'm.thread', event_id: '$other-root' },
          },
        },
      ],
    })
    // An inconsistent duplicate must not pull a previously rejected target's edit into the catalog.
    .mockResolvedValueOnce({ start: 'stale', chunk: [target] });
  await loadRoomStandaloneRoots(options);
  expect(getRoomStandaloneRoots(room).map((event) => event.getId())).toEqual([target.event_id]);
  expect(decrypt).not.toHaveBeenCalled();
});
