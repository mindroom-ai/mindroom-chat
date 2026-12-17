import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { isUnreadWorthyReply } from '../event-store/threads/roomThreadList';
import { collectThreadReceiptEvents, getFinishingEdit } from '../event-store/threads/streamFinish';
import { isRowlessTimelineEvent } from '../event-store/timeline/timelineRowTypes';
import { isMainTimelineMessageUnread } from '../matrix/mainTimelineRead';
import { exactThreadReceiptState, isAfterThreadReceipt } from '../matrix/receiptReadTs';
import { getEditedEvent } from '../matrix/room';

export type ThreadOpeningChoice =
  'latest' | 'gap' | { eventId: string; incomplete: boolean; previewWindow?: string };

type OpeningHistory = {
  room: Room;
  thread: Thread | null;
  threadId: string;
  viewerId: string;
  events: readonly MatrixEvent[];
  backwardBoundaryConfirmed: boolean;
  tailComplete: boolean;
  connectedTail: readonly MatrixEvent[];
  previewTailTs?: number;
  checkPreviewWindow?: boolean;
  pendingEdit?: (event: MatrixEvent) => boolean;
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
  previewTailTs,
  checkPreviewWindow,
  pendingEdit,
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
  const receiptTargets = {
    thread,
    knownTargets: collectThreadReceiptEvents(replies),
    includeUnresolvedUnthreaded: false,
  };
  const evidence = exactThreadReceiptState(room, viewerId, threadId, {
    ...receiptTargets,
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
  const realEvidence =
    previewTailTs === undefined
      ? undefined
      : exactThreadReceiptState(room, viewerId, threadId, { ...receiptTargets, realOnly: true });
  const unreadReplies = replies.filter(
    ({ event, finish }) =>
      event.getSender() !== viewerId &&
      // A newer synthetic own receipt is not proof of reads beyond the saved window.
      isAfterThreadReceipt(
        previewTailTs !== undefined && (finish ?? event).getTs() > previewTailTs
          ? realEvidence
          : evidence,
        event,
        finish
      )
  );
  // Unknown targets cannot undo positive proof that the connected backlog, including
  // late finishes on older replies, is already read.
  unresolved &&= !(receiptInTail && !unreadReplies.length);
  const tail = replies.at(-1);
  const tailAlreadyRead =
    !unresolved &&
    !!tail &&
    !unreadReplies.length &&
    !isAfterThreadReceipt(evidence, tail.event, tail.finish);
  const pendingRepair = replies.some(
    ({ event, finish }) => !finish && event.getSender() !== viewerId && pendingEdit?.(event)
  );
  const root = events.find((event) => event.getId() === threadId);
  return {
    unreadRoot:
      root && !isRowlessTimelineEvent(root) && isMainTimelineMessageUnread(room, root, viewerId)
        ? { id: threadId, event: root }
        : undefined,
    unreadReplies,
    pendingRepair,
    previewWindow:
      (checkPreviewWindow || pendingRepair) &&
      JSON.stringify(replies.map(({ id, finish }) => [id, finish?.getId()])),
    tailAlreadyRead,
    incomplete:
      unresolved ||
      !tailComplete ||
      !(backwardBoundaryConfirmed || receiptInTail || tailAlreadyRead),
    unresolved,
    receiptInTail,
  };
};

/** Choose the anchor once, from renderable history rather than detached permalink previews. */
export const resolveThreadOpening = ({
  visibleRow,
  requireReceiptInTail = false,
  evidence,
}: {
  visibleRow: (id: string, event: MatrixEvent) => string | undefined;
  requireReceiptInTail?: boolean;
  evidence: ReturnType<typeof readThreadOpeningEvidence>;
}): ThreadOpeningChoice | undefined => {
  const { unreadRoot, unreadReplies, incomplete, unresolved, receiptInTail, previewWindow } =
    evidence;
  // While older history is still loading, only a verified position in the live window
  // can establish the opening before the session settles.
  if (requireReceiptInTail && (!receiptInTail || unresolved)) return undefined;
  const unread = (eventId: string) => ({
    eventId,
    incomplete,
    // Keep the exact reply/finish window, not just the tail, for provisional unread placement.
    ...(!incomplete && previewWindow && { previewWindow }),
  });
  if (unreadRoot) {
    const eventId = visibleRow(unreadRoot.id, unreadRoot.event);
    if (eventId) return unread(eventId);
  }
  if (!unresolved) {
    for (const { id, event } of unreadReplies) {
      const eventId = visibleRow(id, event);
      if (eventId) return unread(eventId);
    }
  }
  return incomplete ? 'gap' : 'latest';
};
