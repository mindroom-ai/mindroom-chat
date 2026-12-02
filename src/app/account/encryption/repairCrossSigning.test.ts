import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MatrixError } from 'matrix-js-sdk';
import {
  DEFAULT_KEY_PATH,
  describeSecretStorageKey,
  KEY1_PATH,
  makeSecretStorageHttp,
  RECOVERY_KEY as KEY,
} from '../../matrix/client/secretStorageKeys.test.shared';
import { UNTRUSTED_SECRET_STORAGE_KEY } from './recoveryInput';
import { isCrossSigningMismatch, repairCrossSigning } from './repairCrossSigning';
import { CrossSigningMismatchError } from './unlockWithRecoveryKey';

const mocks = vi.hoisted(() => ({ storePrivateKey: vi.fn() }));
vi.mock('../../matrix/client/secretStorageKeys', () => ({
  storePrivateKey: mocks.storePrivateKey,
}));

/** The error the Rust crypto stack throws when secret storage holds another identity. */
const MISMATCH =
  "The public key of the imported private key doesn't match the public key that was uploaded to the server";

const makeCrypto = () => ({
  userHasCrossSigningKeys: vi.fn().mockResolvedValue(true),
  loadSessionBackupPrivateKeyFromSecretStorage: vi.fn().mockResolvedValue(undefined),
  bootstrapCrossSigning: vi.fn().mockResolvedValue(undefined),
  checkKeyBackupAndEnable: vi.fn().mockResolvedValue(null),
  bootstrapSecretStorage: vi.fn(),
  resetKeyBackup: vi.fn(),
});

const clientWith = (
  crypto: ReturnType<typeof makeCrypto> | undefined,
  server = makeSecretStorageHttp()
) =>
  ({
    getCrypto: () => crypto,
    ...server,
  }) as unknown as Parameters<typeof repairCrossSigning>[0];

const auth = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
});

describe('isCrossSigningMismatch', () => {
  it('recognizes the verified mismatch, not the wording of an arbitrary error', () => {
    expect(isCrossSigningMismatch(new CrossSigningMismatchError(MISMATCH))).toBe(true);
    expect(isCrossSigningMismatch(new Error(MISMATCH))).toBe(false);
    expect(isCrossSigningMismatch(new MatrixError({ error: MISMATCH }, 500))).toBe(false);
  });

  it('leaves other errors alone', () => {
    expect(isCrossSigningMismatch(new Error('Invalid recovery password or key.'))).toBe(false);
    expect(isCrossSigningMismatch('doesn’t match')).toBe(false);
  });
});

describe('repairCrossSigning', () => {
  it('keeps the backup key, then publishes a new identity under the same secret storage key', async () => {
    const crypto = makeCrypto();
    await repairCrossSigning(clientWith(crypto), 'key1', KEY, auth);

    expect(mocks.storePrivateKey).toHaveBeenCalledWith('key1', KEY);
    expect(crypto.bootstrapCrossSigning).toHaveBeenCalledWith({
      setupNewCrossSigning: true,
      authUploadDeviceSigningKeys: auth,
    });
    // The backup info is asked for again before the key loads against it, and the backup is
    // enabled once the new identity can trust it.
    const [refresh, enable] = crypto.checkKeyBackupAndEnable.mock.invocationCallOrder;
    const order = [
      mocks.storePrivateKey.mock.invocationCallOrder[0],
      refresh,
      crypto.loadSessionBackupPrivateKeyFromSecretStorage.mock.invocationCallOrder[0],
      crypto.bootstrapCrossSigning.mock.invocationCallOrder[0],
      enable,
    ] as number[];
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The password, the secret storage key and the backup stay as they are.
    expect(crypto.bootstrapSecretStorage).not.toHaveBeenCalled();
    expect(crypto.resetKeyBackup).not.toHaveBeenCalled();
  });

  it('still repairs the identity when secret storage holds no usable backup key', async () => {
    const crypto = makeCrypto();
    crypto.loadSessionBackupPrivateKeyFromSecretStorage.mockRejectedValue(
      new Error('missing decryption key in secret storage')
    );
    await repairCrossSigning(clientWith(crypto), 'key1', KEY, auth);

    expect(crypto.bootstrapCrossSigning).toHaveBeenCalledTimes(1);
    expect(crypto.checkKeyBackupAndEnable).toHaveBeenCalledTimes(2);
  });

  it.each(['a tampered MAC', 'a rotated default key'])(
    'refuses to cache or replace keys with %s',
    async (change) => {
      const rotated = change === 'a rotated default key';
      const description = await describeSecretStorageKey(rotated ? KEY : new Uint8Array(32));
      const server = makeSecretStorageHttp(rotated ? 'key2' : 'key1', description);
      const crypto = makeCrypto();

      await expect(
        repairCrossSigning(clientWith(crypto, server), 'key1', KEY, auth)
      ).rejects.toThrow(UNTRUSTED_SECRET_STORAGE_KEY);
      expect(server.http.authedRequest.mock.calls.map(([, path]) => path)).toEqual(
        rotated ? [DEFAULT_KEY_PATH] : [DEFAULT_KEY_PATH, KEY1_PATH]
      );
      expect(mocks.storePrivateKey).not.toHaveBeenCalled();
      expect(crypto.bootstrapCrossSigning).not.toHaveBeenCalled();
    }
  );

  it('fails when publishing the new identity fails', async () => {
    const crypto = makeCrypto();
    crypto.bootstrapCrossSigning.mockRejectedValue(new Error('Authentication cancelled'));

    await expect(repairCrossSigning(clientWith(crypto), 'key1', KEY, auth)).rejects.toThrow(
      'Authentication cancelled'
    );
    // Only the refresh before the key load; the backup is not enabled for an unpublished identity.
    expect(crypto.checkKeyBackupAndEnable).toHaveBeenCalledTimes(1);
    // The unpublished keys this session now holds give way to the server's identity.
    expect(crypto.userHasCrossSigningKeys).toHaveBeenCalledWith('@me:example.org', true);
  });

  it('fails without a crypto module', async () => {
    await expect(repairCrossSigning(clientWith(undefined), 'key1', KEY, auth)).rejects.toThrow();
  });
});
