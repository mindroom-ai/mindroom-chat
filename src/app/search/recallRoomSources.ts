import { readCachedRedactedEventIds } from '../event-store/cache/recallRepository';
import {
  EventType,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  type IEvent,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { arePlainValuesEqual } from '../lib/arePlainValuesEqual';
import {
  decryptDetachedEvents,
  loadCachedEventsAcrossRoomScopes,
  readRoomHistoryCoverage,
} from '../event-store/cache/eventRepository';
import { isUndecrypted } from '../matrix/protocol/threadSummary';
import {
  cloneRawEvent,
  getSameSenderBundledEdit,
  getSerializedReplacementEvent,
} from '../matrix/editEvent';
import { isKnownRedactedEventId, mergeRawEventRevisions } from '../matrix/eventRevision';
import { getSyncedEdit } from '../matrix/client/syncedEdits';

/** Own only private wrappers awaiting a key, or awaiting reprojection after a key arrives. */
function watchDecryptions(
  mx: MatrixClient,
  current: () => boolean,
  changed: (id: string) => void,
  liveParent: (id: string) => MatrixEvent | undefined
) {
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
      const copies: readonly [MatrixEvent, MatrixEvent?] = [copy, edit];
      const waiting = ([parent, replacement]: typeof copies) =>
        (!liveParent(id) && isUndecrypted(parent)) || !!(replacement && isUndecrypted(replacement));
      if (
        previous &&
        copies.every((event, index) => arePlainValuesEqual(previous[index]?.event, event?.event))
      ) {
        if (!waiting(previous)) forget(id);
        return previous;
      }
      forget(id);
      if (!current()) return copies;
      const encrypted = [liveParent(id) ? undefined : copy, edit].filter(
        (event): event is MatrixEvent => !!event?.isEncrypted()
      );
      const controller = new AbortController();
      const onDecrypted = () => {
        if (pending.get(id)?.copies === copies && current() && !waiting(copies)) changed(id);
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
        if (!current() || !waiting(copies)) forget(id);
        else encrypted.forEach((event) => event.on(MatrixEventEvent.Decrypted, onDecrypted));
      }
      return copies;
    },
  };
}

export const createRecallRoomSources = (
  mx: MatrixClient,
  sessionId: string,
  room: Room,
  removed: ReadonlySet<string>,
  current: () => boolean,
  onDecrypted: (id: string) => void
) => {
  const { roomId } = room;
  const liveParent = (id: string) => {
    const live = room.findEventById(id);
    return live?.isEncrypted() && !live.status && !live.isRedacted() && !isUndecrypted(live)
      ? live
      : undefined;
  };
  const decryptions = watchDecryptions(mx, current, onDecrypted, liveParent);
  const replacementOwners = new Map<string, string>();
  const bundleId = (event?: Partial<IEvent>) => event && getSameSenderBundledEdit(event)?.event_id;
  return {
    replacementOwner: (id: string) => replacementOwners.get(id),
    complete: async () => (await readRoomHistoryCoverage(sessionId, roomId)).offlineComplete,
    read: (ids: string[]) =>
      loadCachedEventsAcrossRoomScopes(sessionId, roomId, ids, 'background', undefined, true),
    adapt: async (
      ids: string[],
      raw: Map<string, Partial<IEvent>>,
      bundledEdits: Map<string, MatrixEvent>,
      batchCurrent: () => boolean,
      committed = false,
      cacheOptional = false,
      overlay?: (id: string) => MatrixEvent | undefined
    ) => {
      const events = new Map<string, MatrixEvent>();
      if (!batchCurrent() || !current()) return events;
      const rows = ids.map((id) => {
        const durable = raw.get(id);
        const found = committed ? undefined : (room.findEventById(id) ?? overlay?.(id));
        const live = found?.status ? undefined : found;
        const locked = !!live && !live.status && isUndecrypted(live);
        // Never prefer an SDK placeholder over a private decryption of the same wire event.
        const wire =
          locked && durable?.type !== EventType.RoomMessageEncrypted
            ? live.event
            : durable?.type === EventType.RoomMessage &&
                live?.getWireType() === EventType.RoomMessage
              ? mergeRawEventRevisions(live.event, durable)
              : durable;
        return { id, durable, live, locked, wire };
      });
      const sources = rows.flatMap(({ id, wire, live }) => {
        const edits = [
          bundleId(wire),
          bundleId(live?.event),
          live?.replacingEvent()?.getId(),
          committed ? undefined : getSyncedEdit(id, mx)?.getId(),
        ].filter((source): source is string => !!source);
        // Cache notifications may name only an edit, without naming its parent.
        if (!committed) edits.forEach((edit) => replacementOwners.set(edit, id));
        return [id, ...edits];
      });
      const tombstones = await readCachedRedactedEventIds(sessionId, roomId, sources).catch(
        (error: unknown) => {
          if (!cacheOptional) throw error;
          return new Set<string>();
        }
      );
      if (!batchCurrent() || !current() || mx.getRoom(roomId) !== room) return events;
      tombstones.forEach((id) => {
        if (!isKnownRedactedEventId(room, id)) room.redactedBundledEdits.add(id);
      });
      await Promise.all(
        rows.map(async ({ id, durable, live, locked, wire }) => {
          if (
            (!committed && (removed.has(id) || isKnownRedactedEventId(room, id))) ||
            durable?.unsigned?.redacted_because ||
            live?.isRedacted()
          ) {
            decryptions.forget(id);
            return;
          }
          const readableLive =
            live && !live.status && !locked && (!wire || live.isEncrypted()) ? live : undefined;
          const bundled = wire && getSameSenderBundledEdit(wire);
          const editId =
            bundled?.type === EventType.RoomMessageEncrypted ? bundled.event_id : undefined;
          const allowed = () =>
            editId && !removed.has(editId) && !isKnownRedactedEventId(room, editId);
          const replaces = (edit: MatrixEvent) =>
            edit.getRoomId() === roomId &&
            !edit.isRedacted() &&
            edit.isRelation(RelationType.Replace) &&
            edit.getRelation()?.event_id === id;
          if (readableLive && !allowed()) {
            decryptions.forget(id);
            events.set(id, readableLive);
            return;
          }
          if (!wire || (committed && wire.type !== EventType.RoomMessage)) return;
          const copy = new MatrixEvent({
            ...(wire === live?.event ? cloneRawEvent(wire) : wire),
            room_id: wire.room_id ?? roomId,
          });
          const liveEdit = live?.replacingEvent();
          if (liveEdit && !liveEdit.status && replaces(liveEdit)) bundledEdits.set(id, liveEdit);
          const bundle = allowed() ? getSerializedReplacementEvent(copy) : undefined;
          if (bundle && replaces(bundle)) {
            // Consider the detached edit separately, even after the SDK has unlocked the parent.
            const [parent, edit] = await decryptions.read(id, copy, bundle);
            if (edit && allowed() && replaces(edit)) bundledEdits.set(id, edit);
            events.set(id, liveParent(id) ?? parent);
          } else if (copy.isEncrypted() && !readableLive) {
            const [parent] = await decryptions.read(id, copy);
            events.set(id, parent);
          } else {
            decryptions.forget(id);
            events.set(id, readableLive ?? copy);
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
