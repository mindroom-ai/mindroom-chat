import type { ReceiptType, MatrixClient, MatrixEvent } from 'matrix-js-sdk';
import { MAIN_ROOM_TIMELINE } from 'matrix-js-sdk/lib/@types/read_receipts';
import { isEventId, isRoomId } from '../lib/matrixIds';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  removeStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';
import { isClientDeactivated } from './client/closeClient';
import { confirmedReceiptTarget } from './receiptTargets';
import { boundedReceiptFacts } from './threadReceiptTargets';

// A successful POST can precede saved sync. Keep its exact position, not the SDK's local echo.
// An empty scope is room-wide, distinct from the main timeline and each thread.
type Ack = [roomId: string, scope: string, eventId: string, ts: number];
const keyOf = (user: string) => `mindroom.scopedReceiptAcks:${encodeURIComponent(user)}`;
const scopeKey = (roomId: string, scope: string) => `${roomId}\n${scope}`;
const accounts = new Map<string, { byScope: Map<string, Ack[]> }>();
const inFlight = new WeakMap<MatrixClient, Set<Ack>>();
export const inFlightScopedReceipts = (mx: MatrixClient, roomId: string, scope: string) =>
  [...(inFlight.get(mx) ?? [])].filter(([room, thread]) => room === roomId && thread === scope);
const valid = (value: unknown): value is Ack =>
  Array.isArray(value) &&
  value.length === 4 &&
  isRoomId(value[0]) &&
  (value[1] === '' || value[1] === MAIN_ROOM_TIMELINE || isEventId(value[1])) &&
  isEventId(value[2]) &&
  Number.isFinite(value[3]);
const parse = (raw: string | null): Ack[] => {
  try {
    const value: unknown = JSON.parse(raw ?? 'null');
    return Array.isArray(value) ? value.filter(valid) : [];
  } catch {
    return [];
  }
};
const index = (facts: Ack[]) => {
  const byScope = new Map<string, Ack[]>();
  const bounded = boundedReceiptFacts(
    facts,
    ([room, scope, event]) => `${scopeKey(room, scope)}\n${event}`
  );
  for (const ack of bounded.values()) {
    const key = scopeKey(ack[0], ack[1]);
    const entries = byScope.get(key);
    if (!entries) byScope.set(key, [ack]);
    else if (entries[0]?.[3] === ack[3]) entries.push(ack);
  }
  return byScope;
};
const accountOf = (user: string) => {
  const cached = accounts.get(user);
  if (cached) return cached;
  const account = { byScope: index(parse(getStorageItemSafe(getSafeLocalStorage(), keyOf(user)))) };
  accounts.set(user, account);
  return account;
};

export const scopedReceiptAcks = (user: string, roomId: string, scope: string) =>
  accountOf(user).byScope.get(scopeKey(roomId, scope)) ?? [];

export const mainReceiptAckTs = (user: string, roomId: string) =>
  Math.max(
    scopedReceiptAcks(user, roomId, MAIN_ROOM_TIMELINE)[0]?.[3] ?? -Infinity,
    scopedReceiptAcks(user, roomId, '')[0]?.[3] ?? -Infinity
  );

export const clearScopedReceiptAcks = (user: string) => {
  accounts.delete(user);
  removeStorageItemSafe(getSafeLocalStorage(), keyOf(user));
};

export const sendScopedReceipt = async (
  mx: MatrixClient,
  event: MatrixEvent,
  type: ReceiptType,
  scope: string
) => {
  const user = mx.getUserId();
  if (!user || mx.isGuest?.() || isClientDeactivated(mx)) return;
  const account = accountOf(user);
  const ts = confirmedReceiptTarget(event)?.origin_server_ts;
  const ack = [event.getRoomId(), scope, event.getId(), ts];
  const pending = inFlight.get(mx) ?? new Set<Ack>();
  inFlight.set(mx, pending);
  // Register before the SDK emits its synchronous optimistic echo.
  if (valid(ack)) pending.add(ack);
  try {
    const posted = scope
      ? mx.sendReceipt(event, type, { thread_id: scope })
      : mx.sendReadReceipt(event, type, true);
    await posted;
    if (
      posted === undefined ||
      !valid(ack) ||
      isClientDeactivated(mx) ||
      accounts.get(user) !== account
    )
      return;
    const storage = getSafeLocalStorage();
    const key = keyOf(user);
    account.byScope = index([
      ack,
      ...parse(getStorageItemSafe(storage, key)),
      ...[...account.byScope.values()].flat(),
    ]);
    setStorageItemSafe(storage, key, JSON.stringify([...account.byScope.values()].flat()));
  } finally {
    if (valid(ack)) pending.delete(ack);
  }
};
