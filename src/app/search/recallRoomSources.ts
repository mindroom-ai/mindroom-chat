import {
  MatrixEvent,
  MatrixEventEvent,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { arePlainValuesEqual } from '../lib/arePlainValuesEqual';
import {
  bindRecallAccess,
  decryptDetachedEvents,
  filterRecallObservations,
  loadCachedEventsAcrossRoomScopes,
  recallMembership,
  readRoomHistoryCoverage,
} from '../event-store/cache/eventRepository';
import { isUndecrypted } from '../matrix/protocol/threadSummary';

/** Own only private wrappers awaiting a key, or awaiting reprojection after a key arrives. */
function watchDecryptions(mx: MatrixClient, current: () => boolean, changed: (id: string) => void) {
  const pending = new Map<string, { copy: MatrixEvent; release: () => void }>();
  const forget = (id: string) => {
    const watched = pending.get(id);
    pending.delete(id);
    watched?.release();
  };
  return {
    missingKeys: () => pending.size > 0,
    forget,
    stop: () => pending.forEach((_entry, id) => forget(id)),
    read: async (id: string, copy: MatrixEvent) => {
      const previous = pending.get(id)?.copy;
      if (previous && arePlainValuesEqual(previous.event, copy.event)) {
        if (!isUndecrypted(previous)) forget(id);
        return previous;
      }
      forget(id);
      if (!current()) return copy;
      const controller = new AbortController();
      const onDecrypted = () => {
        if (pending.get(id)?.copy === copy && current() && !isUndecrypted(copy)) changed(id);
      };
      pending.set(id, {
        copy,
        release: () => {
          copy.off(MatrixEventEvent.Decrypted, onDecrypted);
          controller.abort();
        },
      });
      // Initial decryption is part of the current read. Only a later key needs a new pass.
      await decryptDetachedEvents(mx, [copy], controller.signal);
      if (pending.get(id)?.copy === copy) {
        if (!current() || !isUndecrypted(copy)) forget(id);
        else copy.on(MatrixEventEvent.Decrypted, onDecrypted);
      }
      return copy;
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
      const admitted = await admit(ids);
      const events = new Map<string, MatrixEvent>();
      await Promise.all(
        [...admitted].map(async (id) => {
          if (removed.has(id)) return;
          const durable = raw.get(id);
          const live = room.findEventById(id);
          if (durable?.unsigned?.redacted_because || live?.isRedacted()) return;
          if (live && !live.status && (!durable || live.isEncrypted())) {
            decryptions.forget(id);
            events.set(id, live);
          } else if (durable) {
            const copy = new MatrixEvent({ ...durable, room_id: durable.room_id ?? roomId });
            events.set(id, copy.isEncrypted() ? await decryptions.read(id, copy) : copy);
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
