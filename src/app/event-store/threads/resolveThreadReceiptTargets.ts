import type { Room } from 'matrix-js-sdk';
import { receiptTargetThreadId } from '../../matrix/client/savedSyncReceipts';
import { rememberReceiptTargetTs } from '../../matrix/receiptReadTs';
import { loadCachedRoomEvent, loadCachedThreadEvent } from '../cache/eventRepository';
import type { SyncEngine } from '../engine/types';

type Attempt = { owner: AbortSignal; settled: boolean; permanent?: boolean };
const attempts = new WeakMap<Room, Map<string, Attempt>>();
const keyOf = (threadId: string, eventId: string) => `${threadId}\n${eventId}`;
const listeners = new Set<() => void>();
export const onReceiptTargetSettled = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const isReceiptTargetPending = (
  room: Room,
  threadId: string,
  eventId: string,
  owner?: AbortSignal
) => {
  const attempt = attempts.get(room)?.get(keyOf(threadId, eventId));
  return (
    eventId.startsWith('$') &&
    !attempt?.permanent &&
    !(attempt?.owner === owner && attempt?.settled)
  );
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
    const key = keyOf(threadId, id);
    const previous = byTarget.get(key);
    if (
      !isReceiptTargetPending(room, threadId, id, owner) ||
      (previous && !previous.settled && !previous.owner.aborted)
    )
      continue;
    const attempt: Attempt = { owner, settled: false };
    byTarget.set(key, attempt);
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
          if (eventThread !== threadId) return true;
          const ts = event.origin_server_ts;
          if (typeof ts !== 'number' || !Number.isFinite(ts)) return false;
          rememberReceiptTargetTs(room, id, ts, threadId);
          return true;
        },
      })
      .catch(permanentFailure)
      .then((permanent) => {
        if (byTarget.get(key) !== attempt) return;
        if (owner.aborted) byTarget.delete(key);
        else Object.assign(attempt, { settled: true, permanent });
        listeners.forEach((listener) => listener());
      });
  }
};
