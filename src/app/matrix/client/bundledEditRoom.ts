import type { IEvent, MatrixClient } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { rememberReceiptTargetTs } from '../receiptReadTs';
import { rememberObservedReceiptTargetTs } from './savedSyncReceipts';

// A server bundles an event's newest edit in `unsigned['m.relations']['m.replace']`, formatted as
// the response formats its events, so the bundle of a /sync timeline event has no room ID either.
// The SDK's event mapper re-inserts the room ID of a thread's bundled latest reply, but not of a
// bundled edit: it makes the bundle the event's replacement and decrypts it as it is, and its
// Rust crypto takes an encrypted event without a room ID for a to-device message ("to-device event
// was not decrypted in processSyncChanges") and never tries it again. The message then
// showed nothing on that device until an unbundled copy of the edit came by. This module gives
// every bundled edit the room ID of the event it belongs to before the mapper reads it.

type RawEvent = Partial<IEvent>;

export const withBundledEditRoom = (raw: RawEvent): RawEvent => {
  const relations = raw.unsigned?.['m.relations'];
  const bundled: unknown = relations?.['m.replace'];
  if (!raw.room_id || !isRecord(bundled) || bundled.room_id !== undefined) return raw;
  return {
    ...raw,
    unsigned: {
      ...raw.unsigned,
      'm.relations': { ...relations, 'm.replace': { ...bundled, room_id: raw.room_id } },
    },
  };
};

/** Thread pages and bundles can carry the only copy of a receipt's target. */
const observeThreadTargets = (mx: MatrixClient, raw: RawEvent) => {
  const roomId = raw.room_id;
  if (!roomId) return;
  const observe = (event: unknown) => {
    if (!isRecord(event) || (event.room_id !== undefined && event.room_id !== roomId)) return;
    const { event_id: id, origin_server_ts: ts } = event;
    if (typeof id !== 'string' || typeof ts !== 'number') return;
    const room = mx.getRoom(roomId);
    if (room) rememberReceiptTargetTs(room, id, ts);
    else rememberObservedReceiptTargetTs(roomId, id, ts, mx);
  };
  const observeBundle = (event: unknown) => {
    if (!isRecord(event) || !isRecord(event.unsigned)) return;
    const relations = event.unsigned['m.relations'];
    if (isRecord(relations)) observe(relations['m.replace']);
  };
  const relation: unknown = raw.content?.['m.relates_to'];
  if (isRecord(relation) && (relation.rel_type === 'm.thread' || relation.rel_type === 'm.replace'))
    observe(raw);
  observeBundle(raw);
  const thread = raw.unsigned?.['m.relations']?.['m.thread'];
  if (!isRecord(thread)) return;
  for (const reply of [thread.latest_event, thread['io.mindroom.latest_reply']]) {
    observe(reply);
    observeBundle(reply);
  }
};

/** Makes the client's event mappers give bundled edits their event's room ID; call it once. */
export const keepBundledEditsInTheirRoom = (mx: MatrixClient): void => {
  const getEventMapper = mx.getEventMapper.bind(mx);
  mx.getEventMapper = (options) => {
    const map = getEventMapper(options);
    return (raw) => {
      observeThreadTargets(mx, raw);
      return map(withBundledEditRoom(raw));
    };
  };
};
