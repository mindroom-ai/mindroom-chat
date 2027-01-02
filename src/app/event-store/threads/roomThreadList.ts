/* eslint-disable no-console */

import { Direction } from 'matrix-js-sdk/lib/models/event-timeline';
import {
  MatrixEvent,
  THREAD_RELATION_TYPE,
  ThreadFilterType,
  type EventTimeline,
  type IEvent,
  type IThreadBundledRelationship,
} from 'matrix-js-sdk';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { Thread, ThreadEvent } from 'matrix-js-sdk/lib/models/thread';
import { hasLoadedFirstThreadPage } from '../sdk/threadBootstrapSdk';
import {
  exactThreadReceiptState,
  isAfterThreadReceipt,
  type RoomReceiptLookup,
  type ThreadReceiptState,
} from '../../matrix/receiptReadTs';
import { getBundledEditActivityTs } from '../../matrix/editEvent';
import { skippedThreadRoots } from '../../matrix/client/threadListGaps';
import { findReply } from '../../matrix/client/unopenedThreadEdits';
import { getSyncedEdit, isStreamedReply } from '../../matrix/client/syncedEdits';
import { isThreadSummaryContent, isThreadSummaryEvent } from '../../matrix/protocol/threadSummary';
import { isVisibleThreadReplyEvent } from './threadUtils';
import { getBundledThreadPreviews } from './threadBundledPreviews';
import { getFinishingEdit, getThreadReplyActivityTs } from './streamFinish';
import { createThreadListRetry, type ThreadListRetry } from './threadListRetry';
import { afterNextPaint } from '../../lib/nextPaint';
import { waitForScheduledWork } from '../../lib/waitForScheduledWork';
import { waitForInteractionIdle } from '../../navigation/interactionIdle';

/**
 * The newest reply of the thread that `matches`. A thread that has not loaded its latest page
 * knows its newest reply from the root's summary.
 */
const getLatestReply = (
  thread: Thread,
  matches: (event: MatrixEvent, room: Thread['room']) => boolean
): MatrixEvent | undefined => {
  const loaded = (thread.events ?? []).findLast((event) => matches(event, thread.room));
  const summary = thread.replyToEvent;
  if (!summary || !matches(summary, thread.room)) return loaded;
  return loaded && loaded.getTs() >= summary.getTs() ? loaded : summary;
};

export const getLatestVisibleReply = (thread: Thread): MatrixEvent | undefined =>
  getLatestReply(thread, isVisibleThreadReplyEvent);

/**
 * A reply that can leave its thread unread: not an agent's title notice, which never counts
 * (design decision #17), as the server never counts one in a room it can read (Tuwunel #149).
 */
export const isUnreadWorthyReply = (event: MatrixEvent, room: Thread['room']): boolean =>
  isVisibleThreadReplyEvent(event, room) && !isThreadSummaryEvent(event);

const isOrdinaryBundleReply = (reply: MatrixEvent, thread: Thread): boolean =>
  reply.getType() === 'm.room.message' &&
  reply.getOriginalContent().msgtype === 'm.text' &&
  reply.getContent().msgtype === 'm.text' &&
  isUnreadWorthyReply(reply, thread.room) &&
  !isStreamedReply(reply) &&
  !getFinishingEdit(reply, thread);

const extraReplies = (thread: Thread) => [
  thread.replyToEvent,
  thread.room && getBundledThreadPreviews(thread.room, thread.rootEvent).reply,
];

export const getThreadReadState = (
  thread: Thread | null | undefined,
  userId: string | undefined,
  lookup?: RoomReceiptLookup,
  knownTargets?: ReadonlyMap<string, MatrixEvent>,
  detached?: MatrixEvent
) => {
  if (!thread || !userId) return undefined;
  return exactThreadReceiptState(thread.room, userId, thread.id, {
    thread,
    lookup,
    knownEvents: [detached],
    knownTargets,
  });
};

export const getThreadLastActivityTs = (thread: Thread): number =>
  getLatestVisibleReply(thread)?.getTs() ?? thread.rootEvent?.getTs() ?? 0;

/** A finish is read by a receipt on the edit itself or beyond it, not on the original reply. */
export const isThreadFinishRead = (
  thread: Thread,
  userId: string,
  finish: MatrixEvent,
  state: ThreadReceiptState | undefined = getThreadReadState(thread, userId)
): boolean => {
  const id = finish.getId();
  if (id && state?.readPositions.has(id)) return true;
  return state?.readUpToTs !== undefined && finish.getTs() < state.readUpToTs;
};

