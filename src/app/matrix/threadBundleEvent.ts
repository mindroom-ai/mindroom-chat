import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { isRecord as object } from '../lib/isRecord';
import { isEventId } from '../lib/matrixIds';
import {
  getReplacementRevision,
  isKnownRedactedEventId,
  withoutRawReplacement,
} from './eventRevision';
import { isReadableEdit } from './room';
import { isThreadSummaryContent, isThreadSummaryEvent } from './protocol/threadSummary';

export const readThreadEditRevision = (
  room: Room,
  id: string,
  sender: string | undefined,
  edit: MatrixEvent,
  type = 'm.room.message',
  isRemoved = (eventId: string) => isKnownRedactedEventId(room, eventId)
) => {
  const revision = getReplacementRevision(sender, edit.event);
  const target = edit.getRelation();
  if (
    revision &&
    target?.rel_type === 'm.replace' &&
    target.event_id === id &&
    edit.getType() === type &&
    (!room.roomId || !edit.getRoomId() || edit.getRoomId() === room.roomId) &&
    !edit.isRedacted() &&
    !isRemoved(revision.eventId) &&
    isReadableEdit(edit)
  )
    return revision;
  return undefined;
};

type CachedBundledEvent = {
  roomId: string;
  rootId: string;
  title: boolean;
  content: unknown;
  unsigned: unknown;
  redactedBecause: unknown;
  replacement: unknown;
  replacementContent: unknown;
  redactedEdit: boolean;
  event: MatrixEvent | undefined;
};

// Reuse detached preview MatrixEvents across overview rebuilds for unchanged raw bundle entries;
// redaction, room encryption, and viewer-scoped folding are still checked live on every read.
const bundledEventCache = new WeakMap<object, CachedBundledEvent>();

export const getRootThreadBundle = (root?: MatrixEvent) => {
  const relations: unknown = root?.getUnsigned?.()?.['m.relations'];
  return object(relations) ? relations['m.thread'] : undefined;
};

export type BundleKey = 'io.mindroom.title' | 'io.mindroom.latest_reply' | 'latest_event';
export const readPlaintextThreadBundleEvent = (
  room: Room,
  rootId: string,
  bundle: unknown,
  key: BundleKey
) => {
  const title = key === 'io.mindroom.title';
  const raw = object(bundle) ? bundle[key] : undefined;
  if (
    !object(raw) ||
    !object(raw.content) ||
    !isEventId(raw.event_id) ||
    typeof raw.sender !== 'string' ||
    typeof raw.type !== 'string' ||
    raw.type === 'm.room.encrypted' ||
    (raw.room_id !== undefined && raw.room_id !== room.roomId) ||
    typeof raw.origin_server_ts !== 'number' ||
    !Number.isFinite(raw.origin_server_ts) ||
    raw.state_key !== undefined
  )
    return undefined;
  const relation = raw.content['m.relates_to'];
  if (!object(relation) || relation.rel_type !== 'm.thread' || relation.event_id !== rootId)
    return undefined;
  // As the server sorts them: any sender's m.notice whose own content has a truthy marker is a
  // title, every other thread event a reply. A marker added only by an edit makes no title.
  if (isThreadSummaryContent(raw.content) !== title) return undefined;
  const known = room.getThread?.(rootId)?.findEventById(raw.event_id);
  if (known?.isRedacted() || isKnownRedactedEventId(room, raw.event_id)) return undefined;
  const rawUnsigned = object(raw.unsigned) ? raw.unsigned : undefined;
  const rawRelations =
    rawUnsigned && object(rawUnsigned['m.relations']) ? rawUnsigned['m.relations'] : undefined;
  const replacement: unknown = rawRelations?.['m.replace'];
  const replacementContent = object(replacement) ? replacement.content : undefined;
  const redactedEdit =
    object(replacement) &&
    typeof replacement.event_id === 'string' &&
    isKnownRedactedEventId(room, replacement.event_id);
  const redactedBecause = rawUnsigned?.redacted_because;
  const cached = bundledEventCache.get(raw);
  if (
    cached &&
    cached.roomId === room.roomId &&
    cached.rootId === rootId &&
    cached.title === title &&
    cached.content === raw.content &&
    cached.unsigned === raw.unsigned &&
    cached.redactedBecause === redactedBecause &&
    cached.replacement === replacement &&
    cached.replacementContent === replacementContent &&
    cached.redactedEdit === redactedEdit
  )
    return cached.event;

  let event: MatrixEvent | undefined;
  const built = new MatrixEvent({ ...raw, room_id: room.roomId });
  if (!built.isRedacted()) {
    if (replacement !== undefined) {
      const edit =
        !redactedEdit && object(replacement) && object(replacementContent)
          ? new MatrixEvent({ room_id: room.roomId, ...replacement })
          : undefined;
      if (edit && readThreadEditRevision(room, raw.event_id, raw.sender, edit, raw.type))
        built.makeReplaced(edit);
      // The SDK's revision accessors read unsigned even if the edit was never applied.
      else built.setUnsigned(withoutRawReplacement(built.event).unsigned ?? {});
    }
    // The client's own title rule reads the edited content, as it does for loaded events.
    if (isThreadSummaryEvent(built) === title) {
      event = built;
    }
  }
  bundledEventCache.set(raw, {
    roomId: room.roomId,
    rootId,
    title,
    content: raw.content,
    unsigned: raw.unsigned,
    redactedBecause,
    replacement,
    replacementContent,
    redactedEdit,
    event,
  });
  return event;
};
