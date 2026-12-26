import type { StoredSession } from '../../matrix/session/sessions';
import { createSessionRequestClient } from './initMatrix';

export type EncryptionRisk = 'none' | 'unverified-device' | 'no-verification';

/** Checks which devices the account's self-signing key signed without opening its crypto store. */
export async function getStoredSessionEncryptionRisk(
  session: StoredSession,
  otherDeviceId?: string
): Promise<EncryptionRisk> {
  const { userId, deviceId } = session;
  try {
    const keys = await createSessionRequestClient(
      session,
      otherDeviceId === undefined ? undefined : 10_000
    ).downloadKeysForUsers([userId]);
    const signingKeys = Object.keys(keys.self_signing_keys?.[userId]?.keys ?? {});
    if (!signingKeys.length) return 'no-verification';
    const signatures = (id: string) => keys.device_keys[userId]?.[id]?.signatures?.[userId] ?? {};
    return signingKeys.some(
      (key) =>
        key in signatures(deviceId) &&
        (otherDeviceId === undefined || key in signatures(otherDeviceId))
    )
      ? 'none'
      : 'unverified-device';
  } catch {
    return 'no-verification';
  }
}
