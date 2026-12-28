import { RoomEvent, type MatrixEvent, type Room, type Thread } from 'matrix-js-sdk';
import {
  exactThreadReceiptState,
  ownReceipts,
  readTypes,
  seenReceipt,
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
  const slots = (scope: string, context: Room | Thread | null) =>
    readTypes.map((type) => {
      // The SDK's default slot includes local echoes; its room slot also combines scopes.
      const sdk = context?.getReadReceiptForUserId(userId, true, type);
      return (
        seenReceipt(room, userId, type, scope) ??
        (sdk && (sdk.data.thread_id ?? '') === scope
          ? { eventId: sdk.eventId, ts: sdk.data.ts }
          : undefined)
      );
    });
  const unthreaded = slots('', room);
  const threaded = slots(threadId, thread);
  const snapshot = (): CapturedThreadReceipts => ({
    unthreaded: unthreaded.flatMap((receipt) => (receipt ? [receipt] : [])),
    threaded: threaded.flatMap((receipt) => (receipt ? [receipt.eventId] : [])),
  });
  const captured = snapshot();
  const { readPositions } = exactThreadReceiptState(room, userId, threadId, {
    thread,
    knownEvents,
    captured,
    includeUnresolvedUnthreaded: false,
  });
  return {
    receipts: { ...captured, readPositions },
    subscribe: (apply: (receipts: CapturedThreadReceipts) => void) => {
      const echoes = new Set<string>();
      const onReceipt = (event: MatrixEvent, _room: Room, synthetic?: boolean) => {
        let changed = false;
        for (const { eventId, type, data } of ownReceipts(event, userId)) {
          const scope = data.thread_id ?? '';
          const receipts = scope === '' ? unthreaded : scope === threadId ? threaded : undefined;
          if (!receipts) continue;
          const key = `${scope}\n${type}\n${eventId}`;
          // A local read's server echo can pass the cutoff with clock skew.
          if (synthetic) echoes.add(key);
          if (echoes.has(key)) continue;
          const ts = data.ts;
          const index = readTypes.indexOf(type);
          if (
            typeof ts !== 'number' ||
            !(ts > 0 && ts < openedAt) ||
            ts < (receipts[index]?.ts ?? 0)
          )
            continue;
          receipts[index] = { eventId, ts };
          changed = true;
        }
        if (changed) apply({ ...snapshot(), readPositions });
      };
      room.on(RoomEvent.Receipt, onReceipt);
      return () => {
        room.off(RoomEvent.Receipt, onReceipt);
      };
    },
  };
};
