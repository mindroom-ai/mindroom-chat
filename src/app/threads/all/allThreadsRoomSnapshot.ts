import type { MatrixEvent, Room } from 'matrix-js-sdk';
import {
  captureAllThreadsWriteLease,
  isCacheStoreWriteLeaseCurrent,
  saveAllThreadsFacts,
  scrubAllThreadsFact,
  type AllThreadsFact,
} from '../../event-store/cache/eventRepository';

export type AllThreadsLocalEvents = {
  root?: MatrixEvent;
  reply?: MatrixEvent;
  title?: MatrixEvent;
  waiting?: MatrixEvent[];
};

export const scrubAllThreadsLocalEvents = (
  local: AllThreadsLocalEvents | undefined,
  removed: (id: string) => boolean
) => {
  if (!local) return undefined;
  const kept = (event: MatrixEvent | undefined) =>
    event &&
    !event.isRedacted() &&
    ![event.getId(), event.replacingEvent()?.getId()].some((id) => id && removed(id));
  const root = kept(local.root) ? local.root : undefined;
  const reply = kept(local.reply) ? local.reply : undefined;
  const title = kept(local.title) ? local.title : undefined;
  const waiting = local.waiting?.filter(kept);
  return root === local.root && reply === local.reply && title === local.title &&
    waiting?.length === local.waiting?.length
    ? local
    : root || reply || title || waiting?.length
      ? { root, reply, title, waiting }
      : undefined;
};

/** One lease for the retained facts and their detached events, including while the view is parked. */
export const createAllThreadsRoomSnapshot = (
  room: Room,
  lease: ReturnType<typeof captureAllThreadsWriteLease>,
  facts: readonly AllThreadsFact[] = []
) => {
  const { fence, sessionId, roomId } = lease;
  const rows = new Map<string, { fact: AllThreadsFact; local?: AllThreadsLocalEvents }>(
    facts.map((fact) => [fact.id, { fact }])
  );
  let version = lease.version;
  let saved: string | undefined = JSON.stringify(facts);
  const current = () => !fence.discarded && isCacheStoreWriteLeaseCurrent(lease);
  const removed = (id: string) => fence.removed.has(id);
  const read = () => {
    if (!current()) rows.clear();
    else if (version !== fence.version) {
      version = fence.version;
      rows.forEach(({ fact, local }, id) => {
        const valid = scrubAllThreadsFact(fact, removed);
        if (!valid) rows.delete(id);
        else rows.set(id, { fact: valid, local: scrubAllThreadsLocalEvents(local, removed) });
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
