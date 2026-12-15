import { EventType, RelationType, type MatrixClient, type MatrixEvent } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { isEventId } from '../../lib/matrixIds';
import { matchesEnum } from '../../lib/matchesEnum';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { MINDROOM_THREAD_LINK } from '../../matrix/protocol/threadLinks';
import {
  getSerializedReplacementEventId,
  getShallowSerializedReplacementEvent,
  isEventOrderedAfter,
} from '../../matrix/editEvent';
import { resolveKnownRoomId } from '../../navigation/useResolvedRoomIdOrAlias';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import type { ThreadLinkPointers } from '../cache/eventRepository';
import { getThreadRootCandidate } from '../threads/threadUtils';
import {
  endpointKey,
  messageThread,
  projectThreadLinks,
  readLinkEvidence,
  type EvidenceRecord,
  type ThreadConnection,
  type ThreadEndpoint,
} from './threadLinkEvidence';

const EMPTY: readonly ThreadConnection[] = [];
const MAX_DETACHED_EVENTS = 1024;
// Replay rejects cache edits as soon as a check starts, regardless of what stays visible.
type DetachedEvent = { copy?: MatrixEvent; replay?: 'preserve' | 'withhold' | 'checked' };
const allowsBundledEdits = (entry?: DetachedEvent) => !entry?.replay || entry.replay === 'preserve';
const keyOf = (roomId: string, eventId: string) => endpointKey({ roomId, threadId: eventId });

const bundledEdits = (original: MatrixEvent) => [
  original.replacingEvent(),
  getShallowSerializedReplacementEvent(original),
];

const latestReplacement = (
  original: MatrixEvent,
  candidates: readonly (MatrixEvent | null | undefined)[],
  redacted?: ReadonlySet<string>
) => {
  let newest: MatrixEvent | undefined;
  for (const edit of candidates) {
    const id = edit?.getId();
    if (
      edit &&
      isEventId(id) &&
      !redacted?.has(id) &&
      !edit.isRedacted() &&
      edit.getSender() === original.getSender() &&
      matchesEnum(edit.getType(), EventType.RoomMessage) &&
      edit.getRelation()?.rel_type === RelationType.Replace &&
      edit.getRelation()?.event_id === original.getId() &&
      isRecord(edit.getOriginalContent()['m.new_content']) &&
      (!newest || isEventOrderedAfter(edit, newest))
    )
      newest = edit;
  }
  return newest;
};

/** One projection of observed Matrix events, not another source of room history. Reading a row
 * is a keyed lookup. Ordinary events do not rebuild the sparse evidence graph unless a link was
 * waiting for that event. Changes in a sync or cache batch share one projection. */
