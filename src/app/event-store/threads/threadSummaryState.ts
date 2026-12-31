import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { type ThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import { loadCachedThreadSummaries, saveCachedThreadSummaries } from '../cache/db';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
  subscribeCacheStoreRevocation,
  type CacheStoreWriteLease,
} from '../cache/db/cacheStoreDb';
import {
  areThreadSummaryValuesEqual,
  isRedactedSummary,
  buildPreferredThreadSummaryMap,
  selectThreadSummaryUpdate,
} from './threadSummarySelection';

type ThreadSummaryListener = (redactedEventIds?: ReadonlySet<string>) => void;

export type ThreadSummaryWriter = (
  threadRootId: string,
  ...infos: Array<ThreadSummaryInfo | undefined>
) => void;

type ThreadSummaryBatch = {
  summaryMap?: Map<string, ThreadSummaryInfo>;
  writes: Map<string, ThreadSummaryInfo>;
  redactedEventIds?: Set<string>;
};

type RoomThreadSummaryState = {
  lease: CacheStoreWriteLease;
  summaryMap: Map<string, ThreadSummaryInfo>;
  listeners: Map<ThreadSummaryListener, boolean>;
  batch?: ThreadSummaryBatch;
  loadPromise?: Promise<void>;
  hasLoaded?: boolean;
  incomingDuringLoad?: Map<string, Array<ThreadSummaryInfo | undefined>>;
  redactedDuringLoad?: Set<string>;
};

const EMPTY_SUMMARY_MAP = new Map<string, ThreadSummaryInfo>();
const roomThreadSummaryStates = new Map<string, RoomThreadSummaryState>();

const getStateKey = (sessionId: string, roomId: string): string => `${sessionId}|${roomId}`;

const getOrCreateState = (sessionId: string, roomId: string): RoomThreadSummaryState => {
  const stateKey = getStateKey(sessionId, roomId);
  const existingState = roomThreadSummaryStates.get(stateKey);
  if (existingState && isCacheStoreWriteLeaseCurrent(existingState.lease)) return existingState;

  // Keep mounted readers, never the old titles or an in-flight disk load after a clear.
  const nextState: RoomThreadSummaryState = {
    summaryMap: new Map(),
    lease: captureCacheStoreWriteLease(sessionId, roomId),
    listeners: existingState?.listeners ?? new Map(),
  };
  roomThreadSummaryStates.set(stateKey, nextState);
  return nextState;
};

const notifyStateListeners = (
  state: RoomThreadSummaryState,
  redactedEventIds?: ReadonlySet<string>,
  snapshotChanged = true
) => {
  state.listeners.forEach((includeUnchangedRedactions, listener) => {
    if (redactedEventIds && (snapshotChanged || includeUnchangedRedactions))
      listener(redactedEventIds);
    else if (snapshotChanged) listener();
  });
};

const persistThreadSummaryBatch = (
  sessionId: string,
  roomId: string,
  entries: ReadonlyMap<string, ThreadSummaryInfo>
) => {
  if (entries.size > 0) saveCachedThreadSummaries(sessionId, roomId, entries).catch(() => {});
};

/** Groups synchronous writes to one room without exposing the draft to readers. */
export const runThreadSummaryBatch = <T>(sessionId: string, roomId: string, write: () => T): T => {
  const state = getOrCreateState(sessionId, roomId);
  if (state.batch) return write();

  const batch: ThreadSummaryBatch = { writes: new Map() };
  state.batch = batch;
  try {
    return write();
  } finally {
    state.batch = undefined;
    if (roomThreadSummaryStates.get(getStateKey(sessionId, roomId)) === state) {
      if (batch.summaryMap) {
        state.summaryMap = batch.summaryMap;
        if (!state.loadPromise) persistThreadSummaryBatch(sessionId, roomId, batch.writes);
      }
      // A removal that leaves the snapshot unchanged can still affect a queued rescan.
      if (batch.summaryMap || batch.redactedEventIds)
        notifyStateListeners(state, batch.redactedEventIds, !!batch.summaryMap);
    }
  }
};

const areSummaryMapsEqual = (
  left: Map<string, ThreadSummaryInfo>,
  right: Map<string, ThreadSummaryInfo>
): boolean => {
  if (left === right) return true;
  if (left.size !== right.size) return false;

  for (const [threadRootId, leftInfo] of left) {
    if (!areThreadSummaryValuesEqual(right.get(threadRootId), leftInfo)) return false;
  }

  return true;
};

export const clearThreadSummarySharedState = (sessionId?: string) => {
  if (!sessionId) {
    roomThreadSummaryStates.clear();
    return;
  }

  const prefix = `${sessionId}|`;
  roomThreadSummaryStates.forEach((_state, stateKey) => {
    if (stateKey.startsWith(prefix)) roomThreadSummaryStates.delete(stateKey);
  });
};

