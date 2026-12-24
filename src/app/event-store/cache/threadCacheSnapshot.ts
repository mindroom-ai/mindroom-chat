import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { confirmedSdkThreadReplyCount } from '../../matrix/client/threadReplyCounts';
import {
  buildThreadReplyCountMap,
  getKnownThreadReplyCount,
  getThreadReplyEventsForRoot,
} from '../threads/threadUtils';

export const isCompleteCachedThreadSnapshot = ({
  room,
  threadId,
  rootEvent,
  cachedRootEvent,
  cachedEvents,
  beforeToken,
  hasMoreBefore,
  expectedReplyCount,
  snapshotComplete,
  tailLoaded,
  checkLiveSdkReplyCount = true,
}: {
  room: Room;
  threadId: string;
  rootEvent?: MatrixEvent;
  cachedRootEvent?: MatrixEvent;
  cachedEvents: MatrixEvent[];
  beforeToken: string | null | undefined;
  hasMoreBefore: boolean;
  expectedReplyCount?: number;
  snapshotComplete: boolean;
  tailLoaded: boolean;
  checkLiveSdkReplyCount?: boolean;
}): boolean => {
  if (beforeToken != null || hasMoreBefore || !tailLoaded) {
    return false;
  }

  const loadedReplyCount = buildThreadReplyCountMap(cachedEvents).get(threadId) ?? 0;
  if (checkLiveSdkReplyCount) {
    const confirmedSdkReplyCount = confirmedSdkThreadReplyCount(room.getThread?.(threadId));
    // Live SDK reply counts can disprove a stale cache, never promote a count-less incomplete tail.
    if (confirmedSdkReplyCount !== undefined && loadedReplyCount < confirmedSdkReplyCount) {
      return false;
    }
  }

  const authoritativeExpectedReplyCount = getAuthoritativeCachedThreadReplyCount({
    rootEvent,
    cachedRootEvent,
    expectedReplyCount,
  });
  if (typeof authoritativeExpectedReplyCount !== 'number') {
    return snapshotComplete;
  }

  return loadedReplyCount >= authoritativeExpectedReplyCount;
};

/**
 * Whether the rows hold every reply up to the one the server's own summary names as the latest,
 * and none after it. A newer one can stand behind replies that a sync gap left out.
 */
export const matchesServerThreadSummary = (
  thread: Thread | null | undefined,
  rows: MatrixEvent[]
): boolean => {
  const summary = thread?.serverThreadSummary;
  const latest = summary?.latest_event;
  if (!thread || !summary || !latest) return false;
  const replies = getThreadReplyEventsForRoot(rows, thread.id);
  return (
    replies.length >= summary.count &&
    replies.some((reply) => reply.getId() === latest.event_id) &&
    replies.every((reply) => reply.getTs() <= latest.origin_server_ts)
  );
};

export const isCompleteFetchedThreadSnapshot = (
  room: Room,
  threadId: string,
  rootEvent: MatrixEvent | undefined,
  events: MatrixEvent[],
  beforeToken: string | null | undefined,
  expectedReplyCount?: number
): boolean =>
  isCompleteCachedThreadSnapshot({
    room,
    threadId,
    rootEvent,
    cachedRootEvent: rootEvent,
    cachedEvents: events,
    beforeToken,
    expectedReplyCount,
    hasMoreBefore: beforeToken !== null,
    snapshotComplete: beforeToken === null,
    tailLoaded: true,
  });

export const getAuthoritativeCachedThreadReplyCount = ({
  rootEvent,
  cachedRootEvent,
  expectedReplyCount,
}: {
  rootEvent?: MatrixEvent;
  cachedRootEvent?: MatrixEvent;
  expectedReplyCount?: number;
}): number | undefined =>
  (rootEvent ? getKnownThreadReplyCount(rootEvent) : undefined) ??
  (cachedRootEvent ? getKnownThreadReplyCount(cachedRootEvent) : undefined) ??
  expectedReplyCount;

export const resolveExpectedThreadReplyCount = (
  knownReplyCount: number | undefined,
  threadLength: number | undefined
): number | undefined =>
  threadLength === undefined
    ? knownReplyCount
    : Math.max(knownReplyCount ?? threadLength, threadLength);

export const mergeThreadBackfillEvents = (
  existingEvents: MatrixEvent[],
  incomingEvents: MatrixEvent[]
): MatrixEvent[] => {
  const eventsById = new Map<string, MatrixEvent>();

  [...existingEvents, ...incomingEvents].forEach((mEvent) => {
    const eventId = mEvent.getId();
    if (!eventId) return;
    eventsById.set(eventId, mEvent);
  });

  return Array.from(eventsById.values()).sort((left, right) => {
    const tsDiff = left.getTs() - right.getTs();
    if (tsDiff !== 0) return tsDiff;
    return (left.getId() ?? '').localeCompare(right.getId() ?? '');
  });
};
