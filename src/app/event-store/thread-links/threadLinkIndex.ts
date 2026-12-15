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
import {
  getCachedLongTextContent,
  getLongTextSource,
  getLongTextSourceIdentity,
  hasLongTextMetadata,
  subscribeLongTextHydration,
} from '../../matrix/protocol/longText';
import { MINDROOM_THREAD_LINK } from '../../matrix/protocol/threadLinks';
import { getAppliedEdit, getEventTrustRoomId } from '../../matrix/protocol/untrustedContent';
import {
  confirmLinkHistoryBody,
  getRawSerializedReplacementEvent,
  getShallowSerializedReplacementEvent,
  isUncheckedLinkBody,
  isEventOrderedAfterKey,
  wireBody,
} from '../../matrix/editEvent';
import { getReplacementRevision, type ReplacementRevision } from '../../matrix/eventRevision';
import { resolveKnownRoomId } from '../../navigation/useResolvedRoomIdOrAlias';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import type { ThreadLinkPointers } from '../cache/eventRepository';
import { isPollStartEventType } from '../polls/pollProtocol';
import { resolveThreadRevision } from '../threads/threadRevision';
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
type References = ReturnType<typeof readCitationReferences>;
type CitationContent = { refs: References; sidecar?: string };
type Revision = CitationContent & { id: string; ts: number; sender: string | undefined };
type Citation = {
  id: string;
  original?: CitationContent & { source: 'observation' | 'complete' };
  edits?: Map<string, Revision>;
};
type ObservedEdit = ReplacementRevision & { sender?: string; type: string };
type Replay = { signal: AbortSignal; refs?: References; visible?: References };
const editContent = (edit: MatrixEvent) => edit.getOriginalContent()['m.new_content'];
const citationContent = (content: unknown): CitationContent => {
  if (!isRecord(content)) return { refs: [] };
  if (!hasLongTextMetadata(content)) return { refs: readCitationReferences(content) };
  const source = getLongTextSource(content);
  return { refs: [], sidecar: source && getLongTextSourceIdentity(source) };
};
const revisionOf = (edit: MatrixEvent, id: string): Revision => ({
  id,
  ts: edit.getTs(),
  sender: edit.getSender(),
  ...citationContent(editContent(edit)),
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
    edit.getType() === original.getType() &&
    relation?.rel_type === RelationType.Replace &&
    relation.event_id === original.getId() &&
    isRecord(edit.getOriginalContent()['m.new_content'])
  );
};

/** One projection of observed Matrix events, not another source of room history. Reading a row
 * is a keyed lookup. Ordinary events do not rebuild the sparse evidence graph unless a link was
 * waiting for that event. Changes in a sync or cache batch share one projection. */
