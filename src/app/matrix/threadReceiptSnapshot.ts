import { RoomEvent, type MatrixEvent, type Room, type Thread } from 'matrix-js-sdk';
import { hasAppliedServerSync, onServerSyncApplied } from './client/serverSyncApplied';
import {
  exactThreadReceiptState,
  ownReceipts,
  readTypes,
  seenReceipt,
  threadedReceiptEventIds,
  unthreadedReceipts,
  type CapturedThreadReceipts,
} from './receiptReadTs';
import { isSendingReceipt } from './state/roomToUnread';

/** Keep opening positions already proved; retain identities, not receipt-time estimates, for the rest. */
export const captureThreadReceipts = (
  room: Room,
  userId: string,
  threadId: string,
  thread: Thread | null,
  knownEvents: readonly MatrixEvent[]
): CapturedThreadReceipts => {
  const captured = {
    unthreaded: unthreadedReceipts(room, userId),
    threaded: [...threadedReceiptEventIds(room, userId, threadId, thread)],
  };
  const { readPositions } = exactThreadReceiptState(room, userId, threadId, {
    thread,
    knownEvents,
    captured,
    includeUnresolvedUnthreaded: false,
  });
  return { ...captured, readPositions };
};

/** Reconcile opening receipts when startup reaches live sync, not when the visit reads its tail. */
export const onStartupThreadReceipts = (
  room: Room,
  userId: string,
  threadId: string,
  apply: (receipts: CapturedThreadReceipts) => void
) => {
  const mx = room.client;
  if (!mx?.getSyncState || hasAppliedServerSync(mx)) return undefined;
  const slots = (scope: string) => readTypes.map((type) => seenReceipt(room, userId, type, scope));
  const unthreaded = slots('');
  const threaded = slots(threadId);
  const sent = new Set<string>();
  let changed = false;
  const onReceipt = (event: MatrixEvent, _room: Room, synthetic?: boolean) => {
    if (synthetic && !isSendingReceipt()) return;
    for (const { eventId, type, data } of ownReceipts(event, userId)) {
      const scope = data.thread_id ?? '';
      if (scope !== '' && scope !== threadId) continue;
      const key = `${scope}\n${type}\n${eventId}`;
      if (synthetic) {
        sent.add(key);
        continue;
      }
      // The homeserver's receipt timestamp is not comparable to this device's opening time.
      if (sent.has(key)) continue;
      const receipts = scope === '' ? unthreaded : threaded;
      const ts = data.ts;
      const index = readTypes.indexOf(type);
      if (typeof ts !== 'number' || !(ts > 0) || ts < (receipts[index]?.ts ?? 0)) continue;
      receipts[index] = { eventId, ts, threadId: scope };
      changed = true;
    }
  };
  const stop = () => {
    room.off(RoomEvent.Receipt, onReceipt);
    stopSync();
  };
  room.on(RoomEvent.Receipt, onReceipt);
  const stopSync = onServerSyncApplied(mx, () => {
    stop();
    if (changed)
      apply({
        unthreaded: unthreaded.filter((receipt) => receipt !== undefined),
        threaded: threaded.flatMap((receipt) => (receipt ? [receipt.eventId] : [])),
      });
  });
  return stop;
};
