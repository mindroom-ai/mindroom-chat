import {
  MAIN_ROOM_TIMELINE,
  type MatrixEvent,
  ReceiptType,
  type Room,
  threadIdForReceipt,
} from 'matrix-js-sdk';

// getReadReceiptForUserId merges the room's main and unthreaded receipts, and
// getLastUnthreadedReceiptFor lacks the event ID. The SDK's internal RoomReceipts
// index used by hasUserReadEvent keeps both positions, each with a real and a synthetic entry.
// The tests in receiptReaders.test.ts use the real SDK to catch layout changes on upgrades.
type SdkReceipt = { eventId: string; receiptType: string };
type SdkReceiptsByUser = { data?: ReadonlyMap<string, { real?: SdkReceipt }> };
type SdkRoom = {
  roomReceipts?: {
    unthreadedReceipts?: SdkReceiptsByUser;
    threadedReceipts?: { data?: ReadonlyMap<string, SdkReceiptsByUser> };
  };
};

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
  const timeline = threadId === MAIN_ROOM_TIMELINE ? room : room.getThread(threadId);

  const { roomReceipts } = room as unknown as SdkRoom;
  const reachesEvent = (id: string): boolean =>
    id === eventId || (room.compareEventOrdering(id, eventId) ?? -1) >= 0;

  const hasPublicReceipt = (userId: string): boolean => {
    const receipt = timeline?.getReadReceiptForUserId(userId, true, ReceiptType.Read);
    if (receipt && reachesEvent(receipt.eventId)) return true;

    // A thread also admits unthreaded receipts. For the main timeline, check whichever
    // position the room getter did not return.
    const other =
      timeline === room && receipt && !receipt.data.thread_id
        ? roomReceipts?.threadedReceipts?.data?.get(MAIN_ROOM_TIMELINE)
        : roomReceipts?.unthreadedReceipts;
    const real = other?.data?.get(userId)?.real;
    return real?.receiptType === ReceiptType.Read && reachesEvent(real.eventId);
  };

  return room
    .getJoinedMembers()
    .map(({ userId }) => userId)
    .filter(
      (userId) =>
        userId !== myUserId &&
        userId !== sender &&
        room.hasUserReadEvent(userId, eventId) &&
        hasPublicReceipt(userId)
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
