import type { Room } from 'matrix-js-sdk';
import { getReceiptTarget, receiptTargetThreadId } from '../../matrix/client/savedSyncReceipts';
import { rememberReceiptTargetTs } from '../../matrix/receiptReadTs';
import { loadCachedRoomEvent, loadCachedThreadEvent } from '../cache/eventRepository';
import type { SyncEngine } from '../engine/types';

// The active effect's signal also tells us when another effect can take over.
type Attempt = AbortSignal | 'permanent' | number;
const attempts = new WeakMap<Room, Map<string, Attempt>>();
const retryAfter = (error: unknown) => {
  const e = error as { httpStatus?: number; errcode?: string } | undefined;
  const missing = e?.httpStatus === 403 || e?.httpStatus === 404;
  return missing || e?.errcode === 'M_NOT_FOUND' || e?.errcode === 'M_FORBIDDEN'
    ? 'permanent'
    : Date.now() + 30_000;
};

export const resolveThreadReceiptTargets = (
  engine: Pick<SyncEngine, 'scheduler' | 'sessionId'>,
  room: Room,
  threadId: string,
  eventIds: ReadonlySet<string>,
  owner: AbortSignal,
  allowRetry = true
) => {
  const { scheduler, sessionId } = engine;
  const lifetime = scheduler.abortSignal();
  if (owner.aborted || lifetime.aborted) return;
  const { roomId } = room;
  const byTarget = attempts.get(room) ?? new Map<string, Attempt>();
  attempts.set(room, byTarget);
  const load = async (id: string, abortSignal: AbortSignal) => {
    const cached =
      (await loadCachedThreadEvent(sessionId, roomId, threadId, id).catch(() => undefined)) ??
      (await loadCachedRoomEvent(sessionId, roomId, id).catch(() => undefined));
    abortSignal.throwIfAborted();
    const event =
      cached ??
      (await room.client.fetchRoomEvent(roomId, id, { abortSignal, localTimeoutMs: 4000 }));
    if (event.event_id !== id || (event.room_id && event.room_id !== roomId))
      throw new Error('Unexpected receipt target');
    return event;
  };
  for (const id of eventIds) {
    const previous = byTarget.get(id);
    const blocked =
      typeof previous === 'number'
        ? previous > Date.now()
        : previous === 'permanent' || previous?.aborted === false;
    if (!id.startsWith('$') || blocked || getReceiptTarget(room, id)?.threadId) continue;
    byTarget.set(id, owner);
    const request = scheduler.enqueue({
      roomId,
      threadId: id,
      kind: 'receipt-target',
      priority: 1,
      owner,
      execute: async (signal) => {
        const event = await load(id, signal);
        const ts = event.origin_server_ts;
        let eventThread = receiptTargetThreadId(
          event,
          (parent) => room.findEventById(parent)?.event
        );
        const parentId = event.content?.['m.relates_to']?.event_id;
        if (!eventThread && parentId && parentId !== id) {
          const parent = await load(parentId, signal);
          eventThread = receiptTargetThreadId(event, (lookupId) =>
            lookupId === parentId ? parent : room.findEventById(lookupId)?.event
          );
        }
        signal.throwIfAborted();
        if (!eventThread || typeof ts !== 'number' || !Number.isFinite(ts))
          throw new Error('Unproven receipt target');
        byTarget.set(id, 'permanent');
        rememberReceiptTargetTs(room, id, ts, eventThread);
      },
    });
    void request.catch((error: unknown) => {
      if (byTarget.get(id) !== owner) return;
      if (owner.aborted || lifetime.aborted) {
        byTarget.delete(id);
        return;
      }
      const next = retryAfter(error);
      byTarget.set(id, next);
      if (!allowRetry || typeof next !== 'number') return;
      const cleanup = () => {
        clearTimeout(timer);
        owner.removeEventListener('abort', cleanup);
        lifetime.removeEventListener('abort', cleanup);
        if (byTarget.get(id) !== next) return false;
        byTarget.delete(id);
        return true;
      };
      const timer = setTimeout(
        () => {
          if (cleanup() && !owner.aborted && !lifetime.aborted)
            resolveThreadReceiptTargets(engine, room, threadId, new Set([id]), owner, false);
        },
        Math.max(0, next - Date.now())
      );
      owner.addEventListener('abort', cleanup, { once: true });
      if (lifetime !== owner) lifetime.addEventListener('abort', cleanup, { once: true });
    });
  }
};
