import type { MatrixClient } from 'matrix-js-sdk/lib/client';

import { markClientClosed, markClientDeactivated } from '../../matrix/client/closeClient';
import { clearSecretStorageKeys } from '../../matrix/client/secretStorageKeys';
import { clearNavToActivePathStore } from '../../routes/navToActivePath';
import { reloadAppAt } from '../../routes/pathUtils';
import {
  clearInMemoryCaches,
  clearSessionNativeState,
  clearSessionUiState,
  clearUserUiState,
  deleteSessionCaches,
} from './sessionCleanup';
import {
  StoredSession,
  createSessionId,
  getActiveSession,
  getSessionIndexedDbStoreName,
  getSessionRustCryptoStoreNames,
  getSessionRustCryptoStorePrefix,
  listSessions,
  removeSession,
} from '../../matrix/session/sessions';
import { clearAppOwnedCacheLocalStorage } from '../../lib/appOwnedStorage';
import { getAppBasePath } from '../../lib/basePath';
import { desktopAccountApp } from '../../lib/desktopBridge';
import { meetingCapturePending } from '../../lib/meetingCaptureTypes';
import { desktopBridge } from '../../lib/nativeShell';
import { removeCachedSpecVersions } from '../../matrix/cachedSpecVersions';
import {
  forgetCloudflareAccessToken,
  renewExpiredCloudflareAccess,
} from '../../native/cloudflareAccess';
import { clearNativeNotificationAvatarCache } from '../../native/nativeNotifications';
import { stopSyncEngineForClient } from '../../event-store/engine/syncEngine';
import { getCanvasStateDbName } from '../../messages/canvas/canvasStateStore';
import { getCanvasIndexDbName } from '../../canvas/canvasIndexStore';
import { forgetAccountInPlugins } from '../../plugins/forgetAccountInPlugins';
import { revokeClientSessions } from '../../computer/clientSessions';
import { flushMindroomBeforeRevoke } from '../../computer/mindroomTransportLifecycle';
import { clearFetchedAvatars } from '../../avatars/avatarMedia';
import { clearCaptureJournal } from '../../composer/capture/captureJournal';
import {
  SessionCleanupContext,
  clearAppScopedCacheStorage,
  clearAppScopedServiceWorkers,
  deleteNamedDatabase,
  deleteNamedDatabases,
  getAllSessionRustCryptoDbNames,
  getAppOwnedIndexedDbNames,
  getCacheBustedAppReloadTarget,
  getStoredSessionCleanupContexts,
  mergeSessionCleanupContexts,
} from './browserStorageCleanup';
import { leavePage } from '../../../boot/inviteFragment';
import { trackAccountOperation } from './accountOperation';

type SessionIdentity = Pick<SessionCleanupContext, 'sessionId' | 'baseUrl' | 'userId'>;

type SessionRemoval =
  | { session: SessionCleanupContext; mx?: MatrixClient; failOnStoreError?: false }
  | { session: SessionIdentity; mx: MatrixClient; failOnStoreError: true };

const getMatrixClientSessionIdentity = (
  mx: Pick<MatrixClient, 'getHomeserverUrl' | 'getSafeUserId'>
): SessionIdentity => {
  const baseUrl = mx.getHomeserverUrl();
  const userId = mx.getSafeUserId();
  return {
    sessionId: createSessionId(baseUrl, userId),
    baseUrl,
    userId,
  };
};

const getMatrixClientSessionCleanupContext = (
  mx: Pick<MatrixClient, 'getDeviceId' | 'getHomeserverUrl' | 'getSafeUserId'>,
  candidate?: SessionCleanupContext
): SessionCleanupContext | undefined => {
  const identity = getMatrixClientSessionIdentity(mx);
  const deviceId = mx.getDeviceId();
  if (deviceId) return { ...identity, deviceId };
  if (candidate?.sessionId === identity.sessionId && candidate.userId === identity.userId) {
    return candidate;
  }

  return undefined;
};

const releaseMeetingCapture = (): void => {
  // Local IPC only. Do not wait for homeserver logout or permit the outgoing page to rearm it.
  void desktopBridge()
    ?.releaseMeetingCapture?.()
    .catch(() => undefined);
};

export class MeetingCaptureInProgress extends Error {}

const requireIdleMeetingCapture = async (): Promise<void> => {
  const release = desktopBridge()?.releaseMeetingCapture;
  if (release && (meetingCapturePending() || !(await release('if-idle').catch(() => false))))
    throw new MeetingCaptureInProgress();
};

const stopClientRuntime = (mx: MatrixClient): void => {
  try {
    stopSyncEngineForClient(mx);
  } catch {
    // Matrix cleanup must continue even if a trailing cache flush fails.
  }
  markClientClosed(mx);
  mx.stopClient();
};

