import { Capacitor } from '@capacitor/core';
import { PushNotifications } from '@capacitor/push-notifications';
import { getMindRoomPushConfigPlugin } from '../../native/androidPushConfig';

export type NativePushPermission =
  'prompt' | 'prompt-with-rationale' | 'granted' | 'denied' | 'unknown';

// The device has been asked, or the OS already has a decision. Kept across sign-out.
const PUSH_PERMISSION_ATTEMPTED_KEY = 'mindroom_native_push_permission_attempted';

export const isNativeAndroidPushPlatform = (): boolean =>
  Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';

const parseNativePushPermission = (receive: unknown): NativePushPermission => {
  switch (receive) {
    case 'prompt':
    case 'prompt-with-rationale':
    case 'granted':
    case 'denied':
      return receive;
    default:
      return 'unknown';
  }
};

const resolveAndroidPushPermission = async (
  permission: NativePushPermission
): Promise<NativePushPermission> => {
  if (!isNativeAndroidPushPlatform() || !Capacitor.isPluginAvailable('MindRoomPushConfig')) {
    return permission;
  }
  try {
    if (permission === 'granted') {
      const result = await getMindRoomPushConfigPlugin().areNotificationsEnabled();
      if (result?.enabled === false) return 'denied';
    } else if (permission === 'prompt') {
      // Capacitor may report a fresh prompt after a grant is revoked in Android Settings.
      const result = await getMindRoomPushConfigPlugin().shouldShowPermissionRationale?.();
      if (result?.shouldShowRationale === true) return 'prompt-with-rationale';
    }
  } catch {
    // A failed rationale probe must not turn a possible opt-out into an automatic prompt.
    if (permission === 'prompt') return 'prompt-with-rationale';
  }
  return permission;
};

export const checkNativePushPermission = async (): Promise<NativePushPermission> => {
  const permissions = await PushNotifications.checkPermissions();
  return resolveAndroidPushPermission(parseNativePushPermission(permissions?.receive));
};

export const markNativePushPermissionAttempted = (): void => {
  try {
    window.localStorage.setItem(PUSH_PERMISSION_ATTEMPTED_KEY, '1');
  } catch {
    // An explicit tap still works when storage is unavailable.
  }
};

const resultListeners = new Set<(permission: NativePushPermission) => void>();

const publishNativePushPermissionResult = (permission: NativePushPermission): void => {
  resultListeners.forEach((listener) => listener(permission));
};

export const subscribeToNativePushPermissionResult = (
  listener: (permission: NativePushPermission) => void
): (() => void) => {
  resultListeners.add(listener);
  return () => {
    resultListeners.delete(listener);
  };
};

let inFlightRequest: Promise<NativePushPermission> | undefined;

export const requestNativePushPermission = async (
  mode: 'manual' | 'automatic' = 'manual'
): Promise<NativePushPermission> => {
  if (inFlightRequest) return inFlightRequest;
  if (mode === 'automatic') {
    try {
      const storage = window.localStorage;
      if (storage.getItem(PUSH_PERMISSION_ATTEMPTED_KEY) !== null) return 'prompt';
      storage.setItem(PUSH_PERMISSION_ATTEMPTED_KEY, '1');
      if (storage.getItem(PUSH_PERMISSION_ATTEMPTED_KEY) !== '1') return 'prompt';
    } catch {
      // Without a persistent marker an automatic prompt could nag on every launch.
      return 'prompt';
    }
  } else {
    const current = await checkNativePushPermission();
    if (inFlightRequest) return inFlightRequest;
    if (current === 'granted') {
      publishNativePushPermissionResult(current);
      return current;
    }
    // iOS does not re-prompt. On Android, Capacitor may cache "denied" after Back even
    // though the OS can still show the dialog in response to this explicit tap.
    if (!isNativeAndroidPushPlatform() && current !== 'prompt') {
      publishNativePushPermissionResult(current);
      return current;
    }
    markNativePushPermissionAttempted();
  }

  inFlightRequest = (async () => {
    const permissions = await PushNotifications.requestPermissions();
    const resolved = await resolveAndroidPushPermission(
      parseNativePushPermission(permissions?.receive)
    );
    publishNativePushPermissionResult(resolved);
    return resolved;
  })().finally(() => {
    inFlightRequest = undefined;
  });
  return inFlightRequest;
};
