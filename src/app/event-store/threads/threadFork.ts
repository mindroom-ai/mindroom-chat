import { isToolApprovalEvent } from '../../matrix/protocol/toolApproval';
import { RelationType } from 'matrix-js-sdk/lib/@types/event';
import type { MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import type { MatrixClient } from 'matrix-js-sdk/lib/client';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import { isEventId, isRoomId } from '../../lib/matrixIds';
import { withSearchParam } from '../../routes/pathUtils';
import {
  parseThreadForkRef,
  THREAD_FORK_KEY,
  type ThreadForkRef,
} from '../../matrix/protocol/threadFork';
import { isThreadSummaryEvent } from '../../matrix/protocol/threadSummary';
import { getThreadTimelineEvents } from '../timeline/linkedTimelines';
import { getSummaryLatestEvent } from '../cache/cachedThreadSummary';
import { compareThreadRenderOrder } from './threadRenderUtils';
import { isConfirmedMatrixEventId } from './threadRouteUtils';
import {
  countLoadedThreadReplies,
  eventBelongsToThread,
  hasLoadedEveryThreadReply,
} from './threadUtils';
import {
  confirmedSdkThreadReplyCount,
  pendingThreadReplyCount,
  reconcileThreadReplyCount,
  serverThreadReplyBoundary,
} from '../../matrix/client/threadReplyCounts';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { getThreadSummaryReply } from '../../matrix/client/unopenedThreadEdits';
import { isThreadEventRemoved, type ThreadSource } from './threadRevision';
import { getBundledThreadPreviews } from './threadBundledPreviews';

export { parseThreadForkRef, type ThreadForkRef } from '../../matrix/protocol/threadFork';

export const resolveHopRoom = (mx: MatrixClient, room: Room, roomId: string) => {
  if (roomId === room.roomId) return room;
  const candidate = mx.getRoom(roomId);
  return isJoinedRoom(candidate) ? (candidate ?? undefined) : undefined;
};

/** A chain of forks is followed through at most this many parents. */
export const MAX_FORK_DEPTH = 8;

export const threadForkContent = (
  ref: ThreadForkRef,
  targetRoomId?: string
): Record<string, unknown> => ({
  [THREAD_FORK_KEY]: {
    ...(ref.roomId && ref.roomId !== targetRoomId ? { room_id: ref.roomId } : {}),
    thread_id: ref.threadId,
    event_id: ref.eventId,
    ...(ref.kind && { kind: ref.kind }),
  },
});

/**
 * `content` with the reference `original` carries: an edit of a fork's root keeps it, as MindRoom
 * reads a message's latest revision.
 */
export const keepThreadForkRef = <T extends Record<string, unknown>>(
  original: unknown,
  content: T
): T => {
  const ref = parseThreadForkRef(original);
  return ref ? { ...content, ...threadForkContent(ref) } : content;
};

/** The thread ID a fork draft keeps its composer text under, apart from its thread's own. */
export const threadForkDraftId = (ref: ThreadForkRef): string =>
  `${ref.kind === 'side' ? 'side-fork' : 'fork'}:${ref.roomId ? `${ref.roomId}:` : ''}${ref.threadId}:${ref.eventId}`;

/** The thread an event belongs to: its thread root, or its own ID when it is one. */
export const ownThreadId = (event: MatrixEvent): string | undefined =>
  event.threadRootId ?? (event.isThreadRoot ? event.getId() : undefined);

/**
 * The parent thread of a row in a fork's prefix (`forkPrefixEventIds`), or undefined for the
 * fork's own rows. A parent's root copied from the cache may not know it starts a thread: its ID
 * names it.
 */
export const forkPrefixThreadId = (
  event: MatrixEvent,
  eventId: string,
  forkPrefixEventIds: ReadonlySet<string> | undefined
): string | undefined =>
  forkPrefixEventIds?.has(eventId) ? (ownThreadId(event) ?? eventId) : undefined;

/** History membership comes from the wire relation, not an SDK timeline attachment. */
export const isThreadHistoryEvent = (event: MatrixEvent, threadId: string): boolean => {
  if (event.getId() === threadId) return true;
  const relation = event.getRelation(); // Reads the wire relation even for encrypted replies.
  return relation?.rel_type === RelationType.Thread && relation.event_id === threadId;
};

/** The thread's own events in thread order up to and including `eventId`; undefined when it is not among them. */
export const cutThreadAtForkPoint = (
  threadId: string,
  events: MatrixEvent[],
  eventId: string
): MatrixEvent[] | undefined => {
  const own = events.filter((event) => eventBelongsToThread(event, threadId));
  own.sort((a, b) => compareThreadRenderOrder(a, b, threadId));
  const index = own.findIndex((event) => event.getId() === eventId);
  return index === -1 ? undefined : own.slice(0, index + 1);
};

/**
 * The fork point of "fork from here" on a thread's row: its owning thread and ID. A row without a
 * thread relation is a thread's root, also a root copied from the cache, which has no thread object
 * to say so. Undefined for a local echo and for anything a thread's readers do not count as a
 * message: an edit, a redacted message, another event type.
 */
export const forkTargetFor = (
  event: MatrixEvent,
  currentRoomId?: string
): ThreadForkRef | undefined => {
  const eventId = event.getId();
  if (!isConfirmedMatrixEventId(eventId) || event.getType() !== 'm.room.message') return undefined;
  if (isToolApprovalEvent(event)) return undefined;
  if (event.isRedacted() || event.getRelation()?.rel_type === 'm.replace') return undefined;
  const eventRoomId = event.getRoomId?.();
  const roomId =
    eventRoomId && isRoomId(eventRoomId) && eventRoomId !== currentRoomId ? eventRoomId : undefined;
  return { ...(roomId ? { roomId } : {}), threadId: ownThreadId(event) ?? eventId, eventId };
};

/**
 * "Fork thread": the latest message of the thread the room holds, the fork point of its copy. A
 * title notice is the thread's title, not part of the conversation, and often hidden in it.
 */
export const latestForkPoint = (
  room: Room,
  threadId: string,
  list?: { knownReplies: readonly (ThreadSource | undefined)[]; replyCount: number }
): ThreadForkRef | undefined => {
  const thread = room.getThread(threadId);
  const root = thread?.rootEvent ?? room.findEventById(threadId);
  const rootRoomId = root?.getRoomId();
  if (
    root?.getId() !== threadId ||
    !isConfirmedMatrixEventId(threadId) ||
    (rootRoomId && rootRoomId !== room.roomId) ||
    (root.threadRootId && root.threadRootId !== threadId)
  )
    return undefined;
  const summary = getThreadSummaryReply(thread);
  const linked = thread ? getThreadTimelineEvents(thread) : [];
  const events = [root, ...(summary ? [summary] : []), ...linked];
  const eligible = (event: MatrixEvent) => {
    const ref = isThreadSummaryEvent(event) ? undefined : forkTargetFor(event, room.roomId);
    return ref?.threadId === threadId && !ref.roomId && !isThreadEventRemoved(room, ref.eventId)
      ? ref
      : undefined;
  };
  events.sort((a, b) => compareThreadRenderOrder(a, b, threadId));
  const event = events.findLast(
    (candidate) => (!list || !isUnreadableYet(candidate)) && eligible(candidate)
  );
  const ref = event && eligible(event);
  if (!event || !ref || !list) return ref;
  const inHistory = (candidate: MatrixEvent) =>
    isConfirmedMatrixEventId(candidate.getId()) &&
    (candidate.getRoomId() ?? room.roomId) === room.roomId &&
    isThreadHistoryEvent(candidate, threadId);
  const couldFollow = (candidate: MatrixEvent) =>
    candidate.getId() !== ref.eventId &&
    (!Number.isFinite(candidate.getTs()) ||
      !Number.isFinite(event.getTs()) ||
      compareThreadRenderOrder(candidate, event, threadId) > 0);
  const unresolved = (candidate: MatrixEvent) =>
    isUnreadableYet(candidate) &&
    inHistory(candidate) &&
    !candidate.isRedacted() &&
    !isThreadEventRemoved(room, candidate.getId()!);
  // The list may preview an older readable reply. Only copies of the same event can settle
  // an unreadable candidate; detached evidence can rule out a point but cannot supply it.
  const unresolvedTail = events.some((candidate) => {
    if (!unresolved(candidate) || !couldFollow(candidate)) return false;
    return !events.some(
      (copy) => copy.getId() === candidate.getId() && inHistory(copy) && !isUnreadableYet(copy)
    );
  });
  const wire = thread?.serverThreadSummary;
  const saved = !wire && getSummaryLatestEvent(root.event);
  // A saved encrypted bundle can veto a point, but only the wire observation proves coverage.
  const latest =
    wire?.latest_event ?? (saved && saved.type === 'm.room.encrypted' ? saved : undefined);
  const detachedTail = [
    ...list.knownReplies,
    { eventId: latest?.event_id, ts: latest?.origin_server_ts },
  ].some((reply) => {
    if (!isConfirmedMatrixEventId(reply?.eventId) || isThreadEventRemoved(room, reply.eventId))
      return false;
    if (events.some((candidate) => candidate.getId() === reply.eventId)) return false;
    const known = room.findEventById(reply.eventId);
    return known?.getId() === reply.eventId
      ? (unresolved(known) || !!eligible(known)) && couldFollow(known)
      : reply.ts === undefined || !(reply.ts < event.getTs());
  });
  if (unresolvedTail || detachedTail) return undefined;
  const replyCount = Math.max(
    list.replyCount - pendingThreadReplyCount(thread),
    confirmedSdkThreadReplyCount(thread) ?? 0,
    wire?.count ?? 0
  );
  const loaded = countLoadedThreadReplies(threadId, [], events);
  if (loaded >= replyCount || (loaded >= (wire?.count ?? 0) && hasLoadedEveryThreadReply(thread)))
    return ref;

  // Only a wire count plus confirmed suffix can cover replies absent from the linked history.
  const through = serverThreadReplyBoundary(thread);
  if (!through || (reconcileThreadReplyCount(thread)?.count ?? 0) < replyCount) return undefined;
  const boundary = events.find((candidate) => candidate.getId() === through.eventId);
  if (boundary ? !couldFollow(boundary) : through.ts < event.getTs()) return ref;

  // MindRoom can prove a conversational boundary before its latest event when that event is a
  // title. The wire previews certify linked rows; a detached preview never supplies a fork point.
  const title = linked.find((candidate) => candidate.getId() === through.eventId);
  if (
    wire?.latest_event?.type !== 'm.room.message' ||
    ref.eventId === threadId ||
    !linked.includes(event) ||
    event.status != null ||
    !inHistory(event) ||
    !title ||
    title.status != null ||
    !inHistory(title) ||
    title.getTs() !== through.ts ||
    isUnreadableYet(title) ||
    title.isRedacted() ||
    !isThreadSummaryEvent(title)
  )
    return undefined;
  const previews = getBundledThreadPreviews(room, root, { bundle: wire });
  const matches = (preview: MatrixEvent | undefined, row: MatrixEvent) =>
    preview &&
    preview.getId() === row.getId() &&
    preview.getTs() === row.getTs() &&
    preview.getSender() === row.getSender() &&
    preview.getType() === row.getType();
  return matches(previews.title, title) && matches(previews.reply, event) ? ref : undefined;
};

/**
 * The address of the fork draft at `ref` in room `roomId`. In its thread's own room the event is in
 * the path, so the thread loads around it; in another room `threadId` stays unset.
 */
export const threadForkPath = (
  roomPath: (roomId: string, eventId?: string) => string,
  roomId: string,
  { roomId: forkRoom = roomId, threadId, eventId: forkAt, kind: forkKind }: ThreadForkRef
): string =>
  forkRoom === roomId
    ? withSearchParam(roomPath(roomId, forkAt), { threadId, forkAt, forkKind })
    : withSearchParam(roomPath(roomId), { forkRoom, forkThread: threadId, forkAt, forkKind });

export type CrossRoomForkDraftParams = {
  sourceRoomId: string;
  threadId: string;
  forkAt: string;
};

export const getSameRoomForkAt = (search: URLSearchParams): string | undefined => {
  const forkAt = search.get('forkAt');
  return search.get('threadId') &&
    !search.has('forkRoom') &&
    !search.has('forkThread') &&
    isEventId(forkAt)
    ? forkAt
    : undefined;
};

/**
 * Validates the `?forkRoom=&forkThread=&forkAt=` query-param tuple for a cross-room fork draft.
 * Requires `threadId` to be absent, `forkRoom` to be a valid Matrix room ID (distinct from
 * `targetRoomId` when provided), and both `forkThread` and `forkAt` to be confirmed event IDs.
 */
export const parseCrossRoomForkParams = (
  params: {
    hasThreadId?: boolean;
    threadId?: string | null;
    forkRoom?: string | null;
    forkThread?: string | null;
    forkAt?: string | null;
  },
  targetRoomId?: string
): CrossRoomForkDraftParams | undefined => {
  if (params.hasThreadId || (params.threadId !== undefined && params.threadId !== null)) {
    return undefined;
  }
  const { forkRoom, forkThread, forkAt } = params;
  if (!forkRoom || !isRoomId(forkRoom)) return undefined;
  if (targetRoomId && forkRoom === targetRoomId) return undefined;
  if (!isEventId(forkThread) || !isEventId(forkAt)) return undefined;
  return { sourceRoomId: forkRoom, threadId: forkThread, forkAt };
};
