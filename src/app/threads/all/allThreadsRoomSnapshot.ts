import type { ThreadReplyObservation } from '../../matrix/client/threadReplyCounts';
import { MatrixEvent, type Room } from 'matrix-js-sdk';
import {
  captureAllThreadsWriteLease,
  isAllThreadsWriteLeaseCurrent,
  saveAllThreadsFacts,
  scrubAllThreadsFact,
  type AllThreadsFact,
  type ThreadFactChange,
} from '../../event-store/cache/eventRepository';
import {
  collectEmbeddedRelationEventIds,
  compareReplacementRevision,
  isKnownRedactedEventId,
  stripRedactedRelationsFromRawEvent,
} from '../../matrix/eventRevision';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import { directlyMentions } from '../../event-store/threads/threadInvolvement';
import { getThreadMessagePreviewText } from '../../event-store/threads/threadMessagePreview';
import { loadSkippedThread } from '../../event-store/threads/roomThreadList';
import { getSyncedEdit } from '../../matrix/client/syncedEdits';
import {
  resolveThreadRevision,
  threadEditRevision,
  type ThreadRevision,
} from '../../event-store/threads/threadRevision';

export type AllThreadsLocalEvents = {
  root?: MatrixEvent;
  reply?: MatrixEvent;
  caption?: MatrixEvent;
  title?: MatrixEvent;
  waiting?: MatrixEvent[];
};

type SnapshotRow = {
  fact: AllThreadsFact;
  local?: AllThreadsLocalEvents;
  replies?: ThreadReplyObservation;
};

export type AllThreadsRow = Readonly<SnapshotRow>;

export const scrubAllThreadsLocalEvents = (
  local: AllThreadsLocalEvents | undefined,
  removed: (id: string) => boolean
) => {
  if (!local) return undefined;
  const scrub = (event?: MatrixEvent) => {
    if (!event || event.isRedacted()) return undefined;
    const edit = event.replacingEvent();
    if (edit?.isRedacted() || [event.getId(), edit?.getId()].some((id) => id && removed(id)))
      return undefined;
    // Plaintext roots can carry another copy of the reply or title in their unsigned bundle.
    // Work on a detached copy, and don't reconstruct encrypted events from decrypted data.
    if (event.isEncrypted()) return event;
    const ids = new Set([...collectEmbeddedRelationEventIds([event.event])].filter(removed));
    const raw = stripRedactedRelationsFromRawEvent(event.event, ids);
    if (raw === event.event) return event;
    const copy = new MatrixEvent(raw);
    if (edit) copy.makeReplaced(edit);
    return copy;
  };
  const root = scrub(local.root);
  const reply = scrub(local.reply);
  const caption = scrub(local.caption);
  const title = scrub(local.title);
  const waiting = local.waiting?.flatMap((event) => scrub(event) ?? []);
  if (
    root === local.root &&
    reply === local.reply &&
    caption === local.caption &&
    title === local.title &&
    waiting?.length === local.waiting?.length &&
    waiting?.every((event, i) => event === local.waiting?.[i]) !== false
  )
    return local;
  return root || reply || caption || title || waiting?.length
    ? { root, reply, caption, title, waiting }
    : undefined;
};

export const previewPointers = (fact: AllThreadsFact) =>
  [
    ['root', fact.id, fact.rootEdit],
    ['reply', fact.replyId, fact.replyEdit],
    ['caption', fact.presentation?.caption?.eventId, fact.presentation?.caption?.edit],
    [
      'title',
      fact.titleId,
      fact.titleEditId && fact.titleTs !== undefined
        ? { eventId: fact.titleEditId, ts: fact.titleTs }
        : undefined,
    ],
  ] as const;

const editSlot = (fact: AllThreadsFact, id: string) => {
  if (id === fact.id) return 'root';
  if (id === fact.presentation?.caption?.eventId) return 'caption';
  return id === fact.replyId ? 'reply' : undefined;
};

