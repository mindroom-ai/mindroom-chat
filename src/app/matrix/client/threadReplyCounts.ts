import {
  ClientEvent,
  MatrixEventEvent,
  PendingEventOrdering,
  RoomEvent,
  THREAD_RELATION_TYPE,
  ThreadEvent,
  type EventTimeline,
  type IRoomTimelineData,
  type IThreadBundledRelationship,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { isKnownRedactedEventId } from '../eventRevision';
import { watchRoomThreads } from '../watchRoomThreads';

// Saved sync, limited sync and cache hydration can replay replies the root bundle already
// counts. Reconcile unopened threads against that bundle; leave opened threads to the SDK.

type ThreadSummary = IThreadBundledRelationship;

/** The SDK thread's own reply counter; `Thread.length` adds the replies still being sent. */
type ThreadReplyCounter = {
  replyCount: number;
  pendingReplyCount: number;
  pendingEventOrdering: PendingEventOrdering;
  summaryLatest?: { id: string; ts: number };
};

const readSummary = (event: MatrixEvent | null | undefined): ThreadSummary | undefined => {
  const summary = event?.getServerAggregatedRelation<ThreadSummary>(THREAD_RELATION_TYPE.name);
  return typeof summary?.count === 'number' && summary.latest_event ? summary : undefined;
};

const isReplyOf = (thread: Thread, event: MatrixEvent): boolean =>
  event.getId() !== thread.id && event.isRelation(THREAD_RELATION_TYPE.name);

const confirmedReplies = (thread: Thread) =>
  thread.events.filter(
    (event) => event.status === null && isReplyOf(thread, event) && !event.isRedacted()
  );

/** How many replies the thread holds that came after the summary's latest reply. */
const countRepliesAfterSummary = (sent: MatrixEvent[], summary: ThreadSummary): number => {
  const latestIndex = sent.findIndex((event) => event.getId() === summary.latest_event.event_id);
  if (latestIndex !== -1) return sent.length - latestIndex - 1;
  // The latest reply is not held (a sync gap moved it out of the live timeline): go by time.
  return sent.filter((event) => event.getTs() > summary.latest_event.origin_server_ts).length;
};

const impliedReplyCount = (thread: Thread, summary: ThreadSummary): number =>
  summary.count + countRepliesAfterSummary(confirmedReplies(thread), summary);

/** The SDK folds pending (including detached) echoes into length, not its confirmed counter. */
export const pendingThreadReplyCount = (thread: Thread | null | undefined) =>
  (thread as unknown as ThreadReplyCounter | undefined | null)?.pendingReplyCount ?? 0;

export type ConfirmedSdkThreadReplyCountSnapshot = {
  count: number;
  pendingEvents: MatrixEvent[];
};

/**
 * Confirmed server reply count reported by an SDK Thread, excluding pending/unsent/failed
 * local echoes.
 *
 * In `matrix-js-sdk`, `Thread.length` is `replyCount + pendingReplyCount`:
 * - Detached pending replies live in `room.getPendingEvents()`, so `replyCount` excludes them.
 * - Chronological pending replies added to `thread.events` are counted by `pendingReplyCount`
 *   AND incremented into `replyCount` by `Thread.onTimelineEvent` (when not covered by
 *   `summaryLatest`), unless `settleThreadReplyCount` or a later `applyRootSummary` already
 *   reset `replyCount` back to the confirmed count.
 * - Unit-test mocks without SDK counters include pending `thread.events` once in `length`.
 */
export const readConfirmedSdkThreadReplyCount = (
  thread: Thread | null | undefined
): ConfirmedSdkThreadReplyCountSnapshot | undefined => {
  if (!thread || typeof thread.length !== 'number') return undefined;
  const counter = thread as unknown as Partial<ThreadReplyCounter>;
  const pendingCounter = counter.pendingReplyCount ?? 0;
  const hasSdkReplyCounter =
    typeof counter.replyCount === 'number' && typeof counter.pendingReplyCount === 'number';
  const sdkReplyCount = thread.length - pendingCounter;
  const events = Array.isArray(thread.events) ? thread.events : [];
  // The SDK counter can lag loaded events. The event count bounds the confirmed floor
  // without a scan; a zero chronological pending counter alone cannot rule out local echoes.
  if (
    hasSdkReplyCounter &&
    (events.length === 0 || counter.pendingEventOrdering === PendingEventOrdering.Detached) &&
    events.length <= Math.max(0, sdkReplyCount)
  ) {
    return { count: Math.max(0, sdkReplyCount), pendingEvents: [] };
  }
  let confirmedInEvents = 0;
  const pendingEvents: MatrixEvent[] = [];
  for (const event of events) {
    if (!isReplyOf(thread, event) || event.isRedacted()) continue;
    if (event.status != null) {
      pendingEvents.push(event);
    } else {
      confirmedInEvents += 1;
    }
  }
  let adjustedReplyCount = sdkReplyCount;
  if (!hasSdkReplyCounter) {
    adjustedReplyCount = thread.length - Math.max(pendingCounter, pendingEvents.length);
  } else if (pendingEvents.length > 0) {
    let pendingCountedInReplyCount = 0;
    const { summaryLatest } = counter;
    for (const event of pendingEvents) {
      // Mirrors the SDK's Thread.isCountedBySummary.
      if (!(
        summaryLatest &&
        (event.getId() === summaryLatest.id || event.getTs() < summaryLatest.ts)
      )) {
        pendingCountedInReplyCount += 1;
      }
    }
    const withoutTimelinePending = sdkReplyCount - pendingCountedInReplyCount;
    const summary = readSummary(thread.rootEvent);
    adjustedReplyCount = summary
      ? Math.min(
          sdkReplyCount,
          Math.max(impliedReplyCount(thread, summary), withoutTimelinePending)
        )
      : withoutTimelinePending;
  }
  return { count: Math.max(confirmedInEvents, adjustedReplyCount), pendingEvents };
};

export const confirmedSdkThreadReplyCount = (
  thread: Thread | null | undefined
): number | undefined => readConfirmedSdkThreadReplyCount(thread)?.count;

/** A confirmed count covers this time even when its last reply was removed. */
export type ThreadReplyBoundary = { ts: number; eventId?: string };
type ConfirmedReplies = { count: number; through?: ThreadReplyBoundary };
export type ThreadReplyObservation = {
  summary?: ThreadSummary;
  timeline: EventTimeline;
  count: number;
};
export const threadReplyPoint = (event?: MatrixEvent) => {
  const eventId = event?.getId();
  return event && eventId ? { eventId, ts: event.getTs() } : undefined;
};
export const latestThreadReplyPoint = (events: MatrixEvent[], through?: ThreadReplyBoundary) =>
  events.reduce(
    (last, event) => (event.getTs() >= (last?.ts ?? -Infinity) ? threadReplyPoint(event) : last),
    through
  );

const repliesAfter = (sent: MatrixEvent[], { count, through }: ConfirmedReplies) => {
  if (!through) return count === 0 ? sent : [];
  const at = through.eventId ? sent.findIndex((event) => event.getId() === through.eventId) : -1;
  return sent.filter(
    (event, i) =>
      event.getTs() > through.ts || (at !== -1 && i > at && event.getTs() === through.ts)
  );
};

/** The count owner already subtracted a removed latest reply. Keep its time, not its ID. */
export const listedThreadReplyBoundary = (room: Room, summary?: ThreadSummary) => {
  const latest = summary?.latest_event;
  if (!latest?.event_id || !Number.isFinite(latest.origin_server_ts)) return undefined;
  return {
    ts: latest.origin_server_ts,
    eventId: isKnownRedactedEventId(room, latest.event_id) ? undefined : latest.event_id,
  };
};

export const serverThreadReplyBoundary = (thread?: Thread | null) =>
  thread ? listedThreadReplyBoundary(thread.room, thread.serverThreadSummary) : undefined;

/** A wire summary plus its locally held suffix, or a retained count from before a sync gap. */
export const reconcileThreadReplyCount = (
  thread: Thread | null | undefined,
  retained?: ConfirmedReplies,
  previous?: ThreadReplyObservation
) => {
  const server = thread?.serverThreadSummary;
  if (!server && !retained) return undefined;
  const sent = thread ? confirmedReplies(thread) : [];
  const serverPoint = serverThreadReplyBoundary(thread);
  const base =
    server &&
    (serverPoint || server.count === 0 || !sent.length) &&
    Number.isSafeInteger(server.count) &&
    server.count >= 0
      ? { count: server.count, through: serverPoint }
      : undefined;
  const tail = base ? repliesAfter(sent, base) : [];
  const observation = thread && {
    summary: server,
    timeline: thread.getUnfilteredTimelineSet().getLiveTimeline(),
    count: sent.length,
  };
  const fresh = base && server !== previous?.summary;
  const start = (fresh ? base : retained) ?? base;
  if (!start) return undefined;
  const newer = start === base ? tail : repliesAfter(sent, start);
  // Same SDK timeline: reconcile losses among held replies, even without a wire summary.
  // A limited sync can replace the timeline; absence from its shorter suffix proves nothing.
  const removed =
    start === retained && previous && observation?.timeline === previous.timeline
      ? Math.max(0, previous.count - (observation.count - newer.length))
      : 0;
  const through = latestThreadReplyPoint(newer, start.through);
  return {
    count: Math.max(0, start.count + newer.length - removed),
    through:
      thread && through?.eventId && isKnownRedactedEventId(thread.room, through.eventId)
        ? { ts: through.ts }
        : through,
    serverReply: serverPoint?.eventId ? serverPoint : undefined,
    serverParticipated:
      fresh && server
        ? server.count > 0 && !!serverPoint?.eventId && server.current_user_participated === true
        : undefined,
    observation: observation || undefined,
  };
};

/**
 * Corrects the reply count of an unopened thread to its root's summary count plus the replies the
 * client holds that the summary does not cover yet. A count below that stays, since redactions
 * lower it; a count equal to the summary's means the SDK read the summary again (it does once
 * server discovery ends) and dropped the newer replies.
 */
const settleThreadReplyCount = (thread: Thread): void => {
  if (thread.initialEventsFetched) return;
  const summary = readSummary(thread.rootEvent);
  if (!summary) return;
  const counter = thread as unknown as ThreadReplyCounter;
  const implied = impliedReplyCount(thread, summary);
  const settled =
    counter.replyCount === summary.count ? implied : Math.min(counter.replyCount, implied);
  if (settled === counter.replyCount) return;
  counter.replyCount = settled;
  thread.emit(ThreadEvent.Update, thread);
};

/** A redacted reply no longer contributes to the server bundle that counted it. */
const withoutRedactedReply = (summary: ThreadSummary | undefined, reply: MatrixEvent) => {
  const latest = summary?.latest_event;
  return summary &&
    latest &&
    (reply.getId() === latest.event_id || reply.getTs() <= latest.origin_server_ts)
    ? { ...summary, count: Math.max(0, summary.count - 1) }
    : summary;
};

const removeRedactedReplyFromSummary = (root: MatrixEvent, reply: MatrixEvent): void => {
  const summary = readSummary(root);
  const updated = withoutRedactedReply(summary, reply);
  if (updated === summary) return;
  const unsigned = root.getUnsigned();
  root.setUnsigned({
    ...unsigned,
    'm.relations': {
      ...unsigned['m.relations'],
      [THREAD_RELATION_TYPE.name]: updated,
    },
  });
};

/** Forward redactions for saved-sync events mapped before their room was stored. */
const forwardRedactions = (room: Room, event: MatrixEvent): void => {
  room.reEmitter.reEmit(event, [MatrixEventEvent.BeforeRedaction]);
};

/**
 * The saved sync can replay a reply and its redaction in one batch. The SDK looks for the reply
 * before it adds the batch to the thread, so the reply came back unredacted and counted. Apply
 * such redactions again once the thread holds the reply.
 */
const reappliedRedactions = new WeakSet<MatrixEvent>();
const applyLateRedactions = (room: Room, thread: Thread): void => {
  const late = thread.events.filter((event) => {
    if (!event.isRedaction() || reappliedRedactions.has(event)) return false;
    const target = event.getAssociatedId();
    return !!target && thread.findEventById(target)?.isRedacted() === false;
  });
  if (late.length === 0) return;
  // Applying one updates the thread, which comes back here before the reply is redacted.
  late.forEach((event) => reappliedRedactions.add(event));
  room.processThreadedEvents(late, false);
};

/** Install after SDK listeners and before startup so saved sync is reconciled too. */
export const keepThreadReplyCounts = (mx: MatrixClient): (() => void) => {
  // Watch timeline insertion as well as Thread.Update: opening can count a sync reply twice.
  const timelineStops = new Map<Room, Map<Thread, () => void>>();
  const watchTimeline = (room: Room, thread: Thread) => {
    const stops = timelineStops.get(room);
    if (!stops || stops.has(thread)) return;
    const onAdded = () => {
      settleThreadReplyCount(thread);
    };
    thread.timelineSet.on(RoomEvent.Timeline, onAdded);
    stops.set(thread, () => thread.timelineSet.removeListener(RoomEvent.Timeline, onAdded));
  };

  const onThread = (room: Room, thread: Thread) => {
    // A room update already in progress can outlast the SDK's unregister.
    if (room.getThread(thread.id) !== thread) return;
    watchTimeline(room, thread);
    applyLateRedactions(room, thread);
    settleThreadReplyCount(thread);
  };

  const onRoom = (room: Room) => {
    const stops = new Map<Thread, () => void>();
    timelineStops.set(room, stops);
    const stopThread = (thread: Thread) => {
      const stop = stops.get(thread);
      stops.delete(thread);
      stop?.();
    };
    room.on(ThreadEvent.Delete, stopThread);
    // The same test as the SDK's, which lowers the thread's own count before the redaction.
    const onBeforeRedaction = (event: MatrixEvent, redaction: MatrixEvent) => {
      if (redaction.status || !event.isRelation(THREAD_RELATION_TYPE.name)) return;
      const thread = event.threadRootId ? room.getThread(event.threadRootId) : null;
      if (!thread || event.getId() === thread.id) return;
      const previous = thread.serverThreadSummary;
      const server = withoutRedactedReply(previous, event);
      // A count adjusted for the viewer's redacted reply cannot reconfirm their participation.
      if (server && server !== previous && event.getSender() === room.myUserId)
        server.current_user_participated = false;
      thread.serverThreadSummary = server;
      new Set([thread.rootEvent, room.findEventById(thread.id)]).forEach(
        (root) => root && removeRedactedReplyFromSummary(root, event)
      );
    };
    room.on(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
    // Redactions saved with the threads, before the threads are counted.
    room.getThreads().forEach((thread) => {
      thread.events.forEach((event) => forwardRedactions(room, event));
      // A bundled latest reply can be mapped before registration without entering a timeline.
      const reply = thread.replyToEvent;
      if (reply) forwardRedactions(room, reply);
    });
    return () => {
      room.removeListener(ThreadEvent.Delete, stopThread);
      room.removeListener(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
      stops.forEach((stop) => stop());
      timelineStops.delete(room);
    };
  };

  const onTimeline = (
    event: MatrixEvent,
    room: Room | undefined,
    _toStartOfTimeline: boolean | undefined,
    removed: boolean,
    data: IRoomTimelineData
  ) => {
    if (removed || !room || !data.timeline?.getTimelineSet().thread) return;
    forwardRedactions(room, event);
  };

  const onSyncedEvent = (event: MatrixEvent) => {
    // Initial and saved sync map events before storing their room. The SDK announces them
    // after storing it, including edits that were buffered outside either timeline.
    const room = mx.getRoom(event.getRoomId());
    // The SDK's re-emitter deduplicates subscriptions the mapper or Timeline already made.
    if (room && event.getId()) forwardRedactions(room, event);
  };

  mx.on(RoomEvent.Timeline, onTimeline);
  mx.on(ClientEvent.Event, onSyncedEvent);
  const stopRooms = watchRoomThreads(mx, { onThread, onRoom });

  return () => {
    mx.removeListener(RoomEvent.Timeline, onTimeline);
    mx.removeListener(ClientEvent.Event, onSyncedEvent);
    stopRooms();
  };
};
