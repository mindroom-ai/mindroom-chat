import { beforeAll, describe, expect, it } from 'vitest';
import { deriveRecoveryKeyFromPassphrase, encodeRecoveryKey } from 'matrix-js-sdk/lib/crypto-api';
import {
  describeSecretStorageKey,
  RECOVERY_KEY,
  secretStorage,
} from '../../matrix/client/secretStorageKeys.test.shared';
import {
  INVALID_RECOVERY_INPUT,
  UNTRUSTED_SECRET_STORAGE_KEY,
  keyFromRecoveryInput,
} from './recoveryInput';

const client = { secretStorage };
const encoded = encodeRecoveryKey(RECOVERY_KEY) ?? '';
const password = 'correct horse battery';
const passphrase = { algorithm: 'm.pbkdf2', salt: 'test recovery salt', iterations: 100_000 };

const derive = (input: string) =>
  deriveRecoveryKeyFromPassphrase(input, passphrase.salt, passphrase.iterations);

let description: Awaited<ReturnType<typeof describeSecretStorageKey>>;
let derived: Uint8Array<ArrayBuffer>;
let derivedDescription: typeof description;
beforeAll(async () => {
  description = await describeSecretStorageKey();
  derived = await derive(password);
  derivedDescription = await describeSecretStorageKey(derived);
});

describe('keyFromRecoveryInput', () => {
  it('decodes a recovery key with whitespace and no passphrase block', async () => {
    const typed = `  ${encoded.replace(/(.{4})/g, '$1 \n ')}  `;
    await expect(keyFromRecoveryInput(client, typed, description)).resolves.toEqual(RECOVERY_KEY);
  });

  it('derives a 256-bit key from the trimmed password and verifies its MAC', async () => {
    const keyContent = { ...derivedDescription, passphrase };
    await expect(keyFromRecoveryInput(client, `  ${password}  `, keyContent)).resolves.toEqual(
      derived
    );
    await expect(keyFromRecoveryInput(client, 'wrong password', keyContent)).rejects.toThrow(
      INVALID_RECOVERY_INPUT
    );
  });

  it('derives the key from a password that reads as another recovery key', async () => {
    const passwordKey = await derive(encoded);
    const keyContent = { ...(await describeSecretStorageKey(passwordKey)), passphrase };
    await expect(keyFromRecoveryInput(client, encoded, keyContent)).resolves.toEqual(passwordKey);
  });

  it.each([' \n ', password, encodeRecoveryKey(new Uint8Array(32)) ?? ''])(
    'rejects invalid input for a key-only description: %j',
    async (input) => {
      await expect(keyFromRecoveryInput(client, input, description)).rejects.toThrow(
        INVALID_RECOVERY_INPUT
      );
    }
  );

  it('rejects a MAC-less description with a one-byte, one-iteration passphrase', async () => {
    await expect(
      keyFromRecoveryInput(client, password, {
        ...description,
        mac: undefined,
        passphrase: { ...passphrase, iterations: 1, bits: 8 },
      })
    ).rejects.toThrow(UNTRUSTED_SECRET_STORAGE_KEY);
  });

  it.each([
    { algorithm: undefined },
    { algorithm: 'm.unknown' },
    { iv: undefined },
    { iv: 'AA==' },
    { iv: 'invalid-base64' },
    { iv: 'AAAAAAAAAAAAAAAAAAAAAA\n' },
    { mac: undefined },
    { mac: '' },
    { mac: 'AA==' },
  ])('rejects an invalid key description even for base58 input: %j', async (invalid) => {
    await expect(
      keyFromRecoveryInput(client, encoded, { ...description, ...invalid })
    ).rejects.toThrow(UNTRUSTED_SECRET_STORAGE_KEY);
  });

  it.each([
    { algorithm: 'unknown' },
    { salt: undefined },
    { salt: 'short' },
    { salt: '        ' },
    { bits: 8 },
    { bits: 0 },
    { bits: 128 },
    { bits: null },
    { bits: '256' },
    { iterations: 1 },
    { iterations: 99_999 },
    { iterations: 20_000_000 },
    { iterations: 100_000.5 },
  ])('rejects unsafe passphrase settings despite a valid MAC: %j', async (invalid) => {
    const keyContent = { ...derivedDescription, passphrase: { ...passphrase, ...invalid } };
    await expect(keyFromRecoveryInput(client, password, keyContent)).rejects.toThrow(
      UNTRUSTED_SECRET_STORAGE_KEY
    );
  });
});
