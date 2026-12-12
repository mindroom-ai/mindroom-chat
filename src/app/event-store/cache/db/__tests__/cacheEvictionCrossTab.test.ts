import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  disposeEvictionProofChannel,
  getEvictionProof,
  invalidateEvictionProof,
  revokeEvictionSession,
} from '../cacheEvictionProof';
import * as store from '../index';

const session = 'eviction-cross-tab';
const roomId = 'cold-room';
const mxcUri = 'mxc://test/attachment';

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  store.resetCacheStoreForTesting();
});
afterEach(() => {
  store.__resetEvictionForTests();
  store.__setCacheStoreByteBudgetForTests(undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('does not reopen the invalidation channel after HMR disposal', () => {
  const close = vi.spyOn(BroadcastChannel.prototype, 'close');
  const openChannel = vi.fn(class extends BroadcastChannel {});
  vi.stubGlobal('BroadcastChannel', openChannel);
  invalidateEvictionProof(session);

  disposeEvictionProofChannel();
  expect(close).toHaveBeenCalledOnce();
  revokeEvictionSession(session);
  invalidateEvictionProof(session);
  expect(openChannel).toHaveBeenCalledOnce();
});

it.each(['manual clear', 'automatic media eviction', 'automatic whole-room eviction'] as const)(
  'invalidates a sibling tab pressure proof after %s',
  async (kind) => {
    await store.putCachedAttachment(
      session,
      { mxcUri, bytes: new ArrayBuffer(2000), mimeType: 'image/png' },
      { roomId, essential: kind === 'automatic whole-room eviction' }
    );
    if (kind === 'manual clear') await store.noteRoomOpened(session, roomId);
    else store.setEvictionDownloadingRoomIds(session, [roomId]);
    store.__setCacheStoreByteBudgetForTests(1000);
    expect((await store.runCacheEvictionIfOverBudget(session)).underPressure).toBe(true);

    const transaction = vi.spyOn(IDBDatabase.prototype, 'transaction');
    expect((await store.runCacheEvictionIfOverBudget(session)).underPressure).toBe(true);
    expect(transaction).not.toHaveBeenCalled();

    // Both tabs share IndexedDB and BroadcastChannel, but not leases or volatile protection.
    vi.resetModules();
    const otherTab = await import('../index');
    try {
      if (kind === 'manual clear') {
        expect(await otherTab.clearRoomCachedContent(session, roomId)).toBe(2000);
      } else {
        otherTab.__setCacheStoreByteBudgetForTests(1000);
        expect(await otherTab.runCacheEvictionIfOverBudget(session)).toMatchObject({
          evictedMxcUris: kind === 'automatic media eviction' ? [mxcUri] : [],
          evictedRoomIds: kind === 'automatic whole-room eviction' ? [roomId] : [],
          underPressure: false,
        });
      }
      await vi.waitFor(() => expect(getEvictionProof(session)).toBeUndefined());
      expect(await store.runCacheEvictionIfOverBudget(session)).toMatchObject({
        bytesBefore: 0,
        bytesAfter: 0,
        underPressure: false,
      });
    } finally {
      otherTab.__resetEvictionForTests();
    }
  }
);
