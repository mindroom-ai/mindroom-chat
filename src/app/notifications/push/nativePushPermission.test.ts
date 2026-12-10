// @vitest-environment jsdom
import { Capacitor } from '@capacitor/core';
import { PushNotifications, type PermissionStatus } from '@capacitor/push-notifications';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMindRoomPushConfigPlugin } from '../../native/androidPushConfig';
import {
  checkNativePushPermission,
  requestNativePushPermission,
  subscribeToNativePushPermissionResult,
} from './nativePushPermission';

vi.mock('@capacitor/push-notifications', () => ({
  PushNotifications: { checkPermissions: vi.fn(), requestPermissions: vi.fn() },
}));
vi.mock('../../native/androidPushConfig', () => ({ getMindRoomPushConfigPlugin: vi.fn() }));

const checkPermissions = vi.mocked(PushNotifications.checkPermissions);
const requestPermissions = vi.mocked(PushNotifications.requestPermissions);
const areNotificationsEnabled = vi.fn(async () => ({ enabled: true }));
const shouldShowPermissionRationale = vi.fn(async () => ({ shouldShowRationale: false }));

const pendingPermission = () => {
  let resolve!: (status: PermissionStatus) => void;
  const promise = new Promise<PermissionStatus>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

beforeEach(() => {
  localStorage.clear();
  vi.resetAllMocks();
  vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
  vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('ios');
  vi.spyOn(Capacitor, 'isPluginAvailable').mockImplementation(
    (name) => name === 'MindRoomPushConfig'
  );
  vi.mocked(getMindRoomPushConfigPlugin).mockReturnValue({
    isConfigured: vi.fn(),
    areNotificationsEnabled,
    shouldShowPermissionRationale,
  });
  checkPermissions.mockResolvedValue({ receive: 'prompt' });
  requestPermissions.mockResolvedValue({ receive: 'granted' });
});

afterEach(() => vi.restoreAllMocks());

describe('permission reads', () => {
  it.each([undefined, 'not-a-permission'])(
    'treats %s as unknown, not a fresh prompt',
    async (receive) => {
      checkPermissions.mockResolvedValue({ receive } as PermissionStatus);
      await expect(checkNativePushPermission()).resolves.toBe('unknown');
    }
  );

  it.each(['granted', 'denied', 'prompt-with-rationale'] as const)(
    'does not write the attempt marker when reading %s',
    async (receive) => {
      checkPermissions.mockResolvedValue({ receive });
      const write = vi.spyOn(Storage.prototype, 'setItem');
      await expect(checkNativePushPermission()).resolves.toBe(receive);
      expect(write).not.toHaveBeenCalled();
    }
  );

  it('reads the OS while a permission request is still open', async () => {
    const dialog = pendingPermission();
    requestPermissions.mockReturnValueOnce(dialog.promise);
    const request = requestNativePushPermission('automatic');
    try {
      await expect(checkNativePushPermission()).resolves.toBe('prompt');
      expect(checkPermissions).toHaveBeenCalledOnce();
    } finally {
      dialog.resolve({ receive: 'granted' });
      await request;
    }
  });
});

describe('Android permission', () => {
  beforeEach(() => {
    vi.mocked(Capacitor.getPlatform).mockReturnValue('android');
  });

  it('lets a Settings tap retry after Capacitor caches denied on Back dismissal', async () => {
    checkPermissions.mockResolvedValue({ receive: 'denied' });
    const listener = vi.fn();
    const unsubscribe = subscribeToNativePushPermissionResult(listener);
    try {
      await expect(requestNativePushPermission('manual')).resolves.toBe('granted');
      expect(requestPermissions).toHaveBeenCalledOnce();
      expect(listener).toHaveBeenCalledExactlyOnceWith('granted');
    } finally {
      unsubscribe();
    }
  });

  it('honors a permanent denial from Android', async () => {
    checkPermissions.mockResolvedValue({ receive: 'denied' });
    requestPermissions.mockResolvedValue({ receive: 'denied' });
    await expect(requestNativePushPermission()).resolves.toBe('denied');
    expect(requestPermissions).toHaveBeenCalledOnce();
  });

  it('honors disabled system notifications even when Android reports granted', async () => {
    checkPermissions.mockResolvedValue({ receive: 'granted' });
    areNotificationsEnabled.mockResolvedValue({ enabled: false });
    await expect(checkNativePushPermission()).resolves.toBe('denied');
    await expect(requestNativePushPermission()).resolves.toBe('denied');
    expect(requestPermissions).toHaveBeenCalledOnce();
  });

  it('resolves a prompt as rationale when Android shows rationale or the probe fails', async () => {
    shouldShowPermissionRationale
      .mockResolvedValueOnce({ shouldShowRationale: true })
      .mockRejectedValueOnce(new Error('Unavailable'));
    await expect(checkNativePushPermission()).resolves.toBe('prompt-with-rationale');
    await expect(checkNativePushPermission()).resolves.toBe('prompt-with-rationale');
  });
});

it.each([
  ['granted', 'android'],
  ['denied', 'ios'],
] as const)('publishes a manual %s result on %s without prompting', async (receive, platform) => {
  vi.mocked(Capacitor.getPlatform).mockReturnValue(platform);
  checkPermissions.mockResolvedValue({ receive });
  const listener = vi.fn();
  const unsubscribe = subscribeToNativePushPermissionResult(listener);
  try {
    await expect(checkNativePushPermission()).resolves.toBe(receive);
    expect(listener).not.toHaveBeenCalled();
    await expect(requestNativePushPermission('manual')).resolves.toBe(receive);
    expect(requestPermissions).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledExactlyOnceWith(receive);
  } finally {
    unsubscribe();
  }
});

it.each(['read throws', 'write throws', 'write lost'] as const)(
  'skips the automatic prompt but permits a Settings tap when storage %s',
  async (failure) => {
    const blocked = () => {
      throw new Error('Blocked');
    };
    if (failure === 'read throws')
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
    else {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(
        failure === 'write throws' ? blocked : () => undefined
      );
    }
    await expect(requestNativePushPermission('automatic')).resolves.toBe('prompt');
    expect(requestPermissions).not.toHaveBeenCalled();
    await expect(requestNativePushPermission('manual')).resolves.toBe('granted');
    expect(requestPermissions).toHaveBeenCalledOnce();
  }
);

it('shares an automatic request with manual taps before and after the dialog starts', async () => {
  const check = pendingPermission();
  checkPermissions.mockReturnValueOnce(check.promise);
  const dialog = pendingPermission();
  requestPermissions.mockReturnValueOnce(dialog.promise);

  const first = requestNativePushPermission('manual');
  const automatic = requestNativePushPermission('automatic');
  const second = requestNativePushPermission('manual');
  check.resolve({ receive: 'prompt' });
  // Let the first tap finish checking while the dialog is still open.
  await new Promise<void>((resolve) => {
    window.setTimeout(resolve, 0);
  });
  dialog.resolve({ receive: 'granted' });

  await expect(Promise.all([first, automatic, second])).resolves.toEqual([
    'granted',
    'granted',
    'granted',
  ]);
  expect(checkPermissions).toHaveBeenCalledOnce();
  expect(requestPermissions).toHaveBeenCalledOnce();
});

it('rejects without emitting a permission when the request fails and lets a manual tap retry', async () => {
  const listener = vi.fn();
  const unsubscribe = subscribeToNativePushPermissionResult(listener);
  try {
    requestPermissions.mockRejectedValueOnce(new Error('Unavailable'));
    await expect(requestNativePushPermission('automatic')).rejects.toThrow('Unavailable');
    expect(listener).not.toHaveBeenCalled();
    await expect(requestNativePushPermission('manual')).resolves.toBe('granted');
    expect(listener).toHaveBeenCalledExactlyOnceWith('granted');
  } finally {
    unsubscribe();
  }
});
