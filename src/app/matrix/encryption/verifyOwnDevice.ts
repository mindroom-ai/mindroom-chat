import type { CrossSigningStatus, CryptoApi } from 'matrix-js-sdk/lib/crypto-api';

export function holdsCrossSigningKeys({
  privateKeysCachedLocally: keys,
}: CrossSigningStatus): boolean {
  return keys.masterKey && keys.selfSigningKey && keys.userSigningKey;
}

export async function getOwnDevice(crypto: CryptoApi, userId: string, deviceId: string) {
  return (await crypto.getUserDeviceInfo([userId], true)).get(userId)?.get(deviceId);
}

/** Wait for the device from sync and sign it only if the listed key matches. */
export async function verifyOwnDevice(
  crypto: CryptoApi,
  userId: string,
  deviceId: string,
  fingerprint: string,
  { timeoutMs = 30_000, pollMs = 2_000 }: { timeoutMs?: number; pollMs?: number } = {}
): Promise<'verified' | 'mismatch' | 'timeout'> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop -- wait for one device read at a time
    const device = await getOwnDevice(crypto, userId, deviceId);
    if (device) {
      if (device.getFingerprint() !== fingerprint) return 'mismatch';
      break;
    }
    if (Date.now() + pollMs > deadline) return 'timeout';
    // eslint-disable-next-line no-await-in-loop -- wait until the next poll
    await new Promise<void>((resolve) => {
      setTimeout(resolve, pollMs);
    });
  }
  await crypto.crossSignDevice(deviceId);
  return 'verified';
}
