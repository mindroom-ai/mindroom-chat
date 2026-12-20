import { filterRecallObservations } from '../event-store/cache/recallRepository';
import {
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { arePlainValuesEqual } from '../lib/arePlainValuesEqual';
import {
  bindRecallAccess,
  decryptDetachedEvents,
  loadCachedEventsAcrossRoomScopes,
  recallMembership,
  readRoomHistoryCoverage,
} from '../event-store/cache/eventRepository';
import { isUndecrypted } from '../matrix/protocol/threadSummary';
import { getSameSenderBundledEdit, getSerializedReplacementEvent } from '../matrix/editEvent';
import { isKnownRedactedEventId } from '../matrix/eventRevision';

/** Own only private wrappers awaiting a key, or awaiting reprojection after a key arrives. */
function watchDecryptions(mx: MatrixClient, current: () => boolean, changed: (id: string) => void) {
  const pending = new Map<
    string,
    { copies: readonly [MatrixEvent, MatrixEvent?]; release: () => void }
  >();
  const forget = (id: string) => {
    const watched = pending.get(id);
    pending.delete(id);
    watched?.release();
  };
  return {
    missingKeys: () => pending.size > 0,
    forget,
    stop: () => pending.forEach((_entry, id) => forget(id)),
    read: async (id: string, copy: MatrixEvent, edit?: MatrixEvent) => {
      const previous = pending.get(id)?.copies;
      const copies = [copy, edit] as const;
      if (
        previous &&
        copies.every((event, index) => arePlainValuesEqual(previous[index]?.event, event?.event))
      ) {
        if (!previous.some((event) => event && isUndecrypted(event))) forget(id);
        return previous;
      }
      forget(id);
      if (!current()) return copies;
      const encrypted = copies.filter((event): event is MatrixEvent => !!event?.isEncrypted());
      const controller = new AbortController();
      const waiting = () => encrypted.some(isUndecrypted);
      const onDecrypted = () => {
        if (pending.get(id)?.copies === copies && current() && !waiting()) changed(id);
      };
      pending.set(id, {
        copies,
        release: () => {
          encrypted.forEach((event) => event.off(MatrixEventEvent.Decrypted, onDecrypted));
          controller.abort();
        },
      });
      // Initial decryption is part of the current read. Only a later key needs a new pass.
      await decryptDetachedEvents(mx, encrypted, controller.signal);
      if (pending.get(id)?.copies === copies) {
        if (!current() || !waiting()) forget(id);
        else encrypted.forEach((event) => event.on(MatrixEventEvent.Decrypted, onDecrypted));
      }
      return copies;
    },
  };
}

/** One admission path for both paged sources and their root, edit and title dependencies. */
export const createRecallRoomSources = (
  mx: MatrixClient,
  sessionId: string,
  room: Room,
  removed: ReadonlySet<string>,
  current: () => boolean,
  onDecrypted: (id: string) => void
) => {
  const { roomId } = room;
  const memberId = recallMembership(mx, room)?.getId();
  const decryptions = watchDecryptions(mx, current, onDecrypted);
  let generation: string | null | undefined;
  const admit = (ids: readonly string[]) =>
    filterRecallObservations(sessionId, roomId, generation ?? null, ids);
  const bundleId = (event: Partial<IEvent>) => {
    const edit = getSameSenderBundledEdit(event);
    return edit?.type === 'm.room.encrypted' ? edit.event_id : undefined;
  };
  return {
    membershipCurrent: () => memberId === recallMembership(mx, room)?.getId(),
    bind: async () => {
      if (generation === undefined) generation = await bindRecallAccess(sessionId, mx, room);
    },
    admit,
    complete: async () =>
      (await readRoomHistoryCoverage(sessionId, roomId, generation)).recallComplete,
    read: (ids: string[]) =>
      loadCachedEventsAcrossRoomScopes(sessionId, roomId, ids, undefined, true),
    adapt: async (ids: string[], raw: Map<string, Partial<IEvent>>) => {
      const admitted = await admit(
        ids.concat([...raw.values()].flatMap((event) => bundleId(event) ?? []))
      );
      const events = new Map<string, MatrixEvent>();
      await Promise.all(
        ids.map(async (id) => {
          if (!admitted.has(id) || removed.has(id)) return;
          const durable = raw.get(id);
          const live = room.findEventById(id);
          if (durable?.unsigned?.redacted_because || live?.isRedacted()) return;
          if (live && !live.status && (!durable || live.isEncrypted())) {
            decryptions.forget(id);
            events.set(id, live);
          } else if (durable) {
            const copy = new MatrixEvent({ ...durable, room_id: durable.room_id ?? roomId });
            const editId = bundleId(durable);
            const allowed = () =>
              editId &&
              admitted.has(editId) &&
              !removed.has(editId) &&
              !isKnownRedactedEventId(room, editId);
            const bundle = allowed() ? getSerializedReplacementEvent(copy) : undefined;
            const replaces = (edit: MatrixEvent) =>
              edit.getRoomId() === roomId &&
              !edit.isRedacted() &&
              edit.isRelation(RelationType.Replace) &&
              edit.getRelation()?.event_id === id;
            const validBundle = bundle && replaces(bundle) ? bundle : undefined;
            if (copy.isEncrypted() || validBundle) {
              const [parent, edit] = await decryptions.read(id, copy, validBundle);
              if (edit && allowed() && isUndecrypted(edit)) return;
              if (edit && allowed() && replaces(edit)) parent.makeReplaced(edit);
              events.set(id, parent);
            } else {
              decryptions.forget(id);
              events.set(id, copy);
            }
          }
        })
      );
      return events;
    },
    forget: decryptions.forget,
    missingKeys: decryptions.missingKeys,
    stop: decryptions.stop,
  };
};
