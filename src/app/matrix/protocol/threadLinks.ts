import { EventType, RelationType, type MatrixEvent } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { isEventId } from '../../lib/matrixIds';
import { matchesEnum } from '../../lib/matchesEnum';
import { SUPPRESS_PUSH_KEY } from './aiRun';

export const MINDROOM_THREAD_LINK = 'io.mindroom.thread.link';

export type LinkRecord = { threadId: string; id: string; op: 'link' | 'unlink' };

const KEYS = new Set([
  'v',
  'op',
  'id',
  'm.relates_to',
  SUPPRESS_PUSH_KEY,
  'com.mindroom.turn_restrictions',
]);

export function readLinkRecord(content: unknown): LinkRecord | undefined {
  if (!isRecord(content) || content.v !== 1 || Object.keys(content).some((key) => !KEYS.has(key)))
    return undefined;
  const { id, op } = content;
  if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id) || (op !== 'link' && op !== 'unlink'))
    return undefined;
  const relation = content['m.relates_to'];
  if (
    !isRecord(relation) ||
    relation.rel_type !== RelationType.Reference ||
    !isEventId(relation.event_id) ||
    Object.keys(relation).length !== 2
  )
    return undefined;
  return { id, op, threadId: relation.event_id };
}

export const linkRecordContent = (record: LinkRecord): Record<string, unknown> => ({
  v: 1,
  op: record.op,
  id: record.id,
  [SUPPRESS_PUSH_KEY]: true,
  'm.relates_to': { rel_type: RelationType.Reference, event_id: record.threadId },
});

/** Known marker types or the quiet encrypted reference envelope, before decryption. */
export const isThreadLinkMarker = (event: MatrixEvent): boolean => {
  if (event.getType?.() === MINDROOM_THREAD_LINK) return true;
  if (!event.isEncrypted?.()) return false;
  const wire = event.getWireContent();
  return (
    wire[SUPPRESS_PUSH_KEY] === true && wire['m.relates_to']?.rel_type === RelationType.Reference
  );
};

/** A detached history read has to let the device open references before it knows their type. */
export const isThreadLinkCandidate = (event: MatrixEvent): boolean =>
  event.getType() === MINDROOM_THREAD_LINK ||
  (matchesEnum(event.getType(), EventType.RoomMessageEncrypted) &&
    event.getWireContent()['m.relates_to']?.rel_type === RelationType.Reference);
