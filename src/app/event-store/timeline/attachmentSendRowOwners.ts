import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import { readAgentNotice } from '../../matrix/protocol/agentNotices';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { getThreadSummaryInfo, isThreadSummaryEvent } from '../../matrix/protocol/threadSummary';
import { getEventReactions } from '../../matrix/room';
import { getKnownThreadReplyCount } from '../threads/threadUtils';

export const memberTimelineSet = (room: Room, event: MatrixEvent, fallback: EventTimelineSet) => {
  const root = event.threadRootId;
  return root && root !== event.getId()
    ? (room.getThread(root)?.timelineSet ?? fallback)
    : room.getUnfilteredTimelineSet();
};

/** These thread rows are rendered or folded as notices, not as message bodies with attachments. */
export const isQuietAttachmentAnchor = (
  room: Room,
  event: MatrixEvent,
  content: Record<string, unknown>,
  viewerId: string | undefined
): boolean =>
  (isThreadSummaryEvent(event) && !!getThreadSummaryInfo(content)) ||
  (isTrustedMindroomAgent(event.getSender(), viewerId, room) &&
    readAgentNotice(content, event.getTs()) !== null);

/** Persistent controls that need a standalone row, including relations kept by Classic history. */
export const hasAttachmentSendRowOwner = (
  room: Room,
  event: MatrixEvent,
  timelineSet: EventTimelineSet,
  pinned: ReadonlySet<string>,
  {
    forksByPoint,
    forksByThread,
    textAnchored,
    fallbackReplyCount = 0,
  }: {
    forksByPoint?: ReadonlyMap<string, unknown>;
    forksByThread?: ReadonlyMap<string, ReadonlyMap<string, unknown>>;
    textAnchored?: boolean;
    fallbackReplyCount?: number;
  } = {}
): boolean => {
  const id = event.getId()!;
  if (
    pinned.has(id) ||
    forksByPoint?.has(id) ||
    (room.getThread(id)?.length ?? 0) > 0 ||
    (textAnchored &&
      (forksByThread?.get(event.threadRootId ?? id)?.has(id) ||
        Math.max(getKnownThreadReplyCount(event) ?? 0, fallbackReplyCount) > 0))
  )
    return true;
  const memberSet = memberTimelineSet(room, event, timelineSet);
  return (
    !!getEventReactions(timelineSet, id)?.getRelations().length ||
    (memberSet !== timelineSet && !!getEventReactions(memberSet, id)?.getRelations().length)
  );
};
