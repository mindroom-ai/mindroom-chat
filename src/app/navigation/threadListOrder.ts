import type { MatrixClient } from 'matrix-js-sdk';
import { isRecord } from '../lib/isRecord';
import { randomUuid } from '../lib/randomUuid';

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
