import { RelationType, type Room } from 'matrix-js-sdk';
import { isRecord } from '../lib/isRecord';
import { isEventId } from '../lib/matrixIds';
import { isClientDeactivated } from './client/closeClient';
import { isKnownRedactedEventId } from './eventRevision';
import { acknowledgedThreadReceiptEventIds } from './receiptReadTs';
import {
  confirmedReceiptTarget,
  receiptTargetThreadId,
  threadTargetLookup,
} from './receiptTargets';
import { getThreadReceiptTargetTs, rememberThreadReceiptTargets } from './threadReceiptTargets';

const confirmsTarget = (raw: unknown, eventId: string): raw is Record<string, unknown> =>
  isRecord(raw) &&
  raw.event_id === eventId &&
  raw.state_key === undefined &&
  Number.isFinite(raw.origin_server_ts) &&
  !(isRecord(raw.unsigned) && raw.unsigned.redacted_because);

/** Recover only the named position. Neither the reply nor its edit is added to the SDK. */
export const recoverThreadReceiptTarget = async (
  room: Room,
  userId: string,
  threadId: string,
  eventId: string,
  signal: AbortSignal,
  wanted: () => boolean
) => {
  const { client: mx, roomId } = room;
  const current = (parentId?: string) =>
    !signal.aborted &&
    !isClientDeactivated(mx) &&
    wanted() &&
    mx.getUserId() === userId &&
    mx.getRoom(roomId) === room &&
    room.getMyMembership() === 'join' &&
    acknowledgedThreadReceiptEventIds(room, userId, threadId).has(eventId) &&
    !isKnownRedactedEventId(room, eventId) &&
    (!parentId || !isKnownRedactedEventId(room, parentId));
  if (!current()) return;
  if (getThreadReceiptTargetTs(userId, roomId, threadId, eventId) !== undefined) return;

  const findLocal = (id: string) => {
    const thread = room.getThread(threadId);
    return threadTargetLookup(thread, (key) =>
      confirmedReceiptTarget(thread?.findEventById(key) ?? room.findEventById(key))
    )(id);
  };
  const local = findLocal(eventId);
  if (receiptTargetThreadId(roomId, local, findLocal) !== undefined) return;

  const fetchExact = async (id: string) => {
    try {
      const raw = await mx.fetchRoomEvent(roomId, id, {
        abortSignal: signal,
        localTimeoutMs: 8000,
      });
      if (confirmsTarget(raw, id) && raw.room_id === roomId) return raw;
    } catch {
      // A failed read is not evidence. A later Activity visit can try again.
    }
    return undefined;
  };
  const raw = local ?? (await fetchExact(eventId));
  if (
    !confirmsTarget(raw, eventId) ||
    (raw.room_id !== undefined && raw.room_id !== roomId) ||
    !current()
  )
    return;
  const relation = isRecord(raw.content) && raw.content['m.relates_to'];
  let parentId: string | undefined;
  let parent: Record<string, unknown> | undefined;
  if (isRecord(relation) && relation.rel_type === RelationType.Replace) {
    parentId = isEventId(relation.event_id) ? relation.event_id : undefined;
    if (!parentId || parentId === eventId || isKnownRedactedEventId(room, parentId)) return;
    parent = findLocal(parentId) ?? (await fetchExact(parentId));
    if (
      !confirmsTarget(parent, parentId) ||
      typeof raw.sender !== 'string' ||
      parent.sender !== raw.sender ||
      !current(parentId)
    )
      return;
  }
  rememberThreadReceiptTargets(userId, roomId, [
    {
      threadId,
      raw,
      find: (id) => (id === parentId ? parent : undefined),
    },
  ]);
};
