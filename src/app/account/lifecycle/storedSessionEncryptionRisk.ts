import type { StoredSession } from '../../matrix/session/sessions';
import { createSessionRequestClient } from './initMatrix';

export type EncryptionRisk = 'none' | 'unverified-device' | 'no-verification';

export const downloadSessionDeviceKeys = (session: StoredSession, timeout?: number) =>
  createSessionRequestClient(session, timeout).downloadKeysForUsers([session.userId]);

/** A warning heuristic for manual logout, not proof that a device is verified. */
export async function getStoredSessionEncryptionRisk(
  session: StoredSession
): Promise<EncryptionRisk> {
  const { userId, deviceId } = session;
  try {
    const keys = await downloadSessionDeviceKeys(session);
    const signingKeys = Object.keys(keys.self_signing_keys?.[userId]?.keys ?? {});
    if (!signingKeys.length) return 'no-verification';
    const signatures = keys.device_keys[userId]?.[deviceId]?.signatures?.[userId] ?? {};
    return signingKeys.some((key) => key in signatures) ? 'none' : 'unverified-device';
  } catch {
    return 'no-verification';
  }
}
