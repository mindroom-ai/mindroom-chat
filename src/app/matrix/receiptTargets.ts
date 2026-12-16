import { MatrixEvent, type IEvent } from 'matrix-js-sdk';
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

/** The detached events carried with a timeline event, including edits of bundled replies. */
export function* receiptTargetEvents(
  raw: Record<string, unknown>
): Generator<Record<string, unknown>> {
  yield raw;
  const relations = isRecord(raw.unsigned) && raw.unsigned['m.relations'];
  if (!isRecord(relations)) return;
  const edit = relations['m.replace'];
  if (isRecord(edit)) yield edit;
  const thread = relations['m.thread'];
  if (!isRecord(thread)) return;
  for (const reply of [thread.latest_event, ...threadSummaryPreviews(thread)]) {
    if (!isRecord(reply)) continue;
    yield reply;
    const bundles = isRecord(reply.unsigned) && reply.unsigned['m.relations'];
    if (isRecord(bundles) && isRecord(bundles['m.replace'])) yield bundles['m.replace'];
  }
}

/** A title notice can occupy the SDK tail while the edited reply exists only in the bundle. */
const detachedReplyEdit = (thread: Thread, reply: Record<string, unknown>, id: string) => {
  if (
    typeof reply.event_id !== 'string' ||
    receiptTargetThreadId(thread.roomId, reply, () => undefined) !== thread.id
  )
    return undefined;
  const latest = getSyncedEdit(reply.event_id);
  const edit =
    latest?.getId() === id
      ? latest
      : getFinishingEdit(new MatrixEvent({ ...reply } as Partial<IEvent>));
  if (
    edit?.getId() === id &&
    edit.getRoomId() === thread.roomId &&
    edit.getSender() === reply.sender
  )
    return confirmedReceiptTarget(edit);
  return undefined;
};

/** Search only the affected thread for detached bundles and retained edits, after held events. */
export const threadTargetLookup =
  (thread: Thread | null | undefined, findHeld: TargetLookup): TargetLookup =>
  (id) => {
    const held = findHeld(id);
    if (held) return held;
    if (!thread) return undefined;
    for (const event of [thread.rootEvent, thread.replyToEvent, ...(thread.events ?? [])]) {
      const raw = confirmedReceiptTarget(event);
      if (!event || !raw) continue;
      if (event.getId() === id) return raw;
      for (const target of receiptTargetEvents(raw)) {
        if (target.event_id === id) return target;
        if (target !== raw) {
          const edit = detachedReplyEdit(thread, target, id);
          if (edit) return edit;
        }
      }
      const edit = [
        event.replacingEvent(),
        getSyncedEdit(event.getId() ?? ''),
        getFinishingEdit(event),
      ].find((target) => target?.getId() === id && confirmedReceiptTarget(target));
      if (edit) return edit.event;
    }
    return undefined;
  };
