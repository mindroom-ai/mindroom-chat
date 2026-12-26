import {
  DeviceId,
  initAsync,
  OlmMachine,
  OwnUserIdentity,
  UserId,
} from '@matrix-org/matrix-sdk-crypto-wasm';
import {
  getActiveSession,
  getSessionIndexedDbStoreName,
  getSessionRustCryptoStoreNames,
  getSessionRustCryptoStorePrefix,
  listSessions,
  type StoredSession,
} from '../../matrix/session/sessions';
import { isSessionRustCryptoDbName } from './browserStorageCleanup';
import { downloadSessionDeviceKeys } from './storedSessionEncryptionRisk';

const masterKeyId = (identity: OwnUserIdentity): string | undefined =>
  Object.values((JSON.parse(identity.masterKey) as { keys: Record<string, string> }).keys)[0];

/** Returns the trusted source identity only if no message keys could be lost by deleting its stores. */
async function safeSourceIdentity(
  session: StoredSession,
  serverDeviceKey: string
): Promise<string | undefined> {
  const names = (await indexedDB.databases()).map(({ name }) => name ?? '');
  const storeNames = getSessionRustCryptoStoreNames(session);
  if (
    !names.includes(storeNames[0]) ||
    names.includes(getSessionIndexedDbStoreName(session).crypto) ||
    names.some(
      (name) =>
        isSessionRustCryptoDbName(name, session.sessionId) &&
        !storeNames.some((current) => current === name)
    )
  )
    return undefined;

  const current = listSessions().find(({ sessionId }) => sessionId === session.sessionId);
  if (
    getActiveSession()?.sessionId === session.sessionId ||
    current?.deviceId !== session.deviceId ||
    current.desktopMoveLoginId !== session.desktopMoveLoginId ||
    current.lastUsedAt !== session.lastUsedAt
  )
    return undefined;

  const machine = await OlmMachine.initialize(
    new UserId(session.userId),
    new DeviceId(session.deviceId),
    getSessionRustCryptoStorePrefix(session)
  );
  try {
    using identityKeys = machine.identityKeys;
    using ownDeviceKey = identityKeys.ed25519;
    if (ownDeviceKey.toBase64() !== serverDeviceKey) return undefined;
    // An enabled or even trusted backup isn't proof that every key (including its earliest
    // message index) is recoverable elsewhere. Never remove a store with keys on that basis.
    using counts = await machine.roomKeyCounts();
    if (counts.total !== 0) return undefined;
    using user = new UserId(session.userId);
    using identity = await machine.getIdentity(user);
    return identity instanceof OwnUserIdentity && identity.isVerified()
      ? masterKeyId(identity)
      : undefined;
  } finally {
    machine.close();
  }
}

export async function canRemoveMovedSession(
  session: StoredSession,
  otherDeviceId: string
): Promise<boolean> {
  try {
    const keys = await downloadSessionDeviceKeys(session, 10_000);
    const { userId, deviceId } = session;
    const sourceKey = keys.device_keys?.[userId]?.[deviceId]?.keys[`ed25519:${deviceId}`];
    if (
      Object.keys(keys.failures ?? {}).length ||
      !keys.master_keys?.[userId] ||
      !keys.self_signing_keys?.[userId] ||
      !sourceKey ||
      !keys.device_keys?.[userId]?.[otherDeviceId]
    )
      return false;
    await initAsync();
    const trustedMaster = await safeSourceIdentity(session, sourceKey);
    if (!trustedMaster) return false;

    // Validate the fresh response without falling back to cached device signatures. The
    // verifier's own device is unrelated; trust comes only from the real source store above.
    const verifier = await OlmMachine.initialize(
      new UserId(userId),
      new DeviceId(crypto.randomUUID())
    );
    try {
      using request = verifier.queryKeysForUsers([new UserId(userId)]);
      await verifier.markRequestAsSent(request.id, request.type, JSON.stringify(keys));
      using user = new UserId(userId);
      using identity = await verifier.getIdentity(user);
      if (!(identity instanceof OwnUserIdentity) || masterKeyId(identity) !== trustedMaster)
        return false;
      using sourceId = new DeviceId(deviceId);
      using targetId = new DeviceId(otherDeviceId);
      using source = await verifier.getDevice(user, sourceId);
      using target = await verifier.getDevice(user, targetId);
      return source?.isCrossSignedByOwner() === true && target?.isCrossSignedByOwner() === true;
    } finally {
      verifier.close();
    }
  } catch {
    return false;
  }
}
