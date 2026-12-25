import {
  MatrixEvent,
  RelationType,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { isEventId } from '../../lib/matrixIds';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import { getSerializedReplacementEvent, isEventOrderedAfter } from '../../matrix/editEvent';
import { isKnownRedactedEventId, mergeSameIdEventRevision } from '../../matrix/eventRevision';
import { getAppliedEdit, isUsableEdit } from '../../matrix/protocol/untrustedContent';
import { isJoined } from '../../matrix/state/roomList';
import { getLatestEdit, isReadableEdit } from '../../matrix/room';
import {
  isCacheStoreWriteLeaseCurrent,
  loadCachedEventsAcrossRoomScopes,
  type CacheStoreWriteLease,
} from './eventRepository';
import { readCachedRedactedEventIds, readRecallReplacementPages } from './recallRepository';
import { decryptLoadedEvent } from './useRoomEvent';

const isReplacementFor = (raw: Partial<IEvent>, roomId: string, edit: MatrixEvent) =>
  isEventId(edit.getId()) &&
  edit.getId() !== raw.event_id &&
  Number.isFinite(edit.getTs()) &&
  edit.getTs() > 0 &&
  edit.getRoomId() === roomId &&
  typeof raw.sender === 'string' &&
  !!raw.sender &&
  edit.getSender() === raw.sender &&
  edit.getWireType() === raw.type &&
  edit.getStateKey() === undefined &&
  !edit.isRedacted() &&
  edit.isRelation(RelationType.Replace) &&
  edit.getRelation()?.event_id === raw.event_id &&
  isUsableEdit(edit);

export const loadCanonicalDetachedEvent = async (
  { sessionId, roomId }: CacheStoreWriteLease,
  id: string,
  roomScoped = false
) => {
  if (!roomId) return undefined;
  const roomScopeIds = roomScoped ? new Set<string>() : undefined;
  const rows = await loadCachedEventsAcrossRoomScopes(
    sessionId,
    roomId,
    [id],
    'interactive',
    roomScopeIds,
    true
  );
  return !roomScopeIds || roomScopeIds.has(id) ? rows.get(id) : undefined;
};

const readCanonicalReplacement = async (
  sessionId: string,
  room: Room,
  id: string,
  raw: Partial<IEvent>,
  current: () => boolean
) => {
  const { roomId } = room;
  const bundled = getSerializedReplacementEvent(new MatrixEvent(raw));
  const eligible = (edit: MatrixEvent, redacted: ReadonlySet<string>) => {
    const editId = edit.getId();
    return (
      !!editId &&
      !redacted.has(editId) &&
      !isKnownRedactedEventId(room, editId) &&
      isReplacementFor(raw, roomId, edit)
    );
  };
  const bundleId = bundled?.getId();
  const evidence = bundleId && (await readCachedRedactedEventIds(sessionId, roomId, [bundleId]));
  if (bundleId && !evidence) throw new Error('History cache unavailable');
  const bundle = bundled && evidence && eligible(bundled, evidence) ? bundled : undefined;
  for await (const page of readRecallReplacementPages(sessionId, roomId, id)) {
    if (!current()) return;
    const ids = page.map((key) => key[4]).filter(isEventId);
    const [rows, evidence] = await Promise.all([
      loadCachedEventsAcrossRoomScopes(sessionId, roomId, ids, 'interactive', undefined, true),
      readCachedRedactedEventIds(sessionId, roomId, ids),
    ]);
    if (!evidence) throw new Error('History cache unavailable');
    if (!current()) return;
    for (const [, , , ts, editId] of page) {
      const wire = rows.get(editId);
      if (!wire || wire.event_id !== editId || wire.origin_server_ts !== ts) continue;
      const edit = new MatrixEvent({ ...wire, room_id: wire.room_id ?? roomId });
      if (eligible(edit, evidence))
        return bundle && !isEventOrderedAfter(edit, bundle) ? bundle : edit;
    }
  }
  return bundle;
};

// Both sources resolve onto the SDK's existing original so live redaction can still withdraw it.
const applyIndexedRevision = (
  room: Room,
  event: MatrixEvent,
  raw: Partial<IEvent>,
  replacement: MatrixEvent | undefined,
  acceptsReplacement: (edit: MatrixEvent) => boolean
) => {
  mergeSameIdEventRevision({
    liveEvent: event,
    rawEvent: raw,
    mapEvent: (wire) => new MatrixEvent(wire),
    room,
    acceptsReplacement,
    preparedReplacement: replacement,
  });
};

export const readDetachedCachedEvent = async (
  mx: MatrixClient,
  room: Room,
  lease: CacheStoreWriteLease,
  id: string,
  routeCurrent: () => boolean,
  read: () => Promise<Partial<IEvent> | undefined>,
  indexed?: MatrixEvent
) => {
  const current = () =>
    !isClientDeactivated(mx) &&
    mx.getRoom(room.roomId) === room &&
    isJoined(room) &&
    lease.roomId === room.roomId &&
    isCacheStoreWriteLeaseCurrent(lease) &&
    routeCurrent();
  try {
    if (!isEventId(id) || !current()) return;
    const { sessionId } = lease;
    const raw = await read();
    if (
      !raw ||
      !current() ||
      raw.event_id !== id ||
      (raw.room_id && raw.room_id !== room.roomId) ||
      raw.state_key !== undefined ||
      raw.unsigned?.redacted_because ||
      isKnownRedactedEventId(room, id)
    )
      return;
    if (
      indexed &&
      (indexed.status ||
        indexed.getId() !== id ||
        indexed.getRoomId() !== room.roomId ||
        indexed.getSender() !== raw.sender ||
        indexed.getWireType() !== raw.type)
    )
      return;
    const savedRaw = { ...raw, room_id: room.roomId };
    const event = indexed ?? new MatrixEvent(savedRaw);
    if (!indexed) await decryptLoadedEvent(mx, event);
    const permits = await resolveIndexedRevision(mx, room, lease, event, savedRaw, current, true);
    return permits?.() ? { event, permits } : undefined;
  } catch {
    return undefined;
  }
};

/** Reconcile a detached revision onto an SDK context row without moving it. */
export const resolveIndexedRevision = async (
  mx: MatrixClient,
  room: Room,
  lease: CacheStoreWriteLease | undefined,
  event: MatrixEvent,
  raw: Partial<IEvent>,
  current: () => boolean,
  cached = false
) => {
  try {
    const id = raw.event_id;
    if (!id || raw.sender !== event.getSender() || raw.type !== event.getWireType()) return;
    const previous = getAppliedEdit(event);
    const bundled =
      cached && lease
        ? await readCanonicalReplacement(lease.sessionId, room, id, raw, current)
        : getSerializedReplacementEvent(new MatrixEvent(raw));
    const edits = [bundled, cached ? previous : undefined];
    const ids = [id, ...edits.flatMap((edit) => edit?.getId() ?? [])];
    const observe = () => lease && readCachedRedactedEventIds(lease.sessionId, room.roomId, ids);
    let evidence = await observe();
    const isReadable = (source: string) =>
      !evidence?.has(source) && !isKnownRedactedEventId(room, source);
    const valid = (edit: MatrixEvent) => isReplacementFor(raw, room.roomId, edit);
    const replacement = getLatestEdit(
      event,
      edits.filter(
        (edit): edit is MatrixEvent => !!edit && valid(edit) && isReadable(edit.getId()!)
      )
    );
    const selected = replacement?.getId();
    const accepts = (edit: MatrixEvent) => {
      if (!selected || edit.getId() !== selected || edit.getTs() !== replacement?.getTs())
        return false;
      return valid(edit) && isReadable(selected) && isReadableEdit(edit);
    };
    const permits = (candidate = event) => {
      if (!current() || !isReadable(id) || candidate.isRedacted()) return false;
      const edit = getAppliedEdit(candidate);
      return edit ? accepts(edit) : !selected;
    };
    if (selected && replacement?.isEncrypted()) {
      await decryptLoadedEvent(mx, replacement);
      evidence = await observe();
    }
    if (!current() || !isReadable(id) || getAppliedEdit(event) !== previous) return;
    if (selected && replacement && (!isReadable(selected) || !isReadableEdit(replacement))) return;
    applyIndexedRevision(room, event, raw, replacement, accepts);
    return permits;
  } catch {
    return undefined;
  }
};
