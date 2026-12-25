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
  getSerializedReplacementEvent,
  isEventOrderedAfter,
  isEventOrderedAfterKey,
} from '../../matrix/editEvent';
import {
  isKnownRedactedEventId,
  mergeSameIdEventRevision,
  withRawReplacement,
} from '../../matrix/eventRevision';
import { getAppliedEdit, isUsableEdit } from '../../matrix/protocol/untrustedContent';
import { isReadableEdit } from '../../matrix/room';
import {
  bindRecallAccess,
  isCacheStoreWriteLeaseCurrent,
  loadCachedEventsAcrossRoomScopes,
  recallMembershipId,
  type CacheStoreWriteLease,
} from './eventRepository';
import { readExactRecallEvidence, readRecallReplacementPages } from './recallRepository';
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
  const evidence = bundleId && (await readExactRecallEvidence(sessionId, roomId, [bundleId]));
  if (bundleId && !evidence) throw new Error('History cache unavailable');
  const bundle = bundled && evidence && eligible(bundled, evidence.redacted) ? bundled : undefined;
  for await (const page of readRecallReplacementPages(sessionId, roomId, id)) {
    if (!current()) return;
    const ids = page.map((key) => key[4]).filter(isEventId);
    const [rows, evidence] = await Promise.all([
      loadCachedEventsAcrossRoomScopes(sessionId, roomId, ids, 'interactive', undefined, true),
      readExactRecallEvidence(sessionId, roomId, ids),
    ]);
    if (!evidence) throw new Error('History cache unavailable');
    if (!current()) return;
    for (const [, , , ts, editId] of page) {
      const wire = rows.get(editId);
      if (!wire || wire.event_id !== editId || wire.origin_server_ts !== ts) continue;
      const edit = new MatrixEvent({ ...wire, room_id: wire.room_id ?? roomId });
      if (eligible(edit, evidence.redacted))
        return bundle && !isEventOrderedAfter(edit, bundle) ? bundle : edit;
    }
  }
  return bundle;
};

const permitsAppliedEdit = (event: MatrixEvent, permits: (id: string) => boolean) => {
  const edit = getAppliedEdit(event);
  const id = edit?.getId();
  return !edit || (!!id && permits(id) && isReadableEdit(edit));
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
  const memberId = recallMembershipId(mx, room);
  const current = () =>
    !!memberId &&
    !isClientDeactivated(mx) &&
    mx.getRoom(room.roomId) === room &&
    recallMembershipId(mx, room) === memberId &&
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
    const replacement = await readCanonicalReplacement(sessionId, room, id, savedRaw, current);
    if (!current()) return;
    const saved = new MatrixEvent(withRawReplacement(savedRaw, replacement?.event));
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
      !!indexed &&
      replacement &&
      (!previous ||
        isEventOrderedAfter(replacement, previous) ||
        (editId === previousId && !isReadableEdit(previous)));
    // Withhold the saved text, but let the existing exact read verify this revision or a later one.
    const withheld =
      indexed && replacement && editId
        ? { floor: { ts: replacement.getTs(), id: editId } }
        : undefined;
    const known = room.getKnownEvent(id);
    const edits = [previousId, known && getAppliedEdit(known)?.getId()];
    const sources = [...initial, ...edits.flatMap((edit) => edit ?? [])];
    let evidence = await observe(sources);
    if (!evidence) return withheld;
    const permitsSource = (source: string) =>
      !!evidence?.admitted.has(source) &&
      !evidence.redacted.has(source) &&
      !isKnownRedactedEventId(room, source);
    const replace = !!indexed && (newer || (!!previousId && evidence.redacted.has(previousId)));
    const winnerId = indexed && !replace ? previousId : editId;
    const permitsSaved = () =>
      current() && permitsSource(id) && (!winnerId || permitsSource(winnerId));
    const permits = (candidate: MatrixEvent) =>
      permitsSaved() &&
      permitsAppliedEdit(candidate, permitsSource) &&
      (!(indexed || editId) || getAppliedEdit(candidate)?.getId() === winnerId);
    if (indexed) {
      if (!permitsSaved()) return withheld;
      if (replace && replacement?.isEncrypted()) {
        await decryptLoadedEvent(mx, replacement);
        evidence = await observe(sources);
      }
      if (!permitsSaved() || getAppliedEdit(indexed) !== previous) return withheld;
      if (replace && (!replacement || isReadableEdit(replacement))) {
        const accepts = (edit: MatrixEvent) =>
          !!editId && edit.getId() === editId && isReadableEdit(edit);
        applyIndexedRevision(room, indexed, savedRaw, replacement, accepts);
      }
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
    const observe = () => lease && readExactRecallEvidence(lease.sessionId, room.roomId, ids);
    let evidence = await observe();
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
      return valid(edit) && isReadable(selected) && isReadableEdit(edit);
    };
    const permits = () => {
      if (!current() || !isReadable(id)) return false;
      const edit = getAppliedEdit(event);
      return edit ? accepts(edit) && isReadableEdit(edit) : !selected;
    };
    if (selected && replacement?.isEncrypted()) {
      await decryptLoadedEvent(mx, replacement);
      evidence = await observe();
    }
    if (!current() || !isReadable(id) || getAppliedEdit(event) !== previous) return;
    if (selected && replacement && (!isReadable(selected) || !isReadableEdit(replacement))) return;
    applyIndexedRevision(room, event, raw, selected ? replacement : undefined, accepts);
    return permits;
  } catch {
    return undefined;
  }
};
