import { ClientPrefix, Method, type IDownloadKeyResult, type MatrixClient } from 'matrix-js-sdk';
import { decodeBase64 } from 'matrix-js-sdk/lib/base64';
import type { CryptoApi } from 'matrix-js-sdk/lib/crypto-api';
import { isRecord } from '../../lib/isRecord';
import { storePrivateKey } from '../../matrix/client/secretStorageKeys';
import { fetchKeyBackupVersion } from './keyBackupVersion';

// Thrown in English and translated when shown, so a retained error follows language changes.
export const CRYPTO_NOT_FOUND = 'Unexpected Error! Crypto object not found.';
export const NO_CROSS_SIGNING_KEYS_IN_SECRET_STORAGE =
  'Secret storage holds no cross-signing keys to verify this session with.';

export class CrossSigningMismatchError extends Error {
  override readonly name = 'CrossSigningMismatchError';
}

type IdentityClient = Pick<MatrixClient, 'getCrypto' | 'getSafeUserId'>;
type UnlockClient = IdentityClient & Pick<MatrixClient, 'http' | 'secretStorage'>;

const CROSS_SIGNING_ROLES = [
  ['m.cross_signing.master', 'master_keys'],
  ['m.cross_signing.self_signing', 'self_signing_keys'],
  ['m.cross_signing.user_signing', 'user_signing_keys'],
] as const;

type CrossSigningQuery = Pick<IDownloadKeyResult, (typeof CROSS_SIGNING_ROLES)[number][1]>;

// RFC 8410 PrivateKeyInfo header for a raw 32-byte Ed25519 seed.
const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);
const ED25519_BYTES = 32;

const decodeEd25519Key = (key: unknown): Uint8Array<ArrayBuffer> => {
  if (typeof key !== 'string' || !key) throw new Error('Missing Ed25519 key');
  const bytes = decodeBase64(key);
  if (bytes.byteLength !== ED25519_BYTES) throw new Error('Invalid Ed25519 key length');
  return bytes;
};

const matchesPublishedKey = async (
  seed: Uint8Array<ArrayBuffer>,
  published: Uint8Array<ArrayBuffer>
): Promise<boolean> => {
  const pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.length + ED25519_BYTES);
  pkcs8.set(ED25519_PKCS8_PREFIX);
  pkcs8.set(seed, ED25519_PKCS8_PREFIX.length);
  const { subtle } = globalThis.crypto;
  const signingKey = await subtle.importKey('pkcs8', pkcs8, 'Ed25519', false, ['sign']);
  const publicKey = await subtle.importKey('raw', published, 'Ed25519', false, ['verify']);
  const probe = new Uint8Array([1]);
  const signature = await subtle.sign('Ed25519', signingKey, probe);
  return subtle.verify('Ed25519', publicKey, signature, probe);
};

/** A bootstrap error alone is not evidence that repair is needed. Check all three keys locally. */
const hasCrossSigningKeyMismatch = async (
  client: UnlockClient,
  crypto: CryptoApi
): Promise<boolean> => {
  try {
    const { privateKeysCachedLocally: held } = await crypto.getCrossSigningStatus();
    if (held.masterKey && held.selfSigningKey && held.userSigningKey) return false;

    const secrets = await Promise.all(
      CROSS_SIGNING_ROLES.map(async ([name, field]) => ({
        field,
        seed: decodeEd25519Key(await client.secretStorage.get(name)),
      }))
    );
    const userId = client.getSafeUserId();
    const published = await client.http.authedRequest<CrossSigningQuery>(
      Method.Post,
      '/keys/query',
      undefined,
      { device_keys: { [userId]: [] } },
      { prefix: ClientPrefix.V3 }
    );
    const matches = await Promise.all(
      secrets.map(async ({ field, seed }) => {
        const keys: unknown = published[field]?.[userId]?.keys;
        const entries = isRecord(keys) ? Object.entries(keys) : [];
        const [entry] = entries;
        if (entries.length !== 1 || !entry?.[0].startsWith('ed25519:')) {
          throw new Error('Missing or ambiguous cross-signing public key');
        }
        return matchesPublishedKey(seed, decodeEd25519Key(entry[1]));
      })
    );
    return matches.some((match) => !match);
  } catch {
    // Missing keys or unavailable crypto/network cannot justify replacing the identity.
    return false;
  }
};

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
  client: UnlockClient,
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
    if (await hasCrossSigningKeyMismatch(client, crypto)) {
      throw new CrossSigningMismatchError(
        error instanceof Error
          ? error.message
          : 'Cross-signing keys in secret storage do not match the server identity.'
      );
    }
    throw error;
  }
  await crypto.checkKeyBackupAndEnable();
}
