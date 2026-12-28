import { RoomEvent, type MatrixEvent, type Room, type Thread } from 'matrix-js-sdk';
import {
  exactThreadReceiptState,
  onReceiptProofHydrated,
  ownReceipts,
  readTypes,
  seenReceipt,
  threadedReceiptEventIds,
  unthreadedReceipts,
  type CapturedThreadReceipts,
} from './receiptReadTs';

/** Keep a visit's read boundary independent of its own reads and of sync state. */
export const captureThreadReceipts = (
  room: Room,
  userId: string,
  threadId: string,
  thread: Thread | null,
  knownEvents: readonly MatrixEvent[],
  openedAt: number
) => {
  const captured = {
    unthreaded: unthreadedReceipts(room, userId),
    threaded: [...threadedReceiptEventIds(room, userId, threadId, thread)],
  };
  const slots = (scope: string) => readTypes.map((type) => seenReceipt(room, userId, type, scope));
  const unthreaded = slots('');
  const threaded = slots(threadId);
  const { readPositions } = exactThreadReceiptState(room, userId, threadId, {
    thread,
    knownEvents,
    captured,
    includeUnresolvedUnthreaded: false,
  });
  const receipts: CapturedThreadReceipts = { ...captured, readPositions };
  return {
    receipts,
    subscribe: (apply: (receipts?: CapturedThreadReceipts) => void) => {
      const updated = new Set<string>();
      const onReceipt = (event: MatrixEvent, _room: Room, synthetic?: boolean) => {
        if (synthetic) return;
        let changed = false;
        for (const { eventId, type, data } of ownReceipts(event, userId)) {
          const scope = data.thread_id ?? '';
          if (scope !== '' && scope !== threadId) continue;
          const receipts = scope === '' ? unthreaded : threaded;
          const ts = data.ts;
          const index = readTypes.indexOf(type);
          if (
            typeof ts !== 'number' ||
            !(ts > 0 && ts < openedAt) ||
            ts < (receipts[index]?.ts ?? 0)
          )
            continue;
          receipts[index] = { eventId, ts, threadId: scope };
          updated.add(scope);
          changed = true;
        }
        if (!changed) return;
        // Drop replaced unresolved targets, but keep opening positions already proved.
        apply({
          readPositions,
          unthreaded: updated.has('')
            ? [
                ...captured.unthreaded.filter(({ eventId }) => readPositions.has(eventId)),
                ...unthreaded.filter((receipt) => receipt !== undefined),
              ]
            : captured.unthreaded,
          threaded: updated.has(threadId)
            ? [
                ...captured.threaded.filter((id) => readPositions.has(id)),
                ...threaded.flatMap((receipt) => (receipt ? [receipt.eventId] : [])),
              ]
            : captured.threaded,
        });
      };
      room.on(RoomEvent.Receipt, onReceipt);
      const stopProof =
        room.client &&
        onReceiptProofHydrated(room.client, (roomId) => {
          if (roomId === room.roomId) apply();
        });
      return () => {
        room.removeListener(RoomEvent.Receipt, onReceipt);
        stopProof?.();
      };
    },
  };
};
