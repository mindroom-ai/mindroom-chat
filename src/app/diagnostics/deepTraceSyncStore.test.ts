// @vitest-environment jsdom

import 'fake-indexeddb/auto';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { createClient, type MatrixClient } from 'matrix-js-sdk';
import { IndexedDBStore } from 'matrix-js-sdk/lib/store/indexeddb';
import { LocalIndexedDBStoreBackend } from 'matrix-js-sdk/lib/store/indexeddb-local-backend';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearDeepTrace,
  initializeDeepTraceRecorder,
  setDeepTraceEnabled,
  startSyncStoreSaveTrace,
} from './deepTrace';
import { buildDiagnosticsPayload } from './diagnosticsExport';

const SAVE_EVENT = 'storage.sync_store.saved';

const exportedSaves = async () => {
  const payload = await buildDiagnosticsPayload(Date.now());
  return payload.deepTrace.events.filter(({ name }) => name === SAVE_EVENT);
};

describe('Matrix IndexedDB snapshot save trace', () => {
  let dispose: () => void;
  let store: IndexedDBStore;
  let backend: LocalIndexedDBStoreBackend;
  let client: MatrixClient;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    dispose = initializeDeepTraceRecorder(localStorage);
    await clearDeepTrace();
    store = new IndexedDBStore({ indexedDB: new IDBFactory(), dbName: 'sync-save-trace' });
    if (!(store.backend instanceof LocalIndexedDBStoreBackend)) {
      throw new Error('Expected local backend');
    }
    backend = store.backend;
    backend.startSyncSaveTrace = startSyncStoreSaveTrace;
    client = createClient({ baseUrl: 'https://matrix.example', userId: '@alice:example', store });
    await store.startup();
    const emptyJoinedRoom = () => ({
      summary: { 'm.heroes': [] },
      state: { events: [] },
      timeline: { events: [], prev_batch: null },
      ephemeral: { events: [] },
      account_data: { events: [] },
      unread_notifications: {},
    });
    await store.setSyncData({
      next_batch: 'synthetic-sync-token',
      account_data: { events: [] },
      rooms: {
        join: {
          '!synthetic-joined:example': emptyJoinedRoom(),
          '!another-joined:example': emptyJoinedRoom(),
        },
        invite: { '!synthetic-invite:example': { invite_state: { events: [] } } },
        leave: {},
        knock: {},
      },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await setDeepTraceEnabled(false);
    dispose();
    await clearDeepTrace();
    client.stopClient();
    await store.destroy();
    vi.useRealTimers();
  });

  it('exports one numeric event per actual commit, only while opted in', async () => {
    await store.save();
    expect(await exportedSaves()).toEqual([]);

    await setDeepTraceEnabled(true);
    await store.save(); // Not due yet.
    expect(await exportedSaves()).toEqual([]);

    vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
    const saving = store.save();
    // The backend shares the in-flight transaction rather than doing another write.
    await Promise.all([saving, backend.syncToDatabase([])]);

    const saves = await exportedSaves();
    expect(saves.map(({ data }) => data)).toEqual([
      {
        construction_ms: expect.any(Number),
        enqueue_ms: expect.any(Number),
        settlement_ms: expect.any(Number),
        joined_rooms: 2,
      },
    ]);
  });

  it('omits a save whose write request succeeded but the transaction aborted', async () => {
    await setDeepTraceEnabled(true);
    const failed = vi.fn();
    store.on('failed', failed);
    const put = IDBObjectStore.prototype.put;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(function (
      this: IDBObjectStore,
      ...args: Parameters<IDBObjectStore['put']>
    ) {
      const request = put.apply(this, args);
      request.addEventListener('success', () => this.transaction.abort());
      return request;
    });

    await store.save();

    expect(failed).toHaveBeenCalledTimes(1);
    expect(await exportedSaves()).toEqual([]);
  });

  it.each(['restart', 'clear'] as const)('drops a save still in flight at %s', async (action) => {
    await setDeepTraceEnabled(true);
    const saving = store.save();
    if (action === 'restart') {
      await setDeepTraceEnabled(false);
      await setDeepTraceEnabled(true);
    } else {
      await clearDeepTrace();
    }
    await saving;
    expect(await exportedSaves()).toEqual([]);

    await store.save(true);
    expect(await exportedSaves()).toHaveLength(1);
  });
});
