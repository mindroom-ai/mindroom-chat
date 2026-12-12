import type { MatrixEvent, Room } from 'matrix-js-sdk';
import {
  allThreadsFactReferences,
  captureAllThreadsWriteLease,
  isCacheStoreWriteLeaseCurrent,
  saveAllThreadsFacts,
  type AllThreadsFact,
} from '../../event-store/cache/eventRepository';

export type AllThreadsLocalEvents = {
  root?: MatrixEvent;
  reply?: MatrixEvent;
  title?: MatrixEvent;
  waiting?: MatrixEvent[];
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
  const affected = (local: AllThreadsLocalEvents) =>
    [local.root, local.reply, local.title, ...(local.waiting ?? [])].some(
      (event) =>
        event &&
        [event.getId(), event.replacingEvent()?.getId()].some((id) => id && fence.removed.has(id))
    );
  const read = () => {
    if (!current()) rows.clear();
    else if (version !== fence.version) {
      version = fence.version;
      rows.forEach(({ fact, local }, id) => {
        if (allThreadsFactReferences(fact, (id) => fence.removed.has(id))) rows.delete(id);
        else if (local && affected(local)) rows.set(id, { fact, local: undefined });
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
      if (!row || affected(local)) return false;
      row.local = local;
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
