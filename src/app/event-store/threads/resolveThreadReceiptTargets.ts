import type { Room } from 'matrix-js-sdk';
import {
  getReceiptTarget,
  isRedacted,
  receiptTargetThreadId,
} from '../../matrix/client/savedSyncReceipts';
import { rememberReceiptTargetTs } from '../../matrix/receiptReadTs';
import { loadCachedRoomEvent, loadCachedThreadEvent } from '../cache/eventRepository';
import type { BackfillJobPriority } from '../engine/backfillScheduler';
import type { SyncEngine } from '../engine/types';

type PendingTarget = {
  room: Room;
  threadId: string;
  id: string;
  priority: BackfillJobPriority;
  retryAt: number;
  timer?: ReturnType<typeof setTimeout>;
};
type Attempt = 'inflight' | 'permanent' | PendingTarget;
type Attempts = { rooms: WeakMap<Room, Map<string, Attempt>>; pending: Set<PendingTarget> };
type ReceiptTargetEngine = Pick<SyncEngine, 'scheduler' | 'sessionId'>;
const attempts = new WeakMap<AbortSignal, Attempts>();
const hasTimestamp = (ts: unknown): ts is number =>
  typeof ts === 'number' && Number.isFinite(ts) && ts > 0;
const retryAfter = (error: unknown) => {
  const e = error as { httpStatus?: number; errcode?: string } | undefined;
  return e?.errcode !== 'M_SENDER_IGNORED' &&
    (e?.httpStatus === 403 ||
      e?.httpStatus === 404 ||
      e?.errcode === 'M_NOT_FOUND' ||
      e?.errcode === 'M_FORBIDDEN')
    ? 'permanent'
    : Date.now() + 30_000;
};

const attemptsFor = (lifetime: AbortSignal): Attempts => {
  const existing = attempts.get(lifetime);
  if (existing) return existing;
  const state: Attempts = { rooms: new WeakMap(), pending: new Set() };
  lifetime.addEventListener(
    'abort',
    () => {
      for (const target of state.pending) clearTimeout(target.timer);
      state.pending.clear();
      attempts.delete(lifetime);
    },
    { once: true }
  );
  attempts.set(lifetime, state);
  return state;
};

const clearPending = (state: Attempts, target: PendingTarget) => {
  clearTimeout(target.timer);
  state.pending.delete(target);
};

const retryPending = (engine: ReceiptTargetEngine, state: Attempts, target: PendingTarget) => {
  const { room, threadId, id, priority } = target;
  clearPending(state, target);
  const byTarget = state.rooms.get(room);
  if (byTarget?.get(id) !== target) return;
  byTarget.delete(id);
  if (!getReceiptTarget(room, id)?.threadId)
    resolveThreadReceiptTargets(engine, room, threadId, new Set([id]), {
      priority,
      allowRetry: false,
    });
};

/** A fresh network sync gives each transient failure one more attempt without another timer. */
export const retryPendingThreadReceiptTargets = (engine: ReceiptTargetEngine) => {
  const lifetime = engine.scheduler.abortSignal();
  if (lifetime.aborted) return;
  const state = attempts.get(lifetime);
  if (!state) return;
  for (const target of state.pending) retryPending(engine, state, target);
};

export const resolveThreadReceiptTargets = (
  engine: ReceiptTargetEngine,
  room: Room,
  threadId: string,
  eventIds: ReadonlySet<string>,
  { priority = 1, allowRetry = true }: { priority?: BackfillJobPriority; allowRetry?: boolean } = {}
) => {
  const { scheduler, sessionId } = engine;
  const lifetime = scheduler.abortSignal();
  if (lifetime.aborted) return;
  const { roomId } = room;
  const state = attemptsFor(lifetime);
  const byTarget = state.rooms.get(room) ?? new Map<string, Attempt>();
  state.rooms.set(room, byTarget);
  const load = async (id: string, abortSignal: AbortSignal, requireTs = false) => {
    const threadEvent = await loadCachedThreadEvent(sessionId, roomId, threadId, id).catch(
      () => undefined
    );
    const cached =
      threadEvent && (!requireTs || hasTimestamp(threadEvent.origin_server_ts))
        ? threadEvent
        : await loadCachedRoomEvent(sessionId, roomId, id).catch(() => undefined);
    abortSignal.throwIfAborted();
    const event =
      cached && (!requireTs || hasTimestamp(cached.origin_server_ts))
        ? cached
        : await room.client.fetchRoomEvent(roomId, id, { abortSignal, localTimeoutMs: 4000 });
    if (event.event_id !== id || (event.room_id && event.room_id !== roomId))
      throw new Error('Unexpected receipt target');
    return event;
  };
  for (const id of eventIds) {
    const previous = byTarget.get(id);
    if (!id.startsWith('$') || previous === 'inflight' || previous === 'permanent') continue;
    if (getReceiptTarget(room, id)?.threadId) {
      if (previous) clearPending(state, previous);
      byTarget.delete(id);
      continue;
    }
    if (previous) {
      if (previous.retryAt > Date.now()) continue;
      clearPending(state, previous);
    }
    byTarget.set(id, 'inflight');
    const request = scheduler.enqueue({
      roomId,
      threadId: id,
      kind: 'receipt-target',
      priority,
      owner: lifetime,
      execute: async (signal) => {
        const event = await load(id, signal, true);
        const ts = event.origin_server_ts;
        const held = new Map<string, typeof event>();
        let eventThread: string | undefined;
        let missing: string | undefined;
        let terminal = event;
        for (let hop = 0; hop <= 3; hop++) {
          missing = undefined;
          terminal = event;
          eventThread = receiptTargetThreadId(event, (parent) => {
            const found = held.get(parent) ?? room.findEventById(parent)?.event;
            if (found) terminal = found;
            else missing = parent;
            return found;
          });
          if (eventThread || !missing || hop === 3) break;
          held.set(missing, await load(missing, signal));
        }
        signal.throwIfAborted();
        if (!eventThread && !missing && isRedacted(terminal)) {
          byTarget.set(id, 'permanent');
          return;
        }
        if (!eventThread || !hasTimestamp(ts)) throw new Error('Unproven receipt target');
        byTarget.set(id, 'permanent');
        rememberReceiptTargetTs(room, id, ts, eventThread);
      },
    });
    void request.catch((error: unknown) => {
      if (lifetime.aborted) return;
      const retryAt = retryAfter(error);
      if (retryAt === 'permanent' || getReceiptTarget(room, id)?.threadId) {
        byTarget.set(id, 'permanent');
        return;
      }
      const pending: PendingTarget = { room, threadId, id, priority, retryAt };
      byTarget.set(id, pending);
      state.pending.add(pending);
      if (allowRetry)
        pending.timer = setTimeout(
          () => retryPending(engine, state, pending),
          Math.max(0, retryAt - Date.now())
        );
    });
  }
};
