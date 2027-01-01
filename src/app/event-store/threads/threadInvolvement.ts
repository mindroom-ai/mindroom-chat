import type { MatrixEvent } from 'matrix-js-sdk';
import { RelationType } from 'matrix-js-sdk/lib/@types/event';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';
import { isRecord } from '../../lib/isRecord';
import { currentUserTookPart } from './threadPeopleFilter';
import { getThreadSummaryReply } from '../../matrix/client/unopenedThreadEdits';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { ORIGINAL_SENDER_KEY } from '../../matrix/protocol/originalSender';
import { isPendingLocalEchoEvent } from '../../matrix/protocol/pendingLocalEcho';
import { isThreadSummaryEvent } from '../../matrix/protocol/threadSummary';
import { getBundledThreadPreviews } from './threadBundledPreviews';
import {
  getPreferredVisibleThreadReplyEvents,
  hasLoadedEveryThreadReply,
  isVisibleThreadReplyEvent,
  getVisibleThreadMessageCount,
} from './threadUtils';
import { getThreadReplyCount } from './threadRecord';
import {
  isThreadEventRemoved,
  mentionsViewer,
  resolveThreadRevision,
  type ThreadRevision,
  type ThreadRevisionPage,
} from './threadRevision';
import { roomThreadListIsListed } from './roomThreadList';

export const directlyMentions = (event: MatrixEvent | undefined, userId: string): boolean => {
  const replacement: unknown = event?.replacingEvent?.()?.getContent?.();
  const content: unknown = isRecord(replacement) ? replacement : event?.getContent?.();
  return mentionsViewer(content, userId);
};

const getPendingOwnThreadReply = (
  room: Room,
  threadRootId: string,
  currentUserId: string | undefined
): MatrixEvent | undefined => {
  if (!currentUserId) return undefined;

  return (room.relations?.getAllChildEventsForEvent?.(threadRootId) ?? [])
    .filter((event) => {
      const relation = event.getRelation?.();
      const isDirectThreadReply =
        event.threadRootId === threadRootId ||
        (relation?.rel_type === RelationType.Thread && relation.event_id === threadRootId);
      return (
        isDirectThreadReply &&
        event.getSender?.() === currentUserId &&
        isPendingLocalEchoEvent(event)
      );
    })
    .sort((left, right) => left.getTs() - right.getTs())
    .at(-1);
};

type ThreadInvolvementInput = {
  rootEvent?: MatrixEvent;
  rootContent?: Record<string, unknown>;
  thread: Thread | null | undefined;
  userId: string | undefined;
  visibleReplies?: MatrixEvent[];
  selectedReply?: ThreadRevision;
  revisionPage?: ThreadRevisionPage;
};

const involvesUser = (
  event: MatrixEvent | undefined,
  userId: string,
  content?: Record<string, unknown>
) =>
  event?.getSender?.() === userId ||
  (content ? mentionsViewer(content, userId) : directlyMentions(event, userId));

/** A saved revision with no event also displaces an older loaded mention. */
export const findInvolvedReply = (
  replies: MatrixEvent[],
  userId: string,
  selected?: ThreadRevision,
  matches: (event: MatrixEvent, userId: string) => boolean = involvesUser
) => {
  const source = selected?.source;
  if (source && (source.senderId === userId || source.mentionsViewer))
    return { eventId: source.eventId, senderId: source.senderId };
  const other = replies.findLast(
    (event) => event.getId() !== source?.eventId && matches(event, userId)
  );
  return other && { eventId: other.getId()!, senderId: other.getSender() };
};

export const isUserInvolvedInThread = ({
  rootEvent,
  rootContent,
  thread,
  userId,
  visibleReplies,
  selectedReply,
  revisionPage,
}: ThreadInvolvementInput): boolean =>
  !!userId &&
  (involvesUser(rootEvent, userId, rootContent) ||
    !!findInvolvedReply(
      visibleReplies ?? getPreferredVisibleThreadReplyEvents(thread),
      userId,
      selectedReply,
      revisionPage && thread
        ? (event, viewer) => {
            const id = event.getId();
            if (!id || isThreadEventRemoved(thread.room, id, revisionPage)) return false;
            const editId = event.replacingEvent()?.getId();
            if (!editId || !isThreadEventRemoved(thread.room, editId, revisionPage))
              return involvesUser(event, viewer);
            const revision = resolveThreadRevision(
              thread.room,
              id,
              [event],
              undefined,
              thread.timelineSet,
              revisionPage
            );
            return involvesUser(event, viewer, revision?.content ?? {});
          }
        : undefined
    ));

/**
 * Attribution uses the root and loaded visible replies, plus detached replies only when incomplete.
 * Read original content and skip title replies, plus detached roots, non-visible replies, and room-known redactions.
 */