export const subscribeToThreadSummaryState = (
  sessionId: string | undefined,
  roomId: string | undefined,
  listener: ThreadSummaryListener,
  { includeUnchangedRedactions = false }: { includeUnchangedRedactions?: boolean } = {}
) => {
  if (!sessionId || !roomId) return () => undefined;

  const { listeners } = getOrCreateState(sessionId, roomId);
  listeners.set(listener, includeUnchangedRedactions);
  const stop = subscribeCacheStoreRevocation(sessionId, (id) => {
    if (!id || id === roomId) listener();
  });
  return () => {
    stop();
    listeners.delete(listener);
  };
};

/** Guards deferred summary work against an explicit clear or a cache revocation. */
export const captureThreadSummaryStateValidity = (sessionId: string, roomId: string) => {
  const key = getStateKey(sessionId, roomId);
  const state = getOrCreateState(sessionId, roomId);
  return () =>
    roomThreadSummaryStates.get(key) === state && isCacheStoreWriteLeaseCurrent(state.lease);
};

export const getThreadSummaryStateSnapshot = (
  sessionId: string | undefined,
  roomId: string | undefined
): Map<string, ThreadSummaryInfo> => {
  if (!sessionId || !roomId) return EMPTY_SUMMARY_MAP;
  return getOrCreateState(sessionId, roomId).summaryMap;
};

export const isThreadSummaryStateLoaded = (sessionId: string, roomId: string): boolean => {
  const state = roomThreadSummaryStates.get(getStateKey(sessionId, roomId));
  return !!state?.hasLoaded && isCacheStoreWriteLeaseCurrent(state.lease);
};

export const ensureThreadSummaryStateLoaded = async (sessionId: string, roomId: string) => {
  const state = getOrCreateState(sessionId, roomId);
  if (state.loadPromise) return state.loadPromise;
  const { lease } = state;
  // Preserve the full evidence while a disk read is pending. Reducing live
  // batches before this merge could resurrect a legacy record with a skewed
  // metadata clock after its newer replacement has already been published.
  const incomingDuringLoad =
    state.incomingDuringLoad ?? new Map<string, Array<ThreadSummaryInfo | undefined>>();
  state.incomingDuringLoad = incomingDuringLoad;
  const redactedDuringLoad = state.redactedDuringLoad ?? new Set<string>();
  state.redactedDuringLoad = redactedDuringLoad;
  state.hasLoaded = false;

  state.loadPromise = loadCachedThreadSummaries(sessionId, roomId)
    .then((cachedSummaryMap) => {
      if (
        roomThreadSummaryStates.get(getStateKey(sessionId, roomId)) !== state ||
        !isCacheStoreWriteLeaseCurrent(lease)
      ) {
        return;
      }
      const filteredCachedSummaryMap =
        redactedDuringLoad.size === 0
          ? cachedSummaryMap
          : new Map(
              [...cachedSummaryMap].filter(
                ([, info]) => !isRedactedSummary(info, redactedDuringLoad)
              )
            );
      const nextSummaryMap = buildPreferredThreadSummaryMap(
        filteredCachedSummaryMap,
        state.summaryMap,
        incomingDuringLoad
      );
      if (!areSummaryMapsEqual(state.summaryMap, nextSummaryMap)) {
        state.summaryMap = nextSummaryMap;
        notifyStateListeners(state);
      }
      state.hasLoaded = true;
    })
    // A failed read must retain the evidence and leave disk untouched until retry.
    .catch(() => {})
    .finally(() => {
      state.loadPromise = undefined;
      if (!isCacheStoreWriteLeaseCurrent(lease)) {
        state.incomingDuringLoad = undefined;
        state.redactedDuringLoad = undefined;
        return;
      }
      if (!state.hasLoaded) return;
      state.incomingDuringLoad = undefined;
      state.redactedDuringLoad = undefined;
      if (
        incomingDuringLoad.size === 0 ||
        roomThreadSummaryStates.get(getStateKey(sessionId, roomId)) !== state
      )
        return;
      const writes = new Map<string, ThreadSummaryInfo>();
      for (const threadRootId of incomingDuringLoad.keys()) {
        const info = state.summaryMap.get(threadRootId);
        if (info) writes.set(threadRootId, info);
      }
      persistThreadSummaryBatch(sessionId, roomId, writes);
    });

  return state.loadPromise;
};

