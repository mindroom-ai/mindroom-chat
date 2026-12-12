import {
  MAIN_ROOM_TIMELINE,
  type MatrixEvent,
  ReceiptType,
  type Room,
  type Thread,
  threadIdForReceipt,
} from 'matrix-js-sdk';

/** Joined members whose public receipt reached the event, not just those who posted after it. */
export const getJoinedEventReaders = (
  room: Room,
  event: MatrixEvent,
  myUserId?: string | null
): string[] => {
  const eventId = event.getId();
  if (!eventId) return [];
  const sender = event.getSender();
  const threadId = threadIdForReceipt(event);
  const thread = threadId === MAIN_ROOM_TIMELINE ? null : room.getThread(threadId);

  // hasUserReadEvent counts synthetic receipts too. Check how far the real one reached.
  // The room stores both main and unthreaded receipts, but only unthreaded ones span threads.
  const hasPublicReceipt = (context: Room | Thread, userId: string): boolean => {
    const receipt = context.getReadReceiptForUserId(userId, true, ReceiptType.Read);
    if (!receipt || (receipt.data.thread_id && receipt.data.thread_id !== threadId)) return false;
    return (
      receipt.eventId === eventId || (room.compareEventOrdering(receipt.eventId, eventId) ?? -1) > 0
    );
  };

  return room
    .getJoinedMembers()
    .map(({ userId }) => userId)
    .filter(
      (userId) =>
        userId !== myUserId &&
        userId !== sender &&
        room.hasUserReadEvent(userId, eventId) &&
        ((thread && hasPublicReceipt(thread, userId)) || hasPublicReceipt(room, userId))
    );
};

export const getEventReadersById = (
  room: Room,
  eventId: string,
  myUserId?: string | null
): string[] => {
  const event = room.findEventById(eventId);
  return event ? getJoinedEventReaders(room, event, myUserId) : [];
};

export const sameReaders = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((userId, index) => userId === b[index]);
