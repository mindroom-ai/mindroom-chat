import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { confirmedSdkThreadReplyCount } from '../../matrix/client/threadReplyCounts';
import { buildThreadReplyCountMap, getKnownThreadReplyCount } from '../threads/threadUtils';

export const getRoomDerivedThreadSnapshotState = ({
  threadId,
  rootEvent,
  threadEvents,
  roomStartKnown,
  roomTailLoaded,
}: {
  room: Room;
  threadId: string;
  rootEvent: MatrixEvent | undefined;
  threadEvents: MatrixEvent[];
  roomStartKnown: boolean;
  roomTailLoaded: boolean;
}) => {
  const loadedReplyCount = buildThreadReplyCountMap(threadEvents).get(threadId) ?? 0;
  const expectedReplyCount = rootEvent ? getKnownThreadReplyCount(rootEvent) : undefined;
  const snapshotComplete =
    roomStartKnown && roomTailLoaded && typeof expectedReplyCount === 'number'
      ? loadedReplyCount >= expectedReplyCount
      : undefined;

  return {
    beforeTokenForEarliest: snapshotComplete === true ? null : undefined,
    expectedReplyCount,
    loadedReplyCount,
    snapshotComplete,
    tailLoaded: roomTailLoaded ? true : undefined,
  };
};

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
