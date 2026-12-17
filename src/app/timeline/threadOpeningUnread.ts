import type { MatrixEvent, Room, Thread } from 'matrix-js-sdk';
import { isUnreadWorthyReply } from '../event-store/threads/roomThreadList';
import { collectThreadReceiptEvents, getFinishingEdit } from '../event-store/threads/streamFinish';
import { isMainTimelineMessageUnread } from '../matrix/mainTimelineRead';
import { exactThreadReceiptState, isAfterThreadReceipt } from '../matrix/receiptReadTs';
import { getEditedEvent } from '../matrix/room';

/** The first unread row, null when caught up, or undefined when the boundary is unknown. */
export const firstUnreadThreadRow = ({
  room,
  thread,
  threadId,
  viewerId,
  events,
  historyStartsAtRoot,
  serverSyncApplied,
  visibleRow,
}: {
  room: Room;
  thread: Thread | null;
  threadId: string;
  viewerId: string;
  events: readonly MatrixEvent[];
  historyStartsAtRoot: boolean;
  serverSyncApplied: boolean;
  visibleRow: (event: MatrixEvent) => string | undefined;
}): string | null | undefined => {
  const root = events.find((event) => event.getId() === threadId);
  const rootRow = root && visibleRow(root);
  if (serverSyncApplied && root && rootRow && isMainTimelineMessageUnread(room, root, viewerId))
    return rootRow;
  const replies = events.flatMap((event) => {
    const id = event.getId();
    if (!id || event.status || event.threadRootId !== threadId || !isUnreadWorthyReply(event, room))
      return [];
    return [
      {
        event,
        edit: getEditedEvent(id, event, thread?.timelineSet),
        finish: getFinishingEdit(event, thread ?? undefined),
      },
    ];
  });
  let unresolved = false;
  const state = exactThreadReceiptState(room, viewerId, threadId, {
    thread,
    knownTargets: collectThreadReceiptEvents(replies),
    includeUnresolvedUnthreaded: false,
    onUnresolved: () => {
      unresolved = true;
    },
  });
  // An absent receipt in a cached preview is not evidence of an unread backlog.
  if (unresolved || (!serverSyncApplied && state.readPositions.size === 0)) return undefined;
  // A receipt inside the loaded window can establish the boundary without older pages.
  if (!historyStartsAtRoot && !replies.some(({ event }) => !isAfterThreadReceipt(state, event)))
    return undefined;
  for (const { event, finish } of replies) {
    if (event.getSender() === viewerId || !isAfterThreadReceipt(state, event, finish)) continue;
    const row = visibleRow(event);
    if (row) return row;
  }
  return null;
};
