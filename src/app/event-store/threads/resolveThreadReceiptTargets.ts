import type { Room } from 'matrix-js-sdk';
import { getReceiptTarget, receiptTargetThreadId } from '../../matrix/client/savedSyncReceipts';
import { rememberReceiptTargetTs } from '../../matrix/receiptReadTs';
import { loadCachedRoomEvent, loadCachedThreadEvent } from '../cache/eventRepository';
import type { BackfillJobPriority } from '../engine/backfillScheduler';
import type { SyncEngine } from '../engine/types';

type Attempt = 'inflight' | 'permanent' | number;
const attempts = new WeakMap<AbortSignal, WeakMap<Room, Map<string, Attempt>>>();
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

export const resolveThreadReceiptTargets = (
  engine: Pick<SyncEngine, 'scheduler' | 'sessionId'>,
  room: Room,
  threadId: string,
  eventIds: ReadonlySet<string>,
  { priority = 1, allowRetry = true }: { priority?: BackfillJobPriority; allowRetry?: boolean } = {}
) => {
  const { scheduler, sessionId } = engine;
  const lifetime = scheduler.abortSignal();
  if (lifetime.aborted) return;
  const { roomId } = room;
  const rooms = attempts.get(lifetime) ?? new WeakMap<Room, Map<string, Attempt>>();
  attempts.set(lifetime, rooms);
  const byTarget = rooms.get(room) ?? new Map<string, Attempt>();
  rooms.set(room, byTarget);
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
    const blocked = typeof previous === 'number' ? previous > Date.now() : previous !== undefined;
    if (!id.startsWith('$') || blocked || getReceiptTarget(room, id)?.threadId) continue;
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
        for (let hop = 0; hop <= 3; hop++) {
          let missing: string | undefined;
          eventThread = receiptTargetThreadId(event, (parent) => {
            const found = held.get(parent) ?? room.findEventById(parent)?.event;
            if (!found) missing = parent;
            return found;
          });
          if (eventThread || !missing || hop === 3) break;
          held.set(missing, await load(missing, signal));
        }
        signal.throwIfAborted();
        if (!eventThread || !hasTimestamp(ts)) throw new Error('Unproven receipt target');
        byTarget.set(id, 'permanent');
        rememberReceiptTargetTs(room, id, ts, eventThread);
      },
    });
    void request.catch((error: unknown) => {
      if (lifetime.aborted) return;
      const next = retryAfter(error);
      byTarget.set(id, next);
      if (!allowRetry || typeof next !== 'number') return;
      const cleanup = () => {
        clearTimeout(timer);
        lifetime.removeEventListener('abort', cleanup);
        if (byTarget.get(id) !== next) return false;
        byTarget.delete(id);
        return true;
      };
      const timer = setTimeout(
        () => {
          if (cleanup() && !lifetime.aborted)
            resolveThreadReceiptTargets(engine, room, threadId, new Set([id]), {
              priority,
              allowRetry: false,
            });
        },
        Math.max(0, next - Date.now())
      );
      lifetime.addEventListener('abort', cleanup, { once: true });
    });
  }
};
