import { IEvent, MatrixEvent, RelationType, type Room } from 'matrix-js-sdk';
import { isRecord } from '../lib/isRecord';
import { getEventTrustRoomId } from './protocol/untrustedContent';

/** Includes edits known to the SDK only by their bundle when they were redacted. */
export const isKnownRedactedEventId = (room: Room | null | undefined, eventId: string): boolean =>
  room?.redactedBundledEdits?.has(eventId) === true ||
  room?.findEventById?.(eventId)?.isRedacted() === true;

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

export const cloneEventData = <T>(value: T): T => {
  const g = globalThis as StructuredCloneGlobal;
  if (typeof g.structuredClone === 'function') {
    return g.structuredClone(value);
  }

  return JSON.parse(JSON.stringify(value)) as T;
};

export const cloneRawEvent = <T extends Partial<IEvent>>(rawEvent: T): T =>
  cloneEventData(rawEvent);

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

export const getSerializedRelationEvent = (
  mEvent: MatrixEvent,
  relationType: RelationType
): MatrixEvent | undefined => {
  const relationEvent = getRawSerializedRelationEvent(mEvent, relationType);
  if (!relationEvent) return undefined;
  // Detached bundles never pass through makeReplaced, which supplies the SDK's room context.
  const raw = cloneRawEvent(relationEvent);
  raw.room_id ??= getEventTrustRoomId(mEvent);
  return new MatrixEvent(raw);
};

export const getSerializedReplacementEventId = (mEvent: MatrixEvent): string | undefined =>
  getRawSerializedRelationEvent(mEvent, RelationType.Replace)?.event_id;

export const getSerializedReplacementEvent = (mEvent: MatrixEvent): MatrixEvent | undefined =>
  getSerializedRelationEvent(mEvent, RelationType.Replace);

/**
 * Shallow-copy the bundled edit's event, content and `m.relates_to` before the SDK interns strings in them.
 * Also copy `m.new_content` so `getEditedEvent` can fill in fallback metadata.
 * Other nested values stay shared, so callers must not mutate or retain them.
 */
export const getShallowSerializedReplacementEvent = (
  mEvent: MatrixEvent
): MatrixEvent | undefined => {
  const relationEvent = getRawSerializedRelationEvent(mEvent, RelationType.Replace);
  if (!relationEvent) return undefined;

  let content = relationEvent.content ?? {};
  if (isRecord(content)) {
    content = { ...content };
    const relation = content['m.relates_to'];
    if (isRecord(relation)) content['m.relates_to'] = { ...relation };
    const newContent = content['m.new_content'];
    if (isRecord(newContent)) content['m.new_content'] = { ...newContent };
  }
  return new MatrixEvent({
    ...relationEvent,
    room_id: relationEvent.room_id ?? getEventTrustRoomId(mEvent),
    content,
  });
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

/** Wire activity, including a bundled edit by the message's sender. */
export const getBundledEditActivityTs = (event: Partial<IEvent>): number => {
  const editTs = getSameSenderBundledEdit(event)?.origin_server_ts;
  const ts = event.origin_server_ts;
  return Math.max(
    ts && Number.isFinite(ts) ? ts : 0,
    editTs && Number.isFinite(editTs) ? editTs : 0
  );
};
