import { IEvent, MatrixEvent, RelationType, THREAD_RELATION_TYPE } from 'matrix-js-sdk';
import { isRecord } from '../lib/isRecord';
import { getEventTrustRoomId } from './protocol/untrustedContent';

/** Whether the event comes after the given timestamp and ID. */
export const isEventOrderedAfterKey = (
  event: MatrixEvent,
  ts: number,
  id: string | undefined
): boolean => {
  const eventTs = event.getTs();
  return eventTs !== ts ? eventTs > ts : (event.getId() ?? '') > (id ?? '');
};

export const isEventOrderedAfter = (a: MatrixEvent, b: MatrixEvent): boolean =>
  isEventOrderedAfterKey(a, b.getTs(), b.getId());

type StructuredCloneGlobal = typeof globalThis & {
  structuredClone?: <T>(value: T) => T;
};

export const cloneRawEvent = <TRawEvent extends Partial<IEvent>>(
  rawEvent: TRawEvent
): TRawEvent => {
  const g = globalThis as StructuredCloneGlobal;
  if (typeof g.structuredClone === 'function') {
    return g.structuredClone(rawEvent);
  }

  return JSON.parse(JSON.stringify(rawEvent)) as TRawEvent;
};

const isValidSerializedRelationEvent = (
  relationEvent: unknown
): relationEvent is Partial<IEvent> => {
  if (!relationEvent || typeof relationEvent !== 'object' || Array.isArray(relationEvent)) {
    return false;
  }

  const rawRelationEvent = relationEvent as Partial<IEvent>;
  return (
    typeof rawRelationEvent.event_id === 'string' &&
    rawRelationEvent.event_id.length > 0 &&
    typeof rawRelationEvent.origin_server_ts === 'number' &&
    Number.isFinite(rawRelationEvent.origin_server_ts) &&
    rawRelationEvent.origin_server_ts > 0
  );
};

const getRawSerializedRelationEvent = (
  mEvent: MatrixEvent,
  relationType: RelationType
): Partial<IEvent> | undefined => {
  const relations = mEvent.getUnsigned()?.['m.relations'];
  if (!relations || typeof relations !== 'object' || Array.isArray(relations)) return undefined;

  const relationEvent = (relations as Record<string, unknown>)[relationType];
  return isValidSerializedRelationEvent(relationEvent) ? relationEvent : undefined;
};

// The SDK can reuse an original or spread a summary's wire object. Track the body that
// came from Chat's disk cache, not the SDK object or its shared "fromCache" timeline flag.
const chatCacheBodies = new WeakSet<object>();
const wireBody = (raw: Partial<IEvent>) => (isRecord(raw.content) ? raw.content : raw);
export const markChatCacheEvent = <T extends Partial<IEvent>>(raw: T): T => {
  chatCacheBodies.add(wireBody(raw));
  const edit = getSameSenderBundledEdit(raw);
  if (edit) chatCacheBodies.add(wireBody(edit));
  const latest = raw.unsigned?.['m.relations']?.[THREAD_RELATION_TYPE.name] as
    { latest_event?: Partial<IEvent> } | undefined;
  if (isRecord(latest?.latest_event) && !chatCacheBodies.has(wireBody(latest.latest_event)))
    markChatCacheEvent(latest.latest_event);
  return raw;
};
export const isChatCacheEvent = ({ event }: MatrixEvent): boolean =>
  chatCacheBodies.has(wireBody(event));

export const getSerializedRelationEvent = (
  mEvent: MatrixEvent,
  relationType: RelationType
): MatrixEvent | undefined => {
  const relationEvent = getRawSerializedRelationEvent(mEvent, relationType);
  if (!relationEvent) return undefined;
  // Detached bundles never pass through makeReplaced, which supplies the SDK's room context.
  const raw = cloneRawEvent(relationEvent);
  raw.room_id ??= getEventTrustRoomId(mEvent);
  if (chatCacheBodies.has(wireBody(relationEvent))) markChatCacheEvent(raw);
  return new MatrixEvent(raw);
};

export const getSerializedReplacementEventId = (mEvent: MatrixEvent): string | undefined =>
  getRawSerializedRelationEvent(mEvent, RelationType.Replace)?.event_id;

export const getSerializedReplacementEvent = (mEvent: MatrixEvent): MatrixEvent | undefined =>
  getSerializedRelationEvent(mEvent, RelationType.Replace);

/**
 * The bundled replacement with only its event, content and `m.new_content`
 * copied, the objects getEditedEvent fills with fallback metadata. Far cheaper
 * than getSerializedReplacementEvent's deep copy of a large streamed edit, for
 * callers that only pass it to getEditedEvent; nested values stay shared.
 */
export const getShallowSerializedReplacementEvent = (
  mEvent: MatrixEvent
): MatrixEvent | undefined => {
  const relationEvent = getRawSerializedRelationEvent(mEvent, RelationType.Replace);
  if (!relationEvent) return undefined;

  const content = relationEvent.content ?? {};
  const newContent = content['m.new_content'];
  const raw = {
    ...relationEvent,
    room_id: relationEvent.room_id ?? getEventTrustRoomId(mEvent),
    content:
      newContent && typeof newContent === 'object' && !Array.isArray(newContent)
        ? { ...content, 'm.new_content': { ...newContent } }
        : content,
  };
  if (chatCacheBodies.has(wireBody(relationEvent))) markChatCacheEvent(raw);
  return new MatrixEvent(raw);
};

export const isSameSenderEditEvent = (
  targetEvent: MatrixEvent,
  editEvent: MatrixEvent | undefined
): editEvent is MatrixEvent => !!editEvent && editEvent.getSender() === targetEvent.getSender();

/**
 * The edit a server bundled with a raw event (`unsigned['m.relations']['m.replace']`), when the
 * event's own sender made it: only a message's sender can edit it, as our SDK patch's
 * `getServerAggregatedRelation` rules for mapped events.
 */
export const getSameSenderBundledEdit = (event: {
  sender?: unknown;
  unsigned?: unknown;
}): Partial<IEvent> | undefined => {
  const relations = isRecord(event.unsigned) ? event.unsigned['m.relations'] : undefined;
  const edit = isRecord(relations) ? relations[RelationType.Replace] : undefined;
  return isRecord(edit) && edit.sender === event.sender ? edit : undefined;
};
