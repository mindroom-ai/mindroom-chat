import { type ReactNode } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import { Spinner } from 'folds';
import { SpecVersions } from './SpecVersions';

// The connecting splash with the real branded splash: one spinner and one line on the screen.
vi.mock('../ui/splash/SplashScreen', () => ({
  SplashScreen: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
}));
vi.mock('../matrix/cachedSpecVersions', () => ({
  readCachedSpecVersions: () => undefined,
  writeCachedSpecVersions: vi.fn(),
}));
vi.mock('../matrix/cs-api', () => ({ specVersions: () => new Promise(() => {}) }));
vi.mock('../account/lifecycle/sessionLifecycle', () => ({
  clearAllCacheAndReload: vi.fn(),
}));
vi.mock('../account/lifecycle/initMatrix', () => ({
  cancelConnectingSession: vi.fn(),
}));
vi.mock('../matrix/session/useSessionStore', () => ({
  useActiveSession: () => ({
    sessionId: 'session-a',
    baseUrl: 'https://matrix.example.org',
    userId: '@alice:example.org',
    deviceId: 'DEVICE',
    accessToken: 'token',
    lastUsedAt: 1,
  }),
}));

const texts = (renderer: ReactTestRenderer) =>
  renderer.root
    .findAll((node) => typeof node.type === 'string')
    .map((node) => node.children.filter((child) => typeof child === 'string').join(''))
    .filter(Boolean);

describe('SpecVersions while connecting', () => {
  it('shows one spinner over the connecting line, then the way back to sign in', () => {
    let renderer: ReactTestRenderer | undefined;
    act(() => {
      renderer = create(
        <SpecVersions
          baseUrl="https://matrix.example.org"
          onCancel={vi.fn()}
          cacheRecovery={{ busy: false, clearing: false, clearCache: vi.fn() }}
        >
          app
        </SpecVersions>
      );
    });
    if (!renderer) throw new Error('not rendered');

    expect(renderer.root.findAllByType(Spinner)).toHaveLength(1);
    expect(texts(renderer)).toEqual(['Connecting to server', 'Cancel and return to sign in']);
  });
});
