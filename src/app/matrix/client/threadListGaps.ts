import { atom, useAtomValue, type PrimitiveAtom } from 'jotai';
import {
  ClientEvent,
  Direction,
  FeatureSupport,
  MatrixEvent,
  RoomEvent,
  SyncState,
  THREAD_RELATION_TYPE,
  Thread,
  ThreadEvent,
  ThreadFilterType,
  type EventTimeline,
  type EventTimelineSet,
  type IEvent,
  type IThreadBundledRelationship,
  type MatrixClient,
  type Room,
  type SyncStateData,
} from 'matrix-js-sdk';
import { LIVE_TIMELINE_CHAIN_CHANGED } from 'matrix-js-sdk/lib/models/event-timeline-set';
import { appJotaiStore } from '../../lib/state/jotaiStore';
import {
  cloneRawEvent,
  getBundledEditActivityTs,
  getSameSenderBundledEdit,
  isKnownRedactedEventId,
  getSerializedReplacementEvent,
  isEventOrderedAfter,
} from '../editEvent';
import { getReadableReplacementRevision } from '../eventRevision';
import { isFinishingEdit, isStreamedReply, rememberReplyFinish } from './syncedEdits';
import { isClientDeactivated } from './closeClient';
import { watchRoomThreads } from '../watchRoomThreads';
import { threadListRetryDelay } from './threadListRetryDelay';
import { pendingThreadReplyCount } from './threadReplyCounts';

// A /sync answer carries at most the filter's events per room. Past that it is `limited`: the SDK
// starts the room's timeline again after the gap, and the events in the gap never arrive. The SDK
// reads the server's thread list once per room, so a thread that started in a gap had no card, and
// a thread whose newest reply, edit or title came in a gap kept its old card: an unopened thread
// its old summary, a loaded one (a card shown on screen loads its thread) its old page, still
// streaming. A page that falls behind, as a loaded phone does while many agents stream, gets gap
// after gap. Read the list again in rooms already using threads, to discover missing roots and
// refresh known threads' summaries and recent history.

/** Roots per thread list page. */
const PAGE_SIZE = 30;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1; // Browsers store timeout delays as signed 32-bit integers.

const isRateLimited = (error: unknown): boolean =>
  (error as { httpStatus?: unknown } | null)?.httpStatus === 429;

const finiteTs = (ts = 0) => (Number.isFinite(ts) ? ts : 0);

const confirmedThreadsTs = (threads: Thread[]): number =>
  threads.reduce((latest, thread) => {
    const reply = thread.replyToEvent;
    const event =
      (reply && !reply.status
        ? reply
        : thread.lastReply?.(
            (event) => !event.status && event.isRelation(THREAD_RELATION_TYPE.name)
          )) ?? thread.rootEvent;
    return event && !event.status ? Math.max(latest, finiteTs(event.getTs())) : latest;
  }, 0);

const isThreadLoaded = (thread: Thread) => thread.initialEventsFetched === true;

/** The SDK patch keeps a loaded thread's gap here until an event or an open view moves past it. */
const hasPendingReset = (thread: Thread) =>
  !!(thread as unknown as { pendingTimelineReset?: unknown }).pendingTimelineReset;

const replyKeys = ['latest_event', 'io.mindroom.latest_reply'] as const;
const bundleKeys = [...replyKeys, 'io.mindroom.title'] as const;
type ThreadBundle = IThreadBundledRelationship &
  Partial<Record<(typeof bundleKeys)[number], IEvent>>;

const getRootBundle = (thread: Thread) =>
  thread.rootEvent?.getServerAggregatedRelation?.<ThreadBundle>(THREAD_RELATION_TYPE.name);

const wireActivityTs = (root: Partial<IEvent>, bundle?: ThreadBundle): number =>
  [root, ...bundleKeys.map((key) => bundle?.[key])].reduce(
    (latest, event) => (event ? Math.max(latest, getBundledEditActivityTs(event)) : latest),
    0
  );

const bundleEventChanged = (before?: IEvent, after?: IEvent) =>
  before?.event_id !== after?.event_id ||
  (before && getSameSenderBundledEdit(before)?.event_id) !==
    (after && getSameSenderBundledEdit(after)?.event_id);

const summaryChanged = (before?: ThreadBundle, after?: ThreadBundle) =>
  before !== after &&
  (before?.count !== after?.count ||
    before?.current_user_participated !== after?.current_user_participated ||
    bundleKeys.some((key) => bundleEventChanged(before?.[key], after?.[key])));

