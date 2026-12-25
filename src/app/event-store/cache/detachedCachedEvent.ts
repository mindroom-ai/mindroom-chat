import {
  MatrixEvent,
  RelationType,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { isEventId } from '../../lib/matrixIds';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import { releaseDetachedDecryptionsOnAbort } from '../../matrix/client/detachedEventDecryption';
import { getSerializedReplacementEvent } from '../../matrix/editEvent';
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
  mx: MatrixClient,
  sessionId: string,
  room: Room,
  id: string,
  raw: Partial<IEvent>,
  current: () => boolean
) => {
  const { roomId } = room;
  for await (const page of readRecallReplacementPages(sessionId, roomId, id)) {
    if (!current()) return;
    const ids = page.map((key) => key[4]).filter(isEventId);
    const [rows, evidence] = await Promise.all([
      loadCachedEventsAcrossRoomScopes(sessionId, roomId, ids, 'interactive', undefined, true),
      readCachedRedactedEventIds(sessionId, roomId, ids),
    ]);
    if (!current()) return;
    for (const [, , , ts, editId] of page) {
      if (evidence.has(editId)) continue;
      const wire = rows.get(editId);
      if (!wire || wire.event_id !== editId || wire.origin_server_ts !== ts) continue;
      const edit = new MatrixEvent({ ...wire, room_id: wire.room_id ?? roomId });
      if (!isReplacementFor(raw, roomId, edit) || isKnownRedactedEventId(room, editId)) continue;
      // eslint-disable-next-line no-await-in-loop -- Stop at the first readable edit.
      if (edit.isEncrypted()) await decryptLoadedEvent(mx, edit);
      if (isReadableEdit(edit)) return current() ? edit : undefined;
      releaseDetachedDecryptionsOnAbort(mx, [edit], AbortSignal.abort());
      if (!current()) return;
    }
  }
  return undefined;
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
  // The SDK content guard can hide the applied edit from replacingEvent().
  if (!replacement && getAppliedEdit(event)) event.makeReplaced(undefined);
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
      (indexed.status || indexed.getId() !== id || indexed.getRoomId() !== room.roomId)
    )
      return;
    return reconcileDetachedRevision(mx, room, { ...raw, room_id: room.roomId }, current, {
      lease,
      source: 'saved',
      indexed,
    });
  } catch {
    return undefined;
  }
};

/** Keep the SDK instance so its timeline position and redaction handling don't change. */
export const reconcileDetachedRevision = async (
  mx: MatrixClient,
  room: Room,
  raw: Partial<IEvent>,
  current: () => boolean,
  options: { lease?: CacheStoreWriteLease; source: 'saved' | 'exact'; indexed?: MatrixEvent }
) => {
  try {
    const { lease, source, indexed } = options;
    const sessionId = lease?.sessionId;
    const id = raw.event_id;
    if (!current() || !id) return;
    const event = indexed ?? new MatrixEvent(raw);
    if (raw.sender !== event.getSender() || raw.type !== event.getWireType()) return;
    if (!indexed) await decryptLoadedEvent(mx, event);
    const cacheError = (error: unknown) => {
      if (source === 'saved') throw error;
      return undefined;
    };
    const readRedactions = async (ids: string[]) =>
      sessionId
        ? readCachedRedactedEventIds(sessionId, room.roomId, ids).catch(cacheError)
        : undefined;
    const savedEdit = sessionId
      ? await readCanonicalReplacement(mx, sessionId, room, id, raw, current).catch(cacheError)
      : undefined;
    const saved =
      source === 'exact' && indexed && lease && current()
        ? await loadCanonicalDetachedEvent(lease, id).catch(cacheError)
        : undefined;
    if (!current()) return;
    const savedBundle =
      saved?.event_id === id &&
      (!saved.room_id || saved.room_id === room.roomId) &&
      !saved.unsigned?.redacted_because
        ? getSerializedReplacementEvent(new MatrixEvent({ ...saved, room_id: room.roomId }))
        : undefined;
    const previous = getAppliedEdit(event);
    const responseBundle = getSerializedReplacementEvent(new MatrixEvent(raw));
    const edits = [previous, responseBundle, savedEdit, savedBundle];
    const ids = [id, ...edits.flatMap((edit) => edit?.getId() ?? [])];
    const evidence = new Set(await readRedactions(ids));
    const isUnredacted = (source: string) =>
      !evidence.has(source) && !isKnownRedactedEventId(room, source);
    const valid = (edit: MatrixEvent) =>
      isReplacementFor(raw, room.roomId, edit) && isUnredacted(edit.getId()!);
    const candidates = edits.filter((edit): edit is MatrixEvent => !!edit && valid(edit));
    if (candidates.some((edit) => edit.isEncrypted())) {
      await Promise.all(candidates.map((edit) => decryptLoadedEvent(mx, edit)));
      (await readRedactions(ids))?.forEach((source) => evidence.add(source));
    }
    if (!current() || !isUnredacted(id) || getAppliedEdit(event) !== previous) return;
    const readableEdits = candidates.filter((edit) => valid(edit) && isReadableEdit(edit));
    const replacement = getLatestEdit(event, readableEdits);
    const selected = replacement?.getId();
    const accepts = (edit: MatrixEvent) => {
      if (!selected || edit.getId() !== selected || edit.getTs() !== replacement?.getTs())
        return false;
      return valid(edit) && isReadableEdit(edit);
    };
    const permits = (candidate = event) => {
      if (!current() || !isUnredacted(id) || candidate.isRedacted()) return false;
      const edit = getAppliedEdit(candidate);
      return edit ? accepts(edit) : !replacement;
    };
    applyIndexedRevision(room, event, raw, replacement, accepts);
    return permits() ? { event, permits } : undefined;
  } catch {
    return undefined;
  }
};
