import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { isUnreadWorthyReply } from '../event-store/threads/roomThreadList';
import { collectThreadReceiptEvents, getFinishingEdit } from '../event-store/threads/streamFinish';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { isMainTimelineMessageUnread } from '../matrix/mainTimelineRead';
import { exactThreadReceiptState, isAfterThreadReceipt } from '../matrix/receiptReadTs';
import { getEditedEvent } from '../matrix/room';

export type ThreadOpeningChoice = 'latest' | 'gap' | { eventId: string; incomplete: boolean };

type OpeningHistory = {
  room: Room;
  thread: Thread | null;
  threadId: string;
  viewerId: string;
  events: readonly MatrixEvent[];
  backwardBoundaryConfirmed: boolean;
  tailComplete: boolean;
  connectedTail: readonly MatrixEvent[];
  previewTail?: MatrixEvent;
};

export const readThreadOpeningEvidence = ({
  room,
  thread,
  threadId,
  viewerId,
  events,
  backwardBoundaryConfirmed,
  tailComplete,
  connectedTail,
  previewTail,
}: OpeningHistory) => {
  const replies = events.flatMap((event) => {
    const id = event.getId();
    if (!id || event.status || !isUnreadWorthyReply(event, room) || event.threadRootId !== threadId)
      return [];
    return [
      {
        id,
        event,
        edit: getEditedEvent(id, event, thread?.timelineSet),
        finish: getFinishingEdit(event, thread ?? undefined),
      },
    ];
  });
  let unresolved = false;
  const evidence = exactThreadReceiptState(room, viewerId, threadId, {
    thread,
    knownTargets: collectThreadReceiptEvents(replies),
    includeUnresolvedUnthreaded: false,
    onUnresolved: () => {
      unresolved = true;
    },
  });
  // A verified reply/receipt target in the connected live window proves the rest of the
  // unread range is loaded, even if older pages (or a detached target) are still missing.
  const receiptInTail =
    tailComplete &&
    connectedTail.some((event) => {
      const id = event.getId();
      return id !== undefined && id !== threadId && evidence.readPositions.has(id);
    });
  const unreadReplies = replies.filter(
    ({ event, finish }) =>
      event.getSender() !== viewerId &&
      (isAfterThreadReceipt(evidence, event, finish) ||
        // A new synthetic receipt on an own reply cannot read peers beyond the preview.
        (!!previewTail && (finish ?? event).getTs() > previewTail.getTs()))
  );
  // Unknown targets cannot undo positive proof that the connected backlog, including
  // late finishes on older replies, is already read.
  unresolved &&= !(receiptInTail && !unreadReplies.length);
  const tail = replies.at(-1);
  const tailAlreadyRead =
    !!tail && !unreadReplies.length && !isAfterThreadReceipt(evidence, tail.event, tail.finish);
  return {
    unreadReplies,
    tailAlreadyRead: tailAlreadyRead && !unresolved,
    incomplete:
      unresolved ||
      !(
        (backwardBoundaryConfirmed && tailComplete) ||
        receiptInTail ||
        (tailComplete && tailAlreadyRead)
      ),
    unresolved,
    receiptInTail,
  };
};

/** Choose the anchor once, from renderable history rather than detached permalink previews. */
export const resolveThreadOpening = ({
  visibleRow,
  requireReceiptInTail = false,
  ...history
}: OpeningHistory & {
  visibleRow: (id: string, event: MatrixEvent) => string | undefined;
  requireReceiptInTail?: boolean;
}): ThreadOpeningChoice | undefined => {
  const { room, threadId, viewerId, events } = history;
  const { unreadReplies, incomplete, unresolved, receiptInTail } =
    readThreadOpeningEvidence(history);
  // While older history is still loading, only a verified position in the live window
  // can establish the opening before the session settles.
  if (requireReceiptInTail && (!receiptInTail || unresolved)) return undefined;
  const root = events.find((event) => event.getId() === threadId);
  if (root && !isRowlessTimelineEvent(root) && isMainTimelineMessageUnread(room, root, viewerId)) {
    const eventId = visibleRow(threadId, root);
    if (eventId) return { eventId, incomplete };
  }
  if (!unresolved) {
    for (const { id, event } of unreadReplies) {
      const eventId = history.previewTail ? id : visibleRow(id, event);
      if (eventId) return { eventId, incomplete };
    }
  }
  return incomplete ? 'gap' : 'latest';
};
