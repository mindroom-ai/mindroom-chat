// @vitest-environment jsdom
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { putSession } from '../../matrix/session/sessions';
import {
  clearAllCacheAndReload,
  removeCurrentClientSessionAndReload,
  removeSessionAndReload,
  removeStoredSession,
} from './sessionLifecycle';

// Completed cleanup steps and the reload, in order.
const steps = vi.hoisted(() => [] as string[]);
const defaultClearAvatarCache = vi.hoisted(() => async () => {
  steps.push('notification avatars');
});
/** `clearNativeNotificationAvatarCache`, which a test replaces. */
const native = vi.hoisted(() => ({
  clearAvatarCache: defaultClearAvatarCache,
}));
vi.mock('../../native/nativeNotifications', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../native/nativeNotifications')>()),
  clearNativeNotificationAvatarCache: () => native.clearAvatarCache(),
}));
const clearJournal = vi.hoisted(() =>
  vi.fn(async (owner: string) => {
    await Promise.resolve();
    steps.push(`journal ${owner}`);
  })
);
vi.mock('../../composer/capture/captureJournal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../composer/capture/captureJournal')>()),
  clearCaptureJournal: clearJournal,
}));
vi.mock('../../notifications/push/iosPush', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../notifications/push/iosPush')>()),
  clearIOSPushState: async () => {
    await Promise.resolve();
    steps.push('native');
  },
}));
vi.mock('../../avatars/avatarMedia', () => ({
  // Finishes a little later, as deleting the kept avatars' cache would.
  clearFetchedAvatars: (userId?: string) =>
    new Promise<void>((resolve) => {
      setTimeout(() => {
        steps.push(`avatars ${userId ?? 'all'}`);
        resolve();
      }, 10);
    }),
}));
vi.mock('../../routes/pathUtils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../routes/pathUtils')>()),
  reloadAppAt: () => {
    steps.push('reload');
  },
}));

const ALICE = '@alice:example.org';
const BOB = '@bob:example.org';

const signIn = (userId: string) =>
  putSession({
    baseUrl: 'https://matrix.example.org',
    userId,
    deviceId: `${userId}-DEVICE`,
    accessToken: 'token',
  });

/** A started client of `userId`'s login; `deviceId` null for one that never learned its device. */
const clientOf = (userId: string, deviceId: string | null) =>
  ({
    getHomeserverUrl: () => 'https://matrix.example.org',
    getSafeUserId: () => userId,
    getDeviceId: () => deviceId,
    stopClient: () => undefined,
    clearStores: () => Promise.resolve(),
  }) as unknown as MatrixClient;

const accountCleanupSteps = ({ userId, sessionId }: ReturnType<typeof signIn>) => [
  `journal ${userId}`,
  `journal ${sessionId}`,
  'native',
  `avatars ${userId}`,
];

afterEach(() => {
  localStorage.clear();
  steps.length = 0;
  vi.unstubAllGlobals();
});

describe('removing an account deletes the avatars before the page reloads', () => {
  it('after the server logged the device out', async () => {
    const alice = signIn(ALICE);

    await removeCurrentClientSessionAndReload(clientOf(ALICE, alice.deviceId), alice);

    expect(steps).toEqual([...accountCleanupSteps(alice), 'reload']);
  });

  it('before a blocked UI journal can stall removal of a client without its device', async () => {
    const alice = signIn(ALICE);
    let finishJournal: () => void = () => undefined;
    const blockedJournal = new Promise<void>((resolve) => {
      finishJournal = resolve;
    });
    const journalStarted = `journal started ${ALICE}`;
    clearJournal.mockImplementationOnce(async (owner) => {
      steps.push(journalStarted);
      await blockedJournal;
      steps.push(`journal ${owner}`);
    });

    const removal = removeCurrentClientSessionAndReload(clientOf(ALICE, null));
    try {
      await vi.waitFor(() => expect(steps).toContain(journalStarted));
      expect(steps).toEqual(['native', `avatars ${ALICE}`, journalStarted]);
    } finally {
      finishJournal();
      await removal;
    }

    expect(steps).toEqual([
      'native',
      `avatars ${ALICE}`,
      journalStarted,
      `journal ${ALICE}`,
      `journal ${alice.sessionId}`,
      'reload',
    ]);
  });

  it('settles a rejected SDK clear and reloads when the device is known', async () => {
    const alice = signIn(ALICE);
    const client = clientOf(ALICE, alice.deviceId);
    client.clearStores = () => Promise.reject(new Error('store failure'));

    await removeCurrentClientSessionAndReload(client);

    expect(steps).toEqual([...accountCleanupSteps(alice), 'reload']);
  });

  it('finalizes a rejected SDK clear without clearing UI or reloading when the device is unknown', async () => {
    signIn(ALICE);
    const client = clientOf(ALICE, null);
    client.clearStores = () => Promise.reject(new Error('store failure'));

    await expect(removeCurrentClientSessionAndReload(client)).rejects.toThrow('store failure');

    expect(steps).toEqual(['native', `avatars ${ALICE}`]);
  });

  it('without a client, as Cancel on the connecting screen does', async () => {
    const alice = signIn(ALICE);

    await removeSessionAndReload(alice);

    expect(steps).toEqual([...accountCleanupSteps(alice), 'reload']);
  });

  it('of an inactive account, without a reload', async () => {
    const bob = signIn(BOB);
    signIn(ALICE);

    await removeStoredSession(bob);

    expect(steps).toEqual(accountCleanupSteps(bob));
  });
});

describe('clearing the cache', () => {
  const stubReload = () => {
    const replace = vi.fn(() => steps.push('reload'));
    vi.stubGlobal('location', { ...window.location, replace });
  };

  afterEach(() => {
    native.clearAvatarCache = defaultClearAvatarCache;
    vi.useRealTimers();
  });

  it('deletes every account’s avatars, also the ones the iOS app keeps for notifications, before the page reloads', async () => {
    stubReload();

    await clearAllCacheAndReload();

    expect(steps).toEqual(['notification avatars', 'avatars all', 'reload']);
  });

  it('reloads although the iOS app could not clear its notification avatars', async () => {
    stubReload();
    native.clearAvatarCache = () => Promise.reject(new Error('no plugin'));

    await clearAllCacheAndReload();

    expect(steps).toEqual(['avatars all', 'reload']);
  });

  it('reloads after a while although the iOS app never answers', async () => {
    stubReload();
    // A callback of iOS that is never called.
    native.clearAvatarCache = () => new Promise<void>(() => undefined);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const clearing = clearAllCacheAndReload();
    await vi.advanceTimersByTimeAsync(4900);
    expect(steps).toEqual([]);

    await vi.advanceTimersByTimeAsync(200);
    await clearing;
    expect(steps).toEqual(['avatars all', 'reload']);
  });
});