/**
 * Whether `reply`, from another user, is unread by `readState`: newer than the user's thread or
 * unthreaded receipt; a main-timeline receipt reads no replies. A streamed reply is as new as the
 * edit that finished it, which a receipt naming it reads.
 */
export const isReplyUnread = (
  thread: Thread,
  userId: string,
  reply: MatrixEvent,
  readState?: ThreadReceiptState,
  lookup?: RoomReceiptLookup,
  detached?: MatrixEvent
): boolean => {
  if (reply.getSender() === userId) return false;
  const finish = getFinishingEdit(reply, thread);
  const resolvedReadState =
    readState ?? getThreadReadState(thread, userId, lookup, undefined, detached);
  return isAfterThreadReceipt(resolvedReadState, reply, finish);
};

/** The reply that makes the thread unread, excluding title notices. */
export const getUnreadThreadReply = (
  thread: Thread,
  userId: string,
  lookup?: RoomReceiptLookup,
  detached?: MatrixEvent
): MatrixEvent | undefined => {
  let latest = getLatestReply(thread, isUnreadWorthyReply);
  let ts = latest ? getThreadReplyActivityTs(latest, getFinishingEdit(latest, thread)) : -Infinity;
  const extras = extraReplies(thread);
  for (const reply of [...(thread.events ?? []), ...extras]) {
    if (!reply || reply === latest || !isUnreadWorthyReply(reply, thread.room)) continue;
    const finish = getFinishingEdit(reply, thread);
    if (!finish || finish.getTs() <= ts) continue;
    latest = reply;
    ts = getThreadReplyActivityTs(reply, finish);
  }
  const [, preview] = extras;
  const id = preview?.getId();
  const bundle = thread.serverThreadSummary;
  // A listed title can displace the SDK's reply without displacing the conversational preview.
  // Only add ordinary activity; the finish scan above still owns edits and ties.
  if (
    preview &&
    id &&
    preview.getTs() > ts &&
    !hasLoadedFirstThreadPage(thread) &&
    bundle &&
    Number.isSafeInteger(bundle.count) &&
    bundle.count > 0 &&
    isThreadSummaryContent(bundle.latest_event?.content ?? {}) &&
    !findReply(thread, id)
  ) {
    const wire = getBundledThreadPreviews(thread.room, thread.rootEvent, { bundle }).reply;
    // A listing-only edit cannot prove a receipt, and presentation owns synced revisions.
    const synced = getSyncedEdit(id, thread.room.client);
    const shownId = preview.replacingEvent()?.getId();
    if (
      wire?.getId() === id &&
      wire.getSender() === preview.getSender() &&
      wire.getTs() === preview.getTs() &&
      wire.replacingEvent()?.getId() === shownId &&
      (!synced || (shownId && synced.getId() === shownId)) &&
      isOrdinaryBundleReply(preview, thread) &&
      isOrdinaryBundleReply(wire, thread)
    )
      latest = preview;
  }
  if (!latest) return undefined;
  return isReplyUnread(thread, userId, latest, undefined, lookup, detached) ? latest : undefined;
};

export const getThreadUnread = (
  thread: Thread,
  userId: string,
  lookup?: RoomReceiptLookup
): boolean => !!getUnreadThreadReply(thread, userId, lookup);

export const sortThreadsByActivity = (
  threads: Thread[],
  threadUnreads?: ReadonlyMap<string, boolean>
): Thread[] => {
  const activity = new Map(threads.map((thread) => [thread, getThreadLastActivityTs(thread)]));
  return [...threads].sort((threadA, threadB) => {
    // Unread threads sort first when unread data is provided
    if (threadUnreads) {
      const aUnread = threadUnreads.get(threadA.id) ?? false;
      const bUnread = threadUnreads.get(threadB.id) ?? false;
      if (aUnread !== bUnread) return aUnread ? -1 : 1;
    }
    return activity.get(threadB)! - activity.get(threadA)!;
  });
};

const getAllThreadsLiveTimeline = (room: Room) => room.threadsTimelineSets[0]?.getLiveTimeline();

type ListConsumer = {
  progress?: () => void;
  cutoff?: number;
  covered?: () => void;
};