const isUsableWireEvent = (
  room: Room,
  event?: Partial<IEvent>
): event is Partial<IEvent> & { event_id: string } =>
  typeof event?.event_id === 'string' &&
  !event.unsigned?.redacted_because &&
  !isKnownRedactedEventId(room, event.event_id);

const getWireBundle = (raw: Partial<IEvent>) =>
  raw.unsigned?.['m.relations']?.[THREAD_RELATION_TYPE.name] as ThreadBundle | undefined;

/** Whether a listed root still shows one of these redaction targets. */
const showsRedacted = (raw: Partial<IEvent>, targets: Set<unknown>): boolean =>
  [raw, ...bundleKeys.map((key) => getWireBundle(raw)?.[key])]
    .flatMap((event) => (event ? [event, getSameSenderBundledEdit(event)] : []))
    .some((event) => event && targets.has(event.event_id) && !event.unsigned?.redacted_because);

const missesWireReply = (room: Room, thread: Thread, raw?: IEvent): boolean => {
  if (!isUsableWireEvent(room, raw)) return false;
  const held = thread.findEventById(raw.event_id);
  if (!held || held.status) return true;
  const edit = getSameSenderBundledEdit(raw);
  if (!isUsableWireEvent(room, edit)) return false;
  const heldEditTs = Math.max(
    0,
    ...[held.replacingEvent?.()?.event, getSameSenderBundledEdit(held.event)]
      .filter(
        (candidate) => isUsableWireEvent(room, candidate) && candidate.sender === held.getSender()
      )
      .map((candidate) => finiteTs(candidate?.origin_server_ts))
  );
  return finiteTs(edit.origin_server_ts) > heldEditTs;
};

/** Feed a held plaintext reply's SDK relation collection, not its timeline or summary. */
const recoverListedEdit = async (
  mx: MatrixClient,
  room: Room,
  thread: Thread,
  isStopped: () => boolean,
  raw?: IEvent
) => {
  if (isStopped() || !isUsableWireEvent(room, raw)) return;
  const edit = getSameSenderBundledEdit(raw);
  const held = thread.findEventById(raw.event_id);
  if (!held || held.status || held.isRedacted() || !isStreamedReply(held)) return;
  const relation = held.getRelation();
  if (relation?.rel_type !== THREAD_RELATION_TYPE.name || relation.event_id !== thread.id) return;
  if (raw.type !== 'm.room.message' || held.getWireType() !== raw.type || edit?.type !== raw.type)
    return;
  if ((raw.room_id !== undefined && raw.room_id !== room.roomId) || raw.state_key !== undefined)
    return;
  const valid = (candidate: MatrixEvent) =>
    candidate.getWireType() === held.getWireType() &&
    candidate.getRoomId() === room.roomId &&
    !candidate.isState() &&
    getReadableReplacementRevision(room, raw.event_id, held.getSender(), candidate, raw.type);
  if (edit.room_id !== undefined && edit.room_id !== room.roomId) return;
  const incoming = new MatrixEvent(cloneRawEvent({ ...edit, room_id: room.roomId }));
  if (!valid(incoming)) return;
  const bundled = getSerializedReplacementEvent(held);
  const applied = held.replacingEvent();
  if (
    [bundled, applied].some(
      (known) => known && valid(known) && isEventOrderedAfter(known, incoming)
    )
  )
    return;
  const add = async (edit: MatrixEvent) => {
    if (isStopped() || held.isRedacted() || !valid(edit)) return;
    const current = held.replacingEvent();
    if (edit === incoming && current && valid(current) && isEventOrderedAfter(current, edit))
      return;
    const placed = room.findEventById(edit.getId()!);
    if (placed && !valid(placed)) return;
    const candidate = placed ?? edit;
    await room.relations.aggregateChildEvent(candidate, thread.timelineSet, held);
    if (isStopped() || held.isRedacted() || !valid(candidate)) return;
    rememberReplyFinish(mx, raw.event_id, candidate);
  };
  // A correction must not discard an already known finish and its activity.
  const finish = [applied, bundled].find(
    (known) => known && known.getId() !== incoming.getId() && valid(known) && isFinishingEdit(known)
  );
  if (finish) await add(finish);
  await add(incoming);
};

type GapState = { preGap: EventTimeline; gap: number; unfinished: boolean };

const markGap = (
  gaps: WeakMap<Thread, GapState>,
  thread: Thread,
  gap: number,
  unfinished: boolean
) =>
  gaps.set(thread, {
    preGap: gaps.get(thread)?.preGap ?? thread.getUnfilteredTimelineSet().getLiveTimeline(),
    gap,
    unfinished,
  });

