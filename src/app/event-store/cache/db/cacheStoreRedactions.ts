import { buildRedactedRelationMetaKey, buildRedactedRelationMetaRange } from './cacheStoreSchema';

export const loadKnownRedactedRelationEventIds = (
  metaStore: IDBObjectStore,
  roomId: string,
  candidates: ReadonlySet<string>,
  current: ReadonlySet<string>,
  onReady: (eventIds: Set<string>) => void,
  onError: (error: DOMException | null) => void
): void => {
  const known = new Set(current);
  const unresolved = [...candidates].filter((id) => !known.has(id));
  let pending = unresolved.length;
  if (!pending) onReady(known);
  for (const id of unresolved) {
    const request = metaStore.get(buildRedactedRelationMetaKey(roomId, id));
    request.onsuccess = () => {
      if (request.result) known.add(id);
      if (--pending === 0) onReady(known);
    };
    request.onerror = () => onError(request.error);
  }
};

/** The enclosing checkpoint transaction handles request errors and aborts. */
export const loadBatchRedactions = (
  store: IDBObjectStore,
  roomId: string,
  candidates: ReadonlySet<string>,
  current: ReadonlySet<string>,
  accept: (removed: ReadonlySet<string>) => void
) => {
  const byId = () =>
    loadKnownRedactedRelationEventIds(store, roomId, candidates, current, accept, () => {});
  if (candidates.size <= 1) return byId();
  const request = store.getAllKeys(buildRedactedRelationMetaRange(roomId), candidates.size);
  request.onsuccess = () => {
    // A full page can hide later matches, even if none of these keys are valid markers.
    if (request.result.length === candidates.size) return byId();
    if (!request.result.length) return accept(current);
    const keys = new Set(request.result);
    const removed = new Set(current);
    for (const id of candidates) {
      if (keys.has(buildRedactedRelationMetaKey(roomId, id))) removed.add(id);
    }
    accept(removed);
  };
};