type RoomThreadListLoad = {
  consumers: Set<ListConsumer>;
  promise: Promise<void>;
  wake: () => void;
  firstPagePending: boolean;
  pageWait?: AbortController;
  paging: boolean;
  updates: Set<() => void>;
  updateTimer?: ReturnType<typeof setTimeout>;
};

const roomThreadListLoads = new WeakMap<Room, RoomThreadListLoad>();
const listRevisions = new WeakMap<Room, number>();
type PageActivity = { ts: number; roomTimeline: WeakRef<EventTimeline> };
const lastFullPage = new WeakMap<EventTimeline, PageActivity | undefined>();

const pageActivity = (
  roots: readonly Partial<IEvent>[],
  limit: number,
  roomTimeline?: EventTimeline
): PageActivity | undefined => {
  if (!roomTimeline || roots.length < limit) return;
  let newest = 0;
  for (const root of roots) {
    const bundle = root.unsigned?.['m.relations']?.[THREAD_RELATION_TYPE.name] as
      { latest_event?: IEvent; 'io.mindroom.latest_reply'?: IEvent } | undefined;
    let activity = 0;
    for (const event of [root, bundle?.latest_event, bundle?.['io.mindroom.latest_reply']]) {
      if (event) activity = Math.max(activity, getBundledEditActivityTs(event));
    }
    if (!activity) return;
    newest = Math.max(newest, activity);
  }
  return newest ? { ts: newest, roomTimeline: new WeakRef(roomTimeline) } : undefined;
};

const readPageActivity = (room: Room, page?: PageActivity) => {
  // A sync gap replaces the room timeline, but not the /threads timeline.
  // Tuwunel orders by ingestion, so even a full old page is only an activity heuristic.
  return page && page.roomTimeline.deref() === room.getLiveTimeline() ? page.ts : Infinity;
};

const committedPageActivity = (room: Room) => {
  const timeline = getAllThreadsLiveTimeline(room);
  return readPageActivity(room, timeline && lastFullPage.get(timeline));
};

/** Before the first page, the room knows only what sync and the cache showed. */
export const roomThreadListHasFirstPage = (room: Room): boolean => listRevisions.has(room);

/** Advances when a page arrives, including a refresh, but not when a resume has no work. */
export const roomThreadListRevision = (room: Room): number => listRevisions.get(room) ?? 0;

const recordListPage = (room: Room) => listRevisions.set(room, roomThreadListRevision(room) + 1);

// A short window across several fast pages, without withholding older roots on a slow load.
const LIST_UPDATE_INTERVAL_MS = 100;

const flushListUpdates = (load: RoomThreadListLoad) => {
  clearTimeout(load.updateTimer);
  load.updateTimer = undefined;
  const updates = [...load.updates];
  load.updates.clear();
  updates.forEach((notify) => notify());
};

/** /threads creates historical roots and updates unopened ones; replies and deletes are live. */
export const listenRoomThreadListChanges = (
  room: Room,
  onChange: (threadId: string | undefined, fromList: boolean) => void
): (() => void) => {
  const onNew = (thread: Thread | undefined, historical: boolean) =>
    onChange(thread?.id, historical);
  const onUpdate = (thread: Thread | undefined) =>
    onChange(thread?.id, !!thread && !hasLoadedFirstThreadPage(thread));
  const onLive = (thread: Thread | undefined) => onChange(thread?.id, false);
  room.on(ThreadEvent.New, onNew);
  room.on(ThreadEvent.Update, onUpdate);
  room.on(ThreadEvent.NewReply, onLive);
  room.on(ThreadEvent.Delete, onLive);
  return () => {
    room.removeListener(ThreadEvent.New, onNew);
    room.removeListener(ThreadEvent.Update, onUpdate);
    room.removeListener(ThreadEvent.NewReply, onLive);
    room.removeListener(ThreadEvent.Delete, onLive);
  };
};

/** Coalesce later SDK pages, including their updates emitted before progress is reported. */
export const deferRoomThreadListUpdate = (room: Room, notify: () => void): boolean => {
  const load = roomThreadListLoads.get(room);
  if (!load?.paging) return false;
  load.updates.add(notify);
  load.updateTimer ??= setTimeout(() => flushListUpdates(load), LIST_UPDATE_INTERVAL_MS);
  return true;
};