const hasUnbridgedPostGapTimeline = (thread: Thread, preGap: EventTimeline | undefined) => {
  if (!preGap) return false;
  const target = thread.getUnfilteredTimelineSet().getLiveTimeline();
  return target !== preGap && target.getNeighbouringTimeline?.(Direction.Backward) == null;
};

const coverageVersions = new WeakMap<Room, number>();
let coverageVersion = 0;

/** Even an overlap can miss events, and linking history can supply a departed sender's name. */
export const getRoomTimelineCoverageVersion = (room: Room): number | undefined =>
  coverageVersions.get(room);

const readiness = new WeakMap<Room, PrimitiveAtom<boolean>>();

/** Cleanup needs the post-gap activity; ordinary cards can keep showing what they know. */
export const threadListGapReadyAtom = (room: Room) => {
  const ready = readiness.get(room) ?? atom(true);
  readiness.set(room, ready);
  return ready;
};

export const useThreadListGapReady = (room: Room): boolean =>
  useAtomValue(threadListGapReadyAtom(room), { store: appJotaiStore });

/**
 * A loaded thread whose newest events came in a gap loads its latest page again, as the SDK loads
 * a thread's first page: in a new segment after the gap, the replies before the gap would stay in
 * the old one, which cards do not read. Once a live reply or open view has moved past the gap,
 * backfill its existing segment instead of resetting it again.
 */
const catchUpLoadedThread = async (
  mx: MatrixClient,
  thread: Thread,
  gaps: WeakMap<Thread, GapState>,
  gapSeq: number,
  isStopped: () => boolean
): Promise<void> => {
  const reset = hasPendingReset(thread);
  const startedGap = gaps.get(thread)?.gap ?? gapSeq;
  if (reset) {
    // The reset consumes the SDK's gap marker even if pagination fails afterward.
    markGap(gaps, thread, startedGap, true);
    await thread.resetLiveTimeline();
  } else {
    await thread.flushPendingTimelineReset?.();
  }
  if (isStopped()) return;
  const target = thread.getUnfilteredTimelineSet().getLiveTimeline();
  const current = gaps.get(thread);
  const needsPageRepair = reset || current?.unfinished === true;
  if (!needsPageRepair && !hasUnbridgedPostGapTimeline(thread, current?.preGap)) return;
  const canPaginateBack =
    target.getEvents().length === 0 || Boolean(target.getPaginationToken(Direction.Backward));
  // A populated timeline without a cursor is normally complete. After a failed unanchored
  // reset it holds only the live tail: retry the latest page on it and let the SDK skip overlaps.
  if (!needsPageRepair && !canPaginateBack) {
    if (current?.gap === startedGap) gaps.delete(thread);
    return;
  }
  if (current?.gap === startedGap) current.unfinished = true;
  await mx.paginateEventTimeline(target, { backwards: true });
  if (isStopped()) return;
  if (gaps.get(thread)?.gap === startedGap && !hasPendingReset(thread)) gaps.delete(thread);
  thread.emit(ThreadEvent.Update, thread);
};

/**
 * Reads recent pages from the room's thread list. Check known threads independently of the
 * thread list's watermark: a missed change in one thread can be older than activity in another.
 */
