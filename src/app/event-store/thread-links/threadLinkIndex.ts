import {
  EventType,
  matchesRoomEventBody,
  RelationType,
  type IEvent,
  type MatrixClient,
  type MatrixEvent,
} from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { isEventId } from '../../lib/matrixIds';
import { matchesEnum } from '../../lib/matchesEnum';
import { isClientClosed } from '../../matrix/client/closeClient';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { MINDROOM_THREAD_LINK } from '../../matrix/protocol/threadLinks';
import { getEventTrustRoomId } from '../../matrix/protocol/untrustedContent';
import { getLatestEdit } from '../../matrix/room';
import {
  confirmLinkHistoryBody,
  getRawSerializedReplacementEvent,
  getShallowSerializedReplacementEvent,
  isUncheckedLinkBody,
  isEventOrderedAfter,
  isEventOrderedAfterKey,
  wireBody,
} from '../../matrix/editEvent';
import { resolveKnownRoomId } from '../../navigation/useResolvedRoomIdOrAlias';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import type { ThreadLinkPointers } from '../cache/eventRepository';
import { getThreadRootCandidate } from '../threads/threadUtils';
import {
  endpointKey,
  messageThread,
  projectThreadLinks,
  readCitationReferences,
  readLinkEvidence,
  type EvidenceRecord,
  type ThreadConnection,
  type ThreadEndpoint,
} from './threadLinkEvidence';

const EMPTY: readonly ThreadConnection[] = [];
const MAX_DETACHED_EVENTS = 1024;
type CheckedEdit = { id: string; ts: number; refs: ReturnType<typeof readCitationReferences> };
type CitationCheck = 'withheld' | { edit?: CheckedEdit };
const editContent = (edit: MatrixEvent) =>
  edit.getOriginalContent()['m.new_content'] as Record<string, unknown>;
const checkedEdit = (edit: MatrixEvent): CheckedEdit => ({
  id: edit.getId()!,
  ts: edit.getTs(),
  refs: readCitationReferences(editContent(edit)),
});

// Copy placement and display ownership do not confer citation authority.
const preferCopy = (preferred: MatrixEvent | undefined, other: MatrixEvent | undefined) =>
  preferred && !isUnreadableYet(preferred) && !(other && isUncheckedLinkBody(preferred))
    ? preferred
    : other;
const keyOf = (roomId: string, eventId: string) => endpointKey({ roomId, threadId: eventId });

const isReplacement = (
  original: MatrixEvent,
  edit: MatrixEvent,
  redacted?: ReadonlySet<string>
) => {
  const id = edit.getId();
  const relation = edit.getRelation();
  return (
    isEventId(id) &&
    id !== original.getId() &&
    getEventTrustRoomId(edit) === original.getRoomId() &&
    !redacted?.has(id) &&
    !edit.isRedacted() &&
    edit.getSender() === original.getSender() &&
    matchesEnum(edit.getType(), EventType.RoomMessage) &&
    relation?.rel_type === RelationType.Replace &&
    relation.event_id === original.getId() &&
    isRecord(edit.getOriginalContent()['m.new_content'])
  );
};

const latestReplacement = (
  original: MatrixEvent,
  candidates: readonly (MatrixEvent | null | undefined)[],
  redacted?: ReadonlySet<string>
) =>
  getLatestEdit(
    original,
    candidates.filter(
      (edit): edit is MatrixEvent =>
        !!edit && !isUncheckedLinkBody(edit) && isReplacement(original, edit, redacted)
    )
  );

/** One projection of observed Matrix events, not another source of room history. Reading a row
 * is a keyed lookup. Ordinary events do not rebuild the sparse evidence graph unless a link was
 * waiting for that event. Changes in a sync or cache batch share one projection. */
