import { EventType, RelationType, type MatrixClient, type MatrixEvent } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { isEventId } from '../../lib/matrixIds';
import { matchesEnum } from '../../lib/matchesEnum';
import { MINDROOM_THREAD_LINK } from '../../matrix/protocol/threadLinks';
import { getShallowSerializedReplacementEvent, isEventOrderedAfter } from '../../matrix/editEvent';
import { resolveKnownRoomId } from '../../navigation/useResolvedRoomIdOrAlias';
import { isJoinedRoom } from '../../navigation/routeVisibility';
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
const keyOf = (roomId: string, eventId: string) => endpointKey({ roomId, threadId: eventId });

/** One projection of observed Matrix events, not another source of room history. Reading a row
 * is a keyed lookup. Ordinary events do not rebuild the sparse evidence graph unless a link was
 * waiting for that event. Changes in a sync or cache batch share one projection. */
export function createThreadLinkIndex(mx: MatrixClient) {
  type RoomEvents = {
    events: Map<string, MatrixEvent>;
    live: Set<string>;
    roots: Map<string, MatrixEvent>;
    redacted: Set<string>;
    edits: Map<string, Map<string, MatrixEvent>>;
    editedTargets: Map<string, string>;
  };
  const rooms = new Map<string, RoomEvents>();
  const evidence = new Map<string, Map<string, EvidenceRecord>>();
  const subscribers = new Set<() => void>();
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
      events: new Map(),
      live: new Set(),
      roots: new Map(),
      redacted: new Set(),
      edits: new Map(),
      editedTargets: new Map(),
    };
    rooms.set(roomId, held);
    return held;
  };
  const joined = (roomId: string) => isJoinedRoom(mx.getRoom(roomId));
  const event = (roomId: string, eventId: string): MatrixEvent | undefined => {
    const held = rooms.get(roomId);
    if (!joined(roomId) || held?.redacted.has(eventId)) return undefined;
    const found = held?.events.get(eventId);
    return found && !found.isRedacted() ? found : undefined;
  };
  const root = ({ roomId, threadId }: ThreadEndpoint) => {
    const found = event(roomId, threadId);
    return found && messageThread(found) === threadId ? found : undefined;
  };
  const locate = (room: string, eventId: string, expected?: string) => {
    const roomId = resolveKnownRoomId(mx, room);
    if (!roomId) return undefined;
    dependencies.add(keyOf(roomId, eventId));
    const found = event(roomId, eventId);
    const threadId = found && messageThread(found);
    if (!threadId || (expected && threadId !== expected)) return undefined;
    dependencies.add(keyOf(roomId, threadId));
    return root({ roomId, threadId }) ? { roomId, threadId, eventId } : undefined;
  };
  const flush = () => {
    if (!queued) return;
    queued = false;
    dependencies = new Set();
    snapshots = projectThreadLinks(
      [...evidence.values()].flatMap((records) => [...records.values()]),
      { locate }
    );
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
      ...(held?.edits.get(originalId)?.values() ?? []),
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
  const update = (roomId: string, id: string) => {
    const original = event(roomId, id);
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
    held.events.delete(id);
    held.live.delete(id);
    if (held.roots.delete(id)) queueCatalogue();
    update(roomId, id);
    const target = held.editedTargets.get(id);
    if (target) {
      held.editedTargets.delete(id);
      held.edits.get(target)?.delete(id);
      update(roomId, target);
    }
  };
  const record = (incoming: MatrixEvent, live = true) => {
    const roomId = incoming.getRoomId();
    const id = incoming.getId();
    if (!roomId || !joined(roomId) || !isEventId(id) || incoming.status || incoming.isState())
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
    const type = incoming.getType();
    const encrypted = matchesEnum(type, EventType.RoomMessageEncrypted);
    if (!matchesEnum(type, EventType.RoomMessage) && !encrypted && type !== MINDROOM_THREAD_LINK)
      return;
    const held = roomEvents(roomId);
    const previous = held.events.get(id);
    const waitingForDecryption = matchesEnum(previous?.getType(), EventType.RoomMessageEncrypted);
    if (held.redacted.has(id) || (!live && held.live.has(id) && !waitingForDecryption)) return;
    if (encrypted && previous && !waitingForDecryption) return;
    if (live) held.live.add(id);
    held.events.set(id, incoming);
    if (messageThread(incoming) === id) held.roots.set(id, incoming);
    else held.roots.delete(id);
    // Also track a bundled edit's ID: the redaction may come in separately from the root.
    const rememberEdit = (edit: MatrixEvent, target: string) => {
      const editId = edit.getId();
      if (!isEventId(editId) || held.redacted.has(editId)) return;
      const revisions = held.edits.get(target) ?? new Map<string, MatrixEvent>();
      revisions.set(editId, edit);
      held.edits.set(target, revisions);
      held.editedTargets.set(editId, target);
    };
    const relation = incoming.getRelation();
    if (relation?.rel_type === RelationType.Replace && isEventId(relation.event_id)) {
      rememberEdit(incoming, relation.event_id);
      update(roomId, relation.event_id);
    } else {
      const edit = incoming.replacingEvent() ?? getShallowSerializedReplacementEvent(incoming);
      if (edit) rememberEdit(edit, id);
      update(roomId, id);
    }
  };
  return {
    record,
    flush,
    refresh,
    locate,
    event,
    root,
    roots: (roomId: string) => (joined(roomId) ? rooms.get(roomId)?.roots.values() : undefined),
    currentContent,
    subscribeCatalogue(listener: () => void) {
      catalogue.add(listener);
      return () => catalogue.delete(listener);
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
