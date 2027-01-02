// @vitest-environment jsdom
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import {
  matrixDevicePinsStoragePrefix,
  secretAnswerStorageKey,
} from '../../preferences/accountStorageKeys';
import { clientSessions } from '../../computer/clientSessions';
import { mindroomTransport } from '../../computer/mindroomTransport';
import { getActiveSession, listSessions, putSession } from '../../matrix/session/sessions';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import {
  clearAllCacheAndReload,
  logoutClient,
  MeetingCaptureInProgress,
  removeCurrentClientSessionAndReload,
  removeSessionAndReload,
} from './sessionLifecycle';

import { accountOperationInFlight } from './accountOperation';

// What happened, in order: each request (`<method> <url> <bearer>`), a call's leave and the reload.
const steps = vi.hoisted(() => [] as string[]);
vi.mock('../../routes/pathUtils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../routes/pathUtils')>()),
  reloadAppAt: () => {
    steps.push('reload');
  },
}));
vi.mock('../../matrix/openidAudience', () => ({
  requestAudienceOpenIdToken: async () => ({ access_token: 'openid' }),
}));

const ALICE = '@alice:example.org';

afterEach(() => {
  localStorage.clear();
  steps.length = 0;
  vi.unstubAllGlobals();
});

it("ends each of the account's MindRoom sessions at sign-out, before the page reloads", async () => {
  let signIns = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      if (method === 'POST') {
        signIns += 1;
        return Response.json({ session_token: `session-${signIns}`, expires_at: 2e9 });
      }
      steps.push(`${method} ${String(input)} ${new Headers(init.headers).get('Authorization')}`);
      return new Response(null, { status: 204 });
    })
  );
  const alice = putSession({
    baseUrl: 'https://matrix.example.org',
    userId: ALICE,
    deviceId: 'DEVICE',
    accessToken: 'token',
  });
  const mx = {
    getHomeserverUrl: () => 'https://matrix.example.org',
    getSafeUserId: () => ALICE,
    getUserId: () => ALICE,
    getDeviceId: () => alice.deviceId,
    stopClient: () => undefined,
    clearStores: () => Promise.resolve(),
  } as unknown as MatrixClient;
  const one = clientSessions(mx, 'https://one.example.org');
  await one.send('/api/plugins');
  await clientSessions(mx, 'https://two.example.org').send('/api/plugins');
  // A call's leave, which must still have the session, answers a little later.
  one.beforeRevoke(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(() => {
          steps.push('leave');
          resolve();
        }, 10);
      })
  );
  steps.length = 0;

  vi.stubGlobal('mindroomDesktop', {
    releaseMeetingCapture: vi.fn(async () => {
      steps.push('release-meeting-capture');
    }),
  });
  const pins = `${matrixDevicePinsStoragePrefix(ALICE)}https://one.example.org`;
  const otherPins = `${matrixDevicePinsStoragePrefix('@bob:example.org')}https://one.example.org`;
  const pendingAnswer = secretAnswerStorageKey(ALICE, '/sample');
  const otherPending = secretAnswerStorageKey('@bob:example.org', '/sample');
  localStorage.setItem(pendingAnswer, '1');
  localStorage.setItem(otherPending, '1');
  localStorage.setItem(pins, '{}');
  localStorage.setItem(otherPins, '{}');
  await removeCurrentClientSessionAndReload(mx, alice);

  expect(localStorage.getItem(pins)).toBeNull();
  expect(localStorage.getItem(otherPins)).toBe('{}');
  expect(localStorage.getItem(pendingAnswer)).toBeNull();
  expect(localStorage.getItem(otherPending)).toBe('1');
  expect(steps).toEqual([
    'release-meeting-capture',
    'DELETE https://two.example.org/api/client-sessions Bearer session-2',
    'leave',
    'DELETE https://one.example.org/api/client-sessions Bearer session-1',
    'reload',
  ]);
});

