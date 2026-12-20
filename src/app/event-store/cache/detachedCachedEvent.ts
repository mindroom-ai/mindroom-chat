import type { IEvent, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import { getSameSenderBundledEdit } from '../../matrix/editEvent';
import { isKnownRedactedEventId, mergeSameIdEventRevision } from '../../matrix/eventRevision';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import { openCacheStore } from './db/cacheStoreDb';
import { requestResult } from './db/cacheStorePages';
import { buildRedactedRelationMetaKey, META_STORE } from './db/cacheStoreSchema';
import {
  bindRecallAccess,
  filterRecallObservations,
  isCacheStoreWriteLeaseCurrent,
  recallMembership,
  type CacheStoreWriteLease,
} from './eventRepository';
import { decryptLoadedEvent, hydrateLoadedEvent } from './useRoomEvent';

const readMeta = async (sessionId: string) =>
  (await openCacheStore(sessionId, false))?.transaction(META_STORE).objectStore(META_STORE);

// A tombstone is authoritative even when there is no receipt for the redacted event.
const readRedactions = async (meta: IDBObjectStore, roomId: string, ids: string[]) => {
  const redacted = new Set<string>();
  await Promise.all(
    [...new Set(ids)].map(async (id) => {
      if (
        (await requestResult(meta.getKey(buildRedactedRelationMetaKey(roomId, id)))) !== undefined
      )
        redacted.add(id);
    })
  );
  return redacted;
};

const permitsAppliedEdit = (event: MatrixEvent, permits: (id: string) => boolean) => {
  const edit = getAppliedEdit(event);
  const id = edit?.getId();
  return !edit || (!!id && permits(id));
};

// Both sources resolve onto the SDK's existing original so live redaction can still withdraw it.
const applyIndexedRevision = async (
  mx: MatrixClient,
  room: Room,
  event: MatrixEvent,
  raw: Partial<IEvent>,
  editId: string | undefined
) => {
  mergeSameIdEventRevision({
    liveEvent: event,
    rawEvent: raw,
    mapEvent: mx.getEventMapper({ decrypt: false }),
    room,
    acceptsReplacement: (edit) => editId !== undefined && edit.getId() === editId,
  });
  const edit = getAppliedEdit(event);
  if (edit) await decryptLoadedEvent(mx, edit);
};

/** Disk alone is not evidence that an explicit detached permalink is still readable. */
export const readDetachedCachedEvent = async (
  mx: MatrixClient,
  room: Room,
  lease: CacheStoreWriteLease,
  id: string,
  routeCurrent: () => boolean,
  read: () => Promise<Partial<IEvent> | undefined>,
  indexed?: MatrixEvent
) => {
  const member = recallMembership(mx, room);
  const current = () =>
    !!member &&
    !isClientDeactivated(mx) &&
    mx.getRoom(room.roomId) === room &&
    recallMembership(mx, room) === member &&
    lease.roomId === room.roomId &&
    isCacheStoreWriteLeaseCurrent(lease) &&
    routeCurrent();
  try {
    if (!current()) return;
    const { sessionId } = lease;
    const generation = await bindRecallAccess(sessionId, mx, room);
    if (!generation || !current()) return;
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
    const bundle = getSameSenderBundledEdit(raw);
    const editId = bundle?.event_id;
    if (bundle && !editId) return;
    const initial = editId ? [id, editId] : [id];
    const observe = async (ids: string[]) => {
      const meta = await readMeta(sessionId);
      if (!meta) throw new Error('History cache unavailable');
      const [admitted, redacted] = await Promise.all([
        filterRecallObservations(sessionId, room.roomId, generation, ids, meta),
        readRedactions(meta, room.roomId, ids),
      ]);
      return { admitted, redacted };
    };
    if (!indexed) {
      const { admitted, redacted } = await observe(initial);
      if (admitted.size !== initial.length || redacted.size || !current()) return;
    }
    const savedRaw = { ...raw, room_id: room.roomId };
    const event = indexed ?? (await hydrateLoadedEvent(mx, savedRaw));
    const indexedEdit = indexed && getAppliedEdit(indexed);
    const indexedEditId = indexedEdit?.getId();
    const known = room.getKnownEvent(id);
    const edits = [getAppliedEdit(event)?.getId(), known && getAppliedEdit(known)?.getId()];
    const { admitted, redacted } = await observe([
      ...initial,
      ...edits.flatMap((edit) => edit ?? []),
    ]);
    const permitsSource = (source: string) =>
      admitted.has(source) && !redacted.has(source) && !isKnownRedactedEventId(room, source);
    const permitsSaved = () => current() && initial.every(permitsSource);
    const permits = (candidate: MatrixEvent) =>
      permitsSaved() && permitsAppliedEdit(candidate, permitsSource);
    if (
      indexed &&
      indexedEditId &&
      redacted.has(indexedEditId) &&
      permitsSaved() &&
      getAppliedEdit(indexed) === indexedEdit
    ) {
      // Only a committed redaction can displace the retained SDK edit, and only
      // the independently authorized saved revision may take its place.
      await applyIndexedRevision(mx, room, indexed, savedRaw, editId);
    }
    return permits(event) ? { event, permits } : undefined;
  } catch {
    return undefined;
  }
};

/** An exact server response authorizes only its own original and bundled revision, never disk. */
export const resolveIndexedServerRevision = async (
  mx: MatrixClient,
  room: Room,
  lease: CacheStoreWriteLease | undefined,
  event: MatrixEvent,
  raw: Partial<IEvent>,
  current: () => boolean
) => {
  try {
    const id = raw.event_id;
    if (!id || raw.sender !== event.getSender() || raw.type !== event.getWireType()) return;
    const previous = getAppliedEdit(event);
    const editId = getSameSenderBundledEdit(raw)?.event_id;
    const meta = lease && (await readMeta(lease.sessionId));
    const redacted =
      meta && (await readRedactions(meta, room.roomId, editId ? [id, editId] : [id]));
    const isReadable = (source: string) =>
      !redacted?.has(source) && !isKnownRedactedEventId(room, source);
    const permits = () =>
      current() &&
      isReadable(id) &&
      permitsAppliedEdit(event, (edit) => edit === editId && isReadable(edit));
    if (!current() || !isReadable(id) || getAppliedEdit(event) !== previous) return;
    await applyIndexedRevision(
      mx,
      room,
      event,
      raw,
      editId && isReadable(editId) ? editId : undefined
    );
    return permits;
  } catch {
    return undefined;
  }
};
