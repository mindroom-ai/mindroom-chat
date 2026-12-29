import type { MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import type { EventTimelineSet } from 'matrix-js-sdk/lib/models/event-timeline-set';
import { getLatestMessageContent } from '../../matrix/room';
import { isThreadSummaryContent } from '../../matrix/protocol/threadSummary';
import { getThreadMessagePreviewText } from './threadMessagePreview';
import { hasLoadedFirstThreadPage } from '../sdk/threadBootstrapSdk';

import {
  isThreadRelation,
  isVisibleThreadReplyEvent,
  type ThreadEventLike,
  type VisibleThreadEventLike,
} from '../../matrix/threadReplyVisibility';
export {
  THREAD_MESSAGE_EVENT_TYPES,
  isVisibleThreadTextMessageEventType,
  isVisibleThreadReplyEventType,
  isVisibleThreadReplyEvent,
} from '../../matrix/threadReplyVisibility';

export type VisibleThreadEventCollectionLike = {
  id?: string;
  room?: Room;
  rootEvent?: MatrixEvent;
  replyToEvent?: MatrixEvent | null;
  length?: number;
  events?: MatrixEvent[];
  timeline?: MatrixEvent[];
  timelineSet?: EventTimelineSet;
  initialEventsFetched?: boolean;
};

export const getKnownThreadReplyCount = (mEvent: MatrixEvent): number | undefined => {
  const threadMeta = mEvent.getUnsigned()?.['m.relations']?.['m.thread'] as
    { count?: unknown; c?: unknown } | undefined;
  if (typeof threadMeta?.count === 'number') return threadMeta.count;
  if (typeof threadMeta?.c === 'number') return threadMeta.c;

  return undefined;
};

/**
 * Check the room and the root's own thread, then look for a known off-timeline root.
 */
export const findThreadRootEvent = (
  room: Pick<Room, 'getUnfilteredTimelineSet' | 'getThread'> & Partial<Pick<Room, 'getKnownEvent'>>,
  threadRootId: string
): MatrixEvent | undefined =>
  room.getUnfilteredTimelineSet().findEventById(threadRootId) ??
  room.getThread(threadRootId)?.findEventById(threadRootId) ??
  room.getKnownEvent?.(threadRootId);

export const eventBelongsToThread = (event: ThreadEventLike, threadId: string): boolean =>
  event.getId() === threadId || event.threadRootId === threadId;

export const isThreadReplyEvent = (eventId: string, threadRootId?: string): boolean =>
  !!threadRootId && threadRootId !== eventId;

/**
 * The event content used for thread previews and preview localization, merging outer-edit
 * MindRoom metadata when a replacement is applied while staying safe for minimal test mocks.
 */
export const getEventPreviewContent = (
  event: MatrixEvent | undefined
): Record<string, unknown> | null | undefined => {
  if (!event) return undefined;
  const replacingEvent =
    typeof event.replacingEvent === 'function' ? (event.replacingEvent() ?? undefined) : undefined;
  if (replacingEvent) {
    return getLatestMessageContent(event, replacingEvent);
  }
  return typeof event.getContent === 'function' ? event.getContent() : undefined;
};

export const getVisibleThreadEventBodyPreviewText = (
  event: MatrixEvent | undefined
): string | undefined => getThreadMessagePreviewText(getEventPreviewContent(event));

export const getLoadedThreadEvents = (
  thread: Pick<VisibleThreadEventCollectionLike, 'events' | 'timeline'> | null | undefined
): MatrixEvent[] | undefined =>
  thread?.events?.length ? thread.events : thread?.timeline?.length ? thread.timeline : undefined;

export const getPreferredVisibleThreadReplyEvents = (
  thread: VisibleThreadEventCollectionLike | null | undefined
): MatrixEvent[] =>
  (getLoadedThreadEvents(thread) ?? []).filter((event) =>
    isVisibleThreadReplyEvent(event, thread?.room)
  );

export const hasLoadedThreadReplyEvents = (
  thread: Pick<VisibleThreadEventCollectionLike, 'events' | 'timeline'> | null | undefined
): boolean => getLoadedThreadEvents(thread) !== undefined;

/**
 * The SDK puts the root first once back-pagination reaches the thread's start,
 * but the live timeline can still have a hole: the app moves the backward token
 * to its cache's cursor without adding the cached replies, and after a sync gap
 * older replies can stay in another segment. So it must also hold as many
 * thread replies as the SDK counts; its edits and reactions are not replies.
 */
export const hasLoadedEveryThreadReply = (
  thread: VisibleThreadEventCollectionLike | null | undefined,
  events = thread?.events
): boolean =>
  !!thread?.id &&
  !!events &&
  events[0]?.getId() === thread.id &&
  hasLoadedFirstThreadPage(thread) &&
  getThreadReplyEventsForRoot(events, thread.id).length >= (thread.length ?? 0);

/**
 * A fully loaded thread is counted exactly, so redacting a reply lowers its count.
 * Otherwise the loaded replies may be only the newest part of the thread, so the
 * largest of their number, the SDK's count (from the server's `m.thread` count)
 * and the caller's count is shown.
 */
export const getVisibleThreadMessageCount = (
  thread: VisibleThreadEventCollectionLike | null | undefined,
  fallbackMessageCount?: number,
  replyEvents = getPreferredVisibleThreadReplyEvents(thread)
): number => {
  if (hasLoadedEveryThreadReply(thread)) return replyEvents.length;

  return Math.max(replyEvents.length, thread?.length ?? 0, fallbackMessageCount ?? 0);
};

/**
 * A summary notice posted as a reply does not make its sender a participant.
 * Like isThreadSummaryEvent and the MindRoom backend, read the effective edited content.
 * Ignore send status here so pending or failed local titles do not count either.
 */
export const getThreadParticipantSenderId = (
  event: Pick<ThreadEventLike, 'getContent' | 'getSender'> | undefined
): string | undefined =>
  isThreadSummaryContent(event?.getContent?.() ?? {}) ? undefined : event?.getSender?.();

export const getVisibleThreadParticipantIds = (
  thread: VisibleThreadEventCollectionLike | null | undefined,
  threadRootEvent: MatrixEvent | undefined,
  maxParticipants = 3,
  replyEvents = getPreferredVisibleThreadReplyEvents(thread)
): string[] => {
  const participantIds: string[] = [];
  const seenParticipantIds = new Set<string>();

  for (let i = replyEvents.length - 1; i >= 0 && participantIds.length < maxParticipants; i -= 1) {
    const senderId = getThreadParticipantSenderId(replyEvents[i]);
    if (!senderId || seenParticipantIds.has(senderId)) continue;

    seenParticipantIds.add(senderId);
    participantIds.push(senderId);
  }

  const rootSenderId = threadRootEvent?.getSender?.();
  if (
    participantIds.length < maxParticipants &&
    rootSenderId &&
    !seenParticipantIds.has(rootSenderId)
  ) {
    participantIds.push(rootSenderId);
  }

  return participantIds;
};

const forEachThreadReplyEvent = <T extends ThreadEventLike>(
  events: readonly T[],
  visit: (event: T, threadRootId: string) => void
): void => {
  const seenEventIds = new Set<string>();

  events.forEach((event) => {
    const eventId = event.getId();
    const { threadRootId } = event;
    if (!eventId || !threadRootId || eventId === threadRootId || seenEventIds.has(eventId)) {
      return;
    }
    seenEventIds.add(eventId);

    if (event.isRedaction?.() || !isThreadRelation(event)) return;
    visit(event, threadRootId);
  });
};

export const getThreadReplyEventsForRoot = <T extends ThreadEventLike>(
  events: readonly T[],
  threadId: string
): T[] => {
  const replies: T[] = [];
  forEachThreadReplyEvent(events, (event, rootId) => {
    if (rootId === threadId) replies.push(event);
  });
  return replies;
};

/** Count confirmed SDK and cache seed replies once per event ID, independent of row visibility. */
export const countLoadedThreadReplies = (
  threadId: string,
  seed: MatrixEvent[],
  sdk: MatrixEvent[]
) =>
  getThreadReplyEventsForRoot(
    [...seed, ...sdk].filter((event) => event.status == null),
    threadId
  ).length;

export const buildThreadReplyCountMap = (events: ThreadEventLike[]): Map<string, number> => {
  const counts = new Map<string, number>();
  forEachThreadReplyEvent(events, (_event, threadRootId) => {
    counts.set(threadRootId, (counts.get(threadRootId) ?? 0) + 1);
  });

  return counts;
};

export const buildVisibleThreadReplyCountMap = (
  events: VisibleThreadEventLike[],
  room?: Room
): Map<string, number> => {
  const seenEventIds = new Set<string>();
  const counts = new Map<string, number>();

  events.forEach((event) => {
    const eventId = event.getId();
    const { threadRootId } = event;
    if (!eventId || !threadRootId || eventId === threadRootId || seenEventIds.has(eventId)) {
      return;
    }
    seenEventIds.add(eventId);

    if (!isVisibleThreadReplyEvent(event, room)) return;

    counts.set(threadRootId, (counts.get(threadRootId) ?? 0) + 1);
  });

  return counts;
};

export const buildVisibleThreadParticipantMap = (
  events: VisibleThreadEventLike[],
  maxParticipants = 3,
  room?: Room
): Map<string, string[]> => {
  const seenEventIds = new Set<string>();
  const participants = new Map<string, string[]>();
  const participantSets = new Map<string, Set<string>>();

  [...events].reverse().forEach((event) => {
    const eventId = event.getId();
    const { threadRootId } = event;
    if (!eventId || !threadRootId || eventId === threadRootId || seenEventIds.has(eventId)) {
      return;
    }
    seenEventIds.add(eventId);

    if (!isVisibleThreadReplyEvent(event, room)) return;

    const senderId = getThreadParticipantSenderId(event);
    if (!senderId) return;

    const threadParticipants = participants.get(threadRootId) ?? [];
    if (threadParticipants.length >= maxParticipants) return;

    const threadParticipantSet = participantSets.get(threadRootId) ?? new Set<string>();
    if (threadParticipantSet.has(senderId)) return;

    threadParticipantSet.add(senderId);
    participantSets.set(threadRootId, threadParticipantSet);
    participants.set(threadRootId, [...threadParticipants, senderId]);
  });

  return participants;
};

/** A root candidate may be an ordinary standalone message, not yet marked as a thread root. */
export const getThreadRootCandidate = (
  room: Pick<Room, 'findEventById' | 'getThread'>,
  id: string,
  thread = room.getThread(id)
) => thread?.rootEvent ?? room.findEventById(id);

export const getValidThreadRootEvent = (
  room: Pick<Room, 'findEventById' | 'getThread'>,
  threadRootId?: string
): MatrixEvent | undefined => {
  if (!threadRootId) return undefined;

  const candidateThreadRoot = getThreadRootCandidate(room, threadRootId);

  if (!candidateThreadRoot || candidateThreadRoot.getId() !== threadRootId) {
    return undefined;
  }

  return candidateThreadRoot.isThreadRoot ? candidateThreadRoot : undefined;
};
