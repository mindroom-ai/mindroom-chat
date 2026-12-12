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
type DanglingReceipt = {
  userId: string;
  receiptType: ReceiptType;
  receipt: { thread_id?: string };
  synthetic: boolean;
};
type SdkRoom = {
  roomReceipts?: {
    unthreadedReceipts?: SdkReceiptsByUser;
    threadedReceipts?: { data?: ReadonlyMap<string, SdkReceiptsByUser> };
    danglingReceipts?: { data?: ReadonlyMap<string, DanglingReceipt[]> };
  };
};

// A streamed reply's receipt names the finishing edit. After a reload the server may only
// bundle that edit with the reply, leaving the SDK without a timeline position for its ID.
const bundledEditTargets = (room: Room, threadId: string) => {
  const targets = new Map<string, string>();
  const collect = (candidate: MatrixEvent) => {
    const id = candidate.getId();
    if (!id) return;
    const bundled = candidate.replacingEventId?.();
    const applied = candidate.replacingEvent?.()?.getId();
    if (bundled) targets.set(bundled, id);
    if (applied) targets.set(applied, id);
  };
  if (threadId === MAIN_ROOM_TIMELINE) {
    const timelines = room.getUnfilteredTimelineSet?.().getTimelines() ?? [room.getLiveTimeline()];
    for (const timeline of timelines) timeline.getEvents().forEach(collect);
  } else {
    const thread = room.getThread(threadId);
    thread?.events?.forEach(collect);
    if (thread?.replyToEvent) collect(thread.replyToEvent);
  }
  return targets;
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

  let targets: Map<string, string> | undefined;
  const edits = () => (targets ??= bundledEditTargets(room, threadId));
  const order = (id: string) => (id === eventId ? 0 : room.compareEventOrdering(id, eventId));
  const reachesEvent = (id: string): boolean => {
    const position = order(id);
    if (position !== null) return position >= 0;
    const target = edits().get(id);
    return !!target && (order(target) ?? -1) >= 0;
  };

  // The SDK holds receipts on missing IDs outside its per-user indexes. In particular, a
  // newer main receipt can leave this as the only record of an unthreaded read on an edit.
  const dangling = roomReceipts?.danglingReceipts?.data;
  const bundledReaders = new Set<string>();
  if (dangling?.size) {
    for (const [editId, target] of edits()) {
      const receipts = dangling.get(editId);
      if (!receipts || (order(target) ?? -1) < 0) continue;
      for (const { userId, receiptType, receipt, synthetic } of receipts) {
        if (synthetic !== false || receiptType !== ReceiptType.Read) continue;
        if (!receipt.thread_id || receipt.thread_id === threadId) bundledReaders.add(userId);
      }
    }
  }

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
        (bundledReaders.has(userId) || hasPublicReceipt(userId))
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