function createThreadLinkIndex(mx: MatrixClient) {
  type RoomEvents = {
    observed: WeakSet<MatrixEvent | Partial<IEvent>>;
    checked: WeakMap<object, CitationCheck>;
    replaying: Map<string, AbortSignal>;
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
      checked: new WeakMap(),
      replaying: new Map(),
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
    // A listed root can replace the observed model before emitting Thread.Update.
    const visible = owned && (held.observed.has(owned) || held.roots.has(eventId));
    return preferCopy(visible ? owned : undefined, detached.get(keyOf(roomId, eventId)));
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
    return latestReplacement(
      original,
      [...(held?.edits.get(original.getId() ?? '') ?? [])].map((id) => event(roomId, id)),
      held?.redacted
    );
  };
  // The winning edit may have lost its detached display copy. A complete check keeps only
  // the URL targets and ordering key, tied weakly to the original body, not the copy cache.
  const citationContent = (roomId: string, original: MatrixEvent, freshId?: string) => {
    const held = rooms.get(roomId);
    const key = wireBody(original.event);
    const check = held?.checked.get(key);
    if (check === 'withheld' && !freshId) return undefined;
    const revision = currentReplacement(roomId, original);
    if (check === 'withheld') {
      if (freshId !== original.getId() && freshId !== revision?.getId()) return undefined;
      held?.checked.delete(key);
    }
    if (check && check !== 'withheld') {
      const saved = check.edit;
      if (saved && !held?.redacted.has(saved.id)) {
        if (revision?.getId() === saved.id) return editContent(revision);
        if (!revision || !isEventOrderedAfterKey(revision, saved.ts, saved.id)) return saved.refs;
      }
      if (revision) check.edit = checkedEdit(revision);
    } else {
      if (!revision && (!held?.observed.has(original) || isUncheckedLinkBody(original)))
        return undefined;
      // A display-only edit can call an unchecked revision into question, not replace it.
      const applied = original.replacingEvent();
      if (
        applied &&
        isUncheckedLinkBody(applied) &&
        (!revision || isEventOrderedAfter(applied, revision)) &&
        isReplacement(original, applied, held?.redacted)
      )
        return undefined;
    }
    if (revision) return editContent(revision);
    const content = original.getOriginalContent();
    // Only the checked-revision path can supply parsed references.
    return isRecord(content) ? content : {};
  };
  const update = (roomId: string, id: string, original = event(roomId, id), freshId?: string) => {
    const room = mx.getRoom(roomId) ?? undefined;
    if (original && messageThread(original, room) === id) queueCatalogue();
    const next =
      original &&
      readLinkEvidence(original, citationContent(roomId, original, freshId) ?? {}, room);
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
  const keepDetached = (key: string, copy: MatrixEvent) => {
    detached.delete(key);
    detached.set(key, copy);
    if (detached.size <= MAX_DETACHED_EVENTS) return;
    const [oldKey, oldCopy] = detached.entries().next().value!;
    detached.delete(oldKey);
    const oldRoom = oldCopy.getRoomId();
    const oldId = oldCopy.getId();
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
    held.replaying.delete(id);
    detached.delete(keyOf(roomId, id));
    if (held.roots.delete(id)) queueCatalogue();
    update(roomId, id);
    const target = held.editedTargets.get(id);
    if (target) {
      forgetEdit(held, target, id);
      update(roomId, target);
    }
  };
  const record = (incoming: MatrixEvent, witness?: Partial<IEvent>) => {
    if (isClientClosed(mx)) return;
    const roomId = getEventTrustRoomId(incoming);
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
    if (witness && !confirmLinkHistoryBody(witness, incoming)) return;
    if (incoming.isRedaction()) {
      const target = incoming.getAssociatedId();
      if (isEventId(target)) redact(roomId, target);
      return;
    }
    if (incoming.isRedacted()) {
      redact(roomId, id);
      return;
    }
    const unreadable = isUnreadableYet(incoming);
    const type = incoming.getType();
    const anchorThread = messageThread(incoming, room);
    const relation = incoming.getRelation();
    const editTarget =
      matchesEnum(type, EventType.RoomMessage) &&
      relation?.rel_type === RelationType.Replace &&
      isEventId(relation.event_id)
        ? relation.event_id
        : undefined;
    if (!unreadable && !anchorThread && !editTarget && type !== MINDROOM_THREAD_LINK) return;
    const held = roomEvents(roomId);
    const observed = held.observed.has(incoming);
    const unchecked = isUncheckedLinkBody(incoming);
    held.observed.add(incoming);
    const owned = getThreadRootCandidate(room, id);
    if (held.redacted.has(id) || owned?.isRedacted()) return;
    if (unreadable || (unchecked && !anchorThread)) return;
    if (
      owned &&
      !unchecked &&
      !held.observed.has(owned) &&
      matchesRoomEventBody(incoming.event, owned.event)
    )
      held.observed.add(owned);
    const key = keyOf(roomId, id);
    const copy = preferCopy(incoming, detached.get(key));
    const original =
      preferCopy(owned && held.observed.has(owned) ? owned : undefined, copy) ?? incoming;
    if (original === owned) detached.delete(key);
    else if (copy === incoming && type !== MINDROOM_THREAD_LINK) keepDetached(key, incoming);
    if ((original === incoming ? anchorThread : messageThread(original, room)) === id)
      held.roots.add(id);
    if (editTarget) {
      const revisions = held.edits.get(editTarget) ?? new Set<string>();
      const freshId = revisions.has(id) ? undefined : id;
      revisions.add(id);
      held.edits.set(editTarget, revisions);
      held.editedTargets.set(id, editTarget);
      update(roomId, editTarget, undefined, freshId);
    } else {
      // Unchanged SDK unsigned data isn't a new observation after a completed check.
      const applied = incoming.replacingEvent();
      const bundle = getRawSerializedReplacementEvent(incoming);
      const serialized =
        bundle && !held.observed.has(bundle)
          ? getShallowSerializedReplacementEvent(incoming)
          : undefined;
      const edit = latestReplacement(incoming, [applied, serialized], held.redacted);
      if (edit && !held.observed.has(edit)) {
        if (bundle && bundle.event_id === edit.getId()) held.observed.add(bundle);
        record(edit);
      }
      if (
        applied &&
        isUnreadableYet(applied) &&
        getEventTrustRoomId(applied) === roomId &&
        applied.getId() === bundle?.event_id &&
        !held.observed.has(applied)
      )
        record(applied);
      update(
        roomId,
        id,
        original,
        !unchecked &&
          (!observed || witness) &&
          (original === incoming || matchesRoomEventBody(incoming.event, original.event))
          ? id
          : undefined
      );
    }
  };
  return {
    record: (event: MatrixEvent) => record(event),
    recordConfirmedHistoryBody(roomId: string, raw: Partial<IEvent>, event: MatrixEvent) {
      if (raw.room_id === roomId && !event.isRedaction()) record(event, raw);
    },
    recordFetchedReplacement(original: MatrixEvent, fetched: readonly MatrixEvent[]) {
      const edit = latestReplacement(original, fetched);
      if (edit) record(edit);
    },
    recordDecryption(decrypted: MatrixEvent) {
      const roomId = getEventTrustRoomId(decrypted);
      if (!roomId) return;
      // A key can change the displayed replacement without changing the SDK's applied edit.
      // Refresh only its actual parent; a detached disk page still isn't citation proof.
      if (isUncheckedLinkBody(decrypted)) {
        const relation = decrypted.getRelation();
        if (
          relation?.rel_type === RelationType.Replace &&
          isEventId(relation.event_id) &&
          event(roomId, relation.event_id)?.replacingEvent() === decrypted
        )
          update(roomId, relation.event_id);
      }
      if (rooms.get(roomId)?.observed.has(decrypted)) record(decrypted);
    },
    refreshReplacement(original: MatrixEvent) {
      const roomId = getEventTrustRoomId(original);
      const id = original.getId();
      if (roomId && id && rooms.get(roomId)?.observed.has(original)) update(roomId, id);
    },
    checkReplay(roomId: string, id: string, signal: AbortSignal) {
      const held = roomEvents(roomId);
      if (held.redacted.has(id)) return undefined;
      const original = event(roomId, id);
      const source = evidence.get(roomId)?.get(id);
      const content = original && citationContent(roomId, original);
      // Reuse readable anchors without citations, but retry withheld bodies as well as gaps.
      if (content && !source?.refs?.length) return undefined;

      // A hint never withdraws published server evidence while its check is pending.
      const connections = source?.threadId && snapshots.get(keyOf(roomId, source.threadId));
      const warm =
        content &&
        connections &&
        connections.some(({ evidence: links }) =>
          links.some(({ kind, here, outgoing }) => kind === 'reference' && outgoing && here === id)
        );
      if (original && !warm && !held.checked.has(wireBody(original.event))) {
        held.checked.set(wireBody(original.event), 'withheld');
        update(roomId, id, original);
      }
      const oldEdits = [...(held.edits.get(id) ?? [])];
      held.replaying.set(id, signal);
      return (copies?: readonly MatrixEvent[]) => {
        if (held.replaying.get(id) !== signal) return;
        held.replaying.delete(id);
        if (!copies || signal.aborted || rooms.get(roomId) !== held || isClientClosed(mx)) return;
        const checked = copies.find((copy) => copy.getId() === id);
        if (checked?.getId() !== id) return;
        // Remove only revisions present at the start of this read. Keep intervening edits.
        for (const old of oldEdits) forgetEdit(held, id, old);
        const edits = copies.filter(
          (copy) => copy.isRelation(RelationType.Replace) && copy.getAssociatedId() === id
        );
        const edit = latestReplacement(checked, edits, held.redacted);
        const proof = edit ? { edit: checkedEdit(edit) } : {};
        const room = mx.getRoom(roomId);
        const owned = room && getThreadRootCandidate(room, id);
        held.checked.set(wireBody(checked.event), proof);
        if (owned && matchesRoomEventBody(owned.event, checked.event))
          held.checked.set(wireBody(owned.event), proof);
        edits.forEach((copy) => record(copy));
        record(checked);
      };
    },
    cancelReplay(roomId: string, signal: AbortSignal) {
      const checks = rooms.get(roomId)?.replaying;
      checks?.forEach((owner, id) => {
        if (owner === signal) checks.delete(id);
      });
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
    currentContent: (roomId: string, original: MatrixEvent) => {
      const content = citationContent(roomId, original);
      return !content || Array.isArray(content) ? original.getContent() : content;
    },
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
