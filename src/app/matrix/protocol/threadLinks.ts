import { isRecord } from '../../lib/isRecord';
import { isEventId } from '../../lib/matrixIds';
import { SUPPRESS_PUSH_KEY } from './aiRun';

export const MINDROOM_THREAD_LINK = 'io.mindroom.thread.link';
export const MINDROOM_THREAD_ORIGIN = 'io.mindroom.origin';

export type ThreadOrigin = { threadId: string; eventId: string } | { id: string };
export type LinkRecord = { threadId: string; id: string } & (
  { op: 'link' | 'unlink' } | { op: 'origin'; eventId: string }
);

const isLinkId = (id: unknown): id is string => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id);

export function readThreadOrigin(content: unknown): ThreadOrigin | undefined {
  if (!isRecord(content) || content.v !== 1) return undefined;
  if (isLinkId(content.id) && Object.keys(content).length === 2) return { id: content.id };
  const { thread_id: threadId, event_id: eventId } = content;
  if (Object.keys(content).length === 3 && isEventId(threadId) && isEventId(eventId)) {
    return { threadId, eventId };
  }
  return undefined;
}

export function readLinkRecord(content: unknown): LinkRecord | undefined {
  if (!isRecord(content) || content.v !== 1 || !isLinkId(content.id)) return undefined;
  const relation = content['m.relates_to'];
  if (
    !isRecord(relation) ||
    relation.rel_type !== 'm.reference' ||
    !isEventId(relation.event_id) ||
    Object.keys(relation).length !== 2
  )
    return undefined;
  const local = { id: content.id, threadId: relation.event_id };
  // Delivery may stamp suppression and provenance alongside the v1 fields.
  if ((content.op === 'link' || content.op === 'unlink') && !('event_id' in content)) {
    return { ...local, op: content.op };
  }
  if (content.op === 'origin' && isEventId(content.event_id)) {
    return { ...local, op: content.op, eventId: content.event_id };
  }
  return undefined;
}

export const linkRecordContent = (record: LinkRecord): Record<string, unknown> => ({
  v: 1,
  op: record.op,
  id: record.id,
  [SUPPRESS_PUSH_KEY]: true,
  'm.relates_to': { rel_type: 'm.reference', event_id: record.threadId },
  ...(record.op === 'origin' ? { event_id: record.eventId } : {}),
});
