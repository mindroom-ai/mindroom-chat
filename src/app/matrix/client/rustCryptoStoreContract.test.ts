// @vitest-environment node

import 'fake-indexeddb/auto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  DeviceId,
  OlmMachine,
  StoreHandle,
  UserId,
  initAsync,
} from '@matrix-org/matrix-sdk-crypto-wasm';
import { RustCrypto } from 'matrix-js-sdk/lib/rust-crypto/rust-crypto';
import { skipEmptyCryptoSyncs } from './skipEmptyCryptoSyncs';

describe('matrix-sdk-crypto-wasm IndexedDB contract', () => {
  beforeAll(async () => {
    await initAsync();
  });

  it('creates only the main database when MindRoom opens a passwordless store', async () => {
    const prefix = 'mindroom-crypto-contract';

    const handle = await StoreHandle.open(prefix, undefined);

    try {
      await expect(indexedDB.databases()).resolves.toEqual([
        {
          name: `${prefix}::matrix-sdk-crypto`,
          version: expect.any(Number),
        },
      ]);
    } finally {
      handle.free();
    }
  });

  it('saves the account once instead of twice for two identical empty syncs', async () => {
    const handle = await StoreHandle.open('mindroom-quiet-crypto-contract', undefined);
    const machine = await OlmMachine.initFromStore(
      new UserId('@owner:example.org'),
      new DeviceId('DEVICE'),
      handle
    );
    const put = vi.spyOn(IDBObjectStore.prototype, 'put');
    const accountSaves = () => put.mock.calls.filter(([, key]) => key === 'account').length;
    const crypto = Object.create(RustCrypto.prototype) as RustCrypto;
    Object.assign(crypto, { olmMachine: machine });
    const changes = { toDeviceEvents: [], oneTimeKeysCounts: { signed_curve25519: 50 } };
    try {
      await crypto.processSyncChanges(changes);
      await crypto.processSyncChanges(changes);
      expect(accountSaves()).toBe(2);

      skipEmptyCryptoSyncs(crypto);
      put.mockClear();
      await crypto.processSyncChanges(changes);
      await crypto.processSyncChanges(changes);
      expect(accountSaves()).toBe(1);
    } finally {
      put.mockRestore();
      machine.close();
      handle.free();
    }
  });
});
