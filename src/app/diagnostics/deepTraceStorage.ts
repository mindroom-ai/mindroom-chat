import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { DeepTraceEvent, DeepTraceStats } from './deepTrace';

export const DEEP_TRACE_DB_NAME = 'mindroom-diagnostics-deep-trace-v1';
export const DEEP_TRACE_ABNORMAL_DB_NAME = 'mindroom-diagnostics-deep-trace-abnormal-v1';
const DEEP_TRACE_DB_VERSION = 1;
const DEEP_TRACE_ABNORMAL_DB_VERSION = 1;
const IDB_OPERATION_TIMEOUT_MS = 10_000;

export const EVENT_STORE = 'events';
export const META_STORE = 'meta';
export const STATS_KEY = 'stats';
export const ABNORMAL_SNAPSHOT_KEY = 'snapshot';
export const TRACE_STORES = [EVENT_STORE, META_STORE] as const;

export type StoredDeepTraceEvent = DeepTraceEvent & { bytes: number };
export type AbnormalTraceMeta = {
  abnormalSessionId: string;
  detectedAt: number;
  stats: DeepTraceStats;
};

export interface DeepTraceDB extends DBSchema {
  events: {
    key: number;
    value: StoredDeepTraceEvent;
  };
  meta: {
    key: typeof STATS_KEY;
    value: DeepTraceStats;
  };
}

export interface AbnormalDeepTraceDB extends DBSchema {
  events: DeepTraceDB['events'];
  meta: {
    key: typeof ABNORMAL_SNAPSHOT_KEY;
    value: AbnormalTraceMeta;
  };
}

export type LiveOpening = {
  readonly promise: Promise<IDBPDatabase<DeepTraceDB>>;
  hasPendingReads: () => boolean;
  reserveRead: () => () => void;
  beforeClose: (work: (db: IDBPDatabase<DeepTraceDB>) => Promise<void>) => () => void;
};

type CachedLiveOpening = LiveOpening & { close: () => void };
export type AbnormalOpening = Promise<IDBPDatabase<AbnormalDeepTraceDB>>;

let liveOpening: CachedLiveOpening | undefined;
let abnormalOpening: AbnormalOpening | undefined;

export const observeTransaction = <T extends { done: Promise<void> }>(tx: T): T => {
  // A failed request can skip the caller's await of done, which also rejects.
  void tx.done.catch(() => undefined);
  return tx;
};

export const abortTransaction = (tx?: { abort?: () => void }): boolean => {
  if (!tx) return true;
  try {
    if (!tx.abort) return false;
    tx.abort();
    return true;
  } catch {
    // The transaction might have already committed.
    return false;
  }
};

export const isErrorName = (error: unknown, name: string): boolean =>
  (error instanceof DOMException || error instanceof Error) && error.name === name;

export const withIdbTimeout = <T>(
  work: Promise<T>,
  label: string,
  onTimeout: () => void
): Promise<T> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        onTimeout();
      } finally {
        reject(new DOMException(`Deep trace ${label} timed out`, 'TimeoutError'));
      }
    }, IDB_OPERATION_TIMEOUT_MS);
    void work.then(resolve, reject).finally(() => clearTimeout(timer));
  });

// A deadline evicts only the opening used by the operation; abort is the caller's decision.
export const withLiveTimeout = <T>(
  opening: LiveOpening,
  work: Promise<T>,
  label: string,
  onTimeout?: () => void
): Promise<T> =>
  withIdbTimeout(work, label, () => {
    onTimeout?.();
    releaseLiveOpening(opening);
  });

const createDeepTraceStores = (
  db: IDBPDatabase<DeepTraceDB> | IDBPDatabase<AbnormalDeepTraceDB>
) => {
  if (!db.objectStoreNames.contains(EVENT_STORE)) {
    db.createObjectStore(EVENT_STORE, { autoIncrement: true });
  }
  if (!db.objectStoreNames.contains(META_STORE)) db.createObjectStore(META_STORE);
};

const openLiveDatabase = (): CachedLiveOpening => {
  const rawPromise = openDB<DeepTraceDB>(DEEP_TRACE_DB_NAME, DEEP_TRACE_DB_VERSION, {
    upgrade: createDeepTraceStores,
    blocking: () => releaseLiveOpening(opening),
  });
  const promise = withIdbTimeout(
    rawPromise.catch((error: unknown) => {
      releaseLiveOpening(opening);
      throw error;
    }),
    'database open',
    () => releaseLiveOpening(opening)
  );
  let pendingReads = 0;
  const beforeClose = new Set<(db: IDBPDatabase<DeepTraceDB>) => Promise<void>>();
  const opening: CachedLiveOpening = {
    promise,
    hasPendingReads: () => pendingReads > 0,
    reserveRead: () => {
      pendingReads += 1;
      return () => {
        pendingReads -= 1;
      };
    },
    beforeClose: (work) => {
      beforeClose.add(work);
      return () => beforeClose.delete(work);
    },
    close: () => {
      // An open cannot be cancelled. Run any deferred wipe on the late handle first.
      void rawPromise
        .then(async (db) => {
          try {
            for (const work of beforeClose) await work(db).catch(() => undefined);
          } finally {
            db.close();
          }
        })
        .catch(() => undefined);
    },
  };
  void promise.catch(() => undefined);
  return opening;
};

export const getLiveOpening = (): LiveOpening => (liveOpening ??= openLiveDatabase());
export const hasLiveOpening = (): boolean => liveOpening !== undefined;
export const hasPendingLiveReads = (): boolean => liveOpening?.hasPendingReads() ?? false;

export const releaseLiveOpening = (opening: LiveOpening | undefined = liveOpening): void => {
  if (liveOpening !== opening) return;
  const released = liveOpening;
  liveOpening = undefined;
  released?.close();
};

export const getAbnormalOpening = (): AbnormalOpening => {
  if (abnormalOpening) return abnormalOpening;
  // Background archive writes and wipes still need to finish after an export stops waiting.
  const promise = openDB<AbnormalDeepTraceDB>(
    DEEP_TRACE_ABNORMAL_DB_NAME,
    DEEP_TRACE_ABNORMAL_DB_VERSION,
    {
      upgrade: createDeepTraceStores,
      blocking: () => releaseAbnormalOpening(promise),
    }
  );
  abnormalOpening = promise;
  void promise.catch(() => {
    if (abnormalOpening === promise) abnormalOpening = undefined;
  });
  return promise;
};

export const releaseAbnormalOpening = (opening = abnormalOpening): void => {
  if (abnormalOpening !== opening) return;
  abnormalOpening = undefined;
  void opening?.then((db) => db.close()).catch(() => undefined);
};

const assertCurrentOpening = (opening: object, current: object | undefined): void => {
  if (opening !== current)
    throw new DOMException('Deep trace database was released', 'InvalidStateError');
};

export const assertCurrentLiveOpening = (opening: LiveOpening): void =>
  assertCurrentOpening(opening, liveOpening);

export const assertCurrentAbnormalOpening = (opening: AbnormalOpening): void =>
  assertCurrentOpening(opening, abnormalOpening);
