import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ClientEvent,
  KnownMembership,
  RoomMemberEvent,
  RoomStateEvent,
  SyncState,
  type ClientEventHandlerMap,
} from 'matrix-js-sdk';
import { App as NativeApp } from '@capacitor/app';
import { PushNotifications } from '@capacitor/push-notifications';
import { NavigationType, useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { useClientConfig } from '../../config/useClientConfig';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { useActiveSession } from '../../matrix/session/useSessionStore';
import { getActiveSession, setActiveSession } from '../../matrix/session/sessions';
import { resolveSessionRestorePath } from '../../routes/sessionRouteRestore';
import { OPENED_FROM_OUTSIDE_STATE } from '../../routes/historyStack';
import { useClientStartupContext } from '../../matrix/ClientStartupContext';
import {
  cloudflareAccessAllowsPush,
  useCloudflareAccessSignInRequired,
} from '../../native/cloudflareAccess';
import {
  isNativeNotificationsAvailable,
  syncNativeNotificationAccount,
} from '../../native/nativeNotifications';
import {
  disableIOSPushPusher,
  findIOSPushAccount,
  getOrCreateIOSPushProfileTag,
  getStoredIOSPushProfileTag,
  IOS_PUSH_ACCOUNT_KEY,
  isNativeIOSPlatform,
  isNativePushPlatform,
  reconcileIOSPushNativeState,
  registerIOSPush,
  resolveEffectiveIOSPushFormat,
  resolveIOSPushConfig,
  upsertIOSPushPusher,
} from './iosPush';
import {
  collectJoinedMemberAvatars,
  prewarmNativeNotificationAvatars,
} from './nativeNotificationAvatars';
import {
  checkNativePushPermission,
  isNativeAndroidPushPlatform,
  markNativePushPermissionAttempted,
  requestNativePushPermission,
  subscribeToNativePushPermissionResult,
  type NativePushPermission,
} from './nativePushPermission';
import { useIOSPushEnabled, useNativeAndroidPushConfigured } from './useIOSPushEnabled';

export { collectJoinedMemberAvatars } from './nativeNotificationAvatars';

const NATIVE_AVATAR_SYNC_DEBOUNCE_MS = 1000;

/**
 * On the iOS app, registers for APNs while push is on and sends the device token to the
 * homeserver as a pusher. A private server behind Cloudflare Access waits for its sign-in; a
 * server whose Access policy keeps pushes off has the pusher removed. A failed registration is
 * logged, and never turns the user's push setting off.
 *
 * While the account's pushes name their sender and iOS allows notifications, it also gives the
 * notification extension what it needs to show the sender's avatar (the account and the avatars
 * of its room members), and takes that away again once either no longer holds.
 */
export function NativeIOSPushFeature() {
  const mx = useMatrixClient();
  const clientConfig = useClientConfig();
  const activeSession = useActiveSession();
  const sessionId = activeSession?.sessionId;
  const language = useAppLanguageCode();
  const enabled = useIOSPushEnabled(sessionId);
  const { hasCompletedInitialSync } = useClientStartupContext();
  const homeserverUrl = mx.getHomeserverUrl();
  const userId = mx.getUserId?.() ?? undefined;
  const signInRequired = useCloudflareAccessSignInRequired(homeserverUrl);
  const pushAllowed = cloudflareAccessAllowsPush(homeserverUrl);
  const native = isNativePushPlatform();
  const isAndroid = isNativeAndroidPushPlatform();
  const androidPushConfigured = useNativeAndroidPushConfigured();
  const pushConfigured = !isAndroid || androidPushConfigured;
  const logTag = isAndroid ? '[android-push]' : '[ios-push]';
  const pushService = isAndroid ? 'FCM' : 'APNs';
  // The notification extension is part of the iPhone and iPad app only: the Mac app registers
  // for pushes as they do, but has no extension to share accounts and avatars with.
  const nativeNotificationsAvailable = isNativeNotificationsAvailable();
  const configKey = JSON.stringify(isAndroid ? clientConfig.push?.android : clientConfig.push?.ios);
  const stableConfig = useMemo(
    () =>
      native && sessionId
        ? resolveIOSPushConfig(clientConfig, sessionId, language, isAndroid ? 'android' : 'ios')
        : undefined,
    // Key on the deployment config, not the generated tag, which storage may fail to keep.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [native, sessionId, language, isAndroid, configKey]
  );
  const [permission, setPermission] = useState<NativePushPermission>();
  const eligible = Boolean(
    stableConfig && pushConfigured && enabled && pushAllowed && !signInRequired
  );
  const shouldCheckPermission = native && (eligible || nativeNotificationsAvailable);
  const shouldDisablePusher = !pushAllowed && pushConfigured;
  // What a rich notification needs of the app itself: pushes that name their sender (an
  // `event_id_only` push does not, and a server behind Cloudflare Access gets no other), turned
  // on here and allowed by the server.
  const richPushConfigured =
    nativeNotificationsAvailable &&
    stableConfig !== undefined &&
    resolveEffectiveIOSPushFormat(stableConfig, homeserverUrl) === 'full' &&
    enabled &&
    pushAllowed &&
    Boolean(sessionId);
  // Only then does the notification extension get the account and its members' avatars.
  const richPushEligible = richPushConfigured && !signInRequired && permission === 'granted';
  const richPushPermissionPending = richPushConfigured && permission === undefined;
  const lastAvatarSnapshotRef = useRef<string | undefined>(undefined);
  const retryAvatars = useRef<() => void>(undefined);
  const tokenListener = useRef<ReturnType<typeof PushNotifications.addListener>>(undefined);
  // The tag under which the app has stored the account, once it has: it keeps avatars only for
  // an account it knows.
  const [sharedAccountTag, setSharedAccountTag] = useState<string>();
  // Counts the times the app became active while the account was not shared although it should
  // be, as after the app could not store it: each is another try.
  const [accountRetryTick, setAccountRetryTick] = useState(0);
  // Android retries registration on foreground even when the granted snapshot has not changed.
  const [foregroundTick, setForegroundTick] = useState(0);
  const latest = useLatestRef({
    enabled,
    permission,
    signInRequired,
    pushAllowed,
    richPushEligible,
    sharedAccountTag,
  });

  // Share the account with the Notification Service Extension while rich notifications can
  // show, and take away what may no longer be shared once they cannot.
  useEffect(() => {
    if (!nativeNotificationsAvailable || !sessionId) return undefined;
    if (!richPushEligible) {
      // The first permission check is still out: nothing says yet that the account must go.
      if (richPushPermissionPending) return undefined;
      lastAvatarSnapshotRef.current = undefined;
      setSharedAccountTag(undefined);
      // Never rejects. What it leaves is removed when the app next becomes active
      // (useReconcileNativeNotifications).
      void reconcileIOSPushNativeState({ clientConfig, permission });
      return undefined;
    }
    if (!userId) return undefined;
    // Always the per-session tag that `mindroom_account` carries in APNs payloads, never a
    // deployment-level `pushConfig.profileTag`.
    const accountTag = getOrCreateIOSPushProfileTag(sessionId);
    // Only the accounts whose tag is stored are kept when the shared accounts are reconciled. A
    // tag that storage did not keep (full, or blocked) would be shared now and removed then.
    if (getStoredIOSPushProfileTag(sessionId) !== accountTag) return undefined;

    let cancelled = false;
    const shareAccount = async () => {
      // First the accounts that may no longer share go, the other accounts on the device among
      // them. The app takes both changes in the order they are asked for.
      await reconcileIOSPushNativeState({ clientConfig, permission });
      // Asked for now, the account would be stored after the reconcile of a later effect.
      if (cancelled || getActiveSession()?.sessionId !== sessionId) return;
      await syncNativeNotificationAccount({ accountTag, userId });
      if (!cancelled) setSharedAccountTag(accountTag);
    };
    shareAccount().catch((error: unknown) => {
      // Tried again when the app next becomes active.
      // eslint-disable-next-line no-console
      console.warn('[ios-push] could not sync notification account', error);
    });
    return () => {
      cancelled = true;
    };
  }, [
    clientConfig,
    accountRetryTick,
    nativeNotificationsAvailable,
    permission,
    richPushPermissionPending,
    richPushEligible,
    sessionId,
    userId,
  ]);

  // Pre-warm sender avatars in the shared App Group cache once initial sync completes.
  useEffect(() => {
    if (!richPushEligible || !hasCompletedInitialSync || !userId) return undefined;
    // Only for the account that the effect above has stored in the app, which keeps no avatars
    // of an account it does not know.
    const accountTag = sharedAccountTag;
    if (!accountTag || accountTag !== getStoredIOSPushProfileTag(sessionId)) return undefined;

    let timer: ReturnType<typeof setTimeout> | undefined;
    // The downloads of the latest list, while they are under way.
    let downloads: AbortController | undefined;
    const syncAvatarsNow = (force = false) => {
      const avatars = collectJoinedMemberAvatars(mx);
      const snapshot = JSON.stringify({ accountTag, avatars });
      if (!force && snapshot === lastAvatarSnapshotRef.current) return;
      lastAvatarSnapshotRef.current = snapshot;
      // The app stores nothing for an earlier list than its latest.
      downloads?.abort();
      const controller = new AbortController();
      downloads = controller;
      prewarmNativeNotificationAvatars(mx, accountTag, avatars, controller.signal)
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          if (lastAvatarSnapshotRef.current === snapshot) {
            lastAvatarSnapshotRef.current = undefined;
          }
          // eslint-disable-next-line no-console
          console.warn('[ios-push] could not sync notification avatars', error);
        })
        .finally(() => {
          if (downloads === controller) downloads = undefined;
        });
    };

    const scheduleSync = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => syncAvatarsNow(), NATIVE_AVATAR_SYNC_DEBOUNCE_MS);
    };

    const retryMissingAvatars = () => syncAvatarsNow(true);
    retryAvatars.current = retryMissingAvatars;

    syncAvatarsNow();
    mx.on?.(RoomMemberEvent.Membership, scheduleSync);
    mx.on?.(RoomStateEvent.Members, scheduleSync);
    if (typeof window !== 'undefined') window.addEventListener('online', retryMissingAvatars);

    return () => {
      retryAvatars.current = undefined;
      if (timer !== undefined) clearTimeout(timer);
      if (downloads) {
        // Cut off: the same list is sent again, and what is still missing downloaded.
        downloads.abort();
        lastAvatarSnapshotRef.current = undefined;
      }
      if (typeof window !== 'undefined') window.removeEventListener('online', retryMissingAvatars);
      mx.removeListener?.(RoomMemberEvent.Membership, scheduleSync);
      mx.removeListener?.(RoomStateEvent.Members, scheduleSync);
    };
  }, [hasCompletedInitialSync, mx, richPushEligible, sessionId, sharedAccountTag, userId]);

  // Tokens can arrive from a registration started earlier, so the listener lives as long as the client.
  useEffect(() => {
    if (!sessionId || !native || !stableConfig || !pushConfigured) return undefined;
    let disposed = false;
    const isCurrent = () => !disposed && getActiveSession()?.sessionId === sessionId;
    const registrationHandle = PushNotifications.addListener('registration', ({ value }) => {
      const state = latest.current;
      if (!isCurrent()) return;
      if (!state.pushAllowed) {
        disableIOSPushPusher(mx, stableConfig, sessionId).catch(() => undefined);
        return;
      }
      if (!state.enabled || state.signInRequired) return;
      checkNativePushPermission()
        .then((currentPermission) => {
          const currentState = latest.current;
          if (
            !isCurrent() ||
            currentPermission !== 'granted' ||
            !currentState.pushAllowed ||
            !currentState.enabled ||
            currentState.signInRequired
          ) {
            return undefined;
          }
          return upsertIOSPushPusher(mx, stableConfig, value, sessionId);
        })
        .catch((error: unknown) => {
          // eslint-disable-next-line no-console
          console.warn(`${logTag} could not register the pusher`, error);
        });
    });
    tokenListener.current = registrationHandle;
    const errorHandle = PushNotifications.addListener('registrationError', (error) => {
      // eslint-disable-next-line no-console
      console.warn(`${logTag} ${pushService} registration failed`, error);
    });
    return () => {
      disposed = true;
      tokenListener.current = undefined;
      registrationHandle.then((listener) => listener.remove()).catch(() => undefined);
      errorHandle.then((listener) => listener.remove()).catch(() => undefined);
    };
  }, [latest, logTag, mx, native, pushConfigured, pushService, sessionId, stableConfig]);

  useEffect(() => {
    if (!sessionId || getActiveSession()?.sessionId !== sessionId) return undefined;
    if (shouldDisablePusher && stableConfig) {
      disableIOSPushPusher(mx, stableConfig, sessionId).catch(() => undefined);
    }
    if (!shouldCheckPermission) {
      setPermission(undefined);
      return undefined;
    }

    let disposed = false;
    const isCurrent = () => !disposed && getActiveSession()?.sessionId === sessionId;
    let latestCheck = 0;
    let appActive: boolean | undefined;
    const unsubscribe = subscribeToNativePushPermissionResult((resolved) => {
      if (!isCurrent()) return;
      // A check started before the dialog answered can no longer update the snapshot.
      latestCheck += 1;
      setPermission(resolved);
    });
    const logFailure = (error: unknown) => {
      // eslint-disable-next-line no-console
      console.warn(`${logTag} could not check or request push permission`, error);
    };
    const refreshPermission = async (foreground = false) => {
      const check = ++latestCheck;
      const wasGranted = latest.current.permission === 'granted';
      const next = await checkNativePushPermission();
      if (!isCurrent() || check !== latestCheck) return;
      if (next === 'granted' || next === 'denied' || next === 'prompt-with-rationale') {
        markNativePushPermissionAttempted();
      }
      setPermission(next);
      // A new grant already triggers registration and account sharing.
      if (foreground && wasGranted && next === 'granted') {
        if (isAndroid) setForegroundTick((tick) => tick + 1);
        const state = latest.current;
        if (state.richPushEligible) {
          if (state.sharedAccountTag !== getStoredIOSPushProfileTag(sessionId)) {
            setAccountRetryTick((tick) => tick + 1);
          } else retryAvatars.current?.();
        }
      }
      if (!eligible || next !== 'prompt') return;
      const isActive = appActive ?? (await NativeApp.getState?.())?.isActive ?? true;
      if (isCurrent() && check === latestCheck && (appActive ?? isActive)) {
        await requestNativePushPermission('automatic');
      }
    };
    const handle = NativeApp.addListener('appStateChange', ({ isActive }) => {
      if (!isCurrent()) return;
      appActive = isActive;
      if (isActive) refreshPermission(true).catch(logFailure);
    });
    refreshPermission().catch(logFailure);
    return () => {
      disposed = true;
      unsubscribe();
      handle.then((listener) => listener.remove()).catch(() => undefined);
    };
  }, [
    eligible,
    isAndroid,
    latest,
    logTag,
    mx,
    sessionId,
    shouldCheckPermission,
    shouldDisablePusher,
    stableConfig,
  ]);

  useEffect(() => {
    const listener = tokenListener.current;
    if (!eligible || permission !== 'granted' || !listener) return undefined;
    let disposed = false;
    listener
      .then(() => {
        if (disposed || getActiveSession()?.sessionId !== sessionId) return undefined;
        return registerIOSPush();
      })
      .catch((error: unknown) => {
        // eslint-disable-next-line no-console
        console.warn(`${logTag} could not register with ${pushService}`, error);
      });
    return () => {
      disposed = true;
    };
  }, [eligible, foregroundTick, logTag, mx, permission, pushService, sessionId, stableConfig]);

  return null;
}

