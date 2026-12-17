import { isEventId, isRoomId } from '../lib/matrixIds';
import {
  getSafeLocalStorage,
  getStorageItemSafe,
  removeStorageItemSafe,
  setStorageItemSafe,
} from '../lib/safeLocalStorage';
import { receiptTargetThreadId, type TargetLookup } from './receiptTargets';

// Facts about events, not receipts. Keep old targets when receipts advance: an unthreaded
// receipt can still name one, including after saved sync replays only the unthreaded receipt.
type Target = [roomId: string, threadId: string, eventId: string, ts: number];
type Targets = Map<string, Target>;
type Evidence = {
  threadId: string;
  raw: Record<string, unknown> | undefined;
  find: TargetLookup;
  /** Copying an already readable target to storage does not hydrate this tab. */
  alreadyHeld?: boolean;
};
const MAX_PER_ROOM = 200;
const MAX_PER_ACCOUNT = 1000;
const storageKey = (userId: string) =>
  `mindroom.threadReceiptTargets:${encodeURIComponent(userId)}`;
const targetKey = (roomId: string, eventId: string) => `${roomId}\n${eventId}`;
const cache = new Map<string, Targets>();

const validTarget = (entry: unknown): entry is Target =>
  Array.isArray(entry) &&
  entry.length === 4 &&
  isRoomId(entry[0]) &&
  isEventId(entry[1]) &&
  isEventId(entry[2]) &&
  typeof entry[3] === 'number' &&
  Number.isFinite(entry[3]);

const parse = (raw: string | null): Target[] => {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter(validTarget) : [];
  } catch {
    return [];
  }
};

export const boundedReceiptFacts = (entries: Target[], keyOf: (target: Target) => string) => {
  const targets: Targets = new Map();
  const counts = new Map<string, number>();
  for (const target of entries.sort((a, b) => b[3] - a[3])) {
    const [roomId] = target;
    const key = keyOf(target);
    const count = counts.get(roomId) ?? 0;
    if (targets.has(key) || count >= MAX_PER_ROOM) continue;
    targets.set(key, target);
    counts.set(roomId, count + 1);
    if (targets.size === MAX_PER_ACCOUNT) break;
  }
  return targets;
};

const newest = (entries: Target[]) =>
  boundedReceiptFacts(entries, ([roomId, , eventId]) => targetKey(roomId, eventId));

const cached = (userId: string): Targets => {
  const known = cache.get(userId);
  if (known) return known;
  const targets = newest(parse(getStorageItemSafe(getSafeLocalStorage(), storageKey(userId))));
  cache.set(userId, targets);
  return targets;
};

const getTarget = (userId: string, roomId: string, eventId: string) =>
  cached(userId).get(targetKey(roomId, eventId));

export const getThreadReceiptTargetTs = (
  userId: string,
  roomId: string,
  threadId: string,
  eventId: string
) => {
  const target = getTarget(userId, roomId, eventId);
  return target?.[1] === threadId ? target[3] : undefined;
};

export const getRoomReceiptTargetTs = (userId: string, roomId: string, eventId: string) =>
  getTarget(userId, roomId, eventId)?.[3];

const listeners = new Set<(userId: string, roomId: string) => void>();
export const onThreadReceiptTargetsChange = (
  userId: string,
  listener: (roomId: string) => void
) => {
  cached(userId);
  const notify = (account: string, roomId: string) => {
    if (userId === account) listener(roomId);
  };
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
};

const sameTarget = (a: Target | undefined, b: Target) => a?.[1] === b[1] && a[3] === b[3];
const replace = (userId: string, before: Targets, after: Targets, alreadyHeld?: Set<string>) => {
  cache.set(userId, after);
  const changed = new Set<string>();
  for (const [key, target] of before) if (!after.has(key)) changed.add(target[0]);
  for (const [key, target] of after) {
    const previous = before.get(key);
    if (!previous && alreadyHeld?.has(key)) continue;
    if (!sameTarget(previous, target)) changed.add(target[0]);
  }
  changed.forEach((roomId) => listeners.forEach((notify) => notify(userId, roomId)));
};

if (typeof window !== 'undefined') {
  window.addEventListener('storage', ({ key, newValue, storageArea }) => {
    if (storageArea && storageArea !== getSafeLocalStorage()) return;
    for (const [userId, before] of cache) {
      if (key === null || key === storageKey(userId))
        replace(userId, before, newest(parse(newValue)));
    }
  });
}

/** Verify and save in one write, merging other tabs' facts and retaining memory-only facts. */
export const rememberThreadReceiptTargets = (
  userId: string,
  roomId: string,
  evidence: Evidence[]
) => {
  const before = cached(userId);
  const facts: Target[] = [];
  const held = new Set<string>();
  for (const { threadId, raw, find, alreadyHeld } of evidence) {
    const fact = [roomId, threadId, raw?.event_id, raw?.origin_server_ts];
    if (
      validTarget(fact) &&
      !sameTarget(before.get(targetKey(roomId, fact[2])), fact) &&
      receiptTargetThreadId(roomId, raw, find) === threadId
    ) {
      facts.push(fact);
      if (alreadyHeld) held.add(targetKey(roomId, fact[2]));
    }
  }
  if (!facts.length) return;
  const storage = getSafeLocalStorage();
  const key = storageKey(userId);
  const stored = getStorageItemSafe(storage, key);
  const after = newest([...facts, ...parse(stored), ...before.values()]);
  const value = JSON.stringify([...after.values()]);
  if (value !== stored) setStorageItemSafe(storage, key, value);
  replace(userId, before, after, held);
};

export const clearThreadReceiptTargets = (userId: string): void => {
  cache.delete(userId);
  removeStorageItemSafe(getSafeLocalStorage(), storageKey(userId));
};
