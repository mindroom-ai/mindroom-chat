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
  stripRedactedRelationsFromRawEvent,
} from '../../matrix/eventRevision';

export type AllThreadsLocalEvents = {
  root?: MatrixEvent;
  reply?: MatrixEvent;
  title?: MatrixEvent;
  waiting?: MatrixEvent[];
};

export type AllThreadsRow = {
  fact: AllThreadsFact;
  local?: AllThreadsLocalEvents;
  replies?: ThreadReplyObservation;
};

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
  const title = scrub(local.title);
  const waiting = local.waiting?.flatMap((event) => scrub(event) ?? []);
  if (
    root === local.root &&
    reply === local.reply &&
    title === local.title &&
    waiting?.length === local.waiting?.length &&
    waiting?.every((event, i) => event === local.waiting?.[i]) !== false
  )
    return local;
  return root || reply || title || waiting?.length ? { root, reply, title, waiting } : undefined;
};

/** One lease for the retained facts and their detached events, including while the view is parked. */
export const createAllThreadsRoomSnapshot = (
  room: Room,
  lease: ReturnType<typeof captureAllThreadsWriteLease>,
  facts: readonly AllThreadsFact[] = []
) => {
  const { fence, sessionId, roomId } = lease;
  const rows = new Map<string, AllThreadsRow>(facts.map((fact) => [fact.id, { fact }]));
  let version = lease.version;
  let saved: string | undefined = JSON.stringify(facts);
  const current = () => !fence.discarded && isCacheStoreWriteLeaseCurrent(lease);
  const removed = (id: string) => fence.removed.has(id);
  const read = () => {
    if (!current()) rows.clear();
    else if (version !== fence.version) {
      version = fence.version;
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
  return {
    room,
    current,
    pending: new Set<string>(),
    read,
    setLocal(id: string, local: AllThreadsLocalEvents) {
      const row = read().get(id);
      const valid = scrubAllThreadsLocalEvents(local, removed);
      if (!row || !valid) return false;
      row.local = valid;
      return true;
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