type PushTarget = { roomId: string; eventId?: string; accountTag?: string };

const readPushTarget = (data: unknown): PushTarget | undefined => {
  if (!data || typeof data !== 'object') return undefined;
  const {
    room_id: roomId,
    event_id: eventId,
    [IOS_PUSH_ACCOUNT_KEY]: accountTag,
    mindroom_ring: ring,
  } = data as Record<string, unknown>;
  if (typeof roomId !== 'string' || !roomId.startsWith('!')) return undefined;
  const isRing =
    (ring !== null && typeof ring === 'object') ||
    (typeof ring === 'string' && ring.trim().length > 0);
  return {
    roomId,
    // A tapped call ring opens the room (as the ring card's Open does) rather than jumping to the
    // ring event; the existing call UI then decides whether the call is still live.
    eventId: !isRing && typeof eventId === 'string' ? eventId : undefined,
    accountTag: typeof accountTag === 'string' ? accountTag : undefined,
  };
};

/** The push that made another account active, until that account's pages mount and take it. */
let switchedPush: { sessionId: string; target: PushTarget; resumed: boolean } | undefined;

const switchToPushAccount = (sessionId: string): boolean => {
  try {
    return !!setActiveSession(sessionId);
  } catch {
    return false;
  }
};

/**
 * Opens a tapped push once the first sync is done. On iOS resume, wait for a server sync if the
 * message is not already live.
 * A push of another signed-in account makes that account active and opens there. A push for a
 * room this account is not in (an account signed out, a room left) is ignored.
 */