const clearSessionScopedUiState = async (
  session: SessionIdentity,
  clearUserScopedState: boolean
): Promise<void> => {
  const { sessionId, baseUrl, userId } = session;
  removeCachedSpecVersions(baseUrl, userId);
  forgetCloudflareAccessToken(baseUrl);
  if (clearUserScopedState) {
    try {
      clearNavToActivePathStore(userId);
      await clearUserUiState(userId);
    } catch {
      // Local UI cleanup is best effort and must not retain account credentials.
    }
  }
  try {
    clearSessionUiState(sessionId);
    await clearCaptureJournal(sessionId);
  } catch {
    // Continue with Matrix stores and credential removal.
  }
};

/** How long a sign-out or a cache clear waits for the app to answer a removal of native state. */
const NATIVE_STATE_CLEAR_TIMEOUT_MS = 5000;

// Waits for the app's answer, but not for long: an answer that never comes (a callback of iOS
// that is never called) must not keep the page from its reload. The account has left the
// registry by then, so what the app still shares of it is removed when the app starts again
// (useReconcileNativeNotifications).
const waitForNativeClear = async (clear: () => Promise<void>): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      clear(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, NATIVE_STATE_CLEAR_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Native cleanup is best effort.
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const clearSessionScopedNativeState = (sessionId: string): Promise<void> =>
  waitForNativeClear(() => clearSessionNativeState(sessionId));

const clearMatrixClientStores = async (
  mx: MatrixClient,
  session?: SessionCleanupContext
): Promise<void> => {
  const additionalRustStoreNames = session
    ? (await getAllSessionRustCryptoDbNames(session)).filter(
        (name) => !getSessionRustCryptoStoreNames(session).includes(name)
      )
    : [];
  await Promise.all([
    session
      ? mx.clearStores({
          cryptoDatabasePrefix: getSessionRustCryptoStorePrefix(session),
        })
      : mx.clearStores(),
    deleteNamedDatabases(additionalRustStoreNames),
  ]);
};

const clearMatrixStores = (target: SessionRemoval): Promise<void>[] => {
  if (target.failOnStoreError) return [clearMatrixClientStores(target.mx)];
  const { session, mx } = target;
  if (mx) return [clearMatrixClientStores(mx, session)];
  const { sync, crypto } = getSessionIndexedDbStoreName(session);
  return [
    deleteNamedDatabase(sync),
    deleteNamedDatabase(crypto),
    getAllSessionRustCryptoDbNames(session).then(deleteNamedDatabases),
  ];
};

const removeSignedOutSession = async (sessionId: string) => {
  const profiles = desktopBridge()?.profiles;
  if (!profiles || getActiveSession()?.sessionId !== sessionId) return removeSession(sessionId);
  const list = await profiles.list().catch(() => undefined);
  return removeSession(
    sessionId,
    undefined,
    (session) => !!(list?.ok && desktopAccountApp(list.value.profiles, profiles.currentId, session))
  );
};

const removeSessionRecordAndLocalData = async (target: SessionRemoval): Promise<void> => {
  const { session, failOnStoreError } = target;
  const { sessionId, userId } = session;
  // Another login of the same MXID still needs the shared UI and plugin data.
  const remaining = await removeSignedOutSession(sessionId);
  const clearUserScopedState = !remaining.sessions.some((stored) => stored.userId === userId);
  const clearUi = () => clearSessionScopedUiState(session, clearUserScopedState);

  try {
    const tasks = [
      failOnStoreError ? undefined : clearUi(),
      ...clearMatrixStores(target),
      deleteSessionCaches(sessionId),
      // Saved canvas state is user data, so only account removal deletes it.
      deleteNamedDatabase(getCanvasStateDbName(sessionId)).catch(() => undefined),
      deleteNamedDatabase(getCanvasIndexDbName(sessionId)).catch(() => undefined),
      clearUserScopedState ? forgetAccountInPlugins(userId) : undefined,
    ];

    if (failOnStoreError) {
      // Without a device, let the caller surface a store failure.
      await Promise.all(tasks);
    } else {
      await Promise.allSettled(tasks);
    }
  } finally {
    // Await native removal before evicting avatars, even when store cleanup failed.
    await clearSessionScopedNativeState(sessionId);
    await clearFetchedAvatars(userId);
  }
  // Only clear UI after successful store cleanup when the device is unknown.
  if (failOnStoreError) await clearUi();
};

const removeAndReload = async (
  session: SessionCleanupContext,
  mx?: MatrixClient,
  nextHref?: string
): Promise<void> => {
  if (mx) {
    await removeClientAndReload(mx, session, nextHref);
    return;
  }

  // Keep a recoverable account until its registry update succeeds. Orphaned
  // cache data is safe to clean up later; deleting crypto for an account that
  // remains selectable is not.
  await removeSessionRecordAndLocalData({ session });
  reloadAppAt(nextHref);
};

const removeClientAndReload = async (
  mx: MatrixClient,
  candidate?: SessionCleanupContext,
  nextHref?: string
): Promise<void> => {
  markClientDeactivated(mx);
  releaseMeetingCapture();
  const session = getMatrixClientSessionCleanupContext(mx, candidate);
  await flushMindroomBeforeRevoke(mx);
  stopClientRuntime(mx);
  // MindRoom would otherwise accept the page's sessions until they run out.
  await revokeClientSessions(mx);

  // Signing the same account in again (for example through Add account)
  // replaces this record with a newer device. Its registry entry, sync store,
  // and caches are keyed by account, so a logged-out older device must leave
  // them alone; reloading boots the newer device.
  const stored = listSessions().find((item) => item.sessionId === session?.sessionId);
  if (session && stored && stored.deviceId !== session.deviceId) {
    leavePage();
    return;
  }

  if (session) {
    await removeSessionRecordAndLocalData({ session, mx });
  } else {
    // No live device ID and no matching candidate: use the live identity and unprefixed stores.
    await removeSessionRecordAndLocalData({
      session: getMatrixClientSessionIdentity(mx),
      mx,
      failOnStoreError: true,
    });
  }
  reloadAppAt(nextHref);
};

const removeStored = async (session: StoredSession): Promise<void> => {
  const activeSession = getActiveSession();
  if (activeSession?.sessionId === session.sessionId) {
    await removeAndReload(session);
    return;
  }

  await removeSessionRecordAndLocalData({ session });
};

const clearCache = async (mx?: MatrixClient): Promise<void> => {
  await requireIdleMeetingCapture();
  const liveSession = mx ? getMatrixClientSessionCleanupContext(mx) : undefined;
  const sessions = mergeSessionCleanupContexts([
    ...getStoredSessionCleanupContexts(),
    ...(liveSession ? [liveSession] : []),
  ]);
  const appBasePath = getAppBasePath();

  try {
    if (mx) {
      await flushMindroomBeforeRevoke(mx);
      stopClientRuntime(mx);
    }
  } catch {
    // ignore stop errors and continue clearing the rest of the app state
  }

  try {
    await clearAppScopedServiceWorkers(appBasePath);
  } catch {
    // ignore browser service worker cleanup errors
  }

  try {
    await clearAppScopedCacheStorage(appBasePath);
  } catch {
    // ignore browser cache storage cleanup errors
  }

  try {
    clearSecretStorageKeys();
  } catch {
    // ignore secret storage cleanup errors
  }

  try {
    clearInMemoryCaches();
  } catch {
    // ignore MindRoom in-memory cleanup errors
  }

  try {
    const appOwnedDbNames = await getAppOwnedIndexedDbNames(sessions);
    await deleteNamedDatabases(appOwnedDbNames);
  } catch {
    // ignore IndexedDB cleanup errors
  }

  try {
    clearAppOwnedCacheLocalStorage();
  } catch {
    // ignore localStorage cleanup errors
  }

  try {
    sessionStorage.clear();
  } catch {
    // ignore sessionStorage cleanup errors
  }

  // The avatars the iOS app keeps for notifications; the next avatar sync fills them again.
  await waitForNativeClear(clearNativeNotificationAvatarCache);
  // Kept avatars are homeserver thumbnails, outside the app scope cleared above.
  await clearFetchedAvatars();

  window.location.replace(getCacheBustedAppReloadTarget(appBasePath));
};

const logout = async (mx: MatrixClient, allowMeetingLoss = true): Promise<void> => {
  if (!allowMeetingLoss) await requireIdleMeetingCapture();
  markClientDeactivated(mx);
  if (allowMeetingLoss) releaseMeetingCapture();
  const activeSession = getActiveSession();
  // A logout that cannot pass Cloudflare Access leaves this device and its pusher.
  await renewExpiredCloudflareAccess(mx.getHomeserverUrl());
  await flushMindroomBeforeRevoke(mx);
  stopClientRuntime(mx);
  try {
    await mx.logout(true);
  } catch {
    // The server may already have dropped this device; local cleanup still runs.
  }
  await removeClientAndReload(mx, activeSession);
};

export const removeSessionAndReload = trackAccountOperation(removeAndReload);
export const removeCurrentClientSessionAndReload = trackAccountOperation(removeClientAndReload);
export const removeStoredSession = trackAccountOperation(removeStored);
export const clearAllCacheAndReload = trackAccountOperation(clearCache);
export const logoutClient = trackAccountOperation(logout);
