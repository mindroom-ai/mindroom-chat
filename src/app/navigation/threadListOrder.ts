import type { MatrixClient } from 'matrix-js-sdk';
import { isRecord } from '../lib/isRecord';
import { randomUuid } from '../lib/randomUuid';
import { isJoinedRoom } from './routeVisibility';

export type ThreadListEntry = { roomId: string; threadId: string };
export type ThreadListOrder = readonly ThreadListEntry[];

// One snapshot per live account. Router state carries only a marker, not the order. An ordinary
// navigation (even to the same thread) does not carry the marker, and reloading loses the order.
const listVisits = new WeakMap<MatrixClient, { id: string; order: ThreadListOrder }>();

export const withThreadListOrder = (mx: MatrixClient, state: unknown, order: ThreadListOrder) => {
  const id = randomUuid();
  listVisits.set(mx, { id, order });
  return { ...(isRecord(state) ? state : {}), threadListVisit: id };
};

export const threadListOrderAt = (
  mx: MatrixClient,
  state: unknown
): ThreadListOrder | undefined => {
  const visit = listVisits.get(mx);
  return visit && isRecord(state) && state.threadListVisit === visit.id ? visit.order : undefined;
};

export const threadListNeighbor = (
  mx: MatrixClient,
  order: ThreadListOrder,
  index: number,
  direction: -1 | 1
): ThreadListEntry | undefined => {
  for (let i = index + direction; i >= 0 && i < order.length; i += direction) {
    const entry = order[i]!;
    const room = mx.getRoom(entry.roomId);
    if (!room || !isJoinedRoom(room)) continue;
    // An absent root may just be outside the loaded timelines. Only skip known removals.
    const root = room.getThread(entry.threadId)?.rootEvent ?? room.findEventById(entry.threadId);
    if (!root?.isRedacted()) return entry;
  }
  return undefined;
};
