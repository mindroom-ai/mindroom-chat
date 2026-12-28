import {
  ClientEvent,
  RoomEvent,
  SyncState,
  type MatrixEvent,
  type Room,
  type SyncStateData,
  type Thread,
} from 'matrix-js-sdk';
import {
  exactThreadReceiptState,
  ownReceipts,
  readTypes,
  seenReceipt,
  threadedReceiptEventIds,
  unthreadedReceipts,
  type CapturedThreadReceipts,
} from './receiptReadTs';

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

const hasAppliedServerSync = (state: SyncState | null, data?: SyncStateData | null): boolean =>
  state === SyncState.Syncing || (state === SyncState.Prepared && !data?.fromCache);

/** Reconcile opening receipts when startup reaches live sync, not when the visit reads its tail. */
export const onStartupThreadReceipts = (
  room: Room,
  userId: string,
  threadId: string,
  openedAt: number,
  apply: (receipts: CapturedThreadReceipts) => void
) => {
  const mx = room.client;
  const state = mx?.getSyncState?.();
  if (state === undefined || hasAppliedServerSync(state, mx.getSyncStateData?.())) return undefined;
  const slots = (scope: string) => readTypes.map((type) => seenReceipt(room, userId, type, scope));
  const unthreaded = slots('');
  const threaded = slots(threadId);
  let changed = false;
  const onReceipt = (event: MatrixEvent, _room: Room, synthetic?: boolean) => {
    if (synthetic) return;
    for (const { eventId, type, data } of ownReceipts(event, userId)) {
      const scope = data.thread_id ?? '';
      const receipts = scope === '' ? unthreaded : scope === threadId ? threaded : undefined;
      if (!receipts) continue;
      const ts = data.ts;
      const index = readTypes.indexOf(type);
      if (typeof ts !== 'number' || !(ts > 0 && ts < openedAt) || ts < (receipts[index]?.ts ?? 0))
        continue;
      receipts[index] = { eventId, ts, threadId: scope as string };
      changed = true;
    }
  };
  const stop = () => {
    room.off(RoomEvent.Receipt, onReceipt);
    mx.off(ClientEvent.Sync, onSync);
  };
  const onSync = (
    state: SyncState | null,
    _previous: SyncState | null,
    data?: SyncStateData | null
  ) => {
    if (!hasAppliedServerSync(state, data)) return;
    stop();
    if (changed)
      apply({
        unthreaded: unthreaded.filter((receipt) => receipt !== undefined),
        threaded: threaded.flatMap((receipt) => (receipt ? [receipt.eventId] : [])),
      });
  };
  room.on(RoomEvent.Receipt, onReceipt);
  mx.on(ClientEvent.Sync, onSync);
  return stop;
};
