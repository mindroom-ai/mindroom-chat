import type { IEvent, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import { getSameSenderBundledEdit } from '../../matrix/editEvent';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import {
  bindRecallAccess,
  filterRecallObservations,
  isCacheStoreWriteLeaseCurrent,
  recallMembership,
  type CacheStoreWriteLease,
} from './eventRepository';
import { hydrateLoadedEvent } from './useRoomEvent';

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
    const admit = (ids: string[]) =>
      filterRecallObservations(sessionId, room.roomId, generation, ids, { excludeRedacted: true });
    if ((await admit(initial)).size !== initial.length || !current()) return;
    // Keep the current SDK projection intact; disk authorizes its display, not its content.
    const event = indexed ?? (await hydrateLoadedEvent(mx, { ...raw, room_id: room.roomId }));
    const edits = [
      event.replacingEvent()?.getId(),
      room.getKnownEvent(id)?.replacingEvent()?.getId(),
    ];
    const admitted = await admit([...initial, ...edits.flatMap((edit) => edit ?? [])]);
    const permits = (candidate: MatrixEvent) => {
      const revision = candidate.replacingEvent();
      const revisionId = revision?.getId();
      return (
        current() &&
        !isKnownRedactedEventId(room, id) &&
        initial.every((source) => admitted.has(source)) &&
        (!revision ||
          (!!revisionId && admitted.has(revisionId) && !isKnownRedactedEventId(room, revisionId)))
      );
    };
    return permits(event) ? { event, permits } : undefined;
  } catch {
    return undefined;
  }
};
