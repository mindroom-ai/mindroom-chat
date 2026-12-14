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
  type IRoomTimelineData,
  type IThreadBundledRelationship,
  type MatrixClient,
  type Room,
  type SyncStateData,
} from 'matrix-js-sdk';
import { appJotaiStore } from '../../lib/state/jotaiStore';
import { getSameSenderBundledEdit } from '../editEvent';
import { isKnownRedactedEventId } from '../eventRevision';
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
const MAX_GAP_PAGES = 10;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1; // Browsers store timeout delays as signed 32-bit integers.

const isRateLimited = (error: unknown): boolean =>
  (error as { httpStatus?: unknown } | null)?.httpStatus === 429;

const finiteTs = (ts = 0) => (Number.isFinite(ts) ? ts : 0);

const eventRevisionTs = (event: MatrixEvent): number =>
  Math.max(
    finiteTs(event.getTs()),
    finiteTs(event.replacingEventDate?.()?.getTime()),
    finiteTs(event.replacingEvent?.()?.getTs())
  );

const fallbackConfirmedThreadsTs = (threads: Thread[]): number =>
  threads.reduce((latest, thread) => {
    const reply = thread.replyToEvent;
    const confirmed =
      reply && !reply.status
        ? reply
        : thread.lastReply?.(
            (event) => !event.status && event.isRelation(THREAD_RELATION_TYPE.name)
          );
    const event = confirmed ?? thread.rootEvent;
    return event && !event.status ? Math.max(latest, eventRevisionTs(event)) : latest;
  }, 0);

/** The SDK patch keeps a loaded thread's gap here until an event or an open view moves past it. */
const hasPendingReset = (thread: Thread) =>
  !!(thread as unknown as { pendingTimelineReset?: unknown }).pendingTimelineReset;

type ThreadBundle = IThreadBundledRelationship & {
  'io.mindroom.latest_reply'?: IEvent;
  'io.mindroom.title'?: IEvent;
};
const replyKeys = ['latest_event', 'io.mindroom.latest_reply'] as const;
const titleKey = 'io.mindroom.title';
const bundleKeys = [...replyKeys, titleKey] as const;

const getRootBundle = (thread: Thread) =>
  thread.rootEvent?.getServerAggregatedRelation?.<ThreadBundle>(THREAD_RELATION_TYPE.name);

const serverOf = (userId: string): string | undefined => {
  const separator = userId.indexOf(':');
  return separator < 0 ? undefined : userId.slice(separator + 1) || undefined;
};

/** The SDK cannot apply a redaction to a title that only exists in a detached summary. */
const redactBundledTitles = (room: Room, event: MatrixEvent, seen: WeakSet<MatrixEvent>) => {
  if (seen.has(event)) return;
  const redactId = event.getAssociatedId();
  const sender = event.getSender();
  if (!redactId || !sender) return;
  const server = serverOf(sender);
  const affected = room.getThreads().filter((thread) => {
    const listed: ThreadBundle | undefined = thread.serverThreadSummary;
    return [listed, getRootBundle(thread)].some((bundle) => {
      const raw = bundle?.[titleKey];
      if (typeof raw?.event_id !== 'string' || typeof raw.sender !== 'string') return false;
      if (raw.event_id !== redactId && getSameSenderBundledEdit(raw)?.event_id !== redactId)
        return false;
      return (
        (server !== undefined && server === serverOf(raw.sender)) ||
        room.currentState?.maySendRedactionForEvent?.(
          new MatrixEvent({ ...raw, room_id: room.roomId }),
          sender
        ) === true
      );
    });
  });
  if (affected.length === 0) return;
  seen.add(event);
  room.redactedBundledEdits?.add(redactId);
  affected.forEach((thread) => thread.emit(ThreadEvent.Update, thread));
};

const wireActivityTs = (root: Partial<IEvent>, bundle?: ThreadBundle): number =>
  [root, ...bundleKeys.map((key) => bundle?.[key])].reduce((latest, event) => {
    if (!event) return latest;
    return Math.max(
      latest,
      finiteTs(event.origin_server_ts),
      finiteTs(getSameSenderBundledEdit(event)?.origin_server_ts)
    );
  }, 0);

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