export const storeThreadSummaryInState = (
  sessionId: string,
  roomId: string,
  threadRootId: string,
  ...infos: Array<ThreadSummaryInfo | undefined>
): boolean => {
  if (!threadRootId) return false;

  const state = getOrCreateState(sessionId, roomId);
  const batch = state.batch;
  if (!batch) {
    return runThreadSummaryBatch(sessionId, roomId, () =>
      storeThreadSummaryInState(sessionId, roomId, threadRootId, ...infos)
    );
  }

  // Start the initial read before a live publication can replace an unknown
  // disk title. Pending writes flush only after that read and its evidence merge.
  if (!state.hasLoaded && !state.loadPromise)
    void ensureThreadSummaryStateLoaded(sessionId, roomId);
  if (state.incomingDuringLoad) {
    const candidates = state.incomingDuringLoad.get(threadRootId) ?? [];
    candidates.push(...infos);
    state.incomingDuringLoad.set(threadRootId, candidates);
  }
  const currentInfo = (batch.summaryMap ?? state.summaryMap).get(threadRootId);
  const info = selectThreadSummaryUpdate(currentInfo, ...infos);
  if (!info) return false;

  batch.summaryMap ??= new Map(state.summaryMap);
  batch.summaryMap.set(threadRootId, info);
  batch.writes.set(threadRootId, info);
  return true;
};

/**
 * Drop titles taken from redacted summary notices, so readers fall back to
 * the thread's remaining summaries. The redaction's cache scrub clears disk.
 */
export const forgetRedactedThreadSummaries = (
  sessionId: string,
  roomId: string,
  redactedEventIds: ReadonlySet<string>
): void => {
  const state = roomThreadSummaryStates.get(getStateKey(sessionId, roomId));
  if (!state || redactedEventIds.size === 0) return;
  const batch = state.batch;
  if (!batch) {
    return runThreadSummaryBatch(sessionId, roomId, () =>
      forgetRedactedThreadSummaries(sessionId, roomId, redactedEventIds)
    );
  }
  const batchRedactions = (batch.redactedEventIds ??= new Set());
  redactedEventIds.forEach((eventId) => {
    batchRedactions.add(eventId);
    state.redactedDuringLoad?.add(eventId);
  });
  if (state.incomingDuringLoad) {
    state.incomingDuringLoad.forEach((candidates, threadRootId) => {
      const kept = candidates.filter((info) => !isRedactedSummary(info, redactedEventIds));
      if (kept.length === 0) state.incomingDuringLoad?.delete(threadRootId);
      else if (kept.length !== candidates.length) state.incomingDuringLoad?.set(threadRootId, kept);
    });
  }
  for (const [threadRootId, info] of batch.summaryMap ?? state.summaryMap) {
    if (!isRedactedSummary(info, redactedEventIds)) continue;
    batch.summaryMap ??= new Map(state.summaryMap);
    batch.summaryMap.delete(threadRootId);
    batch.writes.delete(threadRootId);
  }
};

type UseThreadSummaryStateOptions = {
  roomId: string;
  sessionId?: string;
  loadFromCache?: boolean;
};

export const useThreadSummaryStateMap = ({
  roomId,
  sessionId,
  loadFromCache = true,
}: UseThreadSummaryStateOptions): Map<string, ThreadSummaryInfo> => {
  const subscribe = useCallback(
    (listener: ThreadSummaryListener) => subscribeToThreadSummaryState(sessionId, roomId, listener),
    [roomId, sessionId]
  );
  const getSnapshot = useCallback(
    () => getThreadSummaryStateSnapshot(sessionId, roomId),
    [roomId, sessionId]
  );

  const summaryMap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  useEffect(() => {
    if (sessionId && loadFromCache)
      ensureThreadSummaryStateLoaded(sessionId, roomId).catch(() => {});
  }, [roomId, sessionId, loadFromCache]);

  return summaryMap;
};

export type ThreadSummaryStateMaps = ReadonlyMap<string, ReadonlyMap<string, ThreadSummaryInfo>>;

const NO_SUMMARY_MAPS: ThreadSummaryStateMaps = new Map();

/** The thread titles kept for several rooms, by room ID. Keep `roomIds` the same array. */
export const useThreadSummaryStateMaps = (
  sessionId: string | undefined,
  roomIds: readonly string[]
): ThreadSummaryStateMaps => {
  const [maps, setMaps] = useState(NO_SUMMARY_MAPS);
  useEffect(() => {
    if (!sessionId || !roomIds.length) return undefined;
    const update = () =>
      setMaps(new Map(roomIds.map((id) => [id, getThreadSummaryStateSnapshot(sessionId, id)])));
    const unsubs = roomIds.map((id) => subscribeToThreadSummaryState(sessionId, id, update));
    update();
    roomIds.forEach((id) => void ensureThreadSummaryStateLoaded(sessionId, id));
    return () => unsubs.forEach((stop) => stop());
  }, [roomIds, sessionId]);
  return maps;
};