const relistSince = async (
  mx: MatrixClient,
  room: Room,
  since: number,
  gaps: WeakMap<Thread, GapState>,
  getGapSeq: () => number,
  isStopped: () => boolean
): Promise<number> => {
  const mapper = mx.getEventMapper();
  const listingGap = getGapSeq();
  const catchUpThreads = async (threads: Thread[]) => {
    // Let every thread finish before a chained relist can start.
    const results = await Promise.allSettled(
      threads.map((thread) => catchUpLoadedThread(mx, thread, gaps, getGapSeq(), isStopped))
    );
    const failures = results.filter((result) => result.status === 'rejected');
    // A loaded thread's 429 must hold off the relist even if another thread also failed.
    const failure = failures.find(({ reason }) => isRateLimited(reason)) ?? failures[0];
    if (failure) throw failure.reason;
  };
  let from: string | null = null;
  let page1MaxListedTs = 0;
  while (!isStopped()) {
    // The SDK forgets a redaction whose target it does not hold, and only ClientEvent.Event reports it.
    const redacted = new Set<unknown>();
    const noteRedaction = (event: MatrixEvent) => {
      const target: unknown = event.event.redacts ?? event.getWireContent().redacts;
      if (target && event.isRedaction() && event.getRoomId() === room.roomId) redacted.add(target);
    };
    mx.on(ClientEvent.Event, noteRedaction);
    let page;
    try {
      // eslint-disable-next-line no-await-in-loop
      page = await mx.createThreadListMessagesRequest(
        room.roomId,
        from,
        PAGE_SIZE,
        Direction.Backward,
        ThreadFilterType.All
      );
      // A sync batch reports its events only after all of them, which can wait for a parent fetch.
      while (room.waitForLiveEventBatch?.()) {
        // eslint-disable-next-line no-await-in-loop
        await room.waitForLiveEventBatch()?.then(() => new Promise((done) => setTimeout(done)));
      }
    } finally {
      mx.removeListener(ClientEvent.Event, noteRedaction);
    }
    if (isStopped()) break;
    // Let the server decide whether a redaction counts: read the same page again.
    if (page.chunk.some((raw) => showsRedacted(raw, redacted))) continue;
    // The mapper can update an existing root's unsigned bundle. Compare all wire evidence first.
    const entries = page.chunk.map((raw) => {
      const bundle = getWireBundle(raw);
      if (from === null) {
        // Edits and preview slots can be newer without changing the server's list order.
        page1MaxListedTs = Math.max(
          page1MaxListedTs,
          finiteTs(raw.origin_server_ts),
          finiteTs(bundle?.latest_event?.origin_server_ts)
        );
      }
      const ts = wireActivityTs(raw, bundle);
      const thread = raw.event_id ? room.getThread(raw.event_id) : undefined;
      // A missing root can share the watermark, with more ties on the next page.
      if (!thread) return { raw, ts, stale: Boolean(raw.event_id) && since > 0 && ts === since };
      const previous: ThreadBundle | undefined = thread.serverThreadSummary;
      const previousBundle = previous ?? getRootBundle(thread);
      const state = gaps.get(thread);
      const missing =
        isThreadLoaded(thread) &&
        (state?.unfinished === true ||
          replyKeys.some((key) => missesWireReply(room, thread, bundle?.[key])) ||
          hasUnbridgedPostGapTimeline(thread, state?.preGap));
      const count = bundle?.count;
      const catchUp =
        missing ||
        (isThreadLoaded(thread) &&
          hasPendingReset(thread) &&
          typeof count === 'number' &&
          count > thread.length - pendingThreadReplyCount(thread));
      // An older listing must not release the timeline anchor of an overlapping gap.
      if (!catchUp && state?.gap === listingGap && !state.unfinished && !hasPendingReset(thread))
        gaps.delete(thread);
      const stale = catchUp || summaryChanged(previousBundle, bundle);
      return { raw, ts, stale, existing: { thread, previous, catchUp, bundle } };
    });
    const news = entries.filter(({ ts, stale }) => since === 0 || ts > since || stale);
    const wire = news.map(({ raw }) => raw);
    const roots = wire.map((raw) => mapper({ ...raw, room_id: room.roomId }));
    if (roots.length) room.processListedThreadRoots(roots, false, wire);
    if (isStopped()) break;
    // An already listed summary can still carry a newer replacement for a held reply.
    const existing = entries.flatMap((entry) => entry.existing ?? []);
    for (const { thread, previous, bundle } of existing) {
      if (isStopped()) break;
      if (isThreadLoaded(thread) && bundle) {
        for (const key of replyKeys) {
          // eslint-disable-next-line no-await-in-loop
          await recoverListedEdit(mx, room, thread, isStopped, bundle[key]);
        }
        if (isStopped()) break;
      }
      if (summaryChanged(previous, thread.serverThreadSummary))
        thread.emit(ThreadEvent.Update, thread);
    }
    if (isStopped()) break;
    // eslint-disable-next-line no-await-in-loop
    await catchUpThreads(existing.filter(({ catchUp }) => catchUp).map(({ thread }) => thread));
    // Server order can split ties across pages, even when a page has older roots.
    if (
      !page.end ||
      page.end === from ||
      (since > 0 &&
        entries.some(({ ts }) => ts < since) &&
        !entries.some(({ ts, stale }) => ts === since || (ts < since && stale)))
    )
      break;
    from = page.end;
  }
  // A retry can stop before the page that led us to reset a loaded thread's timeline.
  if (!isStopped()) {
    await catchUpThreads(
      room.getThreads().filter((thread) => isThreadLoaded(thread) && gaps.get(thread)?.unfinished)
    );
  }
  return page1MaxListedTs;
};

/**
 * Reads a room's thread list again after a limited sync gap, even when one already loaded thread
 * overlaps the sync and the SDK keeps its timelines. Runs for the client's whole life, in the
 * rooms whose list the app read or with loaded threads on a server that lists them;
 * call it before the client starts. Returns a function that stops it.
 */