/** Drop a pending notification on cleanup or when a live update already publishes the list. */
export const cancelRoomThreadListUpdate = (room: Room, notify: () => void): boolean => {
  const load = roomThreadListLoads.get(room);
  if (!load?.updates.delete(notify)) return false;
  if (load.updates.size === 0) {
    clearTimeout(load.updateTimer);
    load.updateTimer = undefined;
  }
  return true;
};

const waitForPage = async (signal: AbortSignal) => {
  // afterNextPaint yields while the tab is hidden.
  await waitForScheduledWork(signal, afterNextPaint);
  await waitForInteractionIdle(signal);
};

const waitBeforePage = async (load: RoomThreadListLoad) => {
  let wait: AbortController;
  do {
    wait = new AbortController();
    load.pageWait = wait;
    // eslint-disable-next-line no-await-in-loop
    await waitForPage(wait.signal);
  } while (wait.signal.aborted && load.consumers.size > 0);
  load.pageWait = undefined;
};

const reportToConsumers = (room: Room, load: RoomThreadListLoad) => {
  load.consumers.forEach(({ progress }) => {
    if (!progress) return;
    try {
      progress();
    } catch (err) {
      console.warn('[threadList] progress listener failed:', err);
    }
  });
  const activity = committedPageActivity(room);
  load.consumers.forEach(({ cutoff, covered }) => {
    if (cutoff === Infinity || (cutoff !== undefined && activity < cutoff)) covered?.();
  });
};

const ensureThreadTimelineSets = async (room: Room): Promise<void> => {
  if (!Thread.hasServerSideListSupport || room.threadsTimelineSets.length > 0) {
    return;
  }

  if (!room.client?.supportsThreads?.()) {
    console.warn('[threadList] SDK thread support not enabled, skipping server-side thread list');
    return;
  }

  try {
    await room.createThreadsTimelineSets();
  } catch (err) {
    console.warn('[threadList] createThreadsTimelineSets failed:', err);
  }

  if (room.threadsTimelineSets.length === 0) {
    console.warn('[threadList] Timeline sets empty after creation attempt');
  }
};

export const roomThreadListIsComplete = (room: Room): boolean => {
  if (!Thread.hasServerSideListSupport) return true;
  if (!roomThreadListHasFirstPage(room)) return false;

  const allThreadsLiveTimeline = getAllThreadsLiveTimeline(room);
  if (!allThreadsLiveTimeline) return true;

  return allThreadsLiveTimeline.getPaginationToken(Direction.Backward) === null;
};

/** The room's whole thread list arrived this session, so its threads hold the server's summaries. */
export const roomThreadListIsListed = (room: Room): boolean =>
  roomThreadListHasFirstPage(room) && roomThreadListIsComplete(room);

/** SDK list membership includes roots discovered in sync; it does not prove server coverage. */
export const getThreadListRoot = (room: Room, id: string) =>
  room.threadsTimelineSets?.[0]?.findEventById(id);

export const hasCompleteServerThreadList = (room: Room) =>
  Thread.hasServerSideListSupport &&
  !!getAllThreadsLiveTimeline(room) &&
  roomThreadListIsListed(room);

