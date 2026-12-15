import { EventType, RelationType, type MatrixClient, type MatrixEvent } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { isEventId } from '../../lib/matrixIds';
import { matchesEnum } from '../../lib/matchesEnum';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { MINDROOM_THREAD_LINK } from '../../matrix/protocol/threadLinks';
import { getShallowSerializedReplacementEvent, isEventOrderedAfter } from '../../matrix/editEvent';
import { resolveKnownRoomId } from '../../navigation/useResolvedRoomIdOrAlias';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import type { ThreadLinkPointers } from './threadLinkPointers';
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
const keyOf = (roomId: string, eventId: string) => endpointKey({ roomId, threadId: eventId });

/** One projection of observed Matrix events, not another source of room history. Reading a row
 * is a keyed lookup. Ordinary events do not rebuild the sparse evidence graph unless a link was
 * waiting for that event. Changes in a sync or cache batch share one projection. */
export function createThreadLinkIndex(mx: MatrixClient) {
  type RoomEvents = {
    observed: WeakSet<MatrixEvent>;
    roots: Set<string>;
    redacted: Set<string>;
    edits: Map<string, Set<string>>;
    editedTargets: Map<string, string>;
  };
  const rooms = new Map<string, RoomEvents>();
  const detached = new Map<string, MatrixEvent>();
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
      observed: new WeakSet(),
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
    const copy = detached.get(keyOf(roomId, eventId));
    return owned && held.observed.has(owned) && !isUnreadableYet(owned) ? owned : copy;
  };
  const visibleEvent = (roomId: string, eventId: string) => {
    const found = event(roomId, eventId);
    const sender = found?.getSender();
    return sender && mx.isUserIgnored(sender) ? undefined : found;
  };
  const root = ({ roomId, threadId }: ThreadEndpoint) => {
    const found = visibleEvent(roomId, threadId);
    return found && messageThread(found) === threadId ? found : undefined;
  };
  const locate = (room: string, eventId: string, expected?: string) => {
    const roomId = resolveKnownRoomId(mx, room);
    if (!roomId) return undefined;
    dependencies.add(keyOf(roomId, eventId));
    const found = visibleEvent(roomId, eventId);
    const threadId = found && messageThread(found);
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
  const currentContent = (roomId: string, original: MatrixEvent) => {
    const held = rooms.get(roomId);
    const originalId = original.getId() ?? '';
    let newest: MatrixEvent | undefined;
    for (const edit of [
      original.replacingEvent(),
      getShallowSerializedReplacementEvent(original),
      ...[...(held?.edits.get(originalId) ?? [])].map((id) => event(roomId, id)),
    ]) {
      const id = edit?.getId();
      if (
        edit &&
        isEventId(id) &&
        !held?.redacted.has(id) &&
        !edit.isRedacted() &&
        edit.getSender() === original.getSender() &&
        matchesEnum(edit.getType(), EventType.RoomMessage) &&
        edit.getRelation()?.rel_type === RelationType.Replace &&
        edit.getRelation()?.event_id === originalId &&
        isRecord(edit.getOriginalContent()['m.new_content']) &&
        (!newest || isEventOrderedAfter(edit, newest))
      )
        newest = edit;
    }
    return newest
      ? (newest.getOriginalContent()['m.new_content'] as Record<string, unknown>)
      : original.getOriginalContent();
  };
  const update = (roomId: string, id: string, original = event(roomId, id)) => {
    if (original && messageThread(original) === id) queueCatalogue();
    const next = original && readLinkEvidence(original, currentContent(roomId, original));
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
  const redact = (roomId: string, id: string) => {
    const held = roomEvents(roomId);
    if (held.redacted.has(id)) return;
    held.redacted.add(id);
    detached.delete(keyOf(roomId, id));
    if (held.roots.delete(id)) queueCatalogue();
    update(roomId, id);
    const target = held.editedTargets.get(id);
    if (target) {
      held.editedTargets.delete(id);
      const revisions = held.edits.get(target);
      revisions?.delete(id);
      if (!revisions?.size) held.edits.delete(target);
      update(roomId, target);
    }
  };
  const record = (incoming: MatrixEvent, live = true) => {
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
    if (isUnreadableYet(incoming)) return;
    const type = incoming.getType();
    if (!matchesEnum(type, EventType.RoomMessage) && type !== MINDROOM_THREAD_LINK) return;
    const held = roomEvents(roomId);
    const owned = getThreadRootCandidate(room, id);
    if (held.redacted.has(id) || owned?.isRedacted()) return;
    const key = keyOf(roomId, id);
    if (owned === incoming || (owned && !isUnreadableYet(owned) && !live)) {
      held.observed.add(owned);
      detached.delete(key);
    } else if (type !== MINDROOM_THREAD_LINK) {
      // Only non-SDK copies need a strong reference. Bound it across the entire session.
      if (live || !detached.has(key)) {
        detached.delete(key);
        detached.set(key, incoming);
      }
      if (detached.size > MAX_DETACHED_EVENTS) {
        const [oldKey, old] = detached.entries().next().value!;
        detached.delete(oldKey);
        const oldRoom = old.getRoomId();
        const oldId = old.getId();
        if (oldRoom && oldId && !event(oldRoom, oldId)) rooms.get(oldRoom)?.roots.delete(oldId);
        if (dependencies.has(oldKey)) refresh();
      }
    }
    const original = event(roomId, id) ?? incoming;
    if (messageThread(original) === id) held.roots.add(id);
    // Track bundled edit IDs too: the redaction may come in separately from the root.
    const relation = original.getRelation();
    const editTarget =
      relation?.rel_type === RelationType.Replace && isEventId(relation.event_id)
        ? relation.event_id
        : undefined;
    const editId = editTarget
      ? id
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
    flush,
    refresh,
    locate,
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
      for (const [key, copy] of detached) if (copy.getRoomId() === roomId) detached.delete(key);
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