export const relistThreadsAfterGaps = (mx: MatrixClient): (() => void) =>
  watchRoomThreads(mx, {
    onThread: () => undefined,
    onRoom: (room) => {
      const timelineSet = room.getUnfilteredTimelineSet();
      const tracksCoverage = typeof timelineSet?.on === 'function';
      const markCoverage = () => {
        if (tracksCoverage) coverageVersions.set(room, ++coverageVersion);
      };
      markCoverage();
      timelineSet?.on?.(LIVE_TIMELINE_CHAIN_CHANGED, markCoverage);
      const gaps = new WeakMap<Thread, GapState>();
      let gapSeq = 0;
      let lastListedTs = 0;
      // Preserve any queued or failed portion of the gap until a read covers it.
      let pendingTs: number | undefined;
      let reading = false;
      let stopped = false;
      const isStopped = () =>
        stopped || isClientDeactivated(mx) || mx.getRoom(room.roomId) !== room;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      const read = async () => {
        if (isStopped() || reading || retryTimer !== undefined || pendingTs === undefined) return;
        mx.removeListener(ClientEvent.Sync, onSync);
        reading = true;
        const ready = threadListGapReadyAtom(room);
        appJotaiStore.set(ready, false);
        while (!isStopped() && pendingTs !== undefined) {
          const since = pendingTs;
          pendingTs = undefined;
          try {
            // eslint-disable-next-line no-await-in-loop
            const listedTs = await relistSince(mx, room, since, gaps, () => gapSeq, isStopped);
            if (!isStopped()) lastListedTs = Math.max(lastListedTs, listedTs);
          } catch (error) {
            if (isStopped()) break;
            // eslint-disable-next-line no-console
            console.warn('[threadList] reading the thread list after a sync gap failed:', error);
            pendingTs = Math.min(pendingTs ?? since, since);
            const delay = threadListRetryDelay(error, 0);
            if (delay === undefined) break;
            if (isRateLimited(error)) {
              retryTimer = setTimeout(
                () => {
                  retryTimer = undefined;
                  void read();
                },
                Math.min(Math.max(0, delay), MAX_TIMER_DELAY_MS)
              );
            } else if (delay >= 0) {
              mx.on(ClientEvent.Sync, onSync);
            }
            break;
          }
        }
        reading = false;
        if (!isStopped() && pendingTs === undefined) appJotaiStore.set(ready, true);
      };
      const onSync = (state: SyncState, _previous: SyncState | null, data?: SyncStateData) => {
        if (state === SyncState.Syncing && data?.fromCache !== true && data?.catchingUp !== true) {
          void read();
        }
      };
      const queueRelist = (reset: boolean) => {
        const threads = room.getThreads();
        const hasLoadedThreads =
          Thread.hasServerSideListSupport !== FeatureSupport.None && threads.some(isThreadLoaded);
        if (room.threadsTimelineSets.length === 0 && !hasLoadedThreads) return;
        if (reset) {
          // The reset comes before the events after the gap, so the threads still show what the
          // room knew before it. An overlap did not fork any timelines, so leave their anchors alone.
          gapSeq += 1;
          for (const thread of threads) {
            if (!isThreadLoaded(thread)) continue;
            markGap(gaps, thread, gapSeq, gaps.get(thread)?.unfinished ?? false);
          }
        }
        const knownTs = Math.max(lastListedTs, confirmedThreadsTs(threads));
        pendingTs = Math.min(pendingTs ?? knownTs, knownTs);
        if (!mx.listeners(ClientEvent.Sync).includes(onSync)) void read();
      };
      const onReset = (_room: Room | undefined, timelineSet: EventTimelineSet | undefined) => {
        // Only the room's own timeline resets at a gap; a thread's timeline resets for other reasons.
        if (timelineSet === room.getUnfilteredTimelineSet()) queueRelist(true);
      };
      const onOverlap = () => {
        markCoverage();
        queueRelist(false);
      };
      room.on(RoomEvent.TimelineReset, onReset);
      room.on(RoomEvent.LimitedSyncThreadOverlap, onOverlap);
      return () => {
        stopped = true;
        clearTimeout(retryTimer);
        mx.removeListener(ClientEvent.Sync, onSync);
        room.removeListener(RoomEvent.TimelineReset, onReset);
        room.removeListener(RoomEvent.LimitedSyncThreadOverlap, onOverlap);
        timelineSet?.removeListener?.(LIVE_TIMELINE_CHAIN_CHANGED, markCoverage);
        coverageVersions.delete(room);
      };
    },
  });