export function NativeIOSPushOpenFeature() {
  const mx = useMatrixClient();
  const navigate = useNavigate();
  const sessionId = useActiveSession()?.sessionId;
  const { key } = useLocation();
  const navigationType = useNavigationType();
  const { navigateRoom } = useRoomNavigate();
  const { hasCompletedInitialSync } = useClientStartupContext();
  const [target, setTarget] = useState<PushTarget & { fromKey: string }>();
  const [resume, setResume] = useState<'inactive' | 'waiting' | 'synced'>();
  const latestKey = useLatestRef(key);
  const native = isNativePushPlatform();
  const ios = isNativeIOSPlatform();

  useEffect(() => {
    const isServerSync = (state: SyncState | null, fromCache?: boolean) =>
      (state === SyncState.Prepared || state === SyncState.Syncing) && !fromCache;
    if (sessionId && switchedPush?.sessionId === sessionId) {
      if (switchedPush.resumed) {
        // Only the destination's own server sync counts, even if it landed before mounting.
        setResume(
          isServerSync(mx.getSyncState(), mx.getSyncStateData()?.fromCache) ? 'synced' : 'waiting'
        );
      }
      setTarget({ ...switchedPush.target, fromKey: latestKey.current });
      switchedPush = undefined;
    }
    if (!ios) return undefined;

    const handle = NativeApp.addListener('appStateChange', ({ isActive }) => {
      setResume((phase) => (!isActive ? 'inactive' : phase === 'inactive' ? 'waiting' : phase));
    });
    const onSync: ClientEventHandlerMap[ClientEvent.Sync] = (state, _previous, data) => {
      if (isServerSync(state, data?.fromCache)) {
        setResume((phase) => (phase === 'waiting' ? 'synced' : phase));
      }
    };
    mx.on(ClientEvent.Sync, onSync);
    return () => {
      mx.removeListener(ClientEvent.Sync, onSync);
      handle.then((listener) => listener.remove()).catch(() => undefined);
    };
  }, [ios, latestKey, mx, sessionId]);

  useEffect(() => {
    if (!native) return undefined;
    const handle = PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
      const next = readPushTarget(action.notification.data);
      if (next) setTarget({ ...next, fromKey: latestKey.current });
    });
    return () => {
      handle.then((listener) => listener.remove()).catch(() => undefined);
    };
  }, [latestKey, native]);

  useEffect(() => {
    if (!target) return;
    const { eventId, fromKey, accountTag, roomId } = target;
    const resumed = !!eventId && resume !== undefined;
    // Push/back navigation supersedes a waiting tap, but route canonicalization doesn't.
    if (resumed && fromKey !== key && navigationType !== NavigationType.Replace) {
      setTarget(undefined);
      return;
    }
    const owner = accountTag ? findIOSPushAccount(accountTag) : undefined;
    if (owner && owner.sessionId !== sessionId) {
      // Start the destination's client in the foreground so its startup sync qualifies.
      if (resumed && resume === 'inactive') return;
      if (!switchToPushAccount(owner.sessionId)) {
        setTarget({ ...target, accountTag: undefined });
        return;
      }
      switchedPush = { sessionId: owner.sessionId, target, resumed };
      setTarget(undefined);
      void navigate(resolveSessionRestorePath(owner.lastKnownPath));
      return;
    }
    if (!hasCompletedInitialSync) return;
    const room = mx.getRoom(roomId);
    if (resumed && resume !== 'synced') {
      const main = room?.getUnfilteredTimelineSet();
      const timeline = room?.getTimelineForEvent(eventId);
      // The room can have a live thread root even if the thread's copy isn't live.
      if (
        (!main || main.getTimelineForEvent(eventId) !== main.getLiveTimeline()) &&
        (!timeline || timeline !== timeline.getTimelineSet().getLiveTimeline())
      ) {
        return;
      }
    }
    setTarget(undefined);
    if (room?.getMyMembership() !== KnownMembership.Join) return;
    // A thread's back button leads to the thread's room, not to where the app was left.
    navigateRoom(roomId, eventId, { state: OPENED_FROM_OUTSIDE_STATE });
  }, [
    hasCompletedInitialSync,
    key,
    mx,
    navigate,
    navigateRoom,
    navigationType,
    resume,
    sessionId,
    target,
  ]);

  return null;
}
