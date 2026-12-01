import { ConnectionError, MatrixError, type MatrixClient } from 'matrix-js-sdk';
import type { CryptoApi } from 'matrix-js-sdk/lib/crypto-api';
import { storePrivateKey } from '../../matrix/client/secretStorageKeys';
import { fetchKeyBackupVersion } from './keyBackupVersion';

// Thrown in English and translated when shown, so a retained error follows language changes.
export const CRYPTO_NOT_FOUND = 'Unexpected Error! Crypto object not found.';
export const NO_CROSS_SIGNING_KEYS_IN_SECRET_STORAGE =
  'Secret storage holds no cross-signing keys to verify this session with.';

export class CrossSigningMismatchError extends Error {
  override readonly name = 'CrossSigningMismatchError';
}

const IMPORT_MISMATCH =
  /The public key of the imported private key doesn't match the public key that was uploaded to the server/;

type IdentityClient = Pick<MatrixClient, 'getCrypto' | 'getSafeUserId'>;

/**
 * Asks the server for the account's own cross-signing identity again. A publish that failed leaves
 * this session holding new keys the server never got, and a session can lag behind a reset made
 * elsewhere; the fresh answer replaces both views (the SDK drops local private keys that do not
 * match the published identity). A failed request leaves things as they were.
 */
export const refreshOwnIdentity = async (client: IdentityClient): Promise<void> => {
  try {
    await client.getCrypto()?.userHasCrossSigningKeys(client.getSafeUserId(), true);
  } catch {
    // Callers go on with what they know; after a failure, the original error matters more.
  }
};

/**
 * Loads the backup key from secret storage (whose key must be cached) into this session. The SDK
 * checks it against its own copy of the backup info, which predates a backup turned on elsewhere
 * since this session last looked, so that copy is brought up to date first. Secret storage may
 * hold no backup key, or one that no longer fits the backup; then nothing is loaded.
 */
export const loadBackupKeyFromSecretStorage = async (crypto: CryptoApi): Promise<void> => {
  await crypto.checkKeyBackupAndEnable();
  await crypto.loadSessionBackupPrivateKeyFromSecretStorage().catch(() => undefined);
};

/**
 * Caches the recovery key, then lets the SDK unlock cross-signing and key backup with it: it
 * imports the account's cross-signing keys from secret storage and signs this device with them.
 *
 * Only when secret storage holds those keys. Without them the SDK's bootstrap creates new ones,
 * writes them into secret storage before publishing them, and then fails to publish because the
 * server asks for the password. Secret storage would be left with keys nobody published, and the
 * recovery key would stop verifying every other session.
 */
export async function unlockWithRecoveryKey(
  client: IdentityClient & Pick<MatrixClient, 'http'>,
  keyId: string,
  recoveryKey: Uint8Array
): Promise<void> {
  const crypto = client.getCrypto();
  if (!crypto) throw new Error(CRYPTO_NOT_FOUND);
  // Compared with what the server publishes now, so stale keys of this session cannot pass for
  // the account's and a stale view cannot make healthy secret storage look mismatched (and offer
  // a repair that would replace a sound identity). A server that cannot answer fails the unlock.
  await crypto.userHasCrossSigningKeys(client.getSafeUserId(), true);
  const { privateKeysInSecretStorage } = await crypto.getCrossSigningStatus();
  if (!privateKeysInSecretStorage) throw new Error(NO_CROSS_SIGNING_KEYS_IN_SECRET_STORAGE);
  // The backup is asked for before this device is verified, so a server that cannot answer fails
  // the unlock as a whole and it can be tried again, rather than leaving a verified device that
  // never got the backup key.
  const backup = await fetchKeyBackupVersion(client);
  storePrivateKey(keyId, recoveryKey);
  if (backup) await loadBackupKeyFromSecretStorage(crypto);
  try {
    await crypto.bootstrapCrossSigning({});
  } catch (error) {
    // Only the local import can justify repair, not server or transport errors with the same text.
    if (
      error instanceof Error &&
      !(error instanceof MatrixError) &&
      !(error instanceof ConnectionError) &&
      !('httpStatus' in error) &&
      !('errcode' in error) &&
      IMPORT_MISMATCH.test(error.message)
    ) {
      const status = await crypto.getCrossSigningStatus().catch(() => undefined);
      const held = status?.privateKeysCachedLocally;
      if (!(held?.masterKey && held.selfSigningKey && held.userSigningKey)) {
        throw new CrossSigningMismatchError(error.message);
      }
    }
    throw error;
  }
  await crypto.checkKeyBackupAndEnable();
}
