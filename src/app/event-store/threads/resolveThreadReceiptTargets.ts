import type { Room } from 'matrix-js-sdk';
import { receiptTargetThreadId } from '../../matrix/client/savedSyncReceipts';
import { rememberReceiptTargetTs } from '../../matrix/receiptReadTs';
import { loadCachedRoomEvent, loadCachedThreadEvent } from '../cache/eventRepository';
import type { SyncEngine } from '../engine/types';

type Attempt = {
  failed: WeakSet<AbortSignal>;
  active?: Set<AbortSignal> | undefined;
  permanent?: boolean;
};
const attempts = new WeakMap<Room, Map<string, Attempt>>();
const listeners = new Set<() => void>();
export const onReceiptTargetSettled = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const isReceiptTargetPending = (room: Room, id: string, owner?: AbortSignal) => {
  const attempt = attempts.get(room)?.get(id);
  return id.startsWith('$') && !attempt?.permanent && !(owner && attempt?.failed.has(owner));
};

const permanentFailure = (error: unknown) => {
  const e = error as { httpStatus?: number; errcode?: string } | null;
  return (
    e?.httpStatus === 404 ||
    e?.httpStatus === 403 ||
    e?.errcode === 'M_NOT_FOUND' ||
    e?.errcode === 'M_FORBIDDEN'
  );
};

export const resolveThreadReceiptTargets = (
  { scheduler, sessionId }: Pick<SyncEngine, 'scheduler' | 'sessionId'>,
  room: Room,
  threadId: string,
  eventIds: ReadonlySet<string>,
  owner: AbortSignal
) => {
  const byTarget = attempts.get(room) ?? new Map<string, Attempt>();
  attempts.set(room, byTarget);
  const { roomId } = room;
  for (const id of eventIds) {
    if (!isReceiptTargetPending(room, id, owner)) continue;
    const attempt = byTarget.get(id) ?? { failed: new WeakSet<AbortSignal>() };
    if (attempt.active) {
      attempt.active.add(owner);
      continue;
    }
    const active = new Set([owner]);
    attempt.active = active;
    byTarget.set(id, attempt);
    void scheduler
      .enqueue({
        roomId,
        threadId: id,
        kind: 'receipt-target',
        priority: 1,
        owner,
        execute: async (signal) => {
          const load = async (eventId: string) => {
            const cached =
              (await loadCachedThreadEvent(sessionId, roomId, threadId, eventId).catch(
                () => undefined
              )) ?? (await loadCachedRoomEvent(sessionId, roomId, eventId).catch(() => undefined));
            signal.throwIfAborted();
            const event =
              cached ??
              (await room.client.fetchRoomEvent(roomId, eventId, {
                abortSignal: signal,
                localTimeoutMs: 4000,
              }));
            if (event.event_id !== eventId || (event.room_id && event.room_id !== roomId))
              throw new Error('Unexpected receipt target');
            return event;
          };
          const event = await load(id);
          let eventThread = receiptTargetThreadId(
            event,
            (parent) => room.findEventById(parent)?.event
          );
          if (!eventThread) {
            const parentId = event.content?.['m.relates_to']?.event_id;
            if (!parentId || parentId === id) return true;
            const parent = await load(parentId);
            eventThread = receiptTargetThreadId(event, () => parent);
          }
          signal.throwIfAborted();
          if (!eventThread) return true;
          const ts = event.origin_server_ts;
          if (typeof ts !== 'number' || !Number.isFinite(ts)) return false;
          rememberReceiptTargetTs(room, id, ts, eventThread);
          return true;
        },
      })
      .catch(permanentFailure)
      .then((permanent) => {
        attempt.active = undefined;
        if (!owner.aborted) {
          attempt.permanent = permanent;
          if (!permanent) active.forEach((consumer) => attempt.failed.add(consumer));
        }
        listeners.forEach((listener) => listener());
      });
  }
};