function createThreadLinkIndex(mx: MatrixClient) {
  type RoomEvents = {
    observed: WeakSet<MatrixEvent | Partial<IEvent>>;
    citations: WeakMap<object, Citation>;
    replaying: Map<string, Replay>;
    roots: Set<string>;
    redacted: Set<string>;
    edits: Map<string, Map<string, ObservedEdit>>;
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

  const roomEvents = (roomId: string): RoomEvents => {
    const held = rooms.get(roomId) ?? {
      observed: new WeakSet(),
      citations: new WeakMap(),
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
        references: ({ roomId, eventId, refs }) => {
          const replay = rooms.get(roomId)?.replaying.get(eventId);
          return replay?.refs === refs ? replay?.visible : refs;
        },
        onLocalLink: pointerListeners.size
          ? (here, there, kind) => {
              // Even bare event IDs disclose relationships when grouped by a link.
              if (mx.getRoom(here.roomId)?.hasEncryptionStateEvent() !== false) return;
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
  const saveRevision = (citation: Citation, revision: Revision) => {
    (citation.edits ??= new Map()).set(revision.id, revision);
  };
  // Parsed truth follows the exact original body. Edit models can leave the detached cache
  // without losing the fallback chain, and the chain cannot keep the original alive.
  const citationFor = (held: RoomEvents, roomId: string, original: MatrixEvent, id: string) => {
    const body = wireBody(original.event);
    const prior = held.citations.get(body);
    if (prior?.id === id) return prior;
    const citation: Citation = { id };
    held.citations.set(body, citation);
    // Edits can arrive before their message, e.g. in a backwards history page.
    if (!matchesEnum(original.getType(), EventType.RoomMessage)) return citation;
    for (const editId of held.edits.get(id)?.keys() ?? []) {
      const edit = event(roomId, editId);
      if (edit && !isUncheckedLinkBody(edit) && isReplacement(original, edit, held.redacted))
        saveRevision(citation, revisionOf(edit, editId));
    }
    return citation;
  };
  const effectiveCitation = (roomId: string, original: MatrixEvent) => {
    const held = rooms.get(roomId);
    const citation = held?.citations.get(wireBody(original.event));
    if (!citation || citation.id !== original.getId()) return undefined;
    let edit: Revision | undefined;
    for (const candidate of citation.edits?.values() ?? []) {
      if (candidate.sender !== original.getSender() || held?.redacted.has(candidate.id)) continue;
      if (!edit || candidate.ts > edit.ts || (candidate.ts === edit.ts && candidate.id > edit.id))
        edit = candidate;
    }
    // An unchecked applied edit is ambiguity, not evidence. A complete replacement read
    // resolves that ambiguity without rewriting what the SDK displays.
    const applied = original.replacingEvent();
    if (
      citation.original?.source !== 'complete' &&
      applied &&
      isUncheckedLinkBody(applied) &&
      (!edit || isEventOrderedAfterKey(applied, edit.ts, edit.id)) &&
      isReplacement(original, applied, held?.redacted)
    )
      return undefined;
    return edit ?? citation.original;
  };
  const displayRevision = (roomId: string, original: MatrixEvent, forPreview = false) => {
    const room = mx.getRoom(roomId);
    const id = original.getId();
    if (!room || !id) return undefined;
    const held = rooms.get(roomId);
    const revisions = held?.edits.get(id);
    const citation = held?.citations.get(wireBody(original.event));
    const observed = citation?.id === id ? citation.original : undefined;
    const complete = observed?.source === 'complete';
    // An exact jump can render its anchor offline; a passive preview needs confirmed text.
    const anchorOnly = forPreview && !observed && isUncheckedLinkBody(original);
    const edits = new Set<MatrixEvent>();
    const missingEdits: ReplacementRevision[] = [];
    for (const revision of revisions?.values() ?? []) {
      if (revision.sender !== original.getSender() || revision.type !== original.getType())
        continue;
      const copy = event(roomId, revision.eventId);
      if (copy && !isUncheckedLinkBody(copy)) edits.add(copy);
      else missingEdits.push(revision);
    }
    const timeline = room.getThread(original.threadRootId ?? id)?.getUnfilteredTimelineSet();
    const resolved = resolveThreadRevision(room, id, [original], undefined, timeline ?? room, {
      edits: new Map([[id, edits]]),
      missingEdits,
      redacted: held?.redacted,
      // An SDK attachment can carry a confirmed revision, but cannot outvote complete history.
      acceptsEdit:
        complete || anchorOnly
          ? (edit) => {
              if (!complete) return !isUncheckedLinkBody(edit);
              const revision = revisions?.get(edit.getId() ?? '');
              if (!revision || revision.ts !== edit.getTs()) return false;
              const checked = event(roomId, revision.eventId);
              return checked && !isUncheckedLinkBody(checked)
                ? matchesRoomEventBody(checked.event, edit.event)
                : !isUncheckedLinkBody(edit);
            }
          : undefined,
    });
    return anchorOnly && !resolved?.shown ? undefined : resolved;
  };
  const update = (roomId: string, id: string, original = event(roomId, id), warmOnly = false) => {
    const citation = original && effectiveCitation(roomId, original);
    if (warmOnly && !citation?.sidecar) return;
    const room = mx.getRoom(roomId) ?? undefined;
    if (original && messageThread(original, room) === id) queueCatalogue();
    if (citation?.sidecar) {
      const full = getCachedLongTextContent(citation.sidecar, mx);
      if (full) {
        // Hydrating an already verified body must not bypass a pending replay check.
        readCitationReferences(full).forEach((ref) => citation.refs.push(ref));
        delete citation.sidecar;
      }
    }
    const next = original && readLinkEvidence(original, citation?.refs ?? [], room);
    const records = evidence.get(roomId);
    if (next) {
      const target = records ?? new Map<string, EvidenceRecord>();
      target.set(id, { ...next, roomId, eventId: id });
      evidence.set(roomId, target);
    }
    const removed = !next && records?.delete(id);
    if (removed && !records?.size) evidence.delete(roomId);
    if (next || removed || dependencies.has(keyOf(roomId, id))) refresh();
  };
  // One wakeup per client-scoped index. The owner only routes it; update reads the winning
  // verified revision's own sidecar identity, not whichever revision triggered the wakeup.
  subscribeLongTextHydration(
    mx,
    ({ owner }, cacheHit) => {
      if (!owner || owner.redacted) return;
      const original = event(owner.roomId, owner.eventId);
      if (original) update(owner.roomId, owner.eventId, original, cacheHit);
    },
    true // Another message (or an ownerless reader) may have warmed the shared sidecar.
  );
  const keepDetached = (key: string, copy: MatrixEvent) => {
    detached.delete(key);
    detached.set(key, copy);
    if (detached.size <= MAX_DETACHED_EVENTS) return;
    const [oldKey, oldCopy] = detached.entries().next().value!;
    detached.delete(oldKey);
    const oldRoom = oldCopy.getRoomId();
    const oldId = oldCopy.getId();
    if (oldRoom && oldId && !event(oldRoom, oldId)) rooms.get(oldRoom)?.roots.delete(oldId);
    const target = oldRoom && oldId && rooms.get(oldRoom)?.editedTargets.get(oldId);
    if (dependencies.has(oldKey) || (oldRoom && target && dependencies.has(keyOf(oldRoom, target))))
      refresh();
  };
  const forgetEdit = (held: RoomEvents, target: string, id: string, citation?: Citation) => {
    citation?.edits?.delete(id);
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
      const original = event(roomId, target);
      forgetEdit(held, target, id, original && held.citations.get(wireBody(original.event)));
      update(roomId, target, original);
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
      (matchesEnum(type, EventType.RoomMessage) || isPollStartEventType(type)) &&
      relation?.rel_type === RelationType.Replace &&
      isEventId(relation.event_id) &&
      relation.event_id !== id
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
      const revision = getReplacementRevision(incoming.getSender(), incoming.event);
      if ((observed && !witness) || !revision || !isRecord(editContent(incoming))) return;
      const target = event(roomId, editTarget);
      if (
        target &&
        matchesEnum(type, EventType.RoomMessage) &&
        isReplacement(target, incoming, held.redacted)
      )
        saveRevision(citationFor(held, roomId, target, editTarget), revisionOf(incoming, id));
      const revisions = held.edits.get(editTarget) ?? new Map<string, ObservedEdit>();
      revisions.set(id, { ...revision, sender: incoming.getSender(), type });
      held.edits.set(editTarget, revisions);
      held.editedTargets.set(id, editTarget);
      update(roomId, editTarget, target);
    } else {
      // The display getter hides a failed edit, but its SDK model can still receive a key.
      const applied = getAppliedEdit(incoming);
      const bundle = getRawSerializedReplacementEvent(incoming);
      if (
        applied &&
        !held.observed.has(applied) &&
        (isReplacement(incoming, applied, held.redacted) ||
          (applied.getId() === bundle?.event_id &&
            isUnreadableYet(applied) &&
            getEventTrustRoomId(applied) === roomId))
      )
        record(applied);
      if (bundle && !held.observed.has(bundle)) {
        held.observed.add(bundle);
        const bundled = getShallowSerializedReplacementEvent(incoming);
        if (
          bundled &&
          (!applied || isUncheckedLinkBody(applied) || applied.getId() !== bundled.getId()) &&
          isReplacement(incoming, bundled, held.redacted)
        )
          record(bundled);
      }
      const citation = citationFor(held, roomId, original, id);
      if (original === incoming || matchesRoomEventBody(incoming.event, original.event)) {
        held.citations.set(wireBody(incoming.event), citation);
        if (!citation.original && !unchecked)
          citation.original = {
            source: 'observation',
            ...citationContent(incoming.getOriginalContent()),
          };
      }
      update(roomId, id, original);
    }
  };
  return {
    record: (event: MatrixEvent) => record(event),
    recordConfirmedHistoryBody(roomId: string, raw: Partial<IEvent>, event: MatrixEvent) {
      if (raw.room_id === roomId && !event.isRedaction()) record(event, raw);
    },
    recordFetchedReplacement(original: MatrixEvent, fetched: readonly MatrixEvent[]) {
      for (const edit of fetched) if (isReplacement(original, edit)) record(edit);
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
      if (rooms.get(roomId)?.observed.delete(decrypted)) record(decrypted);
    },
    refreshReplacement(original: MatrixEvent) {
      const roomId = getEventTrustRoomId(original);
      const id = original.getId();
      if (roomId && id && rooms.get(roomId)?.observed.has(original)) update(roomId, id);
    },
    needsRootCheck(roomId: string, root: MatrixEvent) {
      const id = root.getId();
      return (
        !!id &&
        !root.status &&
        !root.isRedacted() &&
        isUncheckedLinkBody(root) &&
        !rooms.get(roomId)?.replaying.has(id) &&
        !effectiveCitation(roomId, root)
      );
    },
    checkReplay(roomId: string, id: string, signal: AbortSignal) {
      const held = roomEvents(roomId);
      if (held.redacted.has(id)) return undefined;
      // A restored body with no references can still have a missed edit or redaction.
      const source = evidence.get(roomId)?.get(id);
      const original = event(roomId, id);
      const refs = source?.refs ?? (original && effectiveCitation(roomId, original)?.refs);

      // Keep already-resolved references while checking, but do not publish new links just
      // because another read in this replay supplied their missing anchors. New revisions
      // have their own reference array and are not gated by this read.
      const previous = held.replaying.get(id);
      const replay: Replay = {
        signal,
        refs,
        visible:
          previous?.refs === refs
            ? previous?.visible
            : source && locate(roomId, id, source.threadId)
              ? refs?.filter((ref) => locate(ref.roomIdOrAlias, ref.eventId, ref.threadId))
              : undefined,
      };
      const oldEdits = [...(held.edits.get(id)?.keys() ?? [])];
      const finish = () => {
        if (held.replaying.get(id) !== replay) return false;
        held.replaying.delete(id);
        if (rooms.get(roomId) !== held || !joined(roomId) || isClientClosed(mx)) return false;
        refresh();
        return !signal.aborted;
      };
      held.replaying.set(id, replay);
      return (copies?: readonly MatrixEvent[]) => {
        if (!finish() || !copies) return;
        const checked = copies.find((copy) => copy.getId() === id);
        if (!checked) return;
        if (!checked.isRedacted()) {
          const room = mx.getRoom(roomId);
          const exact = [event(roomId, id), room && getThreadRootCandidate(room, id)].filter(
            (candidate): candidate is MatrixEvent =>
              !!candidate && matchesRoomEventBody(candidate.event, checked.event)
          );
          const citation = citationFor(held, roomId, exact[0] ?? checked, id);
          for (const old of oldEdits) forgetEdit(held, id, old, citation);
          citation.original = {
            source: 'complete',
            ...citationContent(checked.getOriginalContent()),
          };
          for (const copy of [checked, ...exact])
            held.citations.set(wireBody(copy.event), citation);
        }
        record(checked);
        copies.forEach((copy) => {
          if (copy.isRelation(RelationType.Replace) && copy.getAssociatedId() === id) record(copy);
        });
      };
    },
    cancelReplay(roomId: string, signal: AbortSignal) {
      const checks = rooms.get(roomId)?.replaying;
      checks?.forEach((replay, id) => {
        if (replay.signal !== signal) return;
        checks.delete(id);
        refresh();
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
    displayRevision,
    currentContent(roomId: string, original: MatrixEvent) {
      const content = displayRevision(roomId, original, true)?.content ?? {};
      if (!hasLongTextMetadata(content)) return content;
      const source = getLongTextSource(content);
      return (source && getCachedLongTextContent(source, mx)) ?? {};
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
