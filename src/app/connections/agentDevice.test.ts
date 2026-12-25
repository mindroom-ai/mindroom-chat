import type { MatrixClient } from 'matrix-js-sdk';
import { createStore } from 'jotai';
import { expect, it, vi } from 'vitest';
import { decryptRoomKeyExport } from '../matrix/encryption/roomKeyExport';
import { recoveryDialogAtom } from '../navigation/recoveryDialog';
import { settingsModalAtom } from '../navigation/settingsModal';
import { SettingsPages } from '../navigation/settingsPages';
import { deferred } from '../threads/open/test-utils/deferred';
import { translateFromEn } from '../../test/utils/i18n';
import { createAgentDeviceHost } from './agentDevice';

function session({ keys = true, crossSigning = true, storageKey = true, json = '[]' } = {}) {
  const user = '@alice:example.com';
  const store = createStore();
  const crypto = {
    getCrossSigningStatus: async () => ({
      publicKeysOnDevice: crossSigning,
      privateKeysCachedLocally: { masterKey: keys, selfSigningKey: keys, userSigningKey: keys },
    }),
    getUserDeviceInfo: async () =>
      new Map([[user, new Map([['AGENT', { getFingerprint: () => 'expected' }]])]]),
    getDeviceVerificationStatus: vi.fn(async () => ({
      signedByOwner: false,
      crossSigningVerified: false,
    })),
    crossSignDevice: vi.fn(async () => undefined),
    exportRoomKeysAsJson: async () => json,
  };
  const getDefaultKeyId = vi.fn(async (): Promise<string | null> => (storageKey ? 'key-id' : null));
  const mx = {
    getSafeUserId: () => user,
    getCrypto: () => crypto,
    secretStorage: { getDefaultKeyId },
  } as unknown as MatrixClient;
  return {
    crypto,
    store,
    getDefaultKeyId,
    host: createAgentDeviceHost(
      mx,
      () => store.set(recoveryDialogAtom, 'unlock'),
      translateFromEn,
      () => store.set(settingsModalAtom, { initialPage: SettingsPages.PrivacyPage })
    ),
  };
}

it('will not verify or recognize a device with a different fingerprint', async () => {
  const { host, crypto } = session();
  await expect(host.verify('AGENT', 'other')).rejects.toThrow(/homeserver.*different key/i);
  expect(crypto.crossSignDevice).not.toHaveBeenCalled();
  await expect(host.isVerified('AGENT', 'other')).resolves.toBe(false);
  await expect(host.isVerified('AGENT', 'expected')).resolves.toBe(false);
  await host.verify('AGENT', 'expected');
  expect(crypto.crossSignDevice).toHaveBeenCalledExactlyOnceWith('AGENT');
  await expect(host.isVerified('AGENT', 'expected')).resolves.toBe(true);
  await expect(host.isVerified('AGENT', 'other')).resolves.toBe(false);
});

it('recognizes the owner’s signature even on an unverified session', async () => {
  const { host, crypto } = session();
  crypto.getDeviceVerificationStatus.mockResolvedValue({
    signedByOwner: true,
    crossSigningVerified: false,
  });
  await expect(host.isVerified('AGENT', 'expected')).resolves.toBe(true);
});

it.each([
  ['ready', {}, true, undefined, undefined],
  ['locked', { keys: false }, false, 'unlock', undefined],
  [
    'missing a storage key',
    { keys: false, storageKey: false },
    false,
    undefined,
    SettingsPages.PrivacyPage,
  ],
  [
    'missing cross-signing',
    { keys: false, crossSigning: false },
    false,
    undefined,
    SettingsPages.PrivacyPage,
  ],
] as const)('prepares a session that is %s', async (_label, options, ready, dialog, page) => {
  const { host, store } = session(options);
  await expect(host.prepare(new AbortController().signal)).resolves.toBe(ready);
  expect(store.get(recoveryDialogAtom)).toBe(dialog);
  expect(store.get(settingsModalAtom)?.initialPage).toBe(page);
});

it('does not open recovery after leaving while checking the account', async () => {
  const { host, store, getDefaultKeyId } = session({ keys: false });
  const key = deferred<string | null>();
  getDefaultKeyId.mockReturnValueOnce(key.promise);
  const controller = new AbortController();
  const ready = host.prepare(controller.signal);
  await vi.waitFor(() => expect(getDefaultKeyId).toHaveBeenCalledOnce());
  controller.abort();
  key.resolve('key-id');
  await expect(ready).resolves.toBe(false);
  expect(store.get(recoveryDialogAtom)).toBeUndefined();
  expect(store.get(settingsModalAtom)).toBeUndefined();
});

it('splits the room-key export and encrypts each part with a fresh passphrase', async () => {
  const keys = [1, 2].map((key) => ({
    session_id: `session-${key}`,
    session_key: 'A'.repeat(6 * 1024 * 1024),
  }));
  const { host } = session({ json: JSON.stringify(keys) });
  const parts = await host.exportRoomKeys();
  expect(parts).toHaveLength(2);
  expect(new Set(parts.map(({ passphrase }) => passphrase)).size).toBe(2);
  const decrypted = await Promise.all(
    parts.map(async ({ key_file, passphrase }) => {
      expect(key_file.length).toBeLessThan(15 * 1024 * 1024);
      expect(atob(passphrase)).toHaveLength(32);
      return JSON.parse(await decryptRoomKeyExport(key_file, passphrase)) as unknown;
    })
  );
  expect(decrypted).toEqual([[keys[0]], [keys[1]]]);
}, 15_000);
