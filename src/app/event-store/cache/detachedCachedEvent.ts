import {
  MatrixEvent,
  RelationType,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { isEventId } from '../../lib/matrixIds';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import {
  getSameSenderBundledEdit,
  getSerializedReplacementEvent,
  isEventOrderedAfter,
  isEventOrderedAfterKey,
} from '../../matrix/editEvent';
import {
  isKnownRedactedEventId,
  mergeRawEventRevisions,
  mergeSameIdEventRevision,
  withRawReplacement,
} from '../../matrix/eventRevision';
import { getAppliedEdit, isUsableEdit } from '../../matrix/protocol/untrustedContent';
import { isReadableEdit } from '../../matrix/room';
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
  acceptsReplacement: (edit: MatrixEvent) => boolean
) => {
  mergeSameIdEventRevision({
    liveEvent: event,
    rawEvent: raw,
    mapEvent: (wire) => new MatrixEvent(wire),
    room,
    acceptsReplacement,
  });
  const edit = getAppliedEdit(event);
  if (edit) await decryptLoadedEvent(mx, edit);
};

export type EditRevisionFloor = { readonly ts: number; readonly id: string };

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
    const saved = new MatrixEvent(savedRaw);
    const bundle = getSameSenderBundledEdit(raw);
    const replacement = bundle && getSerializedReplacementEvent(saved);
    if (bundle && (!replacement || !isReplacementFor(raw, room.roomId, replacement))) return;
    const editId = replacement?.getId();
    const initial = editId ? [id, editId] : [id];
    const observe = (ids: string[]) =>
      readExactRecallEvidence(sessionId, room.roomId, ids, generation).catch(() => undefined);
    if (!indexed) {
      const evidence = await observe(initial);
      if (
        !evidence ||
        evidence.admitted.size !== initial.length ||
        evidence.redacted.size ||
        !current()
      )
        return;
      // Do not map a private row onto an SDK instance, including a placed edit.
      if (replacement) saved.makeReplaced(replacement);
      await Promise.all([
        decryptLoadedEvent(mx, saved),
        replacement && decryptLoadedEvent(mx, replacement),
      ]);
    }
    const event = indexed ?? saved;
    const previous = indexed && getAppliedEdit(indexed);
    const previousId = previous?.getId();
    const newer =
      !!indexed && replacement && (!previous || isEventOrderedAfter(replacement, previous));
    // Withhold the saved text, but let the existing exact read verify this revision or a later one.
    const withheld =
      newer && editId ? { floor: { ts: replacement.getTs(), id: editId } } : undefined;
    const known = room.getKnownEvent(id);
    const edits = [previousId, known && getAppliedEdit(known)?.getId()];
    const evidence = await observe([...initial, ...edits.flatMap((edit) => edit ?? [])]);
    if (!evidence) return withheld;
    const { admitted, redacted } = evidence;
    const permitsSource = (source: string) =>
      admitted.has(source) && !redacted.has(source) && !isKnownRedactedEventId(room, source);
    const replace = !!indexed && (newer || (!!previousId && redacted.has(previousId)));
    const winnerId = indexed && !replace ? previousId : editId;
    const permitsSaved = () =>
      current() && permitsSource(id) && (!winnerId || permitsSource(winnerId));
    const permits = (candidate: MatrixEvent) =>
      permitsSaved() &&
      permitsAppliedEdit(candidate, permitsSource) &&
      (!(indexed || editId) || getAppliedEdit(candidate)?.getId() === winnerId);
    if (indexed) {
      if (!permitsSaved() || getAppliedEdit(indexed) !== previous) return withheld;
      const accepts = (edit: MatrixEvent) => !!editId && edit.getId() === editId;
      if (replace) await applyIndexedRevision(mx, room, indexed, savedRaw, accepts);
    }
    return permits(event) ? { event, permits } : withheld;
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
  current: () => boolean,
  floor?: EditRevisionFloor
) => {
  try {
    const id = raw.event_id;
    if (!id || raw.sender !== event.getSender() || raw.type !== event.getWireType()) return;
    const previous = getAppliedEdit(event);
    const replacement = getSerializedReplacementEvent(new MatrixEvent(raw));
    const editId = replacement?.getId();
    const ids = [id, editId, floor?.id].flatMap((source) => source ?? []);
    const evidence = lease && (await readExactRecallEvidence(lease.sessionId, room.roomId, ids));
    const isReadable = (source: string) =>
      !evidence?.redacted.has(source) && !isKnownRedactedEventId(room, source);
    const valid = (edit: MatrixEvent) => isReplacementFor(raw, room.roomId, edit);
    const selected =
      editId && replacement && valid(replacement) && isReadable(editId) ? editId : undefined;
    const minimum = floor && isReadable(floor.id) ? floor : undefined;
    if (minimum) {
      if (!selected || !replacement) return;
      const { id: floorId, ts } = minimum;
      const same = selected === floorId && replacement.getTs() === ts;
      if (!same && !isEventOrderedAfterKey(replacement, ts, floorId)) return;
    }
    const accepts = (edit: MatrixEvent) => {
      if (!selected || edit.getId() !== selected || edit.getTs() !== replacement?.getTs())
        return false;
      return valid(edit) && isReadable(selected);
    };
    const permits = () => {
      if (!current() || !isReadable(id)) return false;
      const edit = getAppliedEdit(event);
      return edit ? accepts(edit) && (!minimum || isReadableEdit(edit)) : !selected;
    };
    if (!current() || !isReadable(id) || getAppliedEdit(event) !== previous) return;
    await applyIndexedRevision(mx, room, event, raw, accepts);
    return permits;
  } catch {
    return undefined;
  }
};
