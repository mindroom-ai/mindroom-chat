import {
  MatrixEvent,
  RelationType,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { isEventId } from '../../lib/matrixIds';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import { getSameSenderBundledEdit, getSerializedReplacementEvent } from '../../matrix/editEvent';
import {
  isKnownRedactedEventId,
  mergeRawEventRevisions,
  mergeSameIdEventRevision,
  withRawReplacement,
} from '../../matrix/eventRevision';
import { getAppliedEdit, isUsableEdit } from '../../matrix/protocol/untrustedContent';
import {
  bindRecallAccess,
  isCacheStoreWriteLeaseCurrent,
  loadCachedEventsAcrossRoomScopes,
  recallMembership,
  type CacheStoreWriteLease,
} from './eventRepository';
import { readExactRecallEvidence } from './recallRepository';
import { decryptLoadedEvent } from './useRoomEvent';

// Discovery only. A search projection can name a standalone row, never authorize it.
const editHints = new WeakMap<MatrixClient, (room: Room, id: string) => string | undefined>();
export const registerDetachedEditHint = (
  mx: MatrixClient,
  hint: (room: Room, id: string) => string | undefined
) => {
  editHints.set(mx, hint);
  return () => {
    if (editHints.get(mx) === hint) editHints.delete(mx);
  };
};
export const detachedEditHint = (mx: MatrixClient, room: Room, id: string) =>
  editHints.get(mx)?.(room, id);

const isReplacementFor = (raw: Partial<IEvent>, roomId: string, edit: MatrixEvent) =>
  isEventId(edit.getId()) &&
  edit.getId() !== raw.event_id &&
  edit.getRoomId() === roomId &&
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
  hint?: string,
  roomScoped = false
) => {
  if (!roomId) return undefined;
  const roomScopeIds = roomScoped ? new Set<string>() : undefined;
  const rows = await loadCachedEventsAcrossRoomScopes(
    sessionId,
    roomId,
    hint ? [id, hint] : [id],
    roomScopeIds,
    true
  );
  const raw = rows.get(id);
  if (!raw || (roomScopeIds && !roomScopeIds.has(id))) return undefined;
  const edit = hint ? rows.get(hint) : undefined;
  if (
    !edit ||
    edit.event_id !== hint ||
    !isReplacementFor(raw, roomId, new MatrixEvent({ ...edit, room_id: edit.room_id ?? roomId }))
  )
    return raw;
  // Merge against the independently read bundle, not against the search revision.
  return mergeRawEventRevisions(raw, withRawReplacement(raw, edit));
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
    if (!isEventId(id) || !current()) return;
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
    const observe = (ids: string[]) =>
      readExactRecallEvidence(sessionId, room.roomId, ids, generation);
    if (!indexed) {
      const evidence = await observe(initial);
      if (
        !evidence ||
        evidence.admitted.size !== initial.length ||
        evidence.redacted.size ||
        !current()
      )
        return;
    }
    const savedRaw = { ...raw, room_id: room.roomId };
    const event = indexed ?? new MatrixEvent(savedRaw);
    if (!indexed) {
      // The SDK mapper can reuse and mutate placed events, including a known edit.
      const edit = bundle && getSerializedReplacementEvent(event);
      if (bundle && (!edit || !isReplacementFor(raw, room.roomId, edit))) return;
      if (edit) event.makeReplaced(edit);
      await Promise.all([decryptLoadedEvent(mx, event), edit && decryptLoadedEvent(mx, edit)]);
    }
    const indexedEdit = indexed && getAppliedEdit(indexed);
    const indexedEditId = indexedEdit?.getId();
    const known = room.getKnownEvent(id);
    const edits = [getAppliedEdit(event)?.getId(), known && getAppliedEdit(known)?.getId()];
    const evidence = await observe([...initial, ...edits.flatMap((edit) => edit ?? [])]);
    if (!evidence) return;
    const { admitted, redacted } = evidence;
    const permitsSource = (source: string) =>
      admitted.has(source) && !redacted.has(source) && !isKnownRedactedEventId(room, source);
    const permitsSaved = () => current() && initial.every(permitsSource);
    const permits = (candidate: MatrixEvent) =>
      permitsSaved() &&
      permitsAppliedEdit(candidate, permitsSource) &&
      (indexed !== undefined || !editId || getAppliedEdit(candidate)?.getId() === editId);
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
    const evidence =
      lease &&
      (await readExactRecallEvidence(lease.sessionId, room.roomId, editId ? [id, editId] : [id]));
    const isReadable = (source: string) =>
      !evidence?.redacted.has(source) && !isKnownRedactedEventId(room, source);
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
