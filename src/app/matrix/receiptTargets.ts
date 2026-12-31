import { MatrixEvent } from 'matrix-js-sdk';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';
import { isRecord } from '../lib/isRecord';
import { getFinishingEdit, getSyncedEdit } from './client/syncedEdits';
import { threadSummaryPreviews } from './threadSummaryPreviews';

export type TargetLookup = (id: string) => Record<string, unknown> | undefined;

// A local echo can have a server ID before it has the server's timestamp.
export const confirmedReceiptTarget = (event: MatrixEvent | null | undefined) =>
  event?.event && !event.status && !event.isRedacted() ? event.event : undefined;

/** Prove ownership from wire relations, not SDK placement or the receipt's thread_id. */
export const receiptTargetThreadId = (
  roomId: string | undefined,
  raw: Record<string, unknown> | undefined,
  find: TargetLookup
): string | undefined => {
  const visited = new Set<unknown>();
  while (
    raw &&
    (raw.room_id === undefined || raw.room_id === roomId) &&
    !visited.has(raw.event_id)
  ) {
    visited.add(raw.event_id);
    if (isRecord(raw.unsigned) && raw.unsigned.redacted_because) return undefined;
    const relation = isRecord(raw.content) && raw.content['m.relates_to'];
    if (raw.state_key !== undefined || !isRecord(relation) || typeof relation.rel_type !== 'string')
      return 'main';
    if (typeof relation.event_id !== 'string' || visited.has(relation.event_id)) return undefined;
    if (relation.rel_type === 'm.thread') return relation.event_id;
    raw = find(relation.event_id);
  }
  return undefined;
};

function* receiptEdits(roomId: string, parent: MatrixEvent) {
  const id = parent.getId();
  if (!id) return;
  for (const edit of [parent.replacingEvent(), getSyncedEdit(id), getFinishingEdit(parent)]) {
    if (!edit || edit.getRoomId() !== roomId || edit.getSender() !== parent.getSender()) continue;
    const raw = confirmedReceiptTarget(edit);
    if (raw) yield raw;
  }
}

/** A new event can establish ownership of a detached receipt target, including a retained edit. */
export function* receiptTargetEvents(
  roomId: string,
  event: MatrixEvent | null | undefined
): Generator<Record<string, unknown>> {
  if (!event) return;
  const raw = confirmedReceiptTarget(event);
  if (!raw) return;
  yield raw;
  const relations = isRecord(raw.unsigned) && raw.unsigned['m.relations'];
  const edit = isRecord(relations) && relations['m.replace'];
  if (isRecord(edit)) yield edit;
  const thread = isRecord(relations) && relations['m.thread'];
  if (isRecord(thread)) {
    for (const reply of [thread.latest_event, ...threadSummaryPreviews(thread)]) {
      if (!isRecord(reply)) continue;
      yield reply;
      const bundles = isRecord(reply.unsigned) && reply.unsigned['m.relations'];
      if (isRecord(bundles) && isRecord(bundles['m.replace'])) yield bundles['m.replace'];
      // The reply's separately synced edit can predate the arrival of the bundle itself.
      if (receiptTargetThreadId(roomId, reply, () => undefined)?.startsWith('$'))
        yield* receiptEdits(roomId, new MatrixEvent({ ...reply }));
    }
  }
  yield* receiptEdits(roomId, event);
}

/** Search only the affected thread for detached bundles and retained edits, after held events. */
export const threadTargetLookup =
  (
    thread: Thread | null | undefined,
    findHeld: TargetLookup,
    known?: { roomId: string; events: readonly (MatrixEvent | undefined)[] }
  ): TargetLookup =>
  (id) => {
    const held = findHeld(id);
    if (held) return held;
    if (!thread && !known) return undefined;
    const roomId = thread ? thread.roomId : known!.roomId;
    for (const event of [
      thread?.rootEvent,
      thread?.replyToEvent,
      ...(thread?.events ?? []),
      ...(known?.events ?? []),
    ]) {
      for (const target of receiptTargetEvents(roomId, event)) {
        if (target.event_id === id) return target;
      }
    }
    return undefined;
  };
