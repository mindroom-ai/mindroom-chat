import type { MatrixClient } from 'matrix-js-sdk';
import type { SecretStorageKeyDescriptionAesV1 } from 'matrix-js-sdk/lib/secret-storage';
import { decodeRecoveryKey, deriveRecoveryKeyFromPassphrase } from 'matrix-js-sdk/lib/crypto-api';
import {
  PBKDF2_BITS,
  SECRET_STORAGE_KEY_BYTES,
  validateSecretStorageKeyDescription,
  validateSecretStoragePassphrase,
  type ValidatedSecretStorageKeyDescription,
} from '../../matrix/client/secretStorageKeyValidation';

/** `m.secret_storage.key.*` passphrase info (PBKDF2 settings). */
export type SecretStoragePassphraseContent = {
  algorithm: string;
  iterations: number;
  salt: string;
  /** Length of the derived key; the spec default is 256. */
  bits?: number;
};

/**
 * The content of an `m.secret_storage.key.<id>` account data event (spec: "Key storage"). Every
 * field is optional because the event comes from the server unchecked.
 */
export type SecretStorageKeyContent = {
  algorithm?: string;
  name?: string;
  iv?: string;
  mac?: string;
  passphrase?: SecretStoragePassphraseContent;
};

// Thrown in English and translated when shown, so a retained error follows language changes.
export const INVALID_RECOVERY_INPUT = 'Invalid recovery password or key.';
export const UNTRUSTED_SECRET_STORAGE_KEY =
  'The server encryption key description cannot be verified.';

type SecretStorageClient = Pick<MatrixClient, 'secretStorage'>;

const checkKey = (
  client: SecretStorageClient,
  key: Uint8Array,
  description: ValidatedSecretStorageKeyDescription
): Promise<boolean> =>
  // The SDK type also requires name and passphrase, but checkKey only reads algorithm, IV and MAC.
  client.secretStorage.checkKey(key, description as SecretStorageKeyDescriptionAesV1);

/** Re-read the description before using a recovery key to write any secrets. */
export const assertVerifiedSecretStorageKey = async (
  client: SecretStorageClient,
  keyId: string,
  secretStorageKey: Uint8Array
): Promise<void> => {
  if (
    !(secretStorageKey instanceof Uint8Array) ||
    secretStorageKey.byteLength !== SECRET_STORAGE_KEY_BYTES
  ) {
    throw new Error(UNTRUSTED_SECRET_STORAGE_KEY);
  }
  const [resolvedId, description] = (await client.secretStorage.getKey(keyId)) ?? [];
  if (
    resolvedId !== keyId ||
    !validateSecretStorageKeyDescription(description) ||
    !(await checkKey(client, secretStorageKey, description))
  ) {
    throw new Error(UNTRUSTED_SECRET_STORAGE_KEY);
  }
};

/** A recovery key, or null when `text` is not one (any whitespace is allowed inside the key). */
const decodeKey = (text: string): Uint8Array | null => {
  try {
    return decodeRecoveryKey(text.replace(/\s/g, ''));
  } catch {
    return null;
  }
};

/**
 * Turns what a person typed into the secret storage key it stands for: a base58 recovery key, or
 * else the password the key's passphrase info derives it from (also when the text reads as a
 * recovery key that does not fit, since any text can be chosen as the password). The key is
 * checked against the validated key description; a key that does not match rejects with
 * `INVALID_RECOVERY_INPUT`, while untrusted settings reject with `UNTRUSTED_SECRET_STORAGE_KEY`.
 */
export const keyFromRecoveryInput = async (
  client: SecretStorageClient,
  input: string,
  keyContent: unknown
): Promise<Uint8Array> => {
  const trimmed = input.trim();
  if (!trimmed) throw new Error(INVALID_RECOVERY_INPUT);
  if (!validateSecretStorageKeyDescription(keyContent)) {
    throw new Error(UNTRUSTED_SECRET_STORAGE_KEY);
  }
  const decoded = decodeKey(trimmed);
  if (
    decoded?.byteLength === SECRET_STORAGE_KEY_BYTES &&
    (await checkKey(client, decoded, keyContent))
  ) {
    return decoded;
  }
  const { passphrase } = keyContent;
  if (passphrase !== undefined) {
    if (!validateSecretStoragePassphrase(passphrase)) {
      throw new Error(UNTRUSTED_SECRET_STORAGE_KEY);
    }
    const { salt, iterations } = passphrase;
    const derived = await deriveRecoveryKeyFromPassphrase(trimmed, salt, iterations, PBKDF2_BITS);
    if (
      derived.byteLength === SECRET_STORAGE_KEY_BYTES &&
      (await checkKey(client, derived, keyContent))
    ) {
      return derived;
    }
  }
  throw new Error(INVALID_RECOVERY_INPUT);
};