const loadRoomThreadsOnce = async (
  room: Room,
  load: RoomThreadListLoad,
  retry: ThreadListRetry
): Promise<void> => {
  const shouldContinue = () => load.consumers.size > 0;
  try {
    const signal = room.client?.getBackgroundAbortSignal?.();
    await room.client?.threadSupportPending;
    if (!shouldContinue() || signal?.aborted) return;
    await ensureThreadTimelineSets(room);
    if (!shouldContinue()) return;
    const allThreadsLiveTimeline = getAllThreadsLiveTimeline(room);
    // Undefined means no callback; null means the callback reported an unusable page.
    let pendingPage: PageActivity | null | undefined;
    const startPage = () => {
      pendingPage = undefined;
      const roomTimeline = room.getLiveTimeline?.();
      return (roots: readonly Partial<IEvent>[], limit: number) => {
        pendingPage = pageActivity(roots, limit, roomTimeline) ?? null;
      };
    };
    const pageArrived = () => {
      if (allThreadsLiveTimeline && pendingPage !== undefined)
        lastFullPage.set(allThreadsLiveTimeline, pendingPage ?? undefined);
      recordListPage(room);
    };
    while (load.firstPagePending) {
      try {
        await room.fetchRoomThreads(startPage());
        pageArrived();
        load.firstPagePending = false;
      } catch (err) {
        const retrying = retry.after(err, null);
        if (!retrying) {
          console.warn('[threadList] fetchRoomThreads failed:', err);
          return;
        }
        if (!(await retrying)) return;
      }
    }
    reportToConsumers(room, load);

    if (!Thread.hasServerSideListSupport) return;

    if (!allThreadsLiveTimeline) return;

    for (;;) {
      if (!shouldContinue()) return;
      const currentToken = allThreadsLiveTimeline.getPaginationToken(Direction.Backward);
      if (currentToken === null) return;

      // Page one stays immediate. Let each older page take its turn after paint and gestures.
      if (typeof window !== 'undefined') await waitBeforePage(load);
      if (!shouldContinue()) return;

      let hasMore: boolean;
      try {
        load.paging = true;
        try {
          hasMore = await room.client.paginateEventTimeline(allThreadsLiveTimeline, {
            backwards: true,
            onThreadListPage: startPage(),
          });
          pageArrived();
          reportToConsumers(room, load);
        } finally {
          load.paging = false;
        }
      } catch (err) {
        const retrying = retry.after(err, currentToken);
        if (!retrying) throw err;
        if (!(await retrying)) return;
        continue;
      }

      const nextToken = allThreadsLiveTimeline.getPaginationToken(Direction.Backward);
      if (!hasMore || nextToken === currentToken) return;
    }
  } finally {
    if (roomThreadListLoads.get(room) === load) roomThreadListLoads.delete(room);
    flushListUpdates(load);
  }
};

export const loadRoomThreads = (
  room: Room,
  onProgress?: () => void,
  signal?: AbortSignal,
  { resume = false, cutoff }: { resume?: boolean; cutoff?: number } = {}
): Promise<void> => {
  if (signal?.aborted) return Promise.resolve();

  let load = roomThreadListLoads.get(room);
  if (
    resume &&
    cutoff !== undefined &&
    !load?.firstPagePending &&
    (cutoff === Infinity ? roomThreadListHasFirstPage(room) : committedPageActivity(room) < cutoff)
  )
    return Promise.resolve();
  if (!load) {
    const consumers = new Set<ListConsumer>();
    const retry = createThreadListRetry(room, () => consumers.size > 0);
    const activeLoad: RoomThreadListLoad = {
      consumers,
      promise: Promise.resolve().then(() => loadRoomThreadsOnce(room, activeLoad, retry)),
      wake: retry.wake,
      firstPagePending: !resume || !roomThreadListHasFirstPage(room),
      paging: false,
      updates: new Set(),
    };
    load = activeLoad;
    roomThreadListLoads.set(room, activeLoad);
  }

  const consumer: ListConsumer = { progress: onProgress, cutoff };
  const removeConsumer = () => {
    load.consumers.delete(consumer);
    if (load.consumers.size === 0) {
      load.pageWait?.abort();
      load.wake();
    }
  };
  load.consumers.add(consumer);
  const wait =
    cutoff === undefined
      ? load.promise
      : Promise.race([
          load.promise,
          new Promise<void>((resolve) => {
            consumer.covered = () => {
              removeConsumer();
              resolve();
            };
          }),
        ]);
  signal?.addEventListener('abort', removeConsumer, { once: true });
  load.wake();

  return wait.finally(() => {
    signal?.removeEventListener('abort', removeConsumer);
    removeConsumer();
  });
};

type OlderList = {
  next: string | null;
  activity?: PageActivity;
  skipped: Map<string, 'saved' | 'no replies'>;
  onLoaded?: () => void;
};
const olderThreadLists = new WeakMap<Room, OlderList>();
const requestedRoots = new WeakMap<Room, Set<string>>();

const processListedRoots = (room: Room, roots: Partial<IEvent>[]) => {
  const mapper = room.client.getEventMapper();
  room.processListedThreadRoots(
    roots.map((raw) => mapper({ ...raw, room_id: room.roomId })),
    true,
    roots
  );
};

