// @vitest-environment jsdom

import 'fake-indexeddb/auto';
import { forceCloseDatabase, IDBFactory } from 'fake-indexeddb';
import { unwrap, type IDBPDatabase } from 'idb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openDB: vi.fn(),
}));

vi.mock('idb', async () => {
  const actual = await vi.importActual<typeof import('idb')>('idb');
  return {
    ...actual,
    openDB: mocks.openDB,
  };
});

describe('deep diagnostic trace storage failure', () => {
  let trace: typeof import('./deepTrace');

  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  };

  const failStoreWrite = function (this: IDBObjectStore) {
    const fail = () => {
      throw new DOMException('Synthetic write failure', 'UnknownError');
    };
    // fake-indexeddb's own way to run a request, here one that fails (a private method of
    // its transaction, as of fake-indexeddb 6.2.5): its `error` event reaches idb's listeners
    // as a browser's does.
    type Internals = { _execRequestAsync: (work: object) => IDBRequest<IDBValidKey> };
    return (this.transaction as unknown as Internals)._execRequestAsync({
      source: this,
      operation: fail,
    });
  };

  const trackLiveDatabase = async () => {
    const { openDB } = await vi.importActual<typeof import('idb')>('idb');
    let database: IDBPDatabase | undefined;
    const openLive = vi.fn(async (...args: Parameters<typeof openDB>) => {
      database = await openDB(...args);
      return database;
    });
    mocks.openDB.mockImplementation((...args: Parameters<typeof openDB>) =>
      args[0] === trace.DEEP_TRACE_DB_NAME ? openLive(...args) : openDB(...args)
    );
    return {
      openLive,
      get database() {
        return database!;
      },
    };
  };

  beforeEach(async () => {
    vi.resetModules();
    const actual = await vi.importActual<typeof import('idb')>('idb');
    mocks.openDB.mockReset().mockImplementation(actual.openDB);
    trace = await import('./deepTrace');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    ['recording', 'remove'],
    ['memory-only', 'remove'],
    ['starting', 'remove'],
    ['recording', 'clear'],
    ['memory-only', 'clear'],
    ['starting', 'clear'],
  ])("honors another tab's opt-out while %s (%s)", async (mode, change) => {
    let rejectOpen: ((error: Error) => void) | undefined;
    if (mode === 'memory-only') mocks.openDB.mockRejectedValueOnce(new Error('storage failed'));
    if (mode === 'starting')
      mocks.openDB.mockReturnValueOnce(
        new Promise((_resolve, reject) => {
          rejectOpen = reject;
        })
      );
    const storage = window.localStorage;
    storage.clear();
    const dispose = trace.initializeDeepTraceRecorder(storage);
    const enabling = trace.setDeepTraceEnabled(true, storage);
    if (mode !== 'starting') await enabling;
    try {
      window.dispatchEvent(
        new StorageEvent('storage', {
          storageArea: window.sessionStorage,
          key: trace.DEEP_TRACE_ENABLED_KEY,
          newValue: null,
        })
      );
      window.dispatchEvent(
        new StorageEvent('storage', { storageArea: storage, key: 'unrelated', newValue: null })
      );
      window.dispatchEvent(
        new StorageEvent('storage', {
          storageArea: storage,
          key: trace.DEEP_TRACE_ENABLED_KEY,
          newValue: '1',
        })
      );
      expect(trace.getDeepTraceRuntimeStatus()).toBe(mode);
      if (change === 'clear') storage.clear();
      else storage.removeItem(trace.DEEP_TRACE_ENABLED_KEY);
      window.dispatchEvent(
        new StorageEvent('storage', {
          storageArea: storage,
          key: change === 'clear' ? null : trace.DEEP_TRACE_ENABLED_KEY,
          newValue: null,
        })
      );
      expect(trace.getDeepTraceRuntimeStatus()).toBe('disabled');
      const stopped = trace.readDeepTraceMemorySnapshot();
      trace.recordDeepTraceEvent('test.after_remote_opt_out');
      document.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      expect(trace.readDeepTraceMemorySnapshot().events).toEqual(stopped.events);
      rejectOpen?.(new Error('stale activation failed'));
      if (mode === 'starting') expect(await enabling).toBe(false);
      expect(trace.getDeepTraceRuntimeStatus()).toBe('disabled');
    } finally {
      rejectOpen?.(new Error('cleanup'));
      await enabling;
      await trace.setDeepTraceEnabled(false, storage);
      dispose();
    }
  });

  it('records in memory after an IndexedDB open failure and retries after reinitialization', async () => {
    mocks.openDB.mockRejectedValueOnce(new Error('IndexedDB open blocked'));
    const storage = window.localStorage;
    storage.clear();
    const dispose = trace.initializeDeepTraceRecorder(storage);
    const statuses: string[] = [];
    const unsubscribe = trace.subscribeDeepTraceStatus((status) => statuses.push(status));

    expect(await trace.setDeepTraceEnabled(true, storage)).toBe(true);
    expect(storage.getItem(trace.DEEP_TRACE_ENABLED_KEY)).toBe('1');
    expect(trace.getDeepTraceRuntimeStatus()).toBe('memory-only');
    expect(statuses).toEqual(expect.arrayContaining(['starting', 'memory-only']));
    trace.recordDeepTraceEvent('test.after_open_failure');
    expect(trace.readDeepTraceMemorySnapshot().events.map((event) => event.name)).toContain(
      'test.after_open_failure'
    );
    expect(await trace.readDeepTraceSnapshot()).toMatchObject({
      enabled: true,
      status: 'unavailable',
    });

    dispose();
    const restartedDispose = trace.initializeDeepTraceRecorder(storage);
    await vi.waitFor(() => expect(trace.getDeepTraceRuntimeStatus()).toBe('recording'));
    expect(storage.getItem(trace.DEEP_TRACE_ENABLED_KEY)).toBe('1');

    unsubscribe();
    await trace.setDeepTraceEnabled(false, storage);
    restartedDispose();
  });

  it('ignores an old open failure after disable and re-enable', async () => {
    let rejectOpen: ((reason: Error) => void) | undefined;
    const delayedOpen = new Promise<never>((_resolve, reject) => {
      rejectOpen = reject;
    });
    mocks.openDB.mockReturnValueOnce(delayedOpen);
    const storage = window.localStorage;
    storage.clear();
    const dispose = trace.initializeDeepTraceRecorder(storage);
    const statuses: string[] = [];
    const unsubscribe = trace.subscribeDeepTraceStatus((status) => statuses.push(status));

    const firstEnable = trace.setDeepTraceEnabled(true, storage);
    await vi.waitFor(() => expect(mocks.openDB).toHaveBeenCalledTimes(1));
    const disable = trace.setDeepTraceEnabled(false, storage);
    const secondEnable = trace.setDeepTraceEnabled(true, storage);
    rejectOpen?.(new Error('Old IndexedDB open failed'));

    expect(await firstEnable).toBe(false);
    expect(await disable).toBe(true);
    expect(await secondEnable).toBe(true);
    expect(trace.getDeepTraceRuntimeStatus()).toBe('recording');
    expect(trace.getDeepTraceHealthSnapshot().lastFailure).toBeNull();
    expect(storage.getItem(trace.DEEP_TRACE_ENABLED_KEY)).toBe('1');
    expect(statuses).not.toContain('unavailable');

    unsubscribe();
    await trace.setDeepTraceEnabled(false, storage);
    dispose();
  });

  it('flushes after re-enabling while an export still waits on the original open', async () => {
    let rejectOpen!: (error: Error) => void;
    mocks.openDB.mockReturnValueOnce(
      new Promise<never>((_resolve, reject) => {
        rejectOpen = reject;
      })
    );
    const storage = window.localStorage;
    storage.clear();
    const dispose = trace.initializeDeepTraceRecorder(storage);
    const firstEnable = trace.setDeepTraceEnabled(true, storage);
    const firstRead = expect(trace.readDeepTraceSnapshot()).rejects.toThrow('old open failed');
    try {
      // Let the read attach to the stalled opener before disabling tracing.
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      await trace.setDeepTraceEnabled(false, storage);
      await expect(trace.setDeepTraceEnabled(true, storage)).resolves.toBe(true);
      trace.recordDeepTraceEvent('test.after_reenable', undefined, { flush: true });
      expect((await trace.readDeepTraceSnapshot()).events).toContainEqual(
        expect.objectContaining({ name: 'test.after_reenable' })
      );
    } finally {
      rejectOpen(new Error('old open failed'));
      await firstRead;
      await expect(firstEnable).resolves.toBe(false);
      await trace.setDeepTraceEnabled(false, storage);
      dispose();
    }
  });

  it('captures memory evidence while database activation is stalled and honors opt-out', async () => {
    let rejectOpen!: (error: Error) => void;
    mocks.openDB.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        rejectOpen = reject;
      })
    );
    const storage = window.localStorage;
    storage.clear();
    const dispose = trace.initializeDeepTraceRecorder(storage);
    try {
      const enabling = trace.setDeepTraceEnabled(true, storage);
      trace.recordDeepTraceEvent('test.during_stalled_activation');
      expect(trace.readDeepTraceMemorySnapshot().events.map((event) => event.name)).toContain(
        'test.during_stalled_activation'
      );
      await trace.setDeepTraceEnabled(false, storage);
      trace.recordDeepTraceEvent('test.after_disable');
      rejectOpen(new Error('old open failed'));
      expect(await enabling).toBe(false);
      expect(trace.readDeepTraceMemorySnapshot().events.map((event) => event.name)).not.toContain(
        'test.after_disable'
      );
      expect(trace.getDeepTraceRuntimeStatus()).toBe('disabled');
    } finally {
      dispose();
    }
  });

  it('retains a sanitized flush failure through recorder reinitialization until clearing', async () => {
    const tracked = await trackLiveDatabase();
    const storage = window.localStorage;
    storage.clear();
    const dispose = trace.initializeDeepTraceRecorder(storage);

    expect(await trace.setDeepTraceEnabled(true, storage)).toBe(true);
    tracked.database.close();
    trace.recordDeepTraceEvent('test.closed_database', undefined, { flush: true });
    await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().lastFailure).not.toBeNull());

    expect(trace.getDeepTraceHealthSnapshot().lastFailure).toMatchObject({
      stage: 'flush',
      errorName: 'InvalidStateError',
    });
    expect(trace.getDeepTraceHealthSnapshot().lastFailure).not.toHaveProperty('message');

    dispose();
    vi.resetModules();
    trace = await import('./deepTrace');
    const restartedDispose = trace.initializeDeepTraceRecorder(storage);
    await vi.waitFor(() => expect(trace.getDeepTraceRuntimeStatus()).toBe('recording'));
    expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
      status: 'recording',
      pendingEventCount: expect.any(Number),
      pendingBytes: expect.any(Number),
      flushing: expect.any(Boolean),
      lastFailure: {
        stage: 'flush',
        errorName: 'InvalidStateError',
      },
    });

    await trace.clearDeepTrace();
    expect(trace.getDeepTraceHealthSnapshot().lastFailure).toBeNull();

    await trace.setDeepTraceEnabled(false, storage);
    restartedDispose();
  });

  it('normalizes an untrusted persisted failure marker before exposing it', () => {
    const storage = window.localStorage;
    storage.clear();
    storage.setItem(
      trace.DEEP_TRACE_FAILURE_KEY,
      JSON.stringify({
        at: 123,
        stage: 'activation',
        errorName: 'SecretProviderError',
        message: 'room=!secret:example.org',
      })
    );
    const dispose = trace.initializeDeepTraceRecorder(storage);

    expect(trace.getDeepTraceHealthSnapshot().lastFailure).toEqual({
      at: 123,
      stage: 'activation',
      errorName: 'UnknownError',
    });
    expect(JSON.stringify(trace.getDeepTraceHealthSnapshot())).not.toContain('secret');

    dispose();
  });

  it('keeps failed-batch, network, and interaction evidence after a real database close', async () => {
    const tracked = await trackLiveDatabase();
    const storage = window.localStorage;
    storage.clear();
    const dispose = trace.initializeDeepTraceRecorder(storage);
    try {
      await trace.setDeepTraceEnabled(true, storage);
      // Hold the delayed retry so it cannot reopen the database during the checks.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      tracked.database.close();
      trace.recordDeepTraceEvent('test.failed_batch', undefined, { flush: true });
      await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().lastFailure).not.toBeNull());

      const fetch = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
      await trace.traceDeepDiagnosticFetch(
        fetch,
        'https://private.test/_matrix/client/v3/rooms/secret/relations/root'
      );
      document.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      trace.recordDeepTraceEvent('test.after_failure', {
        reply_count: 4,
        private_text: 'secret' as never,
      });

      const snapshot = trace.readDeepTraceMemorySnapshot();
      expect(snapshot.events.map((event) => event.name)).toEqual(
        expect.arrayContaining([
          'test.failed_batch',
          'test.after_failure',
          'network.matrix.relations.get.start',
          'network.matrix.relations.get.complete',
          'interaction.pointer.other.document',
        ])
      );
      expect(snapshot.storage).toBe('memory');
      expect(JSON.stringify(snapshot)).not.toContain('secret');
      expect(mocks.openDB).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledOnce();

      await trace.setDeepTraceEnabled(false, storage);
      trace.recordDeepTraceEvent('test.after_opt_out');
      expect(trace.readDeepTraceMemorySnapshot().events.map((event) => event.name)).not.toContain(
        'test.after_opt_out'
      );
      expect(trace.readDeepTraceMemorySnapshot().events.map((event) => event.name)).toContain(
        'test.after_failure'
      );
      await trace.clearDeepTrace();
      expect(trace.readDeepTraceMemorySnapshot().events).toEqual([]);
    } finally {
      dispose();
    }
  });

  it.each([
    ['aborts a write in flight', 'UnknownError'],
    ['closes the connection', 'InvalidStateError'],
  ] as const)(
    'writes the failed batch once on a new connection after IndexedDB %s',
    async (loss, errorName) => {
      const tracked = await trackLiveDatabase();
      const storage = window.localStorage;
      storage.clear();
      const dispose = trace.initializeDeepTraceRecorder(storage);
      try {
        expect(await trace.setDeepTraceEnabled(true, storage)).toBe(true);
        await trace.clearDeepTrace();
        let abortWrite: ((error: Error) => void) | undefined;
        if (loss === 'aborts a write in flight') {
          // WebKit aborts writes in flight when it suspends the app; the error arrives on resume.
          const writing = new Promise<never>((_resolve, reject) => {
            abortWrite = reject;
          });
          vi.spyOn(tracked.database, 'transaction').mockReturnValueOnce({
            objectStore: (name: string) =>
              name === 'events' ? { add: () => writing } : { get: async () => undefined },
            done: Promise.resolve(),
          } as never);
        } else {
          // fake-indexeddb 6.2 declares a constructor here but accepts a connection.
          forceCloseDatabase(unwrap(tracked.database) as never);
        }
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

        trace.recordDeepTraceEvent('test.failed_batch', undefined, { flush: true });
        // Recorded while that write is in flight, with and without an immediate flush.
        trace.recordDeepTraceEvent('test.during_write', undefined, { flush: true });
        trace.recordDeepTraceEvent('test.queued_during_write');
        abortWrite?.(new DOMException('private failure detail', 'UnknownError'));
        // Polling every 1 ms keeps the fake clock, which `waitFor` advances, near the failure.
        await vi.waitFor(
          () =>
            expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
              flushing: false,
              lastFailure: { stage: 'flush', errorName },
            }),
          { interval: 1 }
        );
        // Nothing is stored yet: the failed batch is pending again with the events queued meanwhile.
        const unsaved = trace.readDeepTraceMemorySnapshot().events;
        expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
          pendingEventCount: unsaved.length,
          pendingBytes: unsaved.reduce((total, event) => total + JSON.stringify(event).length, 0),
        });
        trace.recordDeepTraceEvent('test.after_failure', undefined, { flush: true });
        // No flush, requested during the write or after it, retries before the delay.
        await vi.advanceTimersByTimeAsync(500);
        expect(tracked.openLive).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(500);
        await vi.waitFor(() =>
          expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
            pendingEventCount: 0,
            flushing: false,
          })
        );
        expect(tracked.openLive).toHaveBeenCalledTimes(2);
        // After a successful write, an immediate flush starts at once again.
        trace.recordDeepTraceEvent('test.after_recovery', undefined, { flush: true });
        expect(trace.getDeepTraceHealthSnapshot().pendingEventCount).toBe(0);
        vi.useRealTimers();

        const { events } = await trace.readDeepTraceSnapshot();
        expect(
          events.map((event) => event.name).filter((name) => name.startsWith('test.'))
        ).toEqual([
          'test.failed_batch',
          'test.during_write',
          'test.queued_during_write',
          'test.after_failure',
          'test.after_recovery',
        ]);
        expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
          status: 'recording',
          lastFailure: { stage: 'flush', errorName },
        });
      } finally {
        vi.useRealTimers();
        await trace.setDeepTraceEnabled(false, storage);
        dispose();
      }
    }
  );

  // WebKit fails the write in flight when it suspends the app, and reports that when the app
  // runs again: every return to the app then left an unhandled rejection in the trace.
  it('leaves no unhandled rejection when a write of a batch fails', async () => {
    const storage = window.localStorage;
    storage.clear();
    const dispose = trace.initializeDeepTraceRecorder(storage);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      expect(await trace.setDeepTraceEnabled(true, storage)).toBe(true);
      await trace.clearDeepTrace();
      // Hold the delayed retry so it cannot write during the checks.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementationOnce(failStoreWrite);

      trace.recordDeepTraceEvent('test.failed_batch', undefined, { flush: true });
      await vi.waitFor(() =>
        expect(trace.getDeepTraceHealthSnapshot().lastFailure).toMatchObject({
          stage: 'flush',
          errorName: 'UnknownError',
        })
      );
      // Node reports a rejection nothing handled after the turn that rejected it.
      await new Promise((resolve) => {
        setImmediate(resolve);
      });

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
      vi.restoreAllMocks();
      vi.useRealTimers();
      await trace.setDeepTraceEnabled(false, storage);
      // Let the final stop flush finish before tearing down so its meta read cannot leak into the next test.
      await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(false));
      dispose();
    }
  });

  it('leaves no unhandled rejection when the read at activation is aborted', async () => {
    const storage = window.localStorage;
    storage.clear();
    const dispose = trace.initializeDeepTraceRecorder(storage);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const get = IDBObjectStore.prototype.get;
      vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementationOnce(function abortRead(
        this: IDBObjectStore,
        ...args: Parameters<IDBObjectStore['get']>
      ) {
        const request = get.apply(this, args);
        this.transaction.abort();
        return request;
      });

      expect(await trace.setDeepTraceEnabled(true, storage)).toBe(true);
      expect(trace.getDeepTraceRuntimeStatus()).toBe('memory-only');
      // Node reports a rejection nothing handled after the turn that rejected it.
      await new Promise((resolve) => {
        setImmediate(resolve);
      });

      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
      vi.restoreAllMocks();
      await trace.setDeepTraceEnabled(false, storage);
      dispose();
    }
  });

  it('writes a failed batch at once for an export that waited on it', async () => {
    const tracked = await trackLiveDatabase();
    const storage = window.localStorage;
    storage.clear();
    const dispose = trace.initializeDeepTraceRecorder(storage);
    try {
      expect(await trace.setDeepTraceEnabled(true, storage)).toBe(true);
      await trace.clearDeepTrace();
      let abortWrite!: (error: Error) => void;
      const writing = new Promise<never>((_resolve, reject) => {
        abortWrite = reject;
      });
      vi.spyOn(tracked.database, 'transaction').mockReturnValueOnce({
        objectStore: (name: string) =>
          name === 'events' ? { add: () => writing } : { get: async () => undefined },
        done: Promise.resolve(),
      } as never);

      trace.recordDeepTraceEvent('test.failed_batch', undefined, { flush: true });
      const reading = trace.readDeepTraceSnapshot();
      abortWrite(new DOMException('private failure detail', 'UnknownError'));

      const { events } = await reading;
      expect(events.filter((event) => event.name === 'test.failed_batch')).toHaveLength(1);
      expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
        status: 'recording',
        pendingEventCount: 0,
        lastFailure: { stage: 'flush', errorName: 'UnknownError' },
      });
    } finally {
      await trace.setDeepTraceEnabled(false, storage);
      dispose();
    }
  });

  describe('wedged IndexedDB recovery', () => {
    const nextTurn = () =>
      new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    const foreground = () => {
      window.dispatchEvent(new Event('pagehide'));
      window.dispatchEvent(new Event('pageshow'));
    };
    // Keep the real transaction and its abort behavior; hide only the completion signal.
    const withholdNextCommit = (db: IDBPDatabase) => {
      const committed = deferred<void>();
      const lostDone = deferred<void>();
      const transaction = db.transaction.bind(db);
      vi.spyOn(db, 'transaction').mockImplementationOnce((...args) => {
        const tx = transaction(...args);
        void tx.done.then(committed.resolve, committed.reject);
        return {
          objectStore: tx.objectStore.bind(tx),
          abort: tx.abort.bind(tx),
          done: lostDone.promise,
        } as typeof tx;
      });
      return { committed: committed.promise, resume: lostDone.resolve, fail: lostDone.reject };
    };
    const hangNextOpen = async () => {
      const { openDB } = await vi.importActual<typeof import('idb')>('idb');
      const hung = deferred<IDBPDatabase>();
      let orphan!: Promise<IDBPDatabase>;
      mocks.openDB.mockImplementationOnce((...args: Parameters<typeof openDB>) => {
        orphan = openDB(...args);
        return hung.promise;
      });
      return async () => {
        const db = await orphan;
        const close = vi.spyOn(db, 'close');
        hung.resolve(db);
        await nextTurn();
        expect(close).toHaveBeenCalledOnce();
      };
    };
    const seedLiveRing = async (eventCount = 1) => {
      const { openDB } = await vi.importActual<typeof import('idb')>('idb');
      const db = await openDB(trace.DEEP_TRACE_DB_NAME, 1, {
        upgrade(upgrading) {
          upgrading.createObjectStore('events', { autoIncrement: true });
          upgrading.createObjectStore('meta');
        },
      });
      await db.add('events', {
        schemaVersion: 1,
        sessionId: 'earlier-session',
        sequence: 1,
        at: 1,
        monotonicMs: 1,
        name: 'test.seeded',
        bytes: 100,
      });
      await db.put(
        'meta',
        {
          eventCount,
          byteCount: 100,
          droppedEventCount: 0,
          oldestAt: 1,
          newestAt: 1,
        },
        'stats'
      );
      return db;
    };
    const unhandled = vi.fn();
    let dispose: () => void;

    beforeEach(() => {
      vi.stubGlobal('indexedDB', new IDBFactory());
      window.localStorage.clear();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      dispose = trace.initializeDeepTraceRecorder();
      unhandled.mockClear();
      process.on('unhandledRejection', unhandled);
    });

    afterEach(async () => {
      // Drain any stop-marker write before swapping the IndexedDB factory back.
      try {
        await trace.setDeepTraceEnabled(false);
        await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(false));
      } finally {
        dispose();
        await nextTurn();
        process.off('unhandledRejection', unhandled);
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
      expect(unhandled).not.toHaveBeenCalled();
    });

    it('recovers when the reopen after a failed flush wedges', async () => {
      const tracked = await trackLiveDatabase();
      await trace.setDeepTraceEnabled(true);
      const { openDB } = await vi.importActual<typeof import('idb')>('idb');
      const orphan = await openDB(trace.DEEP_TRACE_DB_NAME);
      const closeOrphan = vi.spyOn(orphan, 'close');
      const hung = deferred<IDBPDatabase>();
      tracked.openLive.mockReturnValueOnce(hung.promise);
      vi.spyOn(tracked.database, 'transaction').mockImplementationOnce(() => {
        throw new DOMException('WebKit lost the connection', 'UnknownError');
      });

      trace.recordDeepTraceEvent('test.before_wedged_open', undefined, { flush: true });
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(trace.getDeepTraceHealthSnapshot().lastFailure).toMatchObject({
          stage: 'flush',
          errorName: 'UnknownError',
        });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(tracked.openLive).toHaveBeenCalledTimes(2);
        const exported = vi.fn();
        void trace.readDeepTraceSnapshot().then(exported, exported);
        await vi.advanceTimersByTimeAsync(9_999);
        expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(true);
        expect(exported).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
          flushing: false,
          lastFailure: { stage: 'flush', errorName: 'TimeoutError' },
        });
        await vi.waitFor(
          () =>
            expect(exported).toHaveBeenCalledWith(
              expect.objectContaining({ events: expect.any(Array) })
            ),
          { interval: 1 }
        );
        // The expired export must leave the retry's 2 s backoff intact.
        expect(tracked.openLive).toHaveBeenCalledTimes(3);
        expect(trace.getDeepTraceHealthSnapshot().pendingEventCount).toBeGreaterThan(0);
        await vi.advanceTimersByTimeAsync(2_000);
        await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(false));
        const healthy = tracked.database;
        hung.resolve(orphan);
        await nextTurn();
        expect(closeOrphan).toHaveBeenCalledOnce();
        const snapshot = await trace.readDeepTraceSnapshot();
        expect(
          snapshot.events.filter(({ name }) => name === 'test.before_wedged_open')
        ).toHaveLength(1);
        expect(tracked.database).toBe(healthy);
        expect(tracked.openLive).toHaveBeenCalledTimes(3);
      } finally {
        hung.resolve(orphan);
        orphan.close();
      }
    });

    it('aborts a wedged flush transaction and writes the batch once', async () => {
      const tracked = await trackLiveDatabase();
      await trace.setDeepTraceEnabled(true);
      const hung = deferred<number>();
      const done = deferred<void>();
      const abort = vi.fn();
      const add = vi.fn(() => hung.promise);
      const openCursor = vi.fn().mockResolvedValue(null);
      const put = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(tracked.database, 'transaction').mockReturnValueOnce({
        abort,
        done: done.promise,
        objectStore: (name: string) =>
          name === 'events' ? { add, openCursor } : { get: async () => undefined, put },
      } as never);
      trace.recordDeepTraceEvent('test.wedged_transaction', undefined, { flush: true });
      try {
        const exporting = trace.readDeepTraceSnapshot();
        await vi.advanceTimersByTimeAsync(9_999);
        await exporting;
        expect(add).toHaveBeenCalledOnce();
        expect(abort).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
          flushing: false,
          lastFailure: { stage: 'flush', errorName: 'TimeoutError' },
        });
        expect(abort).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(999);
        expect(tracked.openLive).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(false));
        // Real IndexedDB rejects requests that were pending when the transaction aborted.
        hung.reject(new DOMException('Late request abort', 'AbortError'));
        done.reject(new DOMException('Late transaction abort', 'AbortError'));
        await nextTurn();
        expect(openCursor).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
        const snapshot = await trace.readDeepTraceSnapshot();
        expect(
          snapshot.events.filter(({ name }) => name === 'test.wedged_transaction')
        ).toHaveLength(1);
        expect(tracked.openLive).toHaveBeenCalledTimes(2);
      } finally {
        hung.resolve(1);
        done.resolve();
      }
    });

    it.each([false, true])(
      'does not replay a committed flush whose done promise is lost (new event: %s)',
      async (queueMore) => {
        // Only the explicitly queued event should exercise the retry path.
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        const tracked = await trackLiveDatabase();
        await trace.setDeepTraceEnabled(true);
        const { committed, resume } = withholdNextCommit(tracked.database);
        trace.recordDeepTraceEvent('test.committed', undefined, { flush: true });
        try {
          await committed;
          expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(true);
          if (queueMore) trace.recordDeepTraceEvent('test.queued_after_commit');
          await vi.advanceTimersByTimeAsync(10_000);
          expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
            flushing: false,
            pendingEventCount: queueMore ? 1 : 0,
            lastFailure: { stage: 'flush', errorName: 'TimeoutError' },
          });
          await vi.advanceTimersByTimeAsync(1_000);
          await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(false));
          expect(tracked.openLive).toHaveBeenCalledTimes(queueMore ? 2 : 1);
          const { events, stats } = await trace.readDeepTraceSnapshot();
          expect(
            events.filter(({ name }) => name.startsWith('test.')).map(({ name }) => name)
          ).toEqual(
            queueMore ? ['test.committed', 'test.queued_after_commit'] : ['test.committed']
          );
          expect(stats.eventCount).toBe(events.length);
          expect(tracked.openLive).toHaveBeenCalledTimes(2);
        } finally {
          resume();
        }
      }
    );

    it('keeps a new session event after a mixed-session flush loses its completion signal', async () => {
      const tracked = await trackLiveDatabase();
      await trace.setDeepTraceEnabled(true);
      // Raise the old session's sequence before bringing both sessions into one batch.
      for (let i = 0; i < 8; i += 1) trace.recordDeepTraceEvent('test.old_session');
      const old = withholdNextCommit(tracked.database);
      trace.recordDeepTraceEvent('test.before_stop', undefined, { flush: true });
      let mixed: ReturnType<typeof withholdNextCommit> | undefined;
      try {
        await old.committed;
        trace.recordDeepTraceEvent('test.queued_before_stop');
        await trace.setDeepTraceEnabled(false);
        const enabling = trace.setDeepTraceEnabled(true);
        await vi.waitFor(() => expect(trace.getDeepTraceRuntimeStatus()).toBe('recording'));
        mixed = withholdNextCommit(tracked.database);
        old.resume();
        await mixed.committed;
        await vi.advanceTimersByTimeAsync(10_000);
        await expect(enabling).resolves.toBe(true);
        expect(trace.getDeepTraceHealthSnapshot().lastFailure).toMatchObject({
          stage: 'flush',
          errorName: 'TimeoutError',
        });
        trace.recordDeepTraceEvent('test.new_session');
        await vi.advanceTimersByTimeAsync(1_000);
        await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(false));
        const { events } = await trace.readDeepTraceSnapshot();
        const beforeStop = events.find(({ name }) => name === 'test.queued_before_stop');
        const afterRestart = events.filter(({ name }) => name === 'test.new_session');
        expect(beforeStop).toBeDefined();
        expect(afterRestart).toHaveLength(1);
        expect(afterRestart[0]!.sessionId).not.toBe(beforeStop!.sessionId);
        expect(afterRestart[0]!.sequence).toBeLessThan(beforeStop!.sequence);
      } finally {
        old.resume();
        mixed?.resume();
      }
    });

    it('finishes an activation abandoned by opt-out and closes its late handle once', async () => {
      const resumeOpen = await hangNextOpen();
      const settled = vi.fn();
      void trace.setDeepTraceEnabled(true).then(settled, settled);
      await trace.setDeepTraceEnabled(false);
      await expect(trace.setDeepTraceEnabled(true)).resolves.toBe(true);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledExactlyOnceWith(false);
      await resumeOpen();
      expect(trace.getDeepTraceRuntimeStatus()).toBe('recording');
      expect(trace.getDeepTraceHealthSnapshot().lastFailure).toBeNull();
    });

    it('keeps the memory tail after repeated open timeouts exhaust the retry budget', async () => {
      const tracked = await trackLiveDatabase();
      await trace.setDeepTraceEnabled(true);
      tracked.openLive.mockImplementation(() => deferred<IDBPDatabase>().promise);
      forceCloseDatabase(unwrap(tracked.database) as never);
      trace.recordDeepTraceEvent('test.before_retry_exhaustion', undefined, { flush: true });
      await vi.advanceTimersByTimeAsync(37_000); // Three 10 s timeouts and 1 / 2 / 4 s backoffs.
      expect(tracked.openLive).toHaveBeenCalledTimes(4);
      expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
        status: 'memory-only',
        flushing: false,
        pendingEventCount: 0,
        lastFailure: { stage: 'flush', errorName: 'TimeoutError' },
      });
      trace.recordDeepTraceEvent('test.after_retry_exhaustion');
      expect(trace.readDeepTraceMemorySnapshot().events.map(({ name }) => name)).toEqual(
        expect.arrayContaining(['test.before_retry_exhaustion', 'test.after_retry_exhaustion'])
      );
    });

    it.each(['open', 'write'])(
      'degrades to memory-only when activation wedges during %s',
      async (phase) => {
        const resumeOpen = phase === 'open' ? await hangNextOpen() : undefined;
        const abort = vi.spyOn(IDBTransaction.prototype, 'abort');
        const put =
          phase === 'write'
            ? vi.spyOn(IDBObjectStore.prototype, 'put').mockReturnValueOnce(new IDBRequest())
            : undefined;
        const enabled = vi.fn();
        void trace.setDeepTraceEnabled(true).then(enabled, enabled);
        if (put) await vi.waitFor(() => expect(put).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(10_000);
        expect(enabled).toHaveBeenCalledWith(true);
        expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
          status: 'memory-only',
          lastFailure: { stage: 'activation', errorName: 'TimeoutError' },
        });
        if (phase === 'write') expect(abort).toHaveBeenCalledOnce();
        await resumeOpen?.();
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        foreground();
        await nextTurn();
        expect(mocks.openDB).toHaveBeenCalledOnce();
        expect(trace.getDeepTraceRuntimeStatus()).toBe('memory-only');
      }
    );

    const exhaustWrites = async (operation: 'add' | 'put' = 'add') => {
      expect(await trace.setDeepTraceEnabled(true)).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000); // Prime the initial route sample.
      await trace.readDeepTraceSnapshot();
      const write = IDBObjectStore.prototype[operation];
      const failedWrite = vi.spyOn(IDBObjectStore.prototype, operation);
      failedWrite.mockImplementation(function (this: IDBObjectStore, value, key) {
        const affected =
          operation === 'add' ? this.name === 'events' : this.name === 'meta' && key === 'stats';
        return affected ? failStoreWrite.call(this) : write.call(this, value, key);
      });
      trace.recordDeepTraceEvent('test.failed_batch', undefined, { flush: true });
      for (const [attempt, delay] of [1_000, 2_000, 4_000].entries()) {
        await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(false), {
          interval: 1,
        });
        expect(trace.getDeepTraceRuntimeStatus()).toBe('recording');
        await vi.advanceTimersByTimeAsync(delay - 50);
        expect(failedWrite).toHaveBeenCalledTimes(attempt + 1);
        await vi.advanceTimersByTimeAsync(50);
      }
      await vi.waitFor(() => expect(trace.getDeepTraceRuntimeStatus()).toBe('memory-only'));
      expect(failedWrite).toHaveBeenCalledTimes(4);
      return failedWrite;
    };

    it.each(['add', 'put'] as const)('recovers on foreground after %s failure', async (op) => {
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      const tracked = await trackLiveDatabase();
      const failedWrite = await exhaustWrites(op);
      const before = await trace.readDeepTraceSnapshot();
      const failureKey = trace.DEEP_TRACE_FAILURE_KEY;
      expect(trace.getDeepTraceHealthSnapshot().lastFailure).toMatchObject({
        stage: 'flush',
        errorName: 'UnknownError',
      });
      trace.recordDeepTraceEvent('test.memory_only', undefined, { flush: true });
      const sessionId = trace.readDeepTraceMemorySnapshot().events.at(-1)?.sessionId;
      const pageShow = () => window.dispatchEvent(new Event('pageshow'));
      const visibilityChange = () => document.dispatchEvent(new Event('visibilitychange'));
      pageShow(); // Initial pageshow is not a foreground return.
      visibility.mockReturnValue('hidden');
      visibilityChange();
      pageShow(); // Nor is pageshow while hidden.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(failedWrite).toHaveBeenCalledTimes(4);

      visibility.mockReturnValue('visible');
      pageShow();
      visibilityChange();
      await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(false));
      expect(trace.getDeepTraceRuntimeStatus()).toBe('memory-only');
      expect(failedWrite).toHaveBeenCalledTimes(5);
      const failure = window.localStorage.getItem(failureKey);
      pageShow();
      visibilityChange();
      trace.recordDeepTraceEvent('test.still_memory_only', undefined, { flush: true });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(failedWrite).toHaveBeenCalledTimes(5);
      expect(trace.getDeepTraceRuntimeStatus()).toBe('memory-only');
      expect(window.localStorage.getItem(failureKey)).toBe(failure);
      expect(await trace.readDeepTraceSnapshot()).toEqual(before);

      failedWrite.mockRestore();
      visibility.mockReturnValue('hidden');
      visibilityChange();
      forceCloseDatabase(unwrap(tracked.database) as never);
      tracked.openLive.mockClear();
      const add = vi.spyOn(IDBObjectStore.prototype, 'add');
      visibility.mockReturnValue('visible');
      visibilityChange();
      await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(false));
      expect(trace.getDeepTraceRuntimeStatus()).toBe('recording');
      expect(tracked.openLive).toHaveBeenCalledOnce();
      expect(add).toHaveBeenCalledOnce();
      expect(await trace.readDeepTraceSnapshot()).toEqual({ ...before, status: 'recording' });
      expect(window.localStorage.getItem(failureKey)).toBe(failure);
      trace.recordDeepTraceEvent('test.after_recovery', undefined, { flush: true });
      await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(false));

      dispose();
      await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(false));
      vi.resetModules();
      trace = await import('./deepTrace');
      dispose = trace.initializeDeepTraceRecorder();
      expect(await trace.setDeepTraceEnabled(true)).toBe(true);
      const { events } = await trace.readDeepTraceSnapshot();
      expect(events.filter(({ name }) => name.startsWith('test.'))).toEqual([
        expect.objectContaining({ name: 'test.after_recovery', sessionId }),
      ]);
      expect(window.localStorage.getItem(failureKey)).toBe(failure);
    });

    it('stays memory-only when the persisted opt-in cannot be read as the probe opens', async () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      (await exhaustWrites()).mockRestore();
      const { openDB } = await vi.importActual<typeof import('idb')>('idb');
      const db = await openDB(trace.DEEP_TRACE_DB_NAME);
      const opening = deferred<IDBPDatabase>();
      mocks.openDB.mockReturnValueOnce(opening.promise);
      foreground();
      await nextTurn();
      expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(true);
      vi.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
        throw new DOMException('Synthetic storage read failure', 'SecurityError');
      });
      opening.resolve(db);
      await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(false));
      expect(trace.getDeepTraceEnabled()).toBe(true);
      expect(trace.getDeepTraceRuntimeStatus()).toBe('memory-only');
      trace.recordDeepTraceEvent('test.after_skipped_probe', undefined, { flush: true });
      expect((await trace.readDeepTraceSnapshot()).events.map(({ name }) => name)).not.toContain(
        'test.after_skipped_probe'
      );
    });

    it('does not repopulate the live ring after an independent wipe while recovery is opening', async () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      (await exhaustWrites()).mockRestore();
      const { openDB } = await vi.importActual<typeof import('idb')>('idb');
      const db = await openDB(trace.DEEP_TRACE_DB_NAME);
      const otherTab = await openDB(trace.DEEP_TRACE_DB_NAME);
      const opening = deferred<IDBPDatabase>();
      mocks.openDB.mockReturnValueOnce(opening.promise);
      foreground();
      try {
        await nextTurn();
        expect(trace.getDeepTraceRuntimeStatus()).toBe('memory-only');
        trace.recordDeepTraceEvent('test.during_probe', undefined, { flush: true });
        const wipe = otherTab.transaction(['events', 'meta'], 'readwrite');
        await Promise.all([
          wipe.objectStore('events').clear(),
          wipe.objectStore('meta').clear(),
          wipe.done,
        ]);
        opening.resolve(db);
        await vi.waitFor(() => expect(trace.getDeepTraceRuntimeStatus()).toBe('recording'));
        expect(await otherTab.getAll('events')).toEqual([]);
        expect(await otherTab.get('meta', 'stats')).toBeUndefined();
        expect(trace.readDeepTraceMemorySnapshot().events.map(({ name }) => name)).toContain(
          'lifecycle.pageshow'
        );
      } finally {
        opening.resolve(db);
        otherTab.close();
      }
    });

    it('rolls back the probe when delete throws in the live write scope', async () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
      (await exhaustWrites()).mockRestore();
      const before = await trace.readDeepTraceSnapshot();
      const deleteEvent = IDBObjectStore.prototype.delete;
      const deleteSpy = vi.spyOn(IDBObjectStore.prototype, 'delete');
      deleteSpy.mockImplementationOnce(function (this: IDBObjectStore, key) {
        if (this.transaction.objectStoreNames.contains('meta')) {
          throw new DOMException('Synthetic delete failure', 'InvalidStateError');
        }
        return deleteEvent.call(this, key);
      });
      foreground();
      await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(false));
      expect(await trace.readDeepTraceSnapshot()).toEqual(before);
    });

    it.each(['clear', 'opt-out', 'storage opt-out'])(
      'ignores the completion of a foreground write after %s',
      async (boundary) => {
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
        const tracked = await trackLiveDatabase();
        (await exhaustWrites()).mockRestore();
        const { openDB } = await vi.importActual<typeof import('idb')>('idb');
        const db = await openDB(trace.DEEP_TRACE_DB_NAME);
        const write = withholdNextCommit(db);
        tracked.openLive.mockResolvedValueOnce(db);
        foreground();
        await write.committed;
        expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
          status: 'memory-only',
          flushing: true,
        });
        if (boundary === 'clear') {
          await trace.clearDeepTrace();
          write.resume();
          await nextTurn();
          expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
            status: 'memory-only',
            lastFailure: null,
          });
          expect(trace.readDeepTraceMemorySnapshot().events).toEqual([]);
          expect((await trace.readDeepTraceSnapshot()).events).toEqual([]);
          foreground();
          await vi.waitFor(() => expect(trace.getDeepTraceRuntimeStatus()).toBe('recording'));
          expect((await trace.readDeepTraceSnapshot()).events).toEqual([]);
          const memory = trace.readDeepTraceMemorySnapshot();
          expect(memory.events.at(-1)?.name).toBe('lifecycle.pageshow');
        } else {
          if (boundary === 'opt-out') await trace.setDeepTraceEnabled(false);
          else {
            window.localStorage.removeItem(trace.DEEP_TRACE_ENABLED_KEY);
            window.dispatchEvent(
              new StorageEvent('storage', {
                storageArea: window.localStorage,
                key: trace.DEEP_TRACE_ENABLED_KEY,
              })
            );
          }
          const health = trace.getDeepTraceHealthSnapshot();
          expect(health).toMatchObject({ status: 'disabled', flushing: false });
          const memory = trace.readDeepTraceMemorySnapshot();
          write.fail(new DOMException('Synthetic late completion failure', 'ConstraintError'));
          foreground();
          await nextTurn();
          expect(trace.getDeepTraceHealthSnapshot()).toEqual(health);
          expect(trace.readDeepTraceMemorySnapshot()).toEqual(memory);
        }
      }
    );

    it('reopens a force-closed live handle for a disabled snapshot', async () => {
      const tracked = await trackLiveDatabase();
      await trace.setDeepTraceEnabled(true);
      await trace.setDeepTraceEnabled(false);
      await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(false));
      forceCloseDatabase(unwrap(tracked.database) as never);
      expect(await trace.readDeepTraceSnapshot()).toMatchObject({
        status: 'disabled',
        events: expect.arrayContaining([expect.objectContaining({ name: 'trace.session.start' })]),
      });
      expect(tracked.openLive).toHaveBeenCalledTimes(2);
    });

    it('aborts a wedged readonly transaction so the next snapshot can succeed', async () => {
      const tracked = await trackLiveDatabase();
      await trace.setDeepTraceEnabled(true);
      const hung = deferred<unknown[]>();
      const abort = vi.fn();
      vi.spyOn(tracked.database, 'transaction').mockReturnValueOnce({
        abort,
        done: Promise.resolve(),
        objectStore: () => ({ getAll: () => hung.promise, get: async () => undefined }),
      } as never);
      const reading = expect(trace.readDeepTraceSnapshot()).rejects.toMatchObject({
        name: 'TimeoutError',
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await reading;
      expect(abort).toHaveBeenCalledOnce();
      expect(tracked.openLive).toHaveBeenCalledOnce();
      hung.reject(new DOMException('Late read failure', 'UnknownError'));
      expect((await trace.readDeepTraceSnapshot()).events).not.toHaveLength(0);
      expect(tracked.openLive).toHaveBeenCalledTimes(2);
    });

    it('finishes a queued live wipe after the caller times out, without wiping new events', async () => {
      const tracked = await trackLiveDatabase();
      await trace.setDeepTraceEnabled(true);
      trace.recordDeepTraceEvent('test.before_clear');
      expect((await trace.readDeepTraceSnapshot()).events.map(({ name }) => name)).toContain(
        'test.before_clear'
      );

      const lock = tracked.database.transaction('events', 'readwrite');
      const store = unwrap(lock).objectStore('events');
      let held = true;
      const hold = () => {
        if (held) store.count().onsuccess = hold;
      };
      hold();
      const settled = vi.fn();
      void trace.clearDeepTrace().then(settled, settled);
      try {
        // The archive read is queued after its wipe. Let that side settle before jumping time.
        expect(await trace.readAbnormalDeepTraceSnapshot()).toBeNull();
        await vi.advanceTimersByTimeAsync(9_999);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ name: 'TimeoutError', message: 'Deep trace clear timed out' })
        );
        trace.recordDeepTraceEvent('test.after_clear_timeout', undefined, { flush: true });
        await vi.advanceTimersByTimeAsync(2_000);
        expect(tracked.openLive).toHaveBeenCalledTimes(2);
        expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(true);
      } finally {
        held = false;
        await lock.done;
      }
      const { events } = await trace.readDeepTraceSnapshot();
      expect(events.map(({ name }) => name).filter((name) => name.startsWith('test.'))).toEqual([
        'test.after_clear_timeout',
      ]);
    });

    it('releases both a wedged live clear transaction and a wedged archive export', async () => {
      const tracked = await trackLiveDatabase();
      await trace.setDeepTraceEnabled(true);
      const resumeArchive = await hangNextOpen();
      const exporting = expect(trace.readAbnormalDeepTraceSnapshot()).rejects.toMatchObject({
        name: 'TimeoutError',
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await exporting;
      expect(await trace.readAbnormalDeepTraceSnapshot()).toBeNull();
      await resumeArchive();

      const abort = vi.fn();
      vi.spyOn(tracked.database, 'transaction').mockReturnValueOnce({
        abort,
        done: Promise.resolve(),
        objectStore: () => ({ clear: () => deferred<void>().promise, put: async () => undefined }),
      } as never);
      const clearing = expect(trace.clearDeepTrace()).rejects.toMatchObject({
        name: 'TimeoutError',
        message: 'Deep trace clear timed out',
      });
      expect(await trace.readAbnormalDeepTraceSnapshot()).toBeNull();
      await vi.advanceTimersByTimeAsync(10_000);
      await clearing;
      expect(abort).not.toHaveBeenCalled();
      await trace.clearDeepTrace();
      expect(tracked.openLive).toHaveBeenCalledTimes(2);
      expect((await trace.readDeepTraceSnapshot()).events).toEqual([]);
      expect(await trace.readAbnormalDeepTraceSnapshot()).toBeNull();
    });

    it('keeps cleared ring stats when Clear joins an activation waiting for open', async () => {
      const db = await seedLiveRing(trace.DEEP_TRACE_MAX_EVENTS);
      const opening = deferred<IDBPDatabase>();
      mocks.openDB.mockReturnValueOnce(opening.promise);
      try {
        const enabling = trace.setDeepTraceEnabled(true);
        const clearing = trace.clearDeepTrace();
        opening.resolve(db);
        await Promise.all([enabling, clearing]);
        trace.recordDeepTraceEvent('test.after_startup_clear', undefined, { flush: true });
        expect(await trace.readDeepTraceSnapshot()).toMatchObject({
          stats: { eventCount: 1 },
          events: [expect.objectContaining({ name: 'test.after_startup_clear' })],
        });
      } finally {
        opening.resolve(db);
      }
    });

    it.each(['closed', 'timed out'])(
      'retries activation when a reused opener is %s',
      async (failure) => {
        const tracked = await trackLiveDatabase();
        let reading: PromiseLike<unknown> | undefined;
        if (failure === 'closed') {
          await trace.readDeepTraceSnapshot();
          forceCloseDatabase(unwrap(tracked.database) as never);
        } else {
          tracked.openLive.mockReturnValueOnce(deferred<IDBPDatabase>().promise);
          reading = expect(trace.readDeepTraceSnapshot()).rejects.toMatchObject({
            name: 'TimeoutError',
          });
          await vi.waitFor(() => expect(tracked.openLive).toHaveBeenCalledOnce());
        }
        const enabling = trace.setDeepTraceEnabled(true);
        if (reading) {
          await vi.advanceTimersByTimeAsync(10_000);
          await reading;
        }
        await expect(enabling).resolves.toBe(true);
        expect(trace.getDeepTraceRuntimeStatus()).toBe('recording');
        expect(tracked.openLive).toHaveBeenCalledTimes(2);
      }
    );

    it('finishes the Debug Mode off wipe when the live opener resolves at 12 s', async () => {
      const { DEBUG_MODE_KEY, setDebugModeEnabled } = await import('./debugMode');
      const { buildDiagnosticsPayload } = await import('./diagnosticsExport');
      const { openDB } = await vi.importActual<typeof import('idb')>('idb');
      const db = await seedLiveRing();
      const slow = await openDB(trace.DEEP_TRACE_DB_NAME);
      const close = vi.spyOn(slow, 'close');
      const opening = deferred<IDBPDatabase>();
      mocks.openDB.mockReturnValueOnce(opening.promise);
      window.localStorage.setItem(DEBUG_MODE_KEY, '1');
      const settled = vi.fn();
      void setDebugModeEnabled(false).then(settled, settled);
      try {
        await nextTurn(); // Debug Mode off awaits opt-out before starting the wipe.
        // Let the independent archive wipe settle without advancing the open deadline.
        expect(await trace.readAbnormalDeepTraceSnapshot()).toBeNull();
        await vi.advanceTimersByTimeAsync(9_999);
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ name: 'TimeoutError' })
        );
        expect(window.localStorage.getItem(DEBUG_MODE_KEY)).toBeNull();
        expect(await db.count('events')).toBe(1);
        await vi.advanceTimersByTimeAsync(2_000);
        opening.resolve(slow);
        await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
        expect(await db.count('events')).toBe(0);
        expect((await buildDiagnosticsPayload(12_000)).deepTrace.events).toEqual([]);
      } finally {
        opening.resolve(slow);
        db.close();
      }
    });

    it('excludes retained browser traces from bug reports after Debug Mode off times out', async () => {
      const { buildBugReport } = await import('../bug-reports/bugReportPayload');
      const { MatrixEvent } = await import('matrix-js-sdk');
      const { DEBUG_MODE_KEY, setDebugModeEnabled } = await import('./debugMode');
      const db = await seedLiveRing();
      db.close();
      const tracked = await trackLiveDatabase();
      tracked.openLive.mockReturnValueOnce(deferred<IDBPDatabase>().promise);
      window.localStorage.setItem(DEBUG_MODE_KEY, '1');
      expect(trace.getDeepTraceEnabled()).toBe(false);
      const disabling = expect(setDebugModeEnabled(false)).rejects.toMatchObject({
        name: 'TimeoutError',
      });
      await nextTurn();
      expect(await trace.readAbnormalDeepTraceSnapshot()).toBeNull();
      await vi.advanceTimersByTimeAsync(10_000);
      await disabling;
      expect(window.localStorage.getItem(DEBUG_MODE_KEY)).toBeNull();

      const mx = {
        getSafeUserId: () => '@alice:example.com',
        getDeviceId: () => 'DEVICE',
        getHomeserverUrl: () => 'https://example.com',
        getSyncState: () => 'SYNCING',
      };
      const event = new MatrixEvent({
        event_id: '$reported',
        type: 'm.room.message',
        content: { body: 'Reported message' },
      });
      const room = {
        roomId: '!room:example.com',
        name: 'Lobby',
        getTimelineForEvent: () => null,
        getLiveTimeline: () => ({ getEvents: () => [event], getState: () => undefined }),
        getMembers: () => [],
      };
      const report = await buildBugReport(mx as never, room as never, event);
      expect(report.client.platform).toBe('web');
      expect(report.diagnostics.deepTrace).toMatchObject({ status: 'disabled', events: [] });
      expect(tracked.openLive).toHaveBeenCalledOnce();
      // IndexedDB now works on a fresh connection, and the old data is still on disk.
      expect((await trace.readDeepTraceSnapshot()).events).toContainEqual(
        expect.objectContaining({ name: 'test.seeded' })
      );
      expect(tracked.openLive).toHaveBeenCalledTimes(2);
    });

    it('does not wipe a post-clear write when the old live opener resolves late', async () => {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      const tracked = await trackLiveDatabase();
      await trace.setDeepTraceEnabled(true);
      const { openDB } = await vi.importActual<typeof import('idb')>('idb');
      const slow = await openDB(trace.DEEP_TRACE_DB_NAME);
      const close = vi.spyOn(slow, 'close');
      unwrap(tracked.database).dispatchEvent(new IDBVersionChangeEvent('versionchange'));
      const opening = deferred<IDBPDatabase>();
      tracked.openLive.mockReturnValueOnce(opening.promise);
      try {
        const clearing = expect(trace.clearDeepTrace()).rejects.toMatchObject({
          name: 'TimeoutError',
        });
        expect(await trace.readAbnormalDeepTraceSnapshot()).toBeNull();
        await vi.advanceTimersByTimeAsync(10_000);
        await clearing;
        await vi.advanceTimersByTimeAsync(1_000);
        trace.recordDeepTraceEvent('test.write_on_replacement', undefined, { flush: true });
        const kept = expect.objectContaining({ name: 'test.write_on_replacement' });
        expect((await trace.readDeepTraceSnapshot()).events).toContainEqual(kept);
        await vi.advanceTimersByTimeAsync(1_000);
        opening.resolve(slow);
        await vi.waitFor(() => expect(close).toHaveBeenCalledOnce());
        expect((await trace.readDeepTraceSnapshot()).events).toContainEqual(kept);
        expect(tracked.openLive).toHaveBeenCalledTimes(3);
      } finally {
        opening.resolve(slow);
      }
    });

    it('evicts a blocking live connection but ignores a late callback from it', async () => {
      const tracked = await trackLiveDatabase();
      await trace.setDeepTraceEnabled(true);
      const old = tracked.database;
      const close = vi.spyOn(old, 'close');
      const notifyVersionChange = () =>
        unwrap(old).dispatchEvent(
          new IDBVersionChangeEvent('versionchange', { oldVersion: 1, newVersion: 2 })
        );
      notifyVersionChange();
      await nextTurn();
      expect(close).toHaveBeenCalledOnce();
      trace.recordDeepTraceEvent('test.after_versionchange', undefined, { flush: true });
      expect((await trace.readDeepTraceSnapshot()).events).toContainEqual(
        expect.objectContaining({ name: 'test.after_versionchange' })
      );
      expect(tracked.openLive).toHaveBeenCalledTimes(2);

      notifyVersionChange();
      trace.recordDeepTraceEvent('test.on_replacement', undefined, { flush: true });
      expect((await trace.readDeepTraceSnapshot()).events).toContainEqual(
        expect.objectContaining({ name: 'test.on_replacement' })
      );
      expect(tracked.openLive).toHaveBeenCalledTimes(2);
      expect(close).toHaveBeenCalledOnce();
      expect(trace.getDeepTraceHealthSnapshot().lastFailure).toBeNull();
    });
  });

  describe('with a preserved crash', () => {
    const storage = window.localStorage;
    const preCrash = {
      schemaVersion: 1,
      sessionId: 'previous-trace',
      sequence: 1,
      at: 10_000,
      monotonicMs: 100,
      name: 'test.pre_crash',
    };
    let live: IDBPDatabase;
    let dispose: () => void;
    let stopFlight: () => void;
    let exportPayload: typeof import('./diagnosticsExport').buildDiagnosticsPayload;
    let abnormalKey: string;

    const markCrash = (sessionId: string, at: number) => {
      storage.setItem(
        abnormalKey,
        JSON.stringify({
          schemaVersion: 1,
          buildVersion: 'test',
          sessionId,
          startedAt: at,
          lastBeatAt: at,
          detectedAt: at + 1_000,
          startupGapMs: 1_000,
          route: 'home',
          hasThreadId: false,
          visibility: 'visible',
          voiceCapture: 'inactive',
          expectedEndAt: null,
          endReason: null,
          events: [],
        })
      );
    };

    const stallArchiveOpen = async () => {
      const { openDB } = await vi.importActual<typeof import('idb')>('idb');
      let resumeOpen!: () => void;
      const stalled = new Promise<void>((resolve) => {
        resumeOpen = resolve;
      });
      const openArchive = vi.fn(async (...args: Parameters<typeof openDB>) => {
        await stalled;
        return openDB(...args);
      });
      mocks.openDB.mockImplementation((...args: Parameters<typeof openDB>) =>
        args[0] === trace.DEEP_TRACE_ABNORMAL_DB_NAME ? openArchive(...args) : openDB(...args)
      );
      return { openArchive, resumeOpen };
    };

    beforeEach(async () => {
      vi.stubGlobal('indexedDB', new IDBFactory());
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      storage.clear();
      const flight = await import('./flightRecorder');
      abnormalKey = flight.FLIGHT_RECORDER_ABNORMAL_KEY;
      ({ buildDiagnosticsPayload: exportPayload } = await import('./diagnosticsExport'));
      markCrash('first-crash', preCrash.at);
      stopFlight = flight.installFlightRecorder(storage);
      const actual = await vi.importActual<typeof import('idb')>('idb');
      live = await actual.openDB(trace.DEEP_TRACE_DB_NAME, 1, {
        upgrade(db) {
          db.createObjectStore('events', { autoIncrement: true });
          db.createObjectStore('meta');
        },
      });
      await live.add('events', { ...preCrash, bytes: JSON.stringify(preCrash).length });
      dispose = trace.initializeDeepTraceRecorder(storage);
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await trace.setDeepTraceEnabled(false);
      dispose();
      stopFlight();
      live.close();
      vi.unstubAllGlobals();
    });

    it('activates, exports and clears while an old tab keeps its v1 connection open', async () => {
      await expect(trace.setDeepTraceEnabled(true)).resolves.toBe(true);
      const payload = await exportPayload(11_000);
      expect(payload.deepTrace).toMatchObject({
        status: 'recording',
        events: expect.arrayContaining([preCrash]),
      });
      expect(payload.deepTraceAbnormal).toMatchObject({
        abnormalSessionId: 'first-crash',
        events: [preCrash],
      });
      await trace.clearDeepTrace();
      expect(await live.count('events')).toBe(0);
      expect(await trace.readAbnormalDeepTraceSnapshot()).toBeNull();
    });

    it('wipes both stores on Debug Mode off after the archive connection closes', async () => {
      const { DEBUG_MODE_KEY, setDebugModeEnabled } = await import('./debugMode');
      const { openDB } = await vi.importActual<typeof import('idb')>('idb');
      let archive: IDBPDatabase | undefined;
      const openArchive = vi.fn(async (...args: Parameters<typeof openDB>) => {
        archive = await openDB(...args);
        return archive;
      });
      mocks.openDB.mockImplementation((...args: Parameters<typeof openDB>) =>
        args[0] === trace.DEEP_TRACE_ABNORMAL_DB_NAME ? openArchive(...args) : openDB(...args)
      );
      storage.setItem(DEBUG_MODE_KEY, '1');
      await trace.setDeepTraceEnabled(true);
      expect((await trace.readAbnormalDeepTraceSnapshot())?.events).toEqual([preCrash]);
      expect(await live.count('events')).toBeGreaterThan(0);
      forceCloseDatabase(unwrap(archive!) as never);

      await expect(setDebugModeEnabled(false)).resolves.toBe(true);

      expect(storage.getItem(DEBUG_MODE_KEY)).toBeNull();
      expect(openArchive).toHaveBeenCalledTimes(2);
      expect(await live.count('events')).toBe(0);
      expect(await archive!.count('events')).toBe(0);
      expect(await archive!.count('meta')).toBe(0);
    });

    it('aborts a wedged live archive read and preserves the crash on a fresh connection', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const tracked = await trackLiveDatabase();
      const aborted = vi.fn();
      let holdReadLock = true;
      const stalled = vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementationOnce(function (
        this: IDBObjectStore
      ) {
        this.transaction.addEventListener('abort', aborted, { once: true });
        // Keep the real readonly transaction active while its getAll never settles.
        const hold = () => {
          if (holdReadLock) this.count().onsuccess = hold;
        };
        hold();
        return new IDBRequest();
      });
      const enabling = trace.setDeepTraceEnabled(true);
      try {
        await vi.waitFor(() => expect(stalled).toHaveBeenCalledOnce());
        const close = vi.spyOn(tracked.database, 'close');
        trace.recordDeepTraceEvent('test.after_stalled_archive_read', undefined, { flush: true });
        expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
          status: 'starting',
          flushing: false,
        });
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.waitFor(() => expect(aborted).toHaveBeenCalledOnce());
        expect(close).toHaveBeenCalledOnce();
        // No flush was queued behind the read, so activation needs no retry backoff.
        await expect(enabling).resolves.toBe(true);
        expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
          status: 'recording',
          flushing: false,
          lastFailure: null,
        });
        expect((await trace.readDeepTraceSnapshot()).events).toContainEqual(
          expect.objectContaining({ name: 'test.after_stalled_archive_read' })
        );
        // With the fake clock stopped, this can complete only if preservation settles.
        expect((await trace.readAbnormalDeepTraceSnapshot())?.events).toEqual([preCrash]);
        expect(tracked.openLive).toHaveBeenCalledTimes(2);
      } finally {
        holdReadLock = false;
      }
    });

    it('starts recording after both live crash snapshot attempts time out', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const reads = vi
        .spyOn(IDBObjectStore.prototype, 'getAll')
        .mockReturnValueOnce(new IDBRequest())
        .mockReturnValueOnce(new IDBRequest());
      const enabling = trace.setDeepTraceEnabled(true);
      trace.recordDeepTraceEvent('test.after_failed_preservation', undefined, { flush: true });
      await vi.waitFor(() => expect(reads).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
      expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
        status: 'starting',
        flushing: false,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(enabling).resolves.toBe(true);
      expect(reads).toHaveBeenCalledTimes(2);
      expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
        status: 'recording',
        lastFailure: { stage: 'activation', errorName: 'TimeoutError' },
      });
      expect((await trace.readDeepTraceSnapshot()).events).toContainEqual(
        expect.objectContaining({ name: 'test.after_failed_preservation' })
      );
      expect(await trace.readAbnormalDeepTraceSnapshot()).toBeNull();
    });

    it('preserves a full pre-crash ring when the live archive read loses its completion signal', async () => {
      const ringSize = 64;
      const bytes = trace.DEEP_TRACE_MAX_BYTES / ringSize;
      const ring = Array.from({ length: ringSize }, (_, index) => {
        const event = { ...preCrash, sequence: index + 1, data: { detail: '' } };
        event.data.detail = 'x'.repeat(bytes - JSON.stringify(event).length);
        return { ...event, bytes };
      });
      const seed = live.transaction(['events', 'meta'], 'readwrite');
      const events = seed.objectStore('events');
      await Promise.all([
        events.clear(),
        ...ring.map((event) => events.add(event)),
        seed.objectStore('meta').put(
          {
            eventCount: ring.length,
            byteCount: trace.DEEP_TRACE_MAX_BYTES,
            droppedEventCount: 0,
            oldestAt: preCrash.at,
            newestAt: preCrash.at,
          },
          'stats'
        ),
        seed.done,
      ]);

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const { openDB } = await vi.importActual<typeof import('idb')>('idb');
      const committed = deferred<void>();
      const delayedDone = deferred<void>();
      mocks.openDB.mockImplementationOnce(async (...args: Parameters<typeof openDB>) => {
        const db = await openDB(...args);
        const transaction = db.transaction.bind(db);
        vi.spyOn(db, 'transaction').mockImplementation((...txArgs) => {
          const tx = transaction(...txArgs);
          if (txArgs[0] !== 'events' || txArgs[1] !== 'readonly') return tx;
          void tx.done.then(committed.resolve, committed.reject);
          return {
            store: tx.store,
            abort: tx.abort.bind(tx),
            done: delayedDone.promise,
          } as typeof tx;
        });
        return db;
      });
      const enabling = trace.setDeepTraceEnabled(true);
      trace.recordDeepTraceEvent('test.startup_at_ring_capacity', undefined, { flush: true });
      try {
        await committed.promise;
        // A real read on another connection also drains any writes queued ahead of it.
        const countBeforeRetry = await live.count('events');
        await vi.advanceTimersByTimeAsync(10_000);
        await expect(enabling).resolves.toBe(true);
        const archived = await trace.readAbnormalDeepTraceSnapshot();
        expect(archived?.events.map(({ sequence }) => sequence)).toEqual(
          ring.map(({ sequence }) => sequence)
        );
        expect(archived?.stats).toMatchObject({
          eventCount: ringSize,
          byteCount: trace.DEEP_TRACE_MAX_BYTES,
          droppedEventCount: 0,
        });
        expect(countBeforeRetry).toBe(ringSize);
        const snapshot = await trace.readDeepTraceSnapshot();
        expect(snapshot.events).toContainEqual(
          expect.objectContaining({ name: 'test.startup_at_ring_capacity' })
        );
        expect(snapshot.events).not.toContainEqual(
          expect.objectContaining({ sessionId: preCrash.sessionId, sequence: 1 })
        );
      } finally {
        delayedDone.resolve();
      }
    });

    it.each([false, true])(
      'preserves the evicted pre-crash tail after a 12 s archive open (export eviction: %s)',
      async (evictOpening) => {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
        });
        const { openArchive, resumeOpen } = await stallArchiveOpen();
        const activated = vi.fn();
        const enabling = trace.setDeepTraceEnabled(true).then(activated);
        try {
          await vi.waitFor(() => expect(openArchive).toHaveBeenCalledOnce());
          await vi.waitFor(() => expect(activated).toHaveBeenCalledWith(true));
          trace.recordDeepTraceEvent('test.after_reload', undefined, { flush: true });
          expect((await trace.readDeepTraceSnapshot()).events).toContainEqual(
            expect.objectContaining({ name: 'test.after_reload' })
          );
          // Simulate eviction of the pre-crash event while the archive open is still waiting.
          await live.delete('events', 1);
          const exporting = evictOpening
            ? expect(trace.readAbnormalDeepTraceSnapshot()).rejects.toMatchObject({
                name: 'TimeoutError',
              })
            : undefined;
          await vi.advanceTimersByTimeAsync(12_000);
          await exporting;
          expect(openArchive).toHaveBeenCalledOnce();
        } finally {
          resumeOpen();
          await enabling;
        }
        expect((await trace.readAbnormalDeepTraceSnapshot())?.events).toEqual([preCrash]);
        expect(openArchive).toHaveBeenCalledTimes(evictOpening ? 2 : 1);
      }
    );

    it.each(['Clear', 'Debug Mode off'])('reports a stalled archive clear (%s)', async (action) => {
      const { DEBUG_MODE_KEY, getDebugModeEnabled, setDebugModeEnabled } =
        await import('./debugMode');
      storage.setItem(DEBUG_MODE_KEY, '1');
      const { openArchive, resumeOpen } = await stallArchiveOpen();
      try {
        await trace.setDeepTraceEnabled(true);
        await vi.waitFor(() => expect(openArchive).toHaveBeenCalledOnce());
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
        });
        const settled = vi.fn();
        const clearing = action === 'Clear' ? trace.clearDeepTrace() : setDebugModeEnabled(false);
        void clearing.then(settled, settled);

        await vi.waitFor(async () => expect(await live.count('events')).toBe(0));
        expect(settled).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(settled).toHaveBeenCalledWith(expect.objectContaining({ name: 'TimeoutError' }));
        expect(openArchive).toHaveBeenCalledOnce();
        expect(trace.readDeepTraceMemorySnapshot().events).toEqual([]);
        if (action === 'Debug Mode off') {
          expect(getDebugModeEnabled()).toBe(false);
          expect(trace.getDeepTraceRuntimeStatus()).toBe('disabled');
          expect(storage.getItem(abnormalKey)).toBeNull();
        }
      } finally {
        resumeOpen();
        expect(await trace.readAbnormalDeepTraceSnapshot()).toBeNull();
      }
    });

    it.each([false, true])(
      'eventually wipes a seeded archive after a 12 s open (export eviction: %s)',
      async (evictOpening) => {
        vi.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
        });
        const { openDB } = await vi.importActual<typeof import('idb')>('idb');
        const archive = await openDB(trace.DEEP_TRACE_ABNORMAL_DB_NAME, 1, {
          upgrade(db) {
            db.createObjectStore('events', { autoIncrement: true });
            db.createObjectStore('meta');
          },
        });
        await archive.add('events', preCrash);
        const { openArchive, resumeOpen } = await stallArchiveOpen();
        try {
          const clearing = expect(trace.clearDeepTrace()).rejects.toMatchObject({
            name: 'TimeoutError',
            message: 'Abnormal trace clear timed out',
          });
          const exporting = evictOpening
            ? expect(trace.readAbnormalDeepTraceSnapshot()).rejects.toMatchObject({
                name: 'TimeoutError',
              })
            : undefined;
          await vi.advanceTimersByTimeAsync(5_000);
          await clearing;
          await vi.advanceTimersByTimeAsync(7_000);
          await exporting;
          expect(await archive.count('events')).toBe(1);
          resumeOpen();
          await vi.waitFor(async () => expect(await archive.count('events')).toBe(0));
          expect(openArchive).toHaveBeenCalledTimes(evictOpening ? 2 : 1);
        } finally {
          resumeOpen();
          archive.close();
        }
      }
    );

    it('does not archive the clean page when the next page crashes before flushing', async () => {
      // Only the earlier, clean page wrote to the ring; the flight session is from the next page.
      markCrash('startup-crash', preCrash.at + 1_000);
      await expect(trace.setDeepTraceEnabled(true)).resolves.toBe(true);
      const payload = await exportPayload(12_000);
      expect(payload.abnormalSession?.sessionId).toBe('startup-crash');
      expect(payload.deepTrace.events).toContainEqual(preCrash);
      expect(payload.deepTraceAbnormal).toBeNull();
    });

    it('exports both persisted traces before a stalled flush completes', async () => {
      mocks.openDB.mockResolvedValueOnce(live);
      await trace.setDeepTraceEnabled(true);
      let finishAppend!: (key: number) => void;
      const append = new Promise<number>((resolve) => {
        finishAppend = resolve;
      });
      const add = vi.fn(() => append);
      vi.spyOn(unwrap(live), 'transaction').mockReturnValueOnce({
        objectStore: (name: string) =>
          name === 'events'
            ? { add, openCursor: async () => null }
            : { get: async () => undefined, put: async () => undefined },
        done: Promise.resolve(),
      } as never);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      try {
        trace.recordDeepTraceEvent('test.stalled', undefined, { flush: true });
        await vi.waitFor(() => expect(add).toHaveBeenCalledOnce());
        const exporting = exportPayload(11_000);
        await vi.advanceTimersByTimeAsync(1_000);
        const payload = await exporting;
        expect(payload.deepTrace.events).toContainEqual(preCrash);
        expect(payload.deepTraceAbnormal).toMatchObject({ events: [preCrash] });
        expect(payload.deepTraceMemory.events).toContainEqual(
          expect.objectContaining({ name: 'test.stalled' })
        );
      } finally {
        finishAppend(1);
        await trace.readDeepTraceSnapshot();
      }
    });

    it('keeps writing when a live readonly request outlasts the export deadline', async () => {
      await trace.setDeepTraceEnabled(true);
      const getAll = IDBObjectStore.prototype.getAll;
      const hung = vi.fn(() => new IDBRequest());
      vi.spyOn(IDBObjectStore.prototype, 'getAll').mockImplementation(function (
        this: IDBObjectStore,
        ...args
      ) {
        return this.transaction.db.name === trace.DEEP_TRACE_DB_NAME && !hung.mock.calls.length
          ? hung()
          : getAll.apply(this, args);
      });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const exporting = exportPayload(11_000);
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await exporting).deepTrace.status).toBe('timeout');
      expect(hung).toHaveBeenCalledOnce();
      trace.recordDeepTraceEvent('test.after_read_timeout', undefined, { flush: true });
      expect((await trace.readDeepTraceSnapshot()).events).toContainEqual(
        expect.objectContaining({ name: 'test.after_read_timeout' })
      );
    });

    it.each(['Clear', 'Debug Mode off'])(
      'clears the abnormal store during a stalled live write (%s)',
      async (action) => {
        const { setDebugModeEnabled } = await import('./debugMode');
        await trace.setDeepTraceEnabled(true);
        expect((await trace.readAbnormalDeepTraceSnapshot())?.events).toEqual([preCrash]);
        // Keep a real readwrite transaction open ahead of the recorder's next flush.
        let held = true;
        const tx = unwrap(live).transaction('events', 'readwrite');
        const hold = () => {
          if (held) tx.objectStore('events').count().onsuccess = hold;
        };
        hold();
        trace.recordDeepTraceEvent('test.stalled', undefined, { flush: true });
        await Promise.resolve();
        expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(true);
        const cleared = vi.fn();
        const clearing = (
          action === 'Clear' ? trace.clearDeepTrace() : setDebugModeEnabled(false)
        ).then(cleared);
        void clearing.catch(() => undefined);
        try {
          await vi.waitFor(async () =>
            expect(await trace.readAbnormalDeepTraceSnapshot()).toBeNull()
          );
          expect(trace.readDeepTraceMemorySnapshot().events).toEqual([]);
          expect(cleared).not.toHaveBeenCalled();
        } finally {
          held = false;
          await clearing;
        }
        expect(await live.count('events')).toBe(0);
        if (action === 'Clear') {
          vi.spyOn(Date, 'now').mockReturnValue(12_000);
          trace.recordDeepTraceEvent('test.after_clear');
          await trace.setDeepTraceEnabled(false);
          await trace.readDeepTraceSnapshot();
          dispose();
          dispose = trace.initializeDeepTraceRecorder(storage);
          await trace.setDeepTraceEnabled(true);
          expect((await trace.readDeepTraceSnapshot()).events).toContainEqual(
            expect.objectContaining({ name: 'test.after_clear' })
          );
          expect(await trace.readAbnormalDeepTraceSnapshot()).toBeNull();
        } else {
          expect(storage.getItem(abnormalKey)).toBeNull();
        }
      }
    );

    it.each(['events', 'empty', 'quota'])('handles a newer crash with %s', async (mode) => {
      await trace.setDeepTraceEnabled(true);
      expect((await trace.readAbnormalDeepTraceSnapshot())?.abnormalSessionId).toBe('first-crash');
      await trace.setDeepTraceEnabled(false);
      await trace.readDeepTraceSnapshot();
      dispose();

      const newer = { ...preCrash, at: 30_000, name: 'test.new_crash' };
      markCrash('second-crash', newer.at);
      if (mode !== 'empty')
        await live.add('events', { ...newer, bytes: JSON.stringify(newer).length });
      if (mode === 'quota') {
        const transaction = IDBDatabase.prototype.transaction;
        vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
          this: IDBDatabase,
          stores,
          txMode,
          options
        ) {
          if (this.name === trace.DEEP_TRACE_ABNORMAL_DB_NAME && txMode === 'readwrite') {
            this.close();
            throw new DOMException('quota', 'QuotaExceededError');
          }
          return transaction.call(this, stores, txMode, options);
        });
      }
      dispose = trace.initializeDeepTraceRecorder(storage);
      await expect(trace.setDeepTraceEnabled(true)).resolves.toBe(true);
      trace.recordDeepTraceEvent('test.still_recording');
      const payload = await exportPayload(31_000);
      expect(payload.abnormalSession?.sessionId).toBe('second-crash');
      expect(payload.deepTrace.status).toBe('recording');
      expect(payload.deepTrace.events).toContainEqual(
        expect.objectContaining({ name: 'test.still_recording' })
      );
      if (mode === 'events') {
        expect(payload.deepTraceAbnormal).toMatchObject({
          abnormalSessionId: 'second-crash',
          events: [newer],
        });
      } else {
        expect(payload.deepTraceAbnormal).toBeNull();
      }
      if (mode === 'quota') {
        expect(payload.deepTraceHealth.lastFailure).toMatchObject({
          stage: 'activation',
          errorName: 'QuotaExceededError',
        });
        expect((await trace.readAbnormalDeepTraceSnapshot())?.abnormalSessionId).toBe(
          'first-crash'
        );
      }
    });
  });

  it('stops retrying and records in memory while IndexedDB stays unavailable', async () => {
    const tracked = await trackLiveDatabase();
    const storage = window.localStorage;
    storage.clear();
    const dispose = trace.initializeDeepTraceRecorder(storage);
    try {
      expect(await trace.setDeepTraceEnabled(true, storage)).toBe(true);
      mocks.openDB.mockRejectedValue(new DOMException('private open failure', 'UnknownError'));
      forceCloseDatabase(unwrap(tracked.database) as never);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

      trace.recordDeepTraceEvent('test.failed_batch', undefined, { flush: true });
      await vi.waitFor(
        () => expect(trace.getDeepTraceHealthSnapshot().lastFailure).not.toBeNull(),
        { interval: 1 }
      );
      for (const [delay, opens] of [
        [1_000, 2],
        [2_000, 3],
        [4_000, 4],
      ] as const) {
        expect(trace.getDeepTraceRuntimeStatus()).toBe('recording');
        await vi.advanceTimersByTimeAsync(delay - 50);
        expect(mocks.openDB).toHaveBeenCalledTimes(opens - 1);
        await vi.advanceTimersByTimeAsync(50);
        await vi.waitFor(() => expect(mocks.openDB).toHaveBeenCalledTimes(opens), { interval: 1 });
      }
      await vi.waitFor(() => expect(trace.getDeepTraceRuntimeStatus()).toBe('memory-only'));

      trace.recordDeepTraceEvent('test.after_giving_up', undefined, { flush: true });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mocks.openDB).toHaveBeenCalledTimes(4);
      expect(trace.readDeepTraceMemorySnapshot().events.map((event) => event.name)).toEqual(
        expect.arrayContaining(['test.failed_batch', 'test.after_giving_up'])
      );
      expect(trace.getDeepTraceHealthSnapshot()).toMatchObject({
        pendingEventCount: 0,
        lastFailure: { stage: 'flush', errorName: 'UnknownError' },
      });
    } finally {
      dispose();
    }
  });

  it.each([false, true])(
    'bounds the memory tail and reports eviction (large metadata: %s)',
    async (large) => {
      mocks.openDB.mockRejectedValue(new DOMException('private storage failure', 'UnknownError'));
      const storage = window.localStorage;
      storage.clear();
      const dispose = trace.initializeDeepTraceRecorder(storage);
      try {
        await trace.setDeepTraceEnabled(true, storage);
        const data = large
          ? Object.fromEntries(
              Array.from({ length: 16 }, (_, i) => [
                `metric_${i}_${'x'.repeat(25)}`,
                Number.MAX_VALUE,
              ])
            )
          : {};
        for (let i = 0; i < 1200; i += 1)
          trace.recordDeepTraceEvent('test.bounded', { ...data, index: i });
        const snapshot = trace.readDeepTraceMemorySnapshot();
        expect(snapshot.events.length).toBeGreaterThan(0);
        expect(snapshot.events.length).toBeLessThanOrEqual(1000);
        expect(snapshot.stats.byteCount).toBeLessThanOrEqual(256 * 1024);
        expect(snapshot.stats.eventCount).toBe(snapshot.events.length);
        expect(snapshot.stats.byteCount).toBe(
          snapshot.events.reduce((total, event) => total + JSON.stringify(event).length, 0)
        );
        expect(snapshot.stats.droppedEventCount).toBeGreaterThan(0);
        expect(snapshot.events.at(-1)?.sequence).toBe(1202);
        expect(snapshot.stats.oldestAt).toBe(snapshot.events[0]!.at);
        expect(snapshot.stats.newestAt).toBe(snapshot.events.at(-1)?.at);
        expect(mocks.openDB).toHaveBeenCalledTimes(1);
      } finally {
        dispose();
      }
    }
  );

  it('does not restore a failure marker when an in-flight flush rejects during clearing', async () => {
    const tracked = await trackLiveDatabase();
    const storage = window.localStorage;
    storage.clear();
    const dispose = trace.initializeDeepTraceRecorder(storage);
    expect(await trace.setDeepTraceEnabled(true, storage)).toBe(true);

    let rejectAppend: ((reason: Error) => void) | undefined;
    const append = new Promise<never>((_resolve, reject) => {
      rejectAppend = reject;
    });
    const add = vi.fn(() => append);
    const transaction = {
      objectStore: (name: string) => (name === 'events' ? { add } : { get: async () => undefined }),
      done: Promise.resolve(),
    };
    vi.spyOn(tracked.database, 'transaction').mockReturnValueOnce(transaction as never);
    trace.recordDeepTraceEvent('test.clear_race', undefined, { flush: true });
    await vi.waitFor(() => expect(add).toHaveBeenCalledOnce());

    const clearing = trace.clearDeepTrace();
    trace.recordDeepTraceEvent('test.after_clear_boundary');
    rejectAppend?.(new DOMException('private failure detail', 'InvalidStateError'));
    await clearing;

    expect(trace.readDeepTraceMemorySnapshot().events.map((event) => event.name)).toEqual([
      'test.after_clear_boundary',
    ]);

    expect(trace.getDeepTraceHealthSnapshot().lastFailure).toBeNull();
    expect(storage.getItem(trace.DEEP_TRACE_FAILURE_KEY)).toBeNull();
    // Clearing wrote to storage, so the next flush does not wait for a retry.
    trace.recordDeepTraceEvent('test.after_clear', undefined, { flush: true });
    expect(trace.getDeepTraceHealthSnapshot().pendingEventCount).toBe(0);

    await trace.setDeepTraceEnabled(false, storage);
    dispose();
  });

  it('wipes persisted live events on Debug Mode off after the connection closes', async () => {
    const { DEBUG_MODE_KEY, setDebugModeEnabled } = await import('./debugMode');
    const tracked = await trackLiveDatabase();
    const storage = window.localStorage;
    storage.clear();
    storage.setItem(DEBUG_MODE_KEY, '1');
    let dispose = trace.initializeDeepTraceRecorder(storage);
    try {
      await trace.setDeepTraceEnabled(true, storage);
      trace.recordDeepTraceEvent('test.before_opt_out');
      expect((await trace.readDeepTraceSnapshot()).events).toContainEqual(
        expect.objectContaining({ name: 'test.before_opt_out' })
      );
      forceCloseDatabase(unwrap(tracked.database) as never);

      await expect(setDebugModeEnabled(false, { storage })).resolves.toBe(true);
      expect(storage.getItem(DEBUG_MODE_KEY)).toBeNull();
      expect(tracked.openLive).toHaveBeenCalledTimes(2);

      dispose();
      vi.resetModules();
      const reloaded = await import('./deepTrace');
      dispose = reloaded.initializeDeepTraceRecorder(storage);
      expect(await reloaded.readDeepTraceSnapshot()).toMatchObject({
        enabled: false,
        events: [],
        stats: { eventCount: 0, byteCount: 0 },
      });
    } finally {
      dispose();
    }
  });

  it('retains failure evidence when reopening a closed connection for Clear fails', async () => {
    const tracked = await trackLiveDatabase();
    const storage = window.localStorage;
    storage.clear();
    const failure = {
      at: 123,
      stage: 'flush',
      errorName: 'InvalidStateError',
    };
    storage.setItem(trace.DEEP_TRACE_FAILURE_KEY, JSON.stringify(failure));
    const dispose = trace.initializeDeepTraceRecorder(storage);

    expect(await trace.setDeepTraceEnabled(true, storage)).toBe(true);
    tracked.database.close();
    tracked.openLive.mockRejectedValueOnce(new DOMException('Could not reopen', 'UnknownError'));

    await expect(trace.clearDeepTrace()).rejects.toMatchObject({ name: 'UnknownError' });
    expect(tracked.openLive).toHaveBeenCalledTimes(2);
    expect(trace.getDeepTraceHealthSnapshot().lastFailure).toEqual(failure);
    expect(storage.getItem(trace.DEEP_TRACE_FAILURE_KEY)).toBe(JSON.stringify(failure));

    await trace.setDeepTraceEnabled(false, storage);
    dispose();
  });

  it('stays disabled if its final stop-marker flush fails after opt-out', async () => {
    const tracked = await trackLiveDatabase();
    const storage = window.localStorage;
    storage.clear();
    const dispose = trace.initializeDeepTraceRecorder(storage);
    try {
      await trace.setDeepTraceEnabled(true, storage);
      let rejectWrite!: (error: Error) => void;
      const writing = new Promise((_resolve, reject) => {
        rejectWrite = reject;
      });
      vi.spyOn(tracked.database, 'transaction').mockReturnValueOnce({
        objectStore: (name: string) =>
          name === 'events' ? { add: () => writing } : { get: async () => undefined },
        done: Promise.resolve(),
      } as never);
      await trace.setDeepTraceEnabled(false, storage);
      rejectWrite(new DOMException('private stop failure', 'UnknownError'));
      await vi.waitFor(() => expect(trace.getDeepTraceHealthSnapshot().flushing).toBe(false));
      expect(trace.getDeepTraceRuntimeStatus()).toBe('disabled');
      expect(trace.getDeepTraceHealthSnapshot().lastFailure).toBeNull();
      trace.recordDeepTraceEvent('test.after_failed_stop');
      expect(trace.readDeepTraceMemorySnapshot().events.map((event) => event.name)).not.toContain(
        'test.after_failed_stop'
      );
      expect(await trace.setDeepTraceEnabled(true, storage)).toBe(true);
      expect(trace.getDeepTraceRuntimeStatus()).toBe('recording');
    } finally {
      dispose();
    }
  });

  it('returns an independent memory snapshot with the current capture status', async () => {
    const storage = window.localStorage;
    storage.clear();
    const dispose = trace.initializeDeepTraceRecorder(storage);
    try {
      await trace.setDeepTraceEnabled(true, storage);
      trace.recordDeepTraceEvent('test.snapshot', { count: 1 });
      const snapshot = trace.readDeepTraceMemorySnapshot();
      expect(snapshot.status).toBe('recording');
      snapshot.events.at(-1)!.data!.count = 99;
      expect(trace.readDeepTraceMemorySnapshot().events.at(-1)?.data?.count).toBe(1);
    } finally {
      dispose();
    }
  });
});
