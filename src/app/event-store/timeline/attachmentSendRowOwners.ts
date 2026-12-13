import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import { getEventReactions } from '../../matrix/room';
import { getKnownThreadReplyCount } from '../threads/threadUtils';

export const memberTimelineSet = (room: Room, event: MatrixEvent, fallback: EventTimelineSet) => {
  const root = event.threadRootId;
  return root && root !== event.getId()
    ? (room.getThread(root)?.timelineSet ?? fallback)
    : room.getUnfilteredTimelineSet();
};

/** Persistent controls that need a standalone row, including relations kept by Classic history. */
export const hasAttachmentSendRowOwner = (
  room: Room,
  event: MatrixEvent,
  timelineSet: EventTimelineSet,
  pinned: ReadonlySet<string>,
  {
    forksByPoint,
    textAnchored,
    fallbackReplyCount = 0,
  }: {
    forksByPoint?: ReadonlyMap<string, unknown>;
    textAnchored?: boolean;
    fallbackReplyCount?: number;
  } = {}
): boolean => {
  const id = event.getId()!;
  if (
    pinned.has(id) ||
    forksByPoint?.has(id) ||
    (room.getThread(id)?.length ?? 0) > 0 ||
    (textAnchored && Math.max(getKnownThreadReplyCount(event) ?? 0, fallbackReplyCount) > 0)
  )
    return true;
  const memberSet = memberTimelineSet(room, event, timelineSet);
  return (
    !!getEventReactions(timelineSet, id)?.getRelations().length ||
    (memberSet !== timelineSet && !!getEventReactions(memberSet, id)?.getRelations().length)
  );
};
