import {
  IEvent,
  MatrixEvent,
  RelationType,
  THREAD_RELATION_TYPE,
  uncheckedRoomEventBodies as uncheckedLinkBodies,
} from 'matrix-js-sdk';
import { deepCompare } from 'matrix-js-sdk/lib/utils';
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

// Track wire bodies, not SDK objects: the mapper can reuse or spread a model, and both
// a disk row and a point lookup can show a message without checking its current citation.
const wireBody = (raw: Partial<IEvent>) => (isRecord(raw.content) ? raw.content : raw);
const markUncheckedLinkBody = <T extends Partial<IEvent>>(raw: T): T => {
  uncheckedLinkBodies.add(wireBody(raw));
  return raw;
};
export const markUncheckedLinkEvent = <T extends Partial<IEvent>>(raw: T): T => {
  markUncheckedLinkBody(raw);
  const edit = getSameSenderBundledEdit(raw);
  if (edit) markUncheckedLinkBody(edit);
  const latest = raw.unsigned?.['m.relations']?.[THREAD_RELATION_TYPE.name] as
    { latest_event?: Partial<IEvent> } | undefined;
  if (isRecord(latest?.latest_event) && !uncheckedLinkBodies.has(wireBody(latest.latest_event)))
    markUncheckedLinkEvent(latest.latest_event);
  return raw;
};
export { markUncheckedLinkEvent as markChatCacheEvent };
export const isUncheckedLinkBody = ({ event }: MatrixEvent): boolean =>
  uncheckedLinkBodies.has(wireBody(event));

/** A history response confirms the body it actually returned, never the model's merged edits. */
export const confirmLinkHistoryBody = (raw: Partial<IEvent>, event: MatrixEvent): boolean => {
  const model = event.event;
  if (
    !isUncheckedLinkBody(event) ||
    raw.room_id !== model.room_id ||
    raw.event_id !== model.event_id ||
    raw.sender !== model.sender ||
    raw.type !== model.type ||
    raw.origin_server_ts !== model.origin_server_ts ||
    raw.state_key !== model.state_key
  )
    return false;
  try {
    return deepCompare(raw.content, model.content) && uncheckedLinkBodies.delete(wireBody(model));
  } catch {
    // The SDK comparator can throw on unusual JSON keys. An unchecked body stays unchecked.
    return false;
  }
};

export const getSerializedRelationEvent = (
  mEvent: MatrixEvent,
  relationType: RelationType
): MatrixEvent | undefined => {
  const relationEvent = getRawSerializedRelationEvent(mEvent, relationType);
  if (!relationEvent) return undefined;
  // Detached bundles never pass through makeReplaced, which supplies the SDK's room context.
  const raw = cloneRawEvent(relationEvent);
  raw.room_id ??= getEventTrustRoomId(mEvent);
  if (uncheckedLinkBodies.has(wireBody(relationEvent))) markUncheckedLinkEvent(raw);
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
  if (uncheckedLinkBodies.has(wireBody(relationEvent))) markUncheckedLinkEvent(raw);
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