/** One lease for the retained facts and their detached events, including while the view is parked. */
export const createAllThreadsRoomSnapshot = (
  room: Room,
  lease: ReturnType<typeof captureAllThreadsWriteLease>,
  dirtyRooms: Set<string>,
  facts: readonly AllThreadsFact[] = [],
  retainHydratedEdits = true,
  onSkippedRefresh?: () => void
) => {
  const { fence, sessionId, roomId } = lease;
  const rows = new Map<string, SnapshotRow>(facts.map((fact) => [fact.id, { fact }]));
  let lastChild: { id: string; rootId?: string } | undefined;
  let version = lease.version;
  let restored = facts.length > 0;
  let changed = new Map<string, ThreadFactChange>();
  let saving: ReturnType<typeof saveAllThreadsFacts> | undefined;
  const mark = (id: string, before?: AllThreadsFact) => {
    if (!changed.has(id)) changed.set(id, { before });
    dirtyRooms.add(roomId);
  };
  const current = () => isAllThreadsWriteLeaseCurrent(lease);
  const removed = (id: string) => fence.removed.has(id);
  const waitingRevision = (id: string, event: MatrixEvent) => {
    const edit = event.replacingEvent();
    if (!edit) return;
    return threadEditRevision(room, id, event.getSender(), edit, event.getType());
  };
  const read = () => {
    if (!current()) rows.clear();
    else if (version !== fence.version) {
      version = fence.version;
      lastChild = undefined;
      const encrypted = room.hasEncryptionStateEvent();
      rows.forEach(({ fact, local, replies }, id) => {
        const valid = scrubAllThreadsFact(fact, removed);
        if (valid && valid !== fact && onSkippedRefresh)
          void loadSkippedThread(room, id)?.then(onSkippedRefresh, () => undefined);
        if (!valid) rows.delete(id);
        else
          rows.set(id, {
            fact: encrypted && valid.presentation ? { ...valid, presentation: undefined } : valid,
            local:
              encrypted && valid.presentation
                ? undefined
                : scrubAllThreadsLocalEvents(local, removed),
            replies: valid === fact ? replies : undefined,
          });
      });
    }
    return rows;
  };
  // A replacement changes only the preview it names. A folded caption belongs to the
  // file sender and supplies the root text, even when someone else has answered since.
  const retainEdit = (row: SnapshotRow, id: string, selected?: ThreadRevision) => {
    const edit = selected ? selected.shown : getSyncedEdit(id, room.client);
    if (!edit) return;
    const { fact } = row;
    const p = fact.presentation;
    const slot = editSlot(fact, id);
    if (!slot) return;
    const local = selected?.event ?? row.local?.[slot];
    const target = local?.getId() === id ? local : undefined;
    const sender = (slot === 'reply' ? p?.latestSender : fact.senderId) ?? target?.getSender();
    if (!sender || sender !== edit.getSender()) return;
    const revision = selected
      ? selected.source.edit
      : threadEditRevision(room, id, sender, edit, target?.getType());
    const previous =
      slot === 'root' ? fact.rootEdit : slot === 'reply' ? fact.replyEdit : p?.caption?.edit;
    if (
      !revision ||
      removed(revision.eventId) ||
      compareReplacementRevision(revision, previous) <= 0
    )
      return;
    const next = { ...fact };
    if (slot === 'root') next.rootEdit = revision;
    if (slot === 'reply') next.replyEdit = revision;
    if (p) {
      if (
        room.hasEncryptionStateEvent() ||
        edit.isEncrypted() ||
        target?.isEncrypted() ||
        selected?.source.encrypted
      )
        return;
      const text = getThreadMessagePreviewText(selected?.content ?? edit.getContent());
      const involved = sender === room.myUserId || directlyMentions(edit, room.myUserId);
      next.presentation = { ...p };
      if (slot === 'caption') next.presentation.caption = { eventId: id, edit: revision };
      if (slot === 'reply') next.presentation.preview = text;
      else if (!p.caption || slot === 'caption') next.presentation.root = text;
      if (slot === 'root') next.presentation.mentionsViewer = directlyMentions(edit, room.myUserId);
      else {
        const proof = p.replyParticipation;
        if (involved && (!proof || proof.agentId))
          next.presentation.replyParticipation = { eventId: id, senderId: sender };
        else if (!involved && proof?.eventId === id && !proof.agentId)
          delete next.presentation.replyParticipation;
      }
    } else if (!target?.isEncrypted()) return;
    row.fact = next;
    mark(fact.id, fact);
  };
  const retainEdits = () =>
    read().forEach((row) => {
      retainEdit(row, row.fact.id);
      const caption = row.fact.presentation?.caption;
      if (caption) retainEdit(row, caption.eventId);
      if (row.fact.replyId) retainEdit(row, row.fact.replyId);
    });
  // A detached edit has no thread relation. Reuse the last target (including a miss)
  // through a stream instead of searching the catalogue on every token.
  const childRow = (id: string) => {
    if (lastChild?.id !== id) {
      lastChild = { id };
      for (const { fact } of rows.values()) {
        if (!editSlot(fact, id)) continue;
        lastChild.rootId = fact.id;
        break;
      }
    }
    return lastChild.rootId ? rows.get(lastChild.rootId) : undefined;
  };
  const editTargetRow = (id: string) => read().get(id) ?? childRow(id);
  retainEdits();
  return {
    room,
    fence,
    hasRestoredRows: () => restored && current(),
    current,
    removed,
    removalVersion: () => fence.version,
    pending: new Set<string>(),
    read: (): ReadonlyMap<string, AllThreadsRow> => read(),
    retainEdits,
    include(
      page: readonly AllThreadsFact[],
      mode: 'append' | 'refresh' | 'replace',
      pageVersion = lease.version
    ) {
      // A removal may have been processed while this older page was hydrating. Recheck it on read.
      version = Math.min(version, pageVersion);
      if (mode === 'replace') {
        // A warm refresh replaces the retained first page, except for unsaved changes.
        const keep = new Set(page.map(({ id }) => id));
        rows.forEach((_row, id) => {
          if (!keep.has(id) && !changed.has(id)) rows.delete(id);
        });
        lastChild = undefined;
      }
      for (const fact of page) {
        const { id } = fact;
        const row = rows.get(id);
        if (changed.has(id) || (row && (mode === 'append' || arePlainValuesEqual(row.fact, fact))))
          continue;
        rows.set(id, { fact });
        lastChild = undefined;
      }
      if (page.length) {
        restored = true;
        retainEdits();
      }
    },
    editTargetRoot(id: string) {
      return editTargetRow(id)?.fact.id;
    },
    retainEdit(id: string) {
      const row = editTargetRow(id);
      if (!row) return undefined;
      const previous = row.fact;
      retainEdit(row, id);
      const slot = editSlot(previous, id);
      return (slot && row.local?.[slot]) || previous !== row.fact ? previous : undefined;
    },
    commit(id: string, next?: AllThreadsRow) {
      if (!current()) return;
      const previous = read().get(id);
      if (previous === next) return;
      if (
        previous?.fact.replyId !== next?.fact.replyId ||
        previous?.fact.presentation?.caption?.eventId !== next?.fact.presentation?.caption?.eventId
      )
        lastChild = undefined;
      if (next) rows.set(id, next);
      else rows.delete(id);
      if (previous?.fact === next?.fact) return false;
      mark(id, previous?.fact);
      return (
        next?.fact.indexed &&
        (!previous?.fact.indexed || (!previous.fact.confirmedCount && !!next.fact.confirmedCount))
      );
    },
    hydrate(id: string, local: AllThreadsLocalEvents) {
      const row = read().get(id);
      if (!row) return false;
      const next = { ...row.local };
      let added = false;
      for (const [field, pointer] of previewPointers(row.fact)) {
        const event = local[field];
        if (!pointer || !event || event === next[field]) continue;
        const selected = resolveThreadRevision(room, pointer, [next[field], event]);
        if (selected?.event !== event) continue;
        if (retainHydratedEdits && field !== 'title') retainEdit(row, pointer, selected);
        next[field] = event;
        added = true;
      }
      for (const event of local.waiting ?? []) {
        const id = event.getId();
        if (!id || !row.fact.waitingIds?.includes(id)) continue;
        const waiting = [...(next.waiting ?? [])];
        const at = waiting.findIndex((old) => old.getId() === id);
        const old = waiting[at];
        if (old) {
          const revision = waitingRevision(id, event);
          if (
            !revision ||
            removed(revision.eventId) ||
            removed(id) ||
            event.isRedacted() ||
            isKnownRedactedEventId(room, id) ||
            event.getSender() !== old.getSender() ||
            event.getType() !== old.getType() ||
            compareReplacementRevision(revision, waitingRevision(id, old)) <= 0
          )
            continue;
        }
        waiting[at < 0 ? waiting.length : at] = event;
        next.waiting = waiting;
        added = true;
      }
      if (!added) return false;
      const valid = scrubAllThreadsLocalEvents(next, removed);
      if (!valid) return false;
      row.local = valid;
      return true;
    },
    releaseLocal(id: string, source: 'search' | 'viewport') {
      const row = read().get(id);
      if (!row?.local) return;
      const { waiting } = row.local;
      if (source === 'viewport' && waiting?.length) return;
      row.local = waiting?.length ? { waiting } : undefined;
    },
    async save(canWrite: () => boolean) {
      // A departure flush must know whether the previous proposal became the baseline.
      // eslint-disable-next-line no-await-in-loop
      while (saving) await saving;
      if (!changed.size || !current() || !canWrite()) return false;
      const held = read();
      const changes = changed;
      changed = new Map();
      changes.forEach((change, id) => (change.next = held.get(id)?.fact));
      saving = saveAllThreadsFacts(
        captureAllThreadsWriteLease(sessionId, roomId),
        changes,
        canWrite
      );
      const result = await saving;
      saving = undefined;
      if (!current() || !canWrite()) return false;
      if (!result) {
        // Later edits started from our proposal, not the last durable version.
        changes.forEach(({ before }, id) => changed.set(id, { before }));
        dirtyRooms.add(roomId);
        return false;
      }
      // Reproject live evidence over the winning version, never retry a stale proposal as-is.
      for (const [id, fact] of result) {
        if (rows.get(id)?.fact !== changes.get(id)?.next) continue;
        if (fact) rows.set(id, { fact });
        else rows.delete(id);
        lastChild = undefined;
      }
      return result.size > 0;
    },
  };
};
