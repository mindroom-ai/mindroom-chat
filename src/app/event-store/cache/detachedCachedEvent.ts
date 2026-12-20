import type { IEvent, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import { getSameSenderBundledEdit } from '../../matrix/editEvent';
import { isKnownRedactedEventId, mergeSameIdEventRevision } from '../../matrix/eventRevision';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import {
  bindRecallAccess,
  filterRecallObservations,
  isCacheStoreWriteLeaseCurrent,
  recallMembership,
  type CacheStoreWriteLease,
} from './eventRepository';
import { decryptLoadedEvent, hydrateLoadedEvent } from './useRoomEvent';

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
    const redacted = new Set<string>();
    const admit = (ids: string[]) =>
      filterRecallObservations(sessionId, room.roomId, generation, ids, redacted);
    if ((await admit(initial)).size !== initial.length || !current()) return;
    const savedRaw = { ...raw, room_id: room.roomId };
    const event = indexed ?? (await hydrateLoadedEvent(mx, savedRaw));
    const indexedEdit = indexed && getAppliedEdit(indexed);
    const indexedEditId = indexedEdit?.getId();
    const known = room.getKnownEvent(id);
    const edits = [getAppliedEdit(event)?.getId(), known && getAppliedEdit(known)?.getId()];
    const admitted = await admit([...initial, ...edits.flatMap((edit) => edit ?? [])]);
    const permitsSource = (source: string) =>
      admitted.has(source) && !isKnownRedactedEventId(room, source);
    const permitsSaved = () =>
      current() &&
      !isKnownRedactedEventId(room, id) &&
      initial.every((source) => admitted.has(source));
    const permits = (candidate: MatrixEvent) => {
      const revision = getAppliedEdit(candidate);
      const revisionId = revision?.getId();
      return permitsSaved() && (!revision || (!!revisionId && permitsSource(revisionId)));
    };
    if (
      indexed &&
      indexedEditId &&
      redacted.has(indexedEditId) &&
      permitsSaved() &&
      (!editId || !isKnownRedactedEventId(room, editId)) &&
      getAppliedEdit(indexed) === indexedEdit
    ) {
      // Only a committed redaction can displace the retained SDK edit, and only
      // the independently authorized saved revision may take its place.
      mergeSameIdEventRevision({
        liveEvent: indexed,
        rawEvent: savedRaw,
        mapEvent: mx.getEventMapper({ decrypt: false }),
        room,
        acceptsReplacement: (edit) => editId !== undefined && edit.getId() === editId,
      });
      const replacement = getAppliedEdit(indexed);
      if (replacement) await decryptLoadedEvent(mx, replacement);
    }
    return permits(event) ? { event, permits } : undefined;
  } catch {
    return undefined;
  }
};