function createThreadLinkIndex(mx: MatrixClient) {
  type RoomEvents = {
    observed: WeakMap<MatrixEvent, boolean>;
    roots: Set<string>;
    redacted: Set<string>;
    edits: Map<string, Set<string>>;
    editedTargets: Map<string, string>;
  };
  const rooms = new Map<string, RoomEvents>();
  const detached = new Map<string, DetachedEvent>();
  const evidence = new Map<string, Map<string, EvidenceRecord>>();
  const subscribers = new Set<() => void>();
  const pointerListeners = new Set<(pointers: Map<string, ThreadLinkPointers>) => void>();
  let dependencies = new Set<string>();
  let snapshots = new Map<string, ThreadConnection[]>();
  const catalogue = new Set<() => void>();
  let catalogueQueued = false;
  const publishCatalogue = () => {
    if (!catalogueQueued) return;
    catalogueQueued = false;
    catalogue.forEach((listener) => listener());
  };
  const queueCatalogue = () => {
    if (catalogueQueued || !catalogue.size) return;
    catalogueQueued = true;
    queueMicrotask(publishCatalogue);
  };
  let queued = false;

  const roomEvents = (roomId: string) => {
    const held = rooms.get(roomId) ?? {
      observed: new WeakMap(),
      roots: new Set(),
      redacted: new Set(),
      edits: new Map(),
      editedTargets: new Map(),
    };
    rooms.set(roomId, held);
    return held;
  };
  const joined = (roomId: string) => isJoinedRoom(mx.getRoom(roomId));
  const event = (roomId: string, eventId: string): MatrixEvent | undefined => {
    const room = mx.getRoom(roomId);
    const held = rooms.get(roomId);
    if (!room || !isJoinedRoom(room) || !held || held.redacted.has(eventId)) return undefined;
    const owned = getThreadRootCandidate(room, eventId);
    if (owned?.isRedacted()) return undefined;
    const copy = detached.get(keyOf(roomId, eventId))?.copy;
    // A thread summary refresh can replace its root model before emitting Thread.Update.
    // The room already holds a readable copy of this observed root; don't drop its links
    // just because the SDK replaced the object for the same confirmed event.
    return owned && (held.observed.has(owned) || held.roots.has(eventId)) && !isUnreadableYet(owned)
      ? owned
      : copy;
  };
  const visibleEvent = (roomId: string, eventId: string) => {
    const found = event(roomId, eventId);
    const sender = found?.getSender();
    return sender && mx.isUserIgnored(sender) ? undefined : found;
  };
  const root = ({ roomId, threadId }: ThreadEndpoint) => {
    const found = visibleEvent(roomId, threadId);
    return found && messageThread(found, mx.getRoom(roomId) ?? undefined) === threadId
      ? found
      : undefined;
  };
  const locate = (room: string, eventId: string, expected?: string) => {
    const roomId = resolveKnownRoomId(mx, room);
    if (!roomId) return undefined;
    dependencies.add(keyOf(roomId, eventId));
    const found = visibleEvent(roomId, eventId);
    const threadId = found && messageThread(found, mx.getRoom(roomId) ?? undefined);
    if (!threadId || (expected && threadId !== expected)) return undefined;
    dependencies.add(keyOf(roomId, threadId));
    return root({ roomId, threadId }) ? { roomId, threadId, eventId } : undefined;
  };
  const flush = () => {
    if (!queued) return;
    queued = false;
    dependencies = new Set();
    const pointers = new Map<string, ThreadLinkPointers>();
    snapshots = projectThreadLinks(
      [...evidence.values()].flatMap((records) => [...records.values()]),
      {
        locate,
        isIgnored: (sender) => mx.isUserIgnored(sender),
        onLocalLink: pointerListeners.size
          ? (here, there, kind) => {
              const held = pointers.get(here.roomId) ?? { events: [], manualRoots: [] };
              held.events.push(here.threadId, there.threadId, here.eventId, there.eventId);
              if (kind === 'manual') held.manualRoots.push(here.threadId, there.threadId);
              pointers.set(here.roomId, held);
            }
          : undefined,
      }
    );
    pointerListeners.forEach((listener) => listener(pointers));
    subscribers.forEach((listener) => listener());
  };
  const refresh = () => {
    queueCatalogue();
    if (queued) return;
    queued = true;
    queueMicrotask(flush);
  };
  const currentReplacement = (roomId: string, original: MatrixEvent) => {
    const held = rooms.get(roomId);
    const originalId = original.getId() ?? '';
    const entry = detached.get(keyOf(roomId, originalId));
    return latestReplacement(
      original,
      [
        ...(allowsBundledEdits(entry) ? bundledEdits(original) : []),
        ...[...(held?.edits.get(originalId) ?? [])].map((id) => event(roomId, id)),
      ],
      held?.redacted
    );
  };
  const currentContent = (roomId: string, original: MatrixEvent) => {
    const newest = currentReplacement(roomId, original);
    if (newest) return newest.getOriginalContent()['m.new_content'] as Record<string, unknown>;
    // An unchecked original may be stale even when there is no replacement on hand.
    return detached.get(keyOf(roomId, original.getId() ?? ''))?.replay === 'withhold'
      ? {}
      : original.getOriginalContent();
  };
  const update = (roomId: string, id: string, original = event(roomId, id)) => {
    const room = mx.getRoom(roomId) ?? undefined;
    if (original && messageThread(original, room) === id) queueCatalogue();
    const next = original && readLinkEvidence(original, currentContent(roomId, original), room);
    const records = evidence.get(roomId);
    if (next) {
      const target = records ?? new Map<string, EvidenceRecord>();
      target.set(id, { ...next, roomId, eventId: id });
      evidence.set(roomId, target);
    } else if (records?.delete(id)) {
      if (!records.size) evidence.delete(roomId);
      refresh();
    }
    if (next || dependencies.has(keyOf(roomId, id))) refresh();
  };
  const keepDetached = (key: string, entry: DetachedEvent) => {
    detached.delete(key);
    detached.set(key, entry);
    if (detached.size <= MAX_DETACHED_EVENTS) return;
    const [oldKey, { copy }] = detached.entries().next().value!;
    detached.delete(oldKey);
    const oldRoom = copy?.getRoomId();
    const oldId = copy?.getId();
    if (oldRoom && oldId && !event(oldRoom, oldId)) rooms.get(oldRoom)?.roots.delete(oldId);
    if (dependencies.has(oldKey)) refresh();
  };
  const forgetEdit = (held: RoomEvents, target: string, id: string) => {
    held.editedTargets.delete(id);
    const revisions = held.edits.get(target);
    revisions?.delete(id);
    if (!revisions?.size) held.edits.delete(target);
  };
  const redact = (roomId: string, id: string) => {
    const held = roomEvents(roomId);
    if (held.redacted.has(id)) return;
    held.redacted.add(id);
    detached.delete(keyOf(roomId, id));
    if (held.roots.delete(id)) queueCatalogue();
    update(roomId, id);
    const target = held.editedTargets.get(id);
    if (target) {
      forgetEdit(held, target, id);
      update(roomId, target);
    }
  };
  const record = (incoming: MatrixEvent, authoritative = true) => {
    const roomId = incoming.getRoomId();
    const id = incoming.getId();
    const room = roomId && mx.getRoom(roomId);
    if (
      !roomId ||
      !room ||
      !isJoinedRoom(room) ||
      !isEventId(id) ||
      incoming.status ||
      incoming.isState()
    )
      return;
    if (incoming.isRedaction()) {
      const target = incoming.getAssociatedId();
      if (isEventId(target)) redact(roomId, target);
      return;
    }
    if (incoming.isRedacted()) {
      redact(roomId, id);
      return;
    }
    if (isUnreadableYet(incoming)) {
      if (authoritative) roomEvents(roomId).observed.set(incoming, true);
      return;
    }
    const type = incoming.getType();
    const anchorThread = messageThread(incoming, room);
    const incomingRelation = incoming.getRelation();
    if (
      !anchorThread &&
      type !== MINDROOM_THREAD_LINK &&
      !(
        matchesEnum(type, EventType.RoomMessage) &&
        incomingRelation?.rel_type === RelationType.Replace
      )
    )
      return;
    // A cached edit may have been removed on the server, even when validation fails offline.
    if (
      !authoritative &&
      incomingRelation?.rel_type === RelationType.Replace &&
      isEventId(incomingRelation.event_id) &&
      detached.get(keyOf(roomId, incomingRelation.event_id))?.replay
    )
      return;
    const held = roomEvents(roomId);
    const owned = getThreadRootCandidate(room, id);
    if (held.redacted.has(id) || owned?.isRedacted()) return;
    const key = keyOf(roomId, id);
    const entry = detached.get(key);
    held.observed.set(incoming, authoritative || held.observed.get(incoming) === true);
    const bundled = authoritative && incoming.replacingEvent();
    if (
      bundled &&
      isUnreadableYet(bundled) &&
      bundled.getId() === getSerializedReplacementEventId(incoming)
    )
      held.observed.set(bundled, true);
    if (owned === incoming || (owned && !isUnreadableYet(owned) && !authoritative)) {
      if (!held.observed.has(owned)) held.observed.set(owned, false);
      if (!entry?.replay) detached.delete(key);
      else delete entry.copy;
    } else if (type !== MINDROOM_THREAD_LINK) {
      // Only non-SDK copies need a strong reference. Bound it across the entire session.
      let preferIncoming = authoritative;
      if (entry?.copy && allowsBundledEdits(entry)) {
        // Partial observations of the same original use the same replacement ordering as
        // projection. Which read supplied the copy only breaks ties, not revision order.
        const previous = latestReplacement(entry.copy, bundledEdits(entry.copy), held.redacted);
        const next = latestReplacement(incoming, bundledEdits(incoming), held.redacted);
        if (next && (!previous || isEventOrderedAfter(next, previous))) preferIncoming = true;
        else if (previous && (!next || isEventOrderedAfter(previous, next))) preferIncoming = false;
      }
      if (preferIncoming || !entry?.copy) {
        const next = entry ?? {};
        next.copy = incoming;
        keepDetached(key, next);
      }
    }
    const original = event(roomId, id) ?? incoming;
    if ((original === incoming ? anchorThread : messageThread(original, room)) === id)
      held.roots.add(id);
    // Track bundled edit IDs too: the redaction may come in separately from the root.
    const relation = original.getRelation();
    const editTarget =
      relation?.rel_type === RelationType.Replace && isEventId(relation.event_id)
        ? relation.event_id
        : undefined;
    const editId = editTarget
      ? id
      : !allowsBundledEdits(entry)
        ? undefined
        : (original.replacingEvent() ?? getShallowSerializedReplacementEvent(original))?.getId();
    if (isEventId(editId) && !held.redacted.has(editId)) {
      const target = editTarget ?? id;
      const revisions = held.edits.get(target) ?? new Set<string>();
      revisions.add(editId);
      held.edits.set(target, revisions);
      held.editedTargets.set(editId, target);
    }
    if (editTarget) update(roomId, editTarget);
    else update(roomId, id, original);
  };
  return {
    record,
    recordUpdate(event: MatrixEvent) {
      // The SDK mapper re-emits notifications from disk copies too; updates can't grant authority.
      const observed = rooms.get(event.getRoomId() ?? '')?.observed.get(event);
      if (observed !== undefined) record(event, observed);
    },
    checkReplay(roomId: string, id: string) {
      const held = roomEvents(roomId);
      if (held.redacted.has(id)) return undefined;
      const key = keyOf(roomId, id);
      const previous = detached.get(key);
      const original = event(roomId, id);
      const source = evidence.get(roomId)?.get(id);
      // Reuse already-held anchors that aren't offering citation evidence. The flat hints
      // can't tell us which of the missing points were sources, so still check those.
      if (original && previous?.replay !== 'withhold' && !source?.refs?.length) return undefined;

      // A hint can fill gaps, not withdraw a published server observation. Cache-only revisions
      // and unpublished sources must still wait for validation before replay supplies new anchors.
      const published =
        source?.threadId &&
        snapshots
          .get(keyOf(roomId, source.threadId))
          ?.some(({ evidence: links }) =>
            links.some(
              ({ kind, here, outgoing }) => kind === 'reference' && outgoing && here === id
            )
          );
      const revision = original && published ? currentReplacement(roomId, original) : undefined;
      // An edit found only inside a bundle inherits the observation of its original.
      const observed =
        original && (held.observed.get(revision ?? original) ?? held.observed.get(original));
      const warm = published && (observed || previous?.replay === 'checked');
      const oldEdits = [...(held.edits.get(id) ?? [])];
      const pending: DetachedEvent = {
        ...previous,
        replay: warm ? (previous?.replay ?? 'preserve') : 'withhold',
      };
      if (!warm) for (const old of oldEdits) forgetEdit(held, id, old);
      keepDetached(key, pending);
      if (!warm) update(roomId, id);
      return (copies: readonly MatrixEvent[]) => {
        if (detached.get(key) !== pending) return;
        // A complete page replaces the old revision, but not edits observed during the check.
        if (warm) for (const old of oldEdits) forgetEdit(held, id, old);
        pending.replay = 'checked';
        for (const copy of copies) {
          const rel = copy.getRelation();
          if (copy.getId() === id) record(copy, false);
          // The checked page supplies authoritative edits; the SDK still owns the original.
          else if (rel?.rel_type === RelationType.Replace && rel.event_id === id) record(copy);
        }
      };
    },
    flush,
    refresh,
    locate,
    hasManualHalf(roomId: string, threadId: string) {
      for (const { record: marker } of evidence.get(roomId)?.values() ?? []) {
        if (marker?.op === 'link' && marker.threadId === threadId) return true;
      }
      return false;
    },
    *localOriginIds({ roomId, threadId }: ThreadEndpoint) {
      for (const item of evidence.get(roomId)?.values() ?? []) {
        const { origin } = item;
        if (
          item.threadId === threadId &&
          origin &&
          'threadId' in origin &&
          origin.threadId !== threadId &&
          visibleEvent(roomId, item.eventId)
        ) {
          yield origin.threadId;
          yield origin.eventId;
        }
      }
    },
    event: visibleEvent,
    root,
    *roots(roomId: string) {
      for (const id of rooms.get(roomId)?.roots ?? []) {
        const found = root({ roomId, threadId: id });
        if (found) yield found;
      }
    },
    currentContent,
    subscribeCatalogue(listener: () => void) {
      catalogue.add(listener);
      return () => catalogue.delete(listener);
    },
    subscribePointers(listener: (pointers: Map<string, ThreadLinkPointers>) => void) {
      pointerListeners.add(listener);
      refresh();
      return () => pointerListeners.delete(listener);
    },
    subscribe(listener: () => void) {
      subscribers.add(listener);
      return () => subscribers.delete(listener);
    },
    connections(endpoint: ThreadEndpoint): readonly ThreadConnection[] {
      const found = snapshots.get(endpointKey(endpoint));
      return found && joined(endpoint.roomId) ? found : EMPTY;
    },
    forgetRoom(roomId: string) {
      rooms.delete(roomId);
      const prefix = `[${JSON.stringify(roomId)},`;
      for (const key of detached.keys()) if (key.startsWith(prefix)) detached.delete(key);
      evidence.delete(roomId);
      refresh();
      flush();
    },
    roomLease(roomId: string) {
      const lease = roomEvents(roomId);
      return () => joined(roomId) && rooms.get(roomId) === lease;
    },
    reset() {
      queued = false;
      rooms.clear();
      detached.clear();
      evidence.clear();
      dependencies.clear();
      snapshots.clear();
      subscribers.forEach((listener) => listener());
    },
  };
}

const indexes = new WeakMap<MatrixClient, ReturnType<typeof createThreadLinkIndex>>();
export const threadLinkIndex = (mx: MatrixClient) => {
  const index = indexes.get(mx) ?? createThreadLinkIndex(mx);
  indexes.set(mx, index);
  return index;
};