// Keep a separate cursor so a room view can still load every thread through the SDK.
export const readOlderThreads = async (
  room: Room,
  {
    hasRow,
    isSaved,
    signal,
    cutoff = -Infinity,
    onLoaded,
  }: {
    hasRow: (id: string) => boolean;
    isSaved: (raw: Partial<IEvent>) => boolean;
    signal: AbortSignal;
    cutoff?: number;
    onLoaded?: () => void;
  }
): Promise<void> => {
  const timeline = getAllThreadsLiveTimeline(room);
  if (!timeline || !roomThreadListHasFirstPage(room) || signal.aborted) return;
  const next = timeline.getPaginationToken(Direction.Backward);
  if (next === null) return;
  let state = olderThreadLists.get(room);
  if (
    !state ||
    [...state.skipped].some(
      ([id, status]) => status === 'saved' && !hasRow(id) && !room.getThread(id)
    )
  ) {
    state = { next, activity: lastFullPage.get(timeline), skipped: new Map() };
    olderThreadLists.set(room, state);
    skippedThreadRoots.set(room, state.skipped);
  }
  state.onLoaded = onLoaded;
  const current = () =>
    !signal.aborted && olderThreadLists.get(room) === state && !hasCompleteServerThreadList(room);
  const retry = createThreadListRetry(room, current);
  signal.addEventListener('abort', retry.wake, { once: true });
  try {
    while (state.next !== null && readPageActivity(room, state.activity) >= cutoff && current()) {
      const from = state.next;
      // eslint-disable-next-line no-await-in-loop
      await waitForPage(signal);
      if (!current() || state.next !== from) continue;
      const roomTimeline = room.getLiveTimeline();
      let page;
      try {
        // eslint-disable-next-line no-await-in-loop
        page = await room.client.createThreadListMessagesRequest(
          room.roomId,
          from,
          30,
          Direction.Backward,
          ThreadFilterType.All,
          timeline.getTimelineSet().getFilter()
        );
      } catch (error) {
        if (!current() || state.next !== from) continue;
        const again = retry.after(error, from);
        if (!again) throw error;
        // eslint-disable-next-line no-await-in-loop
        if (!(await again)) return;
        continue;
      }
      if (!current() || state.next !== from) continue;
      const roots = page.chunk.filter((raw) => {
        const id = raw.event_id;
        if (!id) return false;
        const requested = requestedRoots.get(room)?.delete(id);
        if (requested || room.getThread(id) || !isSaved(raw)) return true;
        state.skipped.set(id, 'saved');
        return false;
      });
      state.next = page.end ?? null;
      if (state.next === null) requestedRoots.delete(room);
      state.activity = pageActivity(page.chunk, 30, roomTimeline);
      if (roots.length) processListedRoots(room, roots);
      if (roots.length || state.next === null) state.onLoaded?.();
      if (state.next === from) return;
    }
  } finally {
    signal.removeEventListener('abort', retry.wake);
  }
};

export const hasReadWholeThreadList = (room: Room): boolean =>
  hasCompleteServerThreadList(room) || olderThreadLists.get(room)?.next === null;

// Undefined means the listing has not proved whether the thread is present.
export const isListedThread = (room: Room, id: string): boolean | undefined => {
  if (hasCompleteServerThreadList(room)) return !!getThreadListRoot(room, id);
  const older = olderThreadLists.get(room);
  if (!older) return;
  const skipped = older.skipped.get(id);
  return older.next === null || skipped === 'no replies'
    ? skipped === 'saved' || !!room.getThread(id) || !!getThreadListRoot(room, id)
    : undefined;
};

export const loadSkippedThread = (
  room: Room,
  id: string,
  whenListed = false
): Promise<void> | undefined => {
  const signal = room.client.getBackgroundAbortSignal();
  if (signal.aborted || room.getThread(id)) return;
  const state = olderThreadLists.get(room);
  const status = state?.skipped.get(id);
  if (whenListed && !status && !hasReadWholeThreadList(room)) {
    const requested = requestedRoots.get(room) ?? new Set<string>();
    requested.add(id);
    requestedRoots.set(room, requested);
  }
  if (!state || status !== 'saved') return;
  return room.client.fetchRoomEvent(room.roomId, id, { abortSignal: signal }).then((root) => {
    if (signal.aborted || olderThreadLists.get(room) !== state) return;
    if (room.getThread(id)) return state.onLoaded?.();
    const bundle = root.unsigned?.['m.relations']?.[THREAD_RELATION_TYPE.name] as
      IThreadBundledRelationship | undefined;
    if (bundle?.latest_event && bundle.count > 0) processListedRoots(room, [root]);
    else state.skipped.set(id, 'no replies');
    state.onLoaded?.();
  });
};
