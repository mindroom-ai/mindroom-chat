import { RelationType, type IEvent, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { abortableDelay } from '../../lib/waitForScheduledWork';
import {
  getSerializedReplacementEvent,
  getSerializedReplacementEventId,
} from '../../matrix/editEvent';
import { isKnownRedactedEventId, mergeSameIdEventRevision } from '../../matrix/eventRevision';
import { getAppliedEdit } from '../../matrix/protocol/untrustedContent';
import { hydrateCachedEvents } from '../cache/eventCacheEditUtils';
import { decryptWithoutCacheWriteThrough, hasBundledThreadReplies } from '../cache/eventRepository';
import { isZeroReplyStandaloneThreadRootEvent } from './compactThreadRootData';
import { isVisibleThreadTextMessageEventType } from './threadUtils';

export const isStandaloneRoot = (room: Room, event: MatrixEvent, id: string) => {
  const thread = room.getThread(id);
  return (
    !thread?.length &&
    !thread?.replyToEvent &&
    !isKnownRedactedEventId(room, id) &&
    !hasBundledThreadReplies(event.getUnsigned()) &&
    isZeroReplyStandaloneThreadRootEvent(event)
  );
};

export const stripStaleThreadBundle = (event: MatrixEvent) => {
  const unsigned = event.event.unsigned;
  const relations = unsigned?.['m.relations'];
  if (!relations || !(RelationType.Thread in relations)) return;
  const remaining = { ...relations };
  delete remaining[RelationType.Thread];
  event.setUnsigned({ ...unsigned, 'm.relations': remaining });
};
const server = (sender: string) => sender.slice(sender.indexOf(':') + 1);
const mayRedact = (room: Room, redaction: MatrixEvent, target: MatrixEvent) => {
  const sender = redaction.getSender();
  const author = target.getSender();
  return (
    !!sender &&
    (room.findEventById(redaction.getId() ?? '') ?? redaction).getAssociatedId() ===
      target.getId() &&
    ((!!author && server(sender) === server(author)) ||
      room.currentState.maySendRedactionForEvent(target, sender))
  );
};

/** Apply a live or committed revision without changing scan state. */
export const reconcileStandaloneRoot = (
  room: Room,
  roots: Map<string, MatrixEvent>,
  event: MatrixEvent | string,
  live: boolean
) => {
  if (typeof event === 'string') return roots.has(event);
  if (event.getRoomId() && event.getRoomId() !== room.roomId) return;
  const id = event.getId();
  const relation = event.getRelation();
  const targetId = event.isRedaction() ? event.getAssociatedId() : relation?.event_id;
  const redactedId = event.isRedaction() ? targetId : event.isRedacted() ? id : undefined;
  const root =
    roots.get(id ?? '') ??
    roots.get(targetId ?? '') ??
    (redactedId &&
      [...roots.values()].find(
        (candidate) =>
          getAppliedEdit(candidate)?.getId() === redactedId ||
          getSerializedReplacementEventId(candidate) === redactedId
      )) ??
    (id &&
    event.isRedacted() &&
    event.getStateKey() === undefined &&
    isVisibleThreadTextMessageEventType(event.getType())
      ? event
      : undefined);
  if (!root) return;
  const edit = [getAppliedEdit(root), getSerializedReplacementEvent(root)].find(
    (candidate) => candidate && (!redactedId || candidate.getId() === redactedId)
  );
  if (event.isRedaction()) {
    const target = root.getId() === targetId ? root : edit;
    if (!targetId || !target) return;
    if (!mayRedact(room, event, target)) {
      // Only judge detached targets the SDK has not already handled.
      if (live && !room.findEventById(targetId) && !room.redactedBundledEdits?.has(targetId)) {
        delete event.event.redacts;
        delete event.event.content?.redacts;
      }
      return;
    }
  }
  if (id && root.getId() === id) {
    if (event.isRedacted()) roots.set(id, event);
    else if (event !== root && !root.isRedacted())
      mergeSameIdEventRevision({
        room,
        liveEvent: root,
        rawEvent: event.event,
        mapEvent: room.client.getEventMapper({ decrypt: true }),
      });
  } else if (redactedId || relation?.rel_type === RelationType.Replace)
    hydrateCachedEvents({ room, events: [root, ...(edit ? [edit] : []), event] });
  return true;
};

export type RawRoot = Partial<IEvent> & Pick<IEvent, 'event_id'>;
type RootHydrationState = {
  roots: Map<string, MatrixEvent>;
  cachedIds: Set<string>;
  isCurrent: () => boolean;
};
const HYDRATION_BATCH_SIZE = 200;
/* eslint-disable no-await-in-loop -- Bound synchronous hydration and yield between batches. */
export const hydrateStandaloneRoots = async (
  room: Room,
  events: RawRoot[],
  { roots, cachedIds, isCurrent }: RootHydrationState,
  signal: AbortSignal,
  cached: boolean
) => {
  const current = () => !signal.aborted && isCurrent();
  const mx = room.client;
  const mapEvent = mx.getEventMapper({ decrypt: false });
  const relations = room.getUnfilteredTimelineSet().relations;
  for (let offset = 0; offset < events.length && current(); offset += HYDRATION_BATCH_SIZE) {
    const batch = events.slice(offset, offset + HYDRATION_BATCH_SIZE).flatMap((raw) => {
      const id = raw.event_id;
      const held = roots.get(id);
      if (held?.isRedacted()) return [];
      if (isKnownRedactedEventId(room, id)) {
        roots.delete(id);
        return [];
      }
      const rawEvent = raw.room_id ? raw : { ...raw, room_id: room.roomId };
      const liveEvent = room.findEventById(id) ?? held;
      return [
        liveEvent
          ? mergeSameIdEventRevision({ room, mapEvent, liveEvent, rawEvent })
          : mapEvent(rawEvent),
      ];
    });
    await Promise.all(
      batch.map(async (event) => {
        await decryptWithoutCacheWriteThrough(mx, event);
        const edit = getAppliedEdit(event);
        if (edit) {
          edit.event.room_id ??= room.roomId;
          await decryptWithoutCacheWriteThrough(mx, edit);
        }
      })
    );
    if (!current()) return;
    if (batch.length) {
      const edits = batch.flatMap((root) => [
        ...(relations
          ?.getChildEventsForEvent(root.getId()!, RelationType.Replace, root.getType())
          ?.getRelations() ?? []),
      ]);
      hydrateCachedEvents({ room, events: [...batch, ...edits] });
      batch.forEach((event) => {
        const id = event.getId();
        if (!id) return;
        if (isStandaloneRoot(room, event, id)) {
          stripStaleThreadBundle(event);
          roots.set(id, event);
          if (cached) cachedIds.add(id);
        } else if (event.isRedacted()) roots.set(id, event);
        else roots.delete(id);
      });
    }
    if (offset + HYDRATION_BATCH_SIZE < events.length) await abortableDelay(0, signal);
  }
};
/* eslint-enable no-await-in-loop */
