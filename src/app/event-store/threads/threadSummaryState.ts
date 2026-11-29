import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { type ThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import {
  loadCachedThreadSummaries,
  saveCachedThreadSummaries,
  saveCachedThreadSummary,
} from '../cache/db';
import {
  captureCacheStoreWriteLease,
  isCacheStoreWriteLeaseCurrent,
} from '../cache/db/cacheStoreDb';
import {
  buildPreferredThreadSummaryMap,
  selectThreadSummaryUpdate,
} from './threadSummarySelection';

type ThreadSummaryListener = () => void;

export type ThreadSummaryWriter = {
  (threadRootId: string, ...infos: Array<ThreadSummaryInfo | undefined>): void;
  batch?: (write: () => void) => void;
};

export const batchThreadSummaryWrites = (writer: ThreadSummaryWriter, write: () => void) => {
  if (writer.batch) writer.batch(write);
  else write();
};

type ThreadSummaryBatch = {
  summaryMap?: Map<string, ThreadSummaryInfo>;
  writes: Map<string, ThreadSummaryInfo>;
};

type RoomThreadSummaryState = {
  summaryMap: Map<string, ThreadSummaryInfo>;
  listeners: Set<ThreadSummaryListener>;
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
  if (existingState) return existingState;

  const nextState: RoomThreadSummaryState = {
    summaryMap: new Map(),
    listeners: new Set(),
  };
  roomThreadSummaryStates.set(stateKey, nextState);
  return nextState;
};

const isRedactedSummary = (
  info: ThreadSummaryInfo | undefined,
  redactedEventIds: ReadonlySet<string>
): boolean =>
  !!info &&
  ((!!info.eventId && redactedEventIds.has(info.eventId)) ||
    (!!info.replacingEventId && redactedEventIds.has(info.replacingEventId)));

const notifyStateListeners = (state: RoomThreadSummaryState) => {
  state.listeners.forEach((listener) => listener());
};

const persistThreadSummaryBatch = (
  sessionId: string,
  roomId: string,
  entries: ReadonlyMap<string, ThreadSummaryInfo>
) => {
  if (entries.size > 0) saveCachedThreadSummaries(sessionId, roomId, entries).catch(() => {});
};

/** Groups synchronous writes to one room without exposing the draft to readers. */
export const runThreadSummaryBatch = (sessionId: string, roomId: string, write: () => void) => {
  const state = getOrCreateState(sessionId, roomId);
  if (state.batch) {
    write();
    return;
  }

  const batch: ThreadSummaryBatch = { writes: new Map() };
  state.batch = batch;
  try {
    write();
  } finally {
    state.batch = undefined;
    if (batch.summaryMap && roomThreadSummaryStates.get(getStateKey(sessionId, roomId)) === state) {
      state.summaryMap = batch.summaryMap;
      if (!state.loadPromise) persistThreadSummaryBatch(sessionId, roomId, batch.writes);
      notifyStateListeners(state);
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
    const rightInfo = right.get(threadRootId);
    if (!rightInfo) return false;
    if (
      leftInfo.summaryText !== rightInfo.summaryText ||
      leftInfo.generatedTs !== rightInfo.generatedTs ||
      leftInfo.eventTs !== rightInfo.eventTs ||
      leftInfo.messageCount !== rightInfo.messageCount ||
      leftInfo.isManual !== rightInfo.isManual
    ) {
      return false;
    }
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
  listener: ThreadSummaryListener
) => {
  if (!sessionId || !roomId) return () => undefined;

  const state = getOrCreateState(sessionId, roomId);
  state.listeners.add(listener);

  return () => {
    state.listeners.delete(listener);
  };
};

export const getThreadSummaryStateSnapshot = (
  sessionId: string | undefined,
  roomId: string | undefined
): Map<string, ThreadSummaryInfo> => {
  if (!sessionId || !roomId) return EMPTY_SUMMARY_MAP;
  return getOrCreateState(sessionId, roomId).summaryMap;
};

export const ensureThreadSummaryStateLoaded = async (sessionId: string, roomId: string) => {
  const state = getOrCreateState(sessionId, roomId);
  if (state.loadPromise) return state.loadPromise;
  const lease = captureCacheStoreWriteLease(sessionId, roomId);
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
  // Start the initial read before a live publication can replace an unknown
  // disk title. Pending writes flush only after that read and its evidence merge.
  if (!state.hasLoaded && !state.loadPromise)
    void ensureThreadSummaryStateLoaded(sessionId, roomId);
  if (state.incomingDuringLoad) {
    const candidates = state.incomingDuringLoad.get(threadRootId) ?? [];
    candidates.push(...infos);
    state.incomingDuringLoad.set(threadRootId, candidates);
  }
  const batch = state.batch;
  const currentInfo = (batch?.summaryMap ?? state.summaryMap).get(threadRootId);
  const info = selectThreadSummaryUpdate(currentInfo, ...infos);
  if (!info) return false;

  const nextSummaryMap = batch?.summaryMap ?? new Map(state.summaryMap);
  nextSummaryMap.set(threadRootId, info);
  if (batch) {
    batch.summaryMap = nextSummaryMap;
    batch.writes.set(threadRootId, info);
    return true;
  }

  state.summaryMap = nextSummaryMap;
  if (!state.loadPromise)
    saveCachedThreadSummary(sessionId, roomId, threadRootId, info).catch(() => {});
  notifyStateListeners(state);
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
) => {
  const state = roomThreadSummaryStates.get(getStateKey(sessionId, roomId));
  if (!state || redactedEventIds.size === 0) return;
  if (state.redactedDuringLoad) {
    redactedEventIds.forEach((eventId) => state.redactedDuringLoad?.add(eventId));
  }
  if (state.incomingDuringLoad) {
    state.incomingDuringLoad.forEach((candidates, threadRootId) => {
      const kept = candidates.filter((info) => !isRedactedSummary(info, redactedEventIds));
      if (kept.length === 0) state.incomingDuringLoad?.delete(threadRootId);
      else if (kept.length !== candidates.length) state.incomingDuringLoad?.set(threadRootId, kept);
    });
  }
  const batch = state.batch;
  const summaryMap = batch?.summaryMap ?? state.summaryMap;
  let nextSummaryMap = batch?.summaryMap;
  for (const [threadRootId, info] of summaryMap) {
    if (!isRedactedSummary(info, redactedEventIds)) continue;
    nextSummaryMap ??= new Map(summaryMap);
    nextSummaryMap.delete(threadRootId);
    batch?.writes.delete(threadRootId);
  }
  if (!nextSummaryMap) return;
  if (batch) {
    batch.summaryMap = nextSummaryMap;
  } else {
    state.summaryMap = nextSummaryMap;
    notifyStateListeners(state);
  }
};

type UseThreadSummaryStateOptions = {
  roomId: string;
  sessionId?: string;
};

export const useThreadSummaryStateMap = ({
  roomId,
  sessionId,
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
    if (!sessionId) return;
    ensureThreadSummaryStateLoaded(sessionId, roomId).catch(() => {});
  }, [roomId, sessionId]);

  return summaryMap;
};
