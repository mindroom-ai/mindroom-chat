import { createClient } from 'matrix-js-sdk';
import { calculateKeyCheck, SECRET_STORAGE_ALGORITHM_V1_AES } from 'matrix-js-sdk/lib/secret-storage';
import { vi } from 'vitest';

export const RECOVERY_KEY = new Uint8Array(32).map((_, index) => index * 7 + 1);

export const describeSecretStorageKey = async (key: Uint8Array<ArrayBuffer> = RECOVERY_KEY) => {
  const { iv, mac } = await calculateKeyCheck(key);
  return { algorithm: SECRET_STORAGE_ALGORITHM_V1_AES, iv, mac };
};

// Exercise the SDK's real MAC check without starting sync or contacting a homeserver.
export const { secretStorage } = createClient({ baseUrl: 'https://example.org' });

export const makeSecretStorage = () => ({
  getKey: vi.fn<(keyId: string) => Promise<[string, unknown] | null>>(async (keyId) => [
    keyId,
    await describeSecretStorageKey(),
  ]),
  checkKey: secretStorage.checkKey.bind(secretStorage),
});