export const hasAgentPostForUser = ({
  thread,
  rootEvent = thread?.rootEvent,
  userId,
  visibleReplies,
  selectedReply,
  revisionPage,
  room = thread?.room,
  bundledPreviews,
}: ThreadInvolvementInput & {
  room?: Room;
  bundledPreviews?: ReturnType<typeof getBundledThreadPreviews>;
}): boolean => {
  if (!userId) return false;
  const postedForUser = (event: MatrixEvent | undefined) =>
    !!event &&
    isTrustedMindroomAgent(event.getSender(), userId, room) &&
    event.getOriginalContent?.()?.[ORIGINAL_SENDER_KEY] === userId &&
    (!revisionPage || !room || !isThreadEventRemoved(room, event.getId()!, revisionPage));

  if (
    postedForUser(rootEvent) ||
    (selectedReply?.event &&
      postedForUser(selectedReply.event) &&
      !isThreadSummaryEvent(selectedReply.event)) ||
    (visibleReplies ?? getPreferredVisibleThreadReplyEvents(thread)).some(
      (event) => postedForUser(event) && !isThreadSummaryEvent(event)
    )
  )
    return true;
  if (hasLoadedEveryThreadReply(thread)) return false;

  const rootId = rootEvent?.getId() ?? thread?.id;
  const bundled = (bundledPreviews ?? (room && getBundledThreadPreviews(room, rootEvent)))?.reply;
  const source = bundledPreviews?.source;
  return [source ? source.sdkReply : getThreadSummaryReply(thread), bundled].some((event) => {
    const id = event?.getId();
    return (
      !!event &&
      !!id &&
      id !== rootId &&
      isVisibleThreadReplyEvent(event, room) &&
      !isThreadSummaryEvent(event) &&
      postedForUser(event) &&
      (!room || !isKnownRedactedEventId(room, id))
    );
  });
};

/** For me is broader than involvement, which also controls Following and Activity. */
export const resolveThreadInvolvement = ({
  room,
  threadRootId,
  userId,
  thread = room.getThread(threadRootId),
  fallbackRootEvent,
  rootEvent: selectedRoot = thread?.rootEvent ??
    room.findEventById(threadRootId) ??
    fallbackRootEvent,
  rootSenderId,
  rootContent,
  selectedReply,
  revisionPage,
  visibleReplies = getPreferredVisibleThreadReplyEvents(thread),
  bundledPreviews,
  replyCount,
}: Omit<ThreadInvolvementInput, 'thread' | 'rootEvent'> & {
  thread?: Thread | null;
  rootEvent?: MatrixEvent | null;
  room: Room;
  threadRootId: string;
  fallbackRootEvent?: MatrixEvent;
  rootSenderId?: string;
  bundledPreviews?: ReturnType<typeof getBundledThreadPreviews>;
  replyCount?: number;
}) => {
  const rootEvent = selectedRoot ?? undefined;
  const liveReplyCount =
    replyCount ??
    (thread && roomThreadListIsListed(room)
      ? getVisibleThreadMessageCount(thread, undefined, visibleReplies)
      : ((rootEvent && getThreadReplyCount(room, rootEvent)) ?? 0));
  const pendingOwnFirstReplyTs =
    liveReplyCount === 0
      ? getPendingOwnThreadReply(room, threadRootId, userId)?.getTs()
      : undefined;
  const input = {
    room,
    rootEvent,
    rootContent,
    thread,
    userId,
    visibleReplies,
    selectedReply,
    revisionPage,
    bundledPreviews,
  };
  const isInvolved =
    (!!userId && rootSenderId === userId) ||
    pendingOwnFirstReplyTs !== undefined ||
    isUserInvolvedInThread(input);
  // After redacting your only reply, the SDK may still count you until it rereads the root.
  const isForUser =
    isInvolved ||
    hasAgentPostForUser(input) ||
    (!!userId &&
      (bundledPreviews?.source
        ? room.myUserId === userId &&
          currentUserTookPart(userId, thread, rootEvent, bundledPreviews.source, revisionPage)
        : thread?.hasCurrentUserParticipated === true && thread.client?.getUserId?.() === userId));
  return { isInvolved, isForUser, pendingOwnFirstReplyTs };
};

/** One read per root for a synchronous filter pass, including workflow counts. */
export const createThreadForMeMatcher = (
  room: Room,
  userId = room.myUserId,
  fallbackRootEventMap?: ReadonlyMap<string, MatrixEvent>
) => {
  const matches = new Map<string, boolean>();
  return (threadRootId: string): boolean => {
    const cached = matches.get(threadRootId);
    if (cached !== undefined) return cached;
    const { isForUser } = resolveThreadInvolvement({
      room,
      threadRootId,
      userId,
      fallbackRootEvent: fallbackRootEventMap?.get(threadRootId),
    });
    matches.set(threadRootId, isForUser);
    return isForUser;
  };
};
