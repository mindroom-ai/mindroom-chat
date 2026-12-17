import React from 'react';
import { createClient } from 'matrix-js-sdk';
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpecVersions } from './SpecVersions';
import { createSessionTokenRefresh } from '../matrix/client/sessionTokenRefresh';
import { useSpecVersions } from '../matrix/hooks/useSpecVersions';
import { getActiveSession, putSession, updateSessionLastPath } from '../matrix/session/sessions';

vi.mock('folds', async () => {
  const reactModule = await import('react');

  return {
    Box: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement('div', null, children),
    Dialog: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement('div', null, children),
    Text: ({ children }: { children: React.ReactNode }) =>
      reactModule.createElement('span', null, children),
    Button: ({ children, onClick }: { children: React.ReactNode; onClick?: () => void }) =>
      reactModule.createElement('button', { onClick }, children),
    Spinner: () => reactModule.createElement('div', null, 'spinner'),
    config: {
      space: {
        S400: '16px',
      },
    },
  };
});

vi.mock('../ui/splash/SplashScreen', () => ({
  SplashScreen: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));
vi.mock('../ui/splash/BrandedSplashScreen', () => ({
  MindRoomSplashScreen: ({ children }: { children: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

vi.mock('../account/lifecycle/sessionLifecycle', () => ({
  clearAllCacheAndReload: vi.fn(() => Promise.resolve()),
}));
vi.mock('../account/lifecycle/initMatrix', () => ({
  cancelConnectingSession: vi.fn(() => Promise.resolve()),
}));

const flushPromises = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve);
  });

describe('SpecVersions authenticated cold start', () => {
  beforeEach(() => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      removeItem: (key: string) => storage.delete(key),
      setItem: (key: string, value: string) => storage.set(key, value),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('loads uncached versions through the authenticated session request', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      status: 200,
      json: vi.fn().mockResolvedValue({ versions: ['v1.11'] }),
    });
    vi.stubGlobal('fetch', fetchMock);
    putSession({
      baseUrl: 'https://example.com',
      userId: '@alice:example.com',
      deviceId: 'DEVICE',
      accessToken: 'token',
      lastUsedAt: 1,
    });

    // Inside act, the mount effects run before the test goes on. After a bare create() React's
    // scheduler ran them in a later task, and on a busy machine that came after the act below.
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(
        React.createElement(
          SpecVersions,
          {
            baseUrl: 'https://example.com',
          },
          React.createElement('div', null, 'child')
        )
      );
      await flushPromises();
      await flushPromises();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.com/_matrix/client/versions',
      expect.objectContaining({
        headers: {
          Authorization: 'Bearer token',
        },
      })
    );
    expect(renderer.root.findByType('div').children).toEqual(['child']);
    act(() => renderer.unmount());
  });

  it.each([false, true])('recovers after SDK rotation (continued: %s)', async (continued) => {
    const session = putSession({
      baseUrl: 'https://matrix.example.invalid',
      userId: '@alice:example.invalid',
      deviceId: 'DEVICE',
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
    });
    const denied = () => Response.json({ errcode: 'M_UNKNOWN_TOKEN' }, { status: 401 });
    let answerVersions!: (response: Response) => void;
    const fetchVersions = vi.fn<typeof fetch>(async (_url, init) => {
      const auth = new Headers(init?.headers).get('authorization');
      if (auth === 'Bearer old-access') return denied();
      return new Promise((resolve) => {
        answerVersions = resolve;
      });
    });
    vi.stubGlobal('fetch', fetchVersions);

    // A normal authenticated SDK request hits 401, refreshes and retries. The real refresher
    // persists that rotation, and the mounted startup gate observes the session-store write.
    let acceptedSdkToken = 'new-access';
    const refresh = vi.fn(async () => ({
      access_token: acceptedSdkToken,
      refresh_token: `refresh-for-${acceptedSdkToken}`,
      expires_in_ms: 30_000,
    }));
    const mx = createClient({
      baseUrl: session.baseUrl,
      userId: session.userId,
      deviceId: session.deviceId,
      accessToken: session.accessToken,
      refreshToken: session.refreshToken,
      tokenRefreshFunction: createSessionTokenRefresh({
        sessionId: session.sessionId,
        deviceId: session.deviceId,
        refresh,
      }),
      fetchFn: async (_url, init) =>
        new Headers(init?.headers).get('authorization') === `Bearer ${acceptedSdkToken}`
          ? Response.json({ user_id: session.userId, device_id: session.deviceId })
          : denied(),
    });

    const mountShell = vi.fn();
    const Shell = () => {
      React.useEffect(() => {
        mountShell();
      }, []);
      return React.createElement('main', { 'data-versions': useSpecVersions().versions.join(',') });
    };
    let renderer!: ReturnType<typeof create>;
    await act(async () => {
      renderer = create(
        React.createElement(
          SpecVersions,
          { baseUrl: session.baseUrl, mx },
          React.createElement(Shell)
        )
      );
    });
    const requests = () =>
      fetchVersions.mock.calls.map(([, init]) => new Headers(init?.headers).get('authorization'));
    const rotateTo = async (token: string) => {
      acceptedSdkToken = token;
      await act(async () => {
        await mx.whoami();
      });
      expect(getActiveSession()).toMatchObject({
        sessionId: session.sessionId,
        accessToken: token,
      });
    };
    const expectNoCapabilities = () => {
      if (continued) {
        expect(renderer.root.findByType('main').props['data-versions']).toBe('');
      } else {
        expect(renderer.root.findAllByType('main')).toHaveLength(0);
      }
    };
    try {
      expect(requests()).toEqual(['Bearer old-access']);
      expect(renderer.root.findAllByType('main')).toHaveLength(0);
      expect(renderer.root.findAllByType('span').map((label) => label.children.join(''))).toContain(
        'Retry'
      );

      if (continued) {
        const continueButton = renderer.root
          .findAllByType('button')
          .find((button) =>
            button.findAllByType('span').some((label) => label.children.join('') === 'Continue')
          );
        expect(continueButton).toBeDefined();
        act(() => {
          continueButton?.props.onClick();
        });
        expectNoCapabilities();
        expect(requests()).toEqual(['Bearer old-access']);
      }

      await rotateTo('new-access');
      expect(refresh).toHaveBeenCalledWith('old-refresh');
      expect(requests()).toEqual(['Bearer old-access', 'Bearer new-access']);
      expectNoCapabilities();

      await act(async () => {
        updateSessionLastPath(session.sessionId, '/home/');
      });
      expect(requests()).toEqual(['Bearer old-access', 'Bearer new-access']);
      await act(async () => {
        answerVersions(denied());
      });
      expectNoCapabilities();
      expect(requests()).toEqual(['Bearer old-access', 'Bearer new-access']);

      await rotateTo('working-access');
      const expectedRequests = ['Bearer old-access', 'Bearer new-access', 'Bearer working-access'];
      expect(requests()).toEqual(expectedRequests);
      expectNoCapabilities();
      await act(async () => {
        answerVersions(Response.json({ versions: ['v1.11'] }));
      });
      expect(renderer.root.findByType('main').props['data-versions']).toBe('v1.11');

      await rotateTo('later-access');
      expect(requests()).toEqual(expectedRequests);
      expect(renderer.root.findByType('main').props['data-versions']).toBe('v1.11');
      expect(mountShell).toHaveBeenCalledTimes(1);
    } finally {
      act(() => renderer.unmount());
    }
  });
});
