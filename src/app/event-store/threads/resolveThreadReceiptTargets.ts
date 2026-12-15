import { MatrixEvent, type Room } from 'matrix-js-sdk';
import {
  isForeignReceiptTarget,
  receiptTargetTs,
  rememberReceiptTargetTs,
} from '../../matrix/receiptReadTs';
import { loadCachedRoomEvent, loadCachedThreadEvent } from '../cache/eventRepository';
import type { SyncEngine } from '../engine/types';

// One attempt per room/target per session, unless the view left before it settled.
const attemptedTargets = new WeakMap<Room, Map<string, AbortSignal | null>>();

export const resolveThreadReceiptTargets = (
  { scheduler, sessionId }: Pick<SyncEngine, 'scheduler' | 'sessionId'>,
  room: Room,
  threadId: string,
  eventIds: ReadonlySet<string>,
  owner: AbortSignal
): void => {
  const attempted = attemptedTargets.get(room) ?? new Map<string, AbortSignal | null>();
  attemptedTargets.set(room, attempted);
  const { roomId } = room;
  for (const eventId of eventIds) {
    const previous = attempted.get(eventId);
    if (previous === null || (previous && !previous.aborted) || !eventId.startsWith('$')) continue;
    attempted.set(eventId, owner);
    void scheduler
      .enqueue({
        roomId,
        // The scheduler's entity key is the receipt target, not the card that needs it.
        threadId: eventId,
        kind: 'receipt-target',
        priority: 1,
        owner,
        execute: async (signal) => {
          const context = room.getThread(threadId) ?? room;
          const cached =
            (await loadCachedThreadEvent(sessionId, roomId, threadId, eventId).catch(
              () => undefined
            )) ?? (await loadCachedRoomEvent(sessionId, roomId, eventId).catch(() => undefined));
          if (
            signal.aborted ||
            receiptTargetTs(room, context, eventId, undefined, undefined, threadId) !== undefined
          )
            return;
          const raw =
            cached ?? (await room.client.fetchRoomEvent(roomId, eventId, { abortSignal: signal }));
          if (signal.aborted || raw.event_id !== eventId || (raw.room_id && raw.room_id !== roomId))
            return;
          const event = new MatrixEvent(raw);
          if (!isForeignReceiptTarget(event, threadId, (id) => room.findEventById(id)))
            rememberReceiptTargetTs(room, eventId, event.getTs(), threadId);
        },
      })
      .catch(() => undefined)
      .then(() => {
        if (attempted.get(eventId) !== owner) return;
        if (owner.aborted) attempted.delete(eventId);
        else attempted.set(eventId, null);
      });
  }
};