it('cuts off accepted logout before native release and teardown awaits', async () => {
  const mx = {
    getHomeserverUrl: () => 'https://matrix.example.org',
    getUserId: () => ALICE,
    getSafeUserId: () => ALICE,
    getDeviceId: () => 'DEVICE',
    stopClient: () => undefined,
    logout: async () => undefined,
    clearStores: async () => undefined,
  } as unknown as MatrixClient;
  const allowedAtRelease: boolean[] = [];
  vi.stubGlobal('mindroomDesktop', {
    releaseMeetingCapture: vi.fn(async () => {
      allowedAtRelease.push(!isClientDeactivated(mx));
      return true;
    }),
  });
  await logoutClient(mx);
  expect(allowedAtRelease).toEqual([false, false]);
});

it.each(['logout', 'remove', 'clear cache'] as const)(
  'flushes transport leaves before stopping sync or logging out (%s)',
  async (teardown) => {
    const alice = putSession({
      baseUrl: 'https://matrix.example.org',
      userId: ALICE,
      deviceId: 'DEVICE',
      accessToken: 'token',
    });
    const mx = {
      getHomeserverUrl: () => 'https://matrix.example.org',
      getSafeUserId: () => ALICE,
      getUserId: () => ALICE,
      getDeviceId: () => alice.deviceId,
      stopClient: () => {
        steps.push('stop');
      },
      logout: async () => {
        steps.push('logout');
      },
      clearStores: () => Promise.resolve(),
    } as unknown as MatrixClient;
    mindroomTransport(mx, { directOrigin: 'https://mindroom.example.org' }).beforeRevoke(
      async () => {
        await Promise.resolve();
        steps.push('leave');
      }
    );
    if (teardown !== 'remove') {
      const release = vi.fn(async () => true).mockResolvedValueOnce(false);
      vi.stubGlobal('mindroomDesktop', { releaseMeetingCapture: release });
      await expect(
        teardown === 'logout' ? logoutClient(mx, false) : clearAllCacheAndReload(mx)
      ).rejects.toBeInstanceOf(MeetingCaptureInProgress);
      expect(accountOperationInFlight()).toBe(false);
      expect(release).toHaveBeenCalledExactlyOnceWith('if-idle');
      expect(steps).toEqual([]);
      release.mockImplementationOnce(async () => steps.length === 0);
    }
    const operation =
      teardown === 'logout'
        ? logoutClient(mx, false)
        : teardown === 'remove'
          ? removeCurrentClientSessionAndReload(mx, alice)
          : clearAllCacheAndReload(mx);
    expect(accountOperationInFlight()).toBe(true);
    await operation;
    expect(accountOperationInFlight()).toBe(false);
    expect(steps.slice(0, 2)).toEqual(['leave', 'stop']);
    if (teardown === 'logout') expect(steps[2]).toBe('logout');
    expect(steps.filter((step) => step === 'leave')).toHaveLength(1);
  }
);

it.each(['another local account', 'only separate accounts', 'unreadable registry'] as const)(
  'chooses the next account on desktop logout with %s',
  async (scenario) => {
    const add = (userId: string) =>
      putSession({
        userId,
        baseUrl: 'https://matrix.example.org',
        deviceId: 'DEVICE',
        accessToken: 'token',
      });
    const carol = scenario === 'another local account' ? add('@carol:example.org') : undefined;
    const bob = add('@bob:example.org');
    const alice = add(ALICE);
    const list = vi.fn(async () => {
      expect(getActiveSession()).toEqual(alice);
      if (scenario === 'unreadable registry') throw new Error('Unreadable');
      return {
        ok: true,
        value: {
          profiles: [{ id: 'work', account: { userId: bob.userId, baseUrl: `${bob.baseUrl}/` } }],
        },
      };
    });
    vi.stubGlobal('mindroomDesktop', { profiles: { currentId: 'default', list } });
    await removeSessionAndReload(alice);
    expect(list).toHaveBeenCalledOnce();
    expect(getActiveSession()).toEqual(scenario === 'unreadable registry' ? bob : carol);
    expect(listSessions()).toEqual(carol ? [bob, carol] : [bob]);
  }
);
