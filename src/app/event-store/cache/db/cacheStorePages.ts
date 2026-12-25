/** Read at most this many keys/rows per transaction, leaving time for interactive cache IO. */
const PAGE_SIZE = 256;

export const yieldMacrotask = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

export const requestResult = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

export const transactionComplete = (txn: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    txn.oncomplete = () => resolve();
    txn.onabort = () => reject(txn.error);
  });

export const readStoreRows = async <T>(
  db: IDBDatabase,
  store: string,
  keyOf: (row: T) => string,
  shouldContinue?: () => boolean
): Promise<T[]> => {
  const rows: T[] = [];
  let range: IDBKeyRange | undefined;
  while (shouldContinue?.() ?? true) {
    const txn = db.transaction(store, 'readonly');
    // eslint-disable-next-line no-await-in-loop
    const [, page] = await Promise.all([
      transactionComplete(txn),
      requestResult<T[]>(txn.objectStore(store).getAll(range, PAGE_SIZE)),
    ]);
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
    range = IDBKeyRange.lowerBound(keyOf(page[page.length - 1]!), true);
    // eslint-disable-next-line no-await-in-loop
    await yieldMacrotask();
  }
  return rows;
};

type IndexKey = { key: IDBValidKey; primaryKey: IDBValidKey };
/** `visit` can queue index lookups in the same transaction as the page of keys. */
export const scanIndexKeyPages = async (
  db: IDBDatabase,
  stores: readonly string[],
  index: string,
  visit: (txn: IDBTransaction, page: readonly IndexKey[]) => void | Promise<void>,
  unique = false,
  shouldContinue?: () => boolean
): Promise<void> => {
  let after: IndexKey | undefined;
  while (shouldContinue?.() ?? true) {
    const txn = db.transaction([...stores], 'readonly');
    const done = transactionComplete(txn);
    const req = txn
      .objectStore(stores[0]!)
      .index(index)
      .openKeyCursor(
        after && IDBKeyRange.lowerBound(after.key, unique),
        unique ? 'nextunique' : 'next'
      );
    const page: IndexKey[] = [];
    const visited = new Promise<void>((resolve, reject) => {
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          // Resume within equal index keys without revisiting their earlier primary keys.
          if (!unique && after && indexedDB.cmp(cursor.key, after.key) === 0) {
            const order = indexedDB.cmp(cursor.primaryKey, after.primaryKey);
            if (order < 0) {
              cursor.continuePrimaryKey(after.key, after.primaryKey);
              return;
            }
            if (order === 0) {
              cursor.continue();
              return;
            }
          }
          page.push({ key: cursor.key, primaryKey: cursor.primaryKey });
          if (page.length < PAGE_SIZE) {
            cursor.continue();
            return;
          }
        }
        try {
          resolve(visit(txn, page));
        } catch (error) {
          reject(error);
        }
      };
    });
    // eslint-disable-next-line no-await-in-loop
    await Promise.all([done, visited]);
    if (page.length < PAGE_SIZE) return;
    after = page[page.length - 1];
    // eslint-disable-next-line no-await-in-loop
    await yieldMacrotask();
  }
};

// Admit one background operation per cache at a time so interactive reads can go next.
const backgroundWork = new Map<string, Promise<void>>();
export const enqueueCacheBackgroundWork = <T>(
  sessionId: string,
  run: () => Promise<T>
): Promise<T> => {
  const work = (backgroundWork.get(sessionId) ?? Promise.resolve()).then(run);
  const release = () => {
    if (backgroundWork.get(sessionId) === tail) backgroundWork.delete(sessionId);
  };
  const tail = work.then(release, release);
  backgroundWork.set(sessionId, tail);
  return work;
};