const missesWireReply = (room: Room, thread: Thread, raw?: IEvent): boolean => {
  if (!isUsableWireEvent(room, raw)) return false;
  const held = thread.findEventById?.(raw.event_id);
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

type GapState = { preGap: EventTimeline; gap: number; unfinished: boolean };

const hasUnbridgedPostGapTimeline = (thread: Thread, preGap: EventTimeline | undefined) => {
  if (!preGap) return false;
  const target = thread.getUnfilteredTimelineSet().getLiveTimeline();
  return target !== preGap && target.getNeighbouringTimeline?.(Direction.Backward) == null;
};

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
  const before = gaps.get(thread);
  const startedGap = before?.gap ?? gapSeq;
  if (reset) {
    // The reset consumes the SDK's gap marker even if pagination fails afterward.
    gaps.set(thread, {
      preGap: before?.preGap ?? thread.getUnfilteredTimelineSet().getLiveTimeline(),
      gap: startedGap,
      unfinished: true,
    });
    await thread.resetLiveTimeline();
  } else {
    await thread.flushPendingTimelineReset?.();
  }
  if (isStopped()) return;
  const target = thread.getUnfilteredTimelineSet().getLiveTimeline();
  const current = gaps.get(thread);
  if (!reset && !current?.unfinished && !hasUnbridgedPostGapTimeline(thread, current?.preGap))
    return;
  // Without a cursor the SDK requests the newest page, which cannot be prepended to live events.
  const canPaginateBack =
    typeof target.getEvents !== 'function' ||
    target.getEvents().length === 0 ||
    Boolean(target.getPaginationToken?.(Direction.Backward));
  if (!reset && !canPaginateBack) {
    if (current?.gap === startedGap && !current.unfinished) gaps.delete(thread);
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
 * room's sync watermark: a missed change in one thread can be older than activity in another.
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
  let from: string | null = null;
  let page1MaxWireTs = 0;
  for (let pageCount = 1; pageCount <= MAX_GAP_PAGES && !isStopped(); pageCount += 1) {
    // eslint-disable-next-line no-await-in-loop
    const page = await mx.createThreadListMessagesRequest(
      room.roomId,
      from,
      PAGE_SIZE,
      Direction.Backward,
      ThreadFilterType.All
    );
    if (isStopped()) break;
    // The mapper can update an existing root's unsigned bundle. Compare all wire evidence first.
    const entries = page.chunk.map((raw) => {
      const bundle = raw.unsigned?.['m.relations']?.[THREAD_RELATION_TYPE.name] as
        ThreadBundle | undefined;
      const ts = wireActivityTs(raw, bundle);
      const thread = raw.event_id ? room.getThread(raw.event_id) : undefined;
      if (!thread) return { raw, ts, stale: false };
      const previous: ThreadBundle | undefined = thread.serverThreadSummary;
      const previousBundle = previous ?? getRootBundle(thread);
      const state = gaps.get(thread);
      const missing =
        thread.initialEventsFetched === true &&
        (state?.unfinished === true ||
          replyKeys.some((key) => missesWireReply(room, thread, bundle?.[key])) ||
          hasUnbridgedPostGapTimeline(thread, state?.preGap));
      const count = bundle?.count;
      const stale = missing || summaryChanged(previousBundle, bundle);
      const loaded = thread.initialEventsFetched
        ? {
            thread,
            previous,
            catchUp:
              missing ||
              (typeof count === 'number' &&
                count > thread.length - pendingThreadReplyCount(thread)) ||
              (hasPendingReset(thread) && !thread.findEventById),
          }
        : undefined;
      return { raw, ts, stale, loaded };
    });
    if (pageCount === 1) page1MaxWireTs = Math.max(0, ...entries.map(({ ts }) => ts));
    const news = entries.filter(({ ts, stale }) => since === 0 || ts > since || stale);
    const wire = news.map(({ raw }) => raw);
    const roots = wire.map((raw) => mapper({ ...raw, room_id: room.roomId }));
    if (roots.length) room.processListedThreadRoots(roots, false, wire);
    if (isStopped()) break;
    const loaded = news.flatMap((entry) => entry.loaded ?? []);
    for (const { thread, previous } of loaded) {
      if (isStopped()) break;
      if (summaryChanged(previous, thread.serverThreadSummary))
        thread.emit(ThreadEvent.Update, thread);
    }
    if (isStopped()) break;
    // Let every page finish before a chained relist can start.
    // eslint-disable-next-line no-await-in-loop
    const results = await Promise.allSettled(
      loaded
        .filter(({ catchUp }) => catchUp)
        .map(({ thread }) => catchUpLoadedThread(mx, thread, gaps, getGapSeq(), isStopped))
    );
    const failures = results.filter((result) => result.status === 'rejected');
    // A loaded thread's 429 must hold off the relist even if another thread also failed.
    const failure = failures.find(({ reason }) => isRateLimited(reason)) ?? failures[0];
    if (failure) throw failure.reason;
    if (
      !page.end ||
      page.end === from ||
      since === 0 ||
      (entries.some(({ ts }) => ts <= since) && !entries.at(-1)?.stale)
    )
      break;
    from = page.end;
  }
  return page1MaxWireTs;
};

/**
 * Reads a room's thread list again after each limited sync, for the client's whole life, in the
 * rooms whose list the app read or with loaded threads on a server that lists them;
 * call it before the client starts. Returns a function that stops it.
 */
export const relistThreadsAfterGaps = (mx: MatrixClient): (() => void) => {
  const seenRedactions = new WeakSet<MatrixEvent>();
  // Sync also emits redactions the SDK cannot route to a timeline because the target is unknown.
  const onEvent = (event: MatrixEvent) => {
    if (event.status || !event.isRedaction() || seenRedactions.has(event)) return;
    const roomId = event.getRoomId();
    const room = roomId && mx.getRoom(roomId);
    if (room) redactBundledTitles(room, event, seenRedactions);
  };
  mx.on(ClientEvent.Event, onEvent);
  const stop = watchRoomThreads(mx, {
    onThread: () => undefined,
    onRoom: (room) => {
      const gaps = new WeakMap<Thread, GapState>();
      let gapSeq = 0;
      let lastSyncTs = 0;
      // Preserve any queued or failed portion of the gap until a read covers it.
      let pendingTs: number | undefined;
      let reading = false;
      let stopped = false;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      const read = async () => {
        if (stopped || reading || retryTimer !== undefined || pendingTs === undefined) return;
        mx.removeListener(ClientEvent.Sync, onSync);
        reading = true;
        const ready = threadListGapReadyAtom(room);
        appJotaiStore.set(ready, false);
        while (!stopped && pendingTs !== undefined) {
          const since = pendingTs;
          pendingTs = undefined;
          try {
            // eslint-disable-next-line no-await-in-loop
            const wireTs = await relistSince(
              mx,
              room,
              since,
              gaps,
              () => gapSeq,
              () => stopped
            );
            if (!stopped) lastSyncTs = Math.max(lastSyncTs, wireTs);
          } catch (error) {
            if (stopped) break;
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
        if (!stopped && pendingTs === undefined) appJotaiStore.set(ready, true);
      };
      const onSync = (state: SyncState, _previous: SyncState | null, data?: SyncStateData) => {
        if (state === SyncState.Syncing && data?.fromCache !== true && data?.catchingUp !== true) {
          void read();
        }
      };
      const onReset = (_room: Room | undefined, timelineSet: EventTimelineSet | undefined) => {
        // Only the room's own timeline resets at a gap; a thread's timeline resets for other reasons.
        if (timelineSet !== room.getUnfilteredTimelineSet()) return;
        const threads = room.getThreads();
        const hasLoadedThreads =
          Thread.hasServerSideListSupport !== FeatureSupport.None &&
          threads.some((thread) => thread.initialEventsFetched);
        if (room.threadsTimelineSets.length === 0 && !hasLoadedThreads) return;
        // The reset comes before the events after the gap, so the threads still show what the
        // room knew before it.
        gapSeq += 1;
        for (const thread of threads) {
          if (!thread.initialEventsFetched) continue;
          const existing = gaps.get(thread);
          gaps.set(thread, {
            preGap: existing?.preGap ?? thread.getUnfilteredTimelineSet().getLiveTimeline(),
            gap: gapSeq,
            unfinished: existing?.unfinished ?? false,
          });
        }
        const knownTs = lastSyncTs > 0 ? lastSyncTs : fallbackConfirmedThreadsTs(threads);
        pendingTs = Math.min(pendingTs ?? knownTs, knownTs);
        if (!mx.listeners(ClientEvent.Sync).includes(onSync)) void read();
      };
      const onTimeline = (
        event: MatrixEvent,
        _room: Room | undefined,
        toStart: boolean | undefined,
        removed: boolean,
        data: IRoomTimelineData
      ) => {
        if (removed || event.status) return;
        if (event.isRedaction()) redactBundledTitles(room, event, seenRedactions);
        if (
          !toStart &&
          data?.liveEvent === true &&
          !room.threadsTimelineSets.some((set) => set === data.timeline.getTimelineSet())
        ) {
          lastSyncTs = Math.max(lastSyncTs, eventRevisionTs(event));
        }
      };
      room.on(RoomEvent.TimelineReset, onReset);
      room.on(RoomEvent.Timeline, onTimeline);
      return () => {
        stopped = true;
        clearTimeout(retryTimer);
        mx.removeListener(ClientEvent.Sync, onSync);
        room.removeListener(RoomEvent.TimelineReset, onReset);
        room.removeListener(RoomEvent.Timeline, onTimeline);
      };
    },
  });
  return () => {
    mx.removeListener(ClientEvent.Event, onEvent);
    stop();
  };
};
