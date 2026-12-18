import { RelationType, type MatrixEvent } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { SUPPRESS_PUSH_KEY } from './aiRun';

export const MINDROOM_THREAD_LINK = 'io.mindroom.thread.link';

export type LinkRecord = { threadId: string; id: string } & (
  { op: 'link'; peerRoomId: string; peerThreadId: string } | { op: 'unlink' }
);

const UNLINK_KEYS = new Set(['v', 'op', 'id', 'm.relates_to']);
const LINK_KEYS = new Set([...UNLINK_KEYS, 'peer_room_id', 'peer_thread_id']);
// Python's isspace(), ASCII controls, forbidden URL delimiters and lone surrogates.
// eslint-disable-next-line no-control-regex
const INVALID_ID_CHARS = /[\p{White_Space}\p{Surrogate}\u0000-\u001f\u007f?#\\]/u;
const utf8 = new TextEncoder();

const isMatrixId = (value: unknown, sigil: '!' | '$'): value is string =>
  typeof value === 'string' &&
  value.startsWith(sigil) &&
  value.length > 1 &&
  !INVALID_ID_CHARS.test(value) &&
  (sigil === '$' || !value.includes('/')) &&
  utf8.encode(value).length <= 255;

export function readLinkRecord(content: unknown): LinkRecord | undefined {
  if (!isRecord(content) || content.v !== 2) return undefined;
  const { id, op } = content;
  if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id) || (op !== 'link' && op !== 'unlink'))
    return undefined;
  const keys = op === 'link' ? LINK_KEYS : UNLINK_KEYS;
  const fields = Object.keys(content).filter(
    (key) => key !== SUPPRESS_PUSH_KEY && key !== 'com.mindroom.turn_restrictions'
  );
  if (fields.length !== keys.size || fields.some((key) => !keys.has(key))) return undefined;
  const relation = content['m.relates_to'];
  if (
    !isRecord(relation) ||
    relation.rel_type !== RelationType.Reference ||
    !isMatrixId(relation.event_id, '$') ||
    Object.keys(relation).length !== 2
  )
    return undefined;
  const threadId = relation.event_id;
  if (op === 'unlink') return { id, op, threadId };
  const { peer_room_id: peerRoomId, peer_thread_id: peerThreadId } = content;
  return isMatrixId(peerRoomId, '!') && isMatrixId(peerThreadId, '$')
    ? { id, op, threadId, peerRoomId, peerThreadId }
    : undefined;
}

export const linkRecordContent = (record: LinkRecord): Record<string, unknown> => ({
  v: 2,
  op: record.op,
  id: record.id,
  ...(record.op === 'link' && {
    peer_room_id: record.peerRoomId,
    peer_thread_id: record.peerThreadId,
  }),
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

/** An encrypted reference may be a marker, including when its first decryption failed. */
export const isThreadLinkCandidate = (event: MatrixEvent): boolean =>
  event.getType() === MINDROOM_THREAD_LINK ||
  (event.isEncrypted() &&
    event.getWireContent()['m.relates_to']?.rel_type === RelationType.Reference);
