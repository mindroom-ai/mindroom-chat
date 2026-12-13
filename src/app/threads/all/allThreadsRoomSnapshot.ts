import type { ThreadReplyObservation } from '../../matrix/client/threadReplyCounts';
import { MatrixEvent, type Room } from 'matrix-js-sdk';
import {
  captureAllThreadsWriteLease,
  isCacheStoreWriteLeaseCurrent,
  saveAllThreadsFacts,
  scrubAllThreadsFact,
  type AllThreadsFact,
} from '../../event-store/cache/eventRepository';
import {
  collectEmbeddedRelationEventIds,
  compareReplacementRevision,
  stripRedactedRelationsFromRawEvent,
} from '../../matrix/eventRevision';
import { directlyMentions } from '../../event-store/threads/threadInvolvement';
import { getThreadMessagePreviewText } from '../../event-store/threads/threadMessagePreview';
import { getSyncedEdit } from '../../matrix/client/syncedEdits';
import {
  resolveThreadRevision,
  threadEditRevision,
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

/** One lease for the retained facts and their detached events, including while the view is parked. */
export const createAllThreadsRoomSnapshot = (
  room: Room,
  lease: ReturnType<typeof captureAllThreadsWriteLease>,
  dirtyRooms: Set<string>,
  facts: readonly AllThreadsFact[] = []
) => {
  const { fence, sessionId, roomId } = lease;
  const rows = new Map<string, SnapshotRow>(facts.map((fact) => [fact.id, { fact }]));
  let lastReply: { id: string; rootId?: string } | undefined;
  let version = lease.version;
  let saved: string | undefined = JSON.stringify(facts);
  const current = () => !fence.discarded && isCacheStoreWriteLeaseCurrent(lease);
  const removed = (id: string) => fence.removed.has(id);
  const read = () => {
    if (!current()) rows.clear();
    else if (version !== fence.version) {
      version = fence.version;
      lastReply = undefined;
      rows.forEach(({ fact, local, replies }, id) => {
        const valid = scrubAllThreadsFact(fact, removed);
        if (!valid) rows.delete(id);
        else
          rows.set(id, {
            fact: valid,
            local: scrubAllThreadsLocalEvents(local, removed),
            replies: valid === fact ? replies : undefined,
          });
      });
      saved = undefined;
    }
    return rows;
  };
  // A confirmed plaintext revision can update a saved preview even without its SDK event.
  const retainEdit = (row: SnapshotRow, id: string) => {
    const { fact } = row;
    const { presentation } = fact;
    const root = id === fact.id;
    const sender = root ? fact.senderId : presentation?.latestSender;
    if (!presentation || !sender || room.hasEncryptionStateEvent()) return;
    const edit = getSyncedEdit(id, room.client);
    if (!edit || edit.isEncrypted()) return;
    const revision = threadEditRevision(room, id, sender, edit);
    const previous = root ? fact.rootEdit : fact.replyEdit;
    if (!revision || compareReplacementRevision(revision, previous) <= 0) return;
    const text = getThreadMessagePreviewText(edit.getContent());
    const involved = sender === room.myUserId || directlyMentions(edit, room.myUserId);
    if (root) {
      row.fact = {
        ...fact,
        rootEdit: revision,
        presentation: {
          ...presentation,
          root: presentation.caption ? presentation.root : text,
          involved,
        },
      };
    } else {
      const proof = presentation.replyParticipation;
      const replyParticipation = involved
        ? { eventId: id, senderId: sender }
        : proof?.eventId === id && !proof.agentId
          ? undefined
          : proof;
      row.fact = {
        ...fact,
        replyEdit: revision,
        presentation: { ...presentation, preview: text, replyParticipation },
      };
    }
    dirtyRooms.add(roomId);
  };
  const retainEdits = () =>
    read().forEach((row) => {
      retainEdit(row, row.fact.id);
      if (row.fact.replyId) retainEdit(row, row.fact.replyId);
    });
  // A detached edit has no thread relation. Reuse the last target (including a miss)
  // through a stream instead of searching the catalogue on every token.
  const replyRow = (id: string) => {
    if (lastReply?.id !== id) {
      lastReply = { id };
      for (const { fact } of rows.values()) {
        if (fact.replyId !== id) continue;
        lastReply.rootId = fact.id;
        break;
      }
    }
    return lastReply.rootId ? rows.get(lastReply.rootId) : undefined;
  };
  retainEdits();
  return {
    room,
    current,
    pending: new Set<string>(),
    read: (): ReadonlyMap<string, AllThreadsRow> => read(),
    retainEdits,
    retainEdit(id: string) {
      const row = read().get(id) ?? replyRow(id);
      if (!row) return undefined;
      const previous = row.fact;
      retainEdit(row, id);
      const event = id === previous.id ? row.local?.root : row.local?.reply;
      return event || previous !== row.fact ? previous : undefined;
    },
    commit(id: string, next?: AllThreadsRow) {
      if (!current()) return;
      const previous = read().get(id);
      if (previous === next) return;
      if (previous?.fact.replyId !== next?.fact.replyId) lastReply = undefined;
      if (next) rows.set(id, next);
      else rows.delete(id);
      if (previous?.fact !== next?.fact) dirtyRooms.add(roomId);
    },
    hydrate(id: string, local: AllThreadsLocalEvents) {
      const row = read().get(id);
      if (!row) return false;
      const next = { ...row.local };
      let added = false;
      for (const [field, pointer] of previewPointers(row.fact)) {
        const event = local[field];
        if (
          !pointer ||
          !event ||
          event === next[field] ||
          resolveThreadRevision(room, pointer, [next[field], event])?.event !== event
        )
          continue;
        next[field] = event;
        added = true;
      }
      const waiting = local.waiting?.filter((event) => {
        const id = event.getId()!;
        return (
          row.fact.waitingIds?.includes(id) && !next.waiting?.some((old) => old.getId() === id)
        );
      });
      if (waiting?.length) next.waiting = [...(next.waiting ?? []), ...waiting];
      if (!added && !waiting?.length) return false;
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
    save(canWrite: () => boolean) {
      if (!current() || !canWrite()) return;
      const valid = Array.from(read().values(), ({ fact }) => fact);
      const value = JSON.stringify(valid);
      if (saved === value) return;
      saved = value;
      void saveAllThreadsFacts(
        captureAllThreadsWriteLease(sessionId, roomId),
        valid,
        canWrite
      ).then((ok) => {
        if (!ok && saved === value) saved = undefined;
      });
    },
  };
};
