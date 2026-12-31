// @vitest-environment jsdom
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createStore, Provider } from 'jotai';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import {
  createMemoryRouter,
  Route,
  RouterProvider,
  createRoutesFromElements,
} from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePanePaused } from '../lib/hooks/usePaneCollapsed';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import {
  isLiveSlideActive,
  PHONE_STAGE,
  skipActiveLiveSlide,
  SWIPE_OVER_THREAD,
  SWIPE_THREAD_STAGE,
  SWIPE_UNDER_THREAD,
  type LiveThreadBackUnder,
} from '../navigation/phonePageSlide';
import { finishSwipeTransitions } from '../navigation/__tests__/swipeTransitions';
import {
  SPACE_LOBBY_PATH,
  SPACE_PATH,
  SPACE_ROOM_PATH,
  SPACE_SEARCH_PATH,
  SPACE_THREADS_PATH,
} from '../routes/paths';
import {
  withPendingThreadOriginState,
  withRoomThreadExitTargetState,
} from '../routes/roomNavigateState';
import {
  useSpaceUnderLayer,
  type SpaceUnderLayerContextValue,
} from '../spaces/spaceUnderLayerContext';
import { useIsAllThreadsPassive } from '../threads/all/allThreadsPassiveContext';
import { SpaceSectionPage } from './SpaceSectionPage';

const SPACE_A = '!spaceA:example.org';
const SPACE_B = '!spaceB:example.org';
const ROOM_1 = '!room1:example.org';
const ROOM_2 = '!room2:example.org';
const SPACE_ALIAS = '#space:example.org';
const ROOM_ALIAS = '#room:example.org';

const probe = vi.hoisted(() => ({
  spaceId: '!spaceA:example.org',
  sessionId: 'first-session',
  threadsMounts: 0,
  threadsRenders: 0,
  activePolls: 0,
  polling: false,
  underLayer: null as SpaceUnderLayerContextValue | null,
  outletMounts: 0,
  outletRenders: 0,
  stageHadMarkerOnHide: [] as boolean[],
}));

const makeSpace = (roomId: string): Room =>
  ({
    roomId,
    name: roomId,
    getCanonicalAlias: () => (roomId === SPACE_A ? SPACE_ALIAS : null),
    getAltAliases: () => (roomId === ROOM_2 ? [ROOM_ALIAS] : []),
    getMyMembership: () => 'join',
    isSpaceRoom: () => roomId === SPACE_A || roomId === SPACE_B,
  }) as unknown as Room;

const rooms = new Map([SPACE_A, SPACE_B, ROOM_1, ROOM_2].map((id) => [id, makeSpace(id)]));

vi.mock('../matrix/hooks/useSpace', () => ({
  useSpace: () => rooms.get(probe.spaceId),
}));
vi.mock('../matrix/session/useSessionStore', () => ({
  useActiveSession: () => ({ sessionId: probe.sessionId }),
}));
vi.mock('../sidebar/Navigation', () => ({
  SpacePageRoot: ({ children }: { children: ReactNode }) => (
    <div data-testid="space-root">{children}</div>
  ),
}));
vi.mock('../sidebar/ResizablePageNav', () => ({
  CollapsiblePageNav: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../sidebar/space/Space', () => ({ Space: () => null }));

vi.mock('../spaces/threads/SpaceThreadsPage', () => ({
  SpaceThreadsPage: () => {
    probe.threadsRenders += 1;
    const passive = useIsAllThreadsPassive();
    const paused = usePanePaused();
    const scrollRef = useRef<HTMLDivElement>(null);
    const savedScrollRef = useRef<number | undefined>(undefined);
    const [instanceId] = useState(() => {
      probe.threadsMounts += 1;
      return probe.threadsMounts;
    });

    useEffect(() => {
      if (paused) return undefined;
      probe.activePolls += 1;
      probe.polling = true;
      return () => {
        probe.polling = false;
      };
    }, [paused]);

    useLayoutEffect(() => {
      const el = scrollRef.current;
      if (el && savedScrollRef.current !== undefined) {
        el.scrollTop = savedScrollRef.current;
        savedScrollRef.current = undefined;
      }
      return () => {
        if (el) savedScrollRef.current = el.scrollTop;
        const stage = document.querySelector('[data-space-section-stage]');
        const under = document.querySelector('[data-space-threads-layer]');
        probe.stageHadMarkerOnHide.push(
          Boolean(
            stage?.hasAttribute(SWIPE_THREAD_STAGE) && under?.hasAttribute(SWIPE_UNDER_THREAD)
          )
        );
      };
    }, []);

    return (
      <div
        ref={scrollRef}
        data-testid="space-threads-page"
        data-instance={instanceId}
        data-passive={passive ? 'true' : 'false'}
        data-paused={paused ? 'true' : 'false'}
      >
        Space All threads
        <input aria-label="Find in this Space" />
      </div>
    );
  },
}));

function ThreadOutletProbe() {
  probe.outletRenders += 1;
  const paused = usePanePaused();
  probe.underLayer = useSpaceUnderLayer();
  useEffect(() => {
    probe.outletMounts += 1;
  }, []);
  return (
    <div data-testid="room-thread-page" data-paused={paused ? 'true' : 'false'}>
      Thread view
    </div>
  );
}

const mx = {
  getSafeUserId: () => '@reader:example.org',
  getRoom: (id: string) => rooms.get(id),
  getRooms: () => [...rooms.values()],
} as unknown as MatrixClient;

const spacePath = (spaceId: string, suffix: string) => `/${encodeURIComponent(spaceId)}/${suffix}`;

const mountSpaceRouter = (
  initialEntry: string | { pathname: string; search?: string; state?: unknown },
  screenSize: ScreenSize
) => {
  const router = createMemoryRouter(
    createRoutesFromElements(
      <Route path={SPACE_PATH} element={<SpaceSectionPage />}>
        <Route path={SPACE_LOBBY_PATH} element={<div data-testid="space-lobby">Lobby</div>} />
        <Route
          path={SPACE_THREADS_PATH}
          element={<div data-testid="outlet-threads">Outlet threads</div>}
        />
        <Route path={SPACE_SEARCH_PATH} element={<div data-testid="space-search">Search</div>} />
        <Route path={SPACE_ROOM_PATH} element={<ThreadOutletProbe />} />
      </Route>
    ),
    { initialEntries: [initialEntry] }
  );
  const store = createStore();
  store.set(roomToParentsAtom, {
    type: 'INITIALIZE',
    roomToParents: new Map([
      [ROOM_1, new Set([SPACE_A])],
      [ROOM_2, new Set([SPACE_A])],
    ]),
  });
  const rendered = render(
    <MatrixClientProvider value={mx}>
      <ScreenSizeProvider value={screenSize}>
        <div {...(screenSize === ScreenSize.Mobile ? { [PHONE_STAGE]: '' } : {})}>
          <RouterProvider router={router} />
        </div>
      </ScreenSizeProvider>
    </MatrixClientProvider>,
    { wrapper: ({ children }) => <Provider store={store}>{children}</Provider> }
  );
  return { router, rendered };
};

beforeEach(() => {
  probe.spaceId = SPACE_A;
  probe.sessionId = 'first-session';
  probe.threadsMounts = 0;
  probe.threadsRenders = 0;
  probe.activePolls = 0;
  probe.polling = false;
  probe.underLayer = null;
  probe.outletMounts = 0;
  probe.stageHadMarkerOnHide = [];
});

afterEach(() => {
  skipActiveLiveSlide();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('SpaceSectionPage live 2-layer stack', () => {
  it('keeps the parked desktop overview dormant until history Back', async () => {
    const exitPath = spacePath(SPACE_A, 'threads/');
    const threadPath = `${spacePath(SPACE_A, encodeURIComponent(ROOM_1))}/?threadId=%24t1`;
    const { router } = mountSpaceRouter(exitPath, ScreenSize.Desktop);
    try {
      const overview = screen.getByTestId('space-threads-page');
      const panel = overview.closest<HTMLElement>('[data-panel-row]')!;
      const layer = panel.parentElement!;
      overview.scrollTop = 280;
      const search = screen.getByRole('textbox', { name: 'Find in this Space' });
      search.focus();
      expect(document.activeElement).toBe(search);
      expect(probe.polling).toBe(true);
      const visibleRenders = probe.threadsRenders;

      await act(async () =>
        router.navigate(threadPath, {
          state: withRoomThreadExitTargetState(null, {
            roomId: ROOM_1,
            threadId: '$t1',
            exitPath,
            sessionId: probe.sessionId,
            returnToOrigin: true,
          }),
        })
      );
      expect(overview.isConnected).toBe(true);
      expect(panel.style.display).toBe('none');
      expect(layer.inert).toBe(true);
      expect(layer.getAttribute('aria-hidden')).toBe('true');
      expect(document.activeElement).toBe(document.body);
      expect(screen.queryByRole('textbox', { name: 'Find in this Space' })).toBeNull();
      expect(screen.getByTestId('room-thread-page').dataset.paused).toBe('false');
      expect(probe.polling).toBe(false);
      expect(isLiveSlideActive()).toBe(false);
      expect(probe.threadsRenders).toBe(visibleRenders);

      // The browser can reset the scroller while its Activity is hidden.
      overview.scrollTop = 0;
      await act(async () => router.navigate(-1));
      expect(router.state.location.pathname).toBe(exitPath);
      expect(screen.getAllByTestId('space-threads-page')).toEqual([overview]);
      expect(screen.getByRole('textbox', { name: 'Find in this Space' })).toBe(search);
      expect(panel.style.display).not.toBe('none');
      expect(probe.polling).toBe(true);
      expect(overview.scrollTop).toBe(280);
      expect(layer.inert).toBe(false);
      expect(layer.hasAttribute('aria-hidden')).toBe(false);
    } finally {
      router.dispose();
    }
  });

  it('renders one SpaceThreadsPage on desktop All threads and unmounts it cleanly when navigating away', async () => {
    const { router } = mountSpaceRouter(spacePath(SPACE_A, 'threads/'), ScreenSize.Desktop);
    try {
      expect(screen.getAllByTestId('space-threads-page')).toHaveLength(1);
      expect(screen.queryByTestId('outlet-threads')).toBeNull();
      expect(probe.threadsMounts).toBe(1);

      // Lobby isn't a returning thread, so desktop unmounts SpaceThreadsPage and mounts Outlet.
      await act(async () => {
        await router.navigate(spacePath(SPACE_A, 'lobby/'));
      });
      expect(screen.queryByTestId('space-threads-page')).toBeNull();
      expect(screen.getByTestId('space-lobby')).toBeTruthy();
    } finally {
      router.dispose();
    }
  });

  it('keeps the exact same SpaceThreadsPage instance mounted across Mobile -> Desktop -> Mobile rotation', () => {
    const { router, rendered } = mountSpaceRouter(
      spacePath(SPACE_A, 'threads/'),
      ScreenSize.Mobile
    );
    try {
      expect(probe.threadsMounts).toBe(1);
      const initialEl = screen.getByTestId('space-threads-page');
      expect(initialEl.dataset.instance).toBe('1');
      expect(screen.queryByTestId('outlet-threads')).toBeNull();

      rendered.rerender(
        <MatrixClientProvider value={mx}>
          <ScreenSizeProvider value={ScreenSize.Desktop}>
            <div>
              <RouterProvider router={router} />
            </div>
          </ScreenSizeProvider>
        </MatrixClientProvider>
      );
      expect(probe.threadsMounts).toBe(1);
      expect(screen.getByTestId('space-threads-page')).toBe(initialEl);
      expect(screen.getByTestId('space-threads-page').dataset.instance).toBe('1');
      expect(screen.queryByTestId('outlet-threads')).toBeNull();

      rendered.rerender(
        <MatrixClientProvider value={mx}>
          <ScreenSizeProvider value={ScreenSize.Mobile}>
            <div data-phone-stage="">
              <RouterProvider router={router} />
            </div>
          </ScreenSizeProvider>
        </MatrixClientProvider>
      );
      expect(probe.threadsMounts).toBe(1);
      expect(screen.getByTestId('space-threads-page')).toBe(initialEl);
      expect(screen.getByTestId('space-threads-page').dataset.instance).toBe('1');
    } finally {
      router.dispose();
    }
  });

  it('on phones mounts SpaceThreadsPage once, plays forward slide into Thread, preserves scrollTop across Activity hide/reveal, peeks passively, and commits continuously', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame'] });
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width: 390,
      height: 800,
      top: 0,
      left: 0,
      right: 390,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const threadsUrl = spacePath(SPACE_A, 'threads/');
    const threadUrl = `${spacePath(SPACE_A, encodeURIComponent(ROOM_1))}/?threadId=%24t1`;
    const returnState = withRoomThreadExitTargetState(undefined, {
      exitPath: threadsUrl,
      roomId: ROOM_1,
      threadId: '$t1',
      useHistoryBack: true,
      returnToOrigin: true,
    });

    const { router } = mountSpaceRouter(threadsUrl, ScreenSize.Mobile);
    try {
      // 1. On SPACE_THREADS_PATH: mounted once in Layer 0, no duplicate Outlet.
      expect(screen.getAllByTestId('space-threads-page')).toHaveLength(1);
      expect(screen.queryByTestId('outlet-threads')).toBeNull();
      expect(probe.threadsMounts).toBe(1);
      const threadsEl = screen.getByTestId('space-threads-page');
      threadsEl.scrollTop = 480;
      expect(threadsEl.dataset.paused).toBe('false');
      const pollsBeforePush = probe.activePolls;

      // 2. Forward navigation SpaceThreads -> Thread (with returnToOrigin):
      //    keeps Activity visible + inert during 280 ms forward slide, then flips hidden on settle.
      await act(async () => {
        await router.navigate(threadUrl, { state: returnState });
      });
      expect(isLiveSlideActive()).toBe(true);
      expect(probe.underLayer?.isSpaceSlideOwningThread()).toBe(true);
      expect(probe.underLayer?.hasWarmSpaceThreads()).toBe(true);
      const threadsLayer = document.querySelector<HTMLElement>('[data-space-threads-layer]')!;
      const stageContent = threadsEl.closest<HTMLElement>('[data-panel-row]')!;
      expect(threadsLayer.inert).toBe(true);
      expect(threadsLayer.getAttribute('aria-hidden')).toBe('true');
      expect(
        document.querySelector('[data-space-outlet-layer]')?.hasAttribute(SWIPE_OVER_THREAD)
      ).toBe(true);
      // Pause background work without switching the visible cards to their Back-peek rendering.
      expect(stageContent.style.display).not.toBe('none');
      expect(threadsEl.dataset.passive).toBe('false');
      expect(threadsEl.dataset.paused).toBe('true');
      expect(screen.getByTestId('room-thread-page').dataset.paused).toBe('false');
      expect(probe.activePolls).toBe(pollsBeforePush);

      act(() => {
        vi.advanceTimersToNextFrame();
        vi.advanceTimersToNextFrame();
      });
      expect(
        document.querySelector<HTMLElement>('[data-space-outlet-layer]')?.style.transition
      ).toContain('translate');

      await act(async () => {
        finishSwipeTransitions();
        await Promise.resolve();
        await Promise.resolve();
      });
      // Activity hid synchronously inside exit() WHILE slide markers were still present.
      expect(probe.stageHadMarkerOnHide).toEqual([true]);
      expect(isLiveSlideActive()).toBe(false);
      expect(probe.underLayer?.isSpaceSlideOwningThread()).toBe(false);
      // Activity flipped to hidden (React sets display: none !important on child).
      expect(stageContent.style.display).toBe('none');

      // Simulate WebKit resetting scrollTop to 0 while display: none is applied.
      threadsEl.scrollTop = 0;
      const pollsBeforePeek = probe.activePolls;
      const beforePeek = { context: probe.underLayer, renders: probe.outletRenders };

      // 3. Swipe-back peek reveals SpaceThreadsPage passively without starting polling/rescans,
      //    and restores scrollTop synchronously on reveal.
      let live: LiveThreadBackUnder | null = null;
      act(() => {
        live = probe.underLayer?.enterLiveSpaceThreadsPeek() ?? null;
      });
      expect(live).not.toBeNull();
      expect(probe.underLayer).toBe(beforePeek.context);
      expect(probe.outletRenders).toBe(beforePeek.renders);
      expect(live!.stage.hasAttribute(SWIPE_THREAD_STAGE)).toBe(true);
      expect(live!.under.hasAttribute(SWIPE_UNDER_THREAD)).toBe(true);
      expect(stageContent.style.display).not.toBe('none');
      expect(threadsEl.dataset.passive).toBe('true');
      expect(threadsEl.dataset.paused).toBe('true');
      expect(threadsEl.scrollTop).toBe(480);
      expect(probe.activePolls).toBe(pollsBeforePeek);

      // Cancelled peek re-hides before clearing the slide markers, without starting active polls.
      act(() => {
        live!.exit(false);
      });
      expect(probe.stageHadMarkerOnHide).toEqual([true, true]);
      expect(live!.stage.hasAttribute(SWIPE_THREAD_STAGE)).toBe(false);
      expect(live!.under.hasAttribute(SWIPE_UNDER_THREAD)).toBe(false);
      expect(stageContent.style.display).toBe('none');
      expect(probe.activePolls).toBe(pollsBeforePeek);

      // 4. Committed back keeps the exact same SpaceThreadsPage instance mounted and activates it.
      threadsEl.scrollTop = 0;
      act(() => {
        live = probe.underLayer?.enterLiveSpaceThreadsPeek() ?? null;
      });
      await act(async () => {
        await router.navigate(threadsUrl);
      });
      act(() => {
        live!.exit(true);
      });
      expect(probe.threadsMounts).toBe(1);
      expect(screen.getByTestId('space-threads-page')).toBe(threadsEl);
      expect(threadsEl.dataset.instance).toBe('1');
      expect(threadsEl.dataset.passive).toBe('false');
      expect(threadsEl.dataset.paused).toBe('false');
      expect(threadsEl.scrollTop).toBe(480);
      expect(threadsLayer.inert).toBe(false);
      expect(probe.activePolls).toBeGreaterThan(pollsBeforePeek);
    } finally {
      router.dispose();
      rectSpy.mockRestore();
    }
  });

  it('unmounts parked SpaceThreadsPage when navigating to Lobby, Search, Room without returnToOrigin, or another Space', async () => {
    const threadsUrl = spacePath(SPACE_A, 'threads/');
    const threadUrl = `${spacePath(SPACE_A, encodeURIComponent(ROOM_1))}/?threadId=%24t1`;
    const returnState = withRoomThreadExitTargetState(undefined, {
      exitPath: threadsUrl,
      roomId: ROOM_1,
      threadId: '$t1',
      useHistoryBack: true,
      returnToOrigin: true,
    });

    const { router } = mountSpaceRouter(threadsUrl, ScreenSize.Mobile);
    try {
      expect(screen.getByTestId('space-threads-page')).toBeDefined();

      // Park in thread returning to Space A.
      await act(async () => {
        await router.navigate(threadUrl, { state: returnState });
      });
      expect(document.querySelector('[data-space-threads-layer]')).not.toBeNull();

      // Navigate to Lobby -> unmounts SpaceThreadsPage.
      await act(async () => {
        await router.navigate(spacePath(SPACE_A, 'lobby/'));
      });
      expect(document.querySelector('[data-space-threads-layer]')).toBeNull();

      // Re-mount on SpaceThreads -> park -> navigate to Search -> unmounts.
      await act(async () => {
        await router.navigate(threadsUrl);
      });
      await act(async () => {
        await router.navigate(threadUrl, { state: returnState });
      });
      expect(document.querySelector('[data-space-threads-layer]')).not.toBeNull();
      await act(async () => {
        await router.navigate(spacePath(SPACE_A, 'search/'));
      });
      expect(document.querySelector('[data-space-threads-layer]')).toBeNull();

      // Re-mount -> navigate to Room WITHOUT returnToOrigin -> unmounts.
      await act(async () => {
        await router.navigate(threadsUrl);
      });
      await act(async () => {
        await router.navigate(`${spacePath(SPACE_A, encodeURIComponent(ROOM_1))}/?threadId=%24t2`);
      });
      expect(document.querySelector('[data-space-threads-layer]')).toBeNull();

      // Re-mount -> park -> switch to Space B -> unmounts Space A's threads.
      await act(async () => {
        await router.navigate(threadsUrl);
      });
      await act(async () => {
        await router.navigate(threadUrl, { state: returnState });
      });
      expect(document.querySelector('[data-space-threads-layer]')).not.toBeNull();
      probe.spaceId = SPACE_B;
      await act(async () => {
        await router.navigate(`${spacePath(SPACE_B, encodeURIComponent(ROOM_1))}/?threadId=%24t3`);
      });
      expect(document.querySelector('[data-space-threads-layer]')).toBeNull();
    } finally {
      router.dispose();
    }
  });

  it.each([ScreenSize.Mobile, ScreenSize.Desktop])(
    'does not warm the list when loaded directly in a returning thread (%s)',
    (size) => {
      const threadsUrl = spacePath(SPACE_A, 'threads/');
      const threadEntry = {
        pathname: `${spacePath(SPACE_A, encodeURIComponent(ROOM_1))}/`,
        search: '?threadId=%24t1',
        state: withRoomThreadExitTargetState(undefined, {
          exitPath: threadsUrl,
          roomId: ROOM_1,
          threadId: '$t1',
          useHistoryBack: true,
          returnToOrigin: true,
        }),
      };

      const { router } = mountSpaceRouter(threadEntry, size);
      try {
        expect(probe.threadsMounts).toBe(0);
        expect(document.querySelector('[data-space-threads-layer]')).toBeNull();
        expect(probe.underLayer?.hasWarmSpaceThreads() ?? false).toBe(false);
        expect(probe.underLayer?.enterLiveSpaceThreadsPeek() ?? null).toBeNull();
      } finally {
        router.dispose();
      }
    }
  );

  it('keeps the same Outlet and parked overview across phone and desktop rotation', async () => {
    const threadsUrl = spacePath(SPACE_A, 'threads/');
    const threadPath = `${spacePath(SPACE_A, encodeURIComponent(ROOM_1))}/?threadId=%24t1`;
    const state = withRoomThreadExitTargetState(undefined, {
      exitPath: threadsUrl,
      roomId: ROOM_1,
      threadId: '$t1',
      useHistoryBack: true,
      returnToOrigin: true,
    });
    const { router, rendered } = mountSpaceRouter(threadsUrl, ScreenSize.Mobile);
    const rotate = (size: ScreenSize) =>
      act(async () => {
        rendered.rerender(
          <MatrixClientProvider value={mx}>
            <ScreenSizeProvider value={size}>
              <div {...(size === ScreenSize.Mobile ? { [PHONE_STAGE]: '' } : {})}>
                <RouterProvider router={router} />
              </div>
            </ScreenSizeProvider>
          </MatrixClientProvider>
        );
      });
    try {
      const overview = screen.getByTestId('space-threads-page');
      await act(async () => router.navigate(threadPath, { state }));
      const outlet = screen.getByTestId('room-thread-page');
      expect(probe.underLayer?.hasWarmSpaceThreads()).toBe(true);

      await rotate(ScreenSize.Desktop);
      expect(screen.getByTestId('room-thread-page')).toBe(outlet);
      expect(overview.isConnected).toBe(true);
      expect(probe.underLayer).toBeNull();
      expect(isLiveSlideActive()).toBe(false);

      await rotate(ScreenSize.Mobile);
      expect(probe.outletMounts).toBe(1);
      expect(screen.getByTestId('room-thread-page')).toBe(outlet);
      expect(overview.isConnected).toBe(true);
      expect(probe.underLayer?.hasWarmSpaceThreads()).toBe(true);

      await act(async () => router.navigate(-1));
      expect(screen.getByTestId('space-threads-page')).toBe(overview);
      expect(probe.polling).toBe(true);
    } finally {
      router.dispose();
    }
  });

  it.each([
    [ScreenSize.Mobile, 'back'],
    [ScreenSize.Mobile, 'plain message'],
    [ScreenSize.Mobile, 'cross-Space hop'],
    [ScreenSize.Desktop, 'back'],
    [ScreenSize.Desktop, 'plain message'],
    [ScreenSize.Desktop, 'cross-Space hop'],
  ] as const)(
    'keeps the origin across aliased thread hops and a pending link (%s), then handles %s',
    async (size, finish) => {
      const exitPath = spacePath(SPACE_ALIAS, 'threads/?filter=open');
      const roomA = spacePath(SPACE_A, `${encodeURIComponent(ROOM_1)}/`);
      const roomB = spacePath(SPACE_A, `${encodeURIComponent(ROOM_2)}/`);
      const eventPath = spacePath(SPACE_A, `${encodeURIComponent(ROOM_ALIAS)}/%24event`);
      const origin = {
        exitPath,
        roomId: ROOM_1,
        threadId: '$a',
        sessionId: probe.sessionId,
        returnToOrigin: true,
      };
      const { router } = mountSpaceRouter(exitPath, size);
      const overview = screen.getByTestId('space-threads-page');
      overview.scrollTop = 154;
      const replace = async (path: string, state?: unknown) => {
        await act(async () => router.navigate(path, { replace: true, state }));
      };
      try {
        await act(async () =>
          router.navigate(`${roomA}?threadId=%24a`, {
            state: withRoomThreadExitTargetState(null, origin),
          })
        );
        act(() => skipActiveLiveSlide());
        await replace(
          `${roomB}?threadId=%24b`,
          withRoomThreadExitTargetState(null, { ...origin, roomId: ROOM_2, threadId: '$b' })
        );
        expect(screen.getByTestId('space-threads-page')).toBe(overview);
        const pending = withPendingThreadOriginState(null, {
          exitPath,
          roomId: ROOM_2,
          eventId: '$event',
        });
        await replace(eventPath, pending);
        expect(screen.getByTestId('space-threads-page')).toBe(overview);
        if (finish === 'back') {
          await replace(
            `${roomB}?threadId=%24c`,
            withRoomThreadExitTargetState(null, { ...origin, roomId: ROOM_2, threadId: '$c' })
          );
          await act(async () => router.navigate(-1));
          expect(router.state.location.search).toBe('?filter=open');
          expect(screen.getByTestId('space-threads-page')).toBe(overview);
          expect(overview.scrollTop).toBe(154);
        } else {
          if (finish === 'plain message') await replace(eventPath);
          else await replace(spacePath(SPACE_B, `${encodeURIComponent(ROOM_2)}/?threadId=%24b`));
          expect(overview.isConnected).toBe(false);
        }
      } finally {
        router.dispose();
      }
    }
  );

  it('does not reuse an overview after the session changes while its thread is open', async () => {
    const exitPath = spacePath(SPACE_A, 'threads/');
    const threadPath = `${spacePath(SPACE_A, encodeURIComponent(ROOM_1))}/?threadId=%24t1`;
    const { router } = mountSpaceRouter(exitPath, ScreenSize.Desktop);
    try {
      const overview = screen.getByTestId('space-threads-page');
      const state = withRoomThreadExitTargetState(null, {
        roomId: ROOM_1,
        threadId: '$t1',
        exitPath,
        returnToOrigin: true,
      });
      await act(async () => router.navigate(threadPath, { state }));
      expect(overview.isConnected).toBe(true);

      // An older history entry without a session ID must not keep the previous account's list.
      probe.sessionId = 'other-session';
      await act(async () => router.navigate(threadPath, { replace: true, state }));
      expect(overview.isConnected).toBe(false);
      await act(async () => router.navigate(-1));
      expect(screen.getByTestId('space-threads-page')).not.toBe(overview);
    } finally {
      router.dispose();
    }
  });

  it('does not revive a parked desktop overview at a different projection or park Outside', async () => {
    const exitPath = spacePath(SPACE_A, 'threads/');
    const outsidePath = `${exitPath}?needsYouOutside=1`;
    const threadPath = `${spacePath(SPACE_A, encodeURIComponent(ROOM_1))}/?threadId=%24t1`;
    const from = (path: string) =>
      withRoomThreadExitTargetState(null, {
        roomId: ROOM_1,
        threadId: '$t1',
        exitPath: path,
        sessionId: probe.sessionId,
        returnToOrigin: true,
      });
    const { router } = mountSpaceRouter(exitPath, ScreenSize.Desktop);
    try {
      const overview = screen.getByTestId('space-threads-page');
      await act(async () => router.navigate(threadPath, { state: from(exitPath) }));
      expect(overview.isConnected).toBe(true);
      await act(async () => router.navigate(outsidePath));
      const outside = screen.getByTestId('space-threads-page');
      expect(overview.isConnected).toBe(false);
      expect(router.state.location.search).toBe('?needsYouOutside=1');

      await act(async () => router.navigate(threadPath, { state: from(outsidePath) }));
      expect(outside.isConnected).toBe(false);
    } finally {
      router.dispose();
    }
  });

  it.each([ScreenSize.Mobile, ScreenSize.Desktop])(
    'requires a matching recorded thread on desktop but still accepts the phone origin (%s)',
    async (size) => {
      const threadsUrl = spacePath(SPACE_A, 'threads/');
      const threadAUrl = `${spacePath(SPACE_A, encodeURIComponent(ROOM_1))}/?threadId=%24t1`;
      const threadBUrl = `${spacePath(SPACE_A, encodeURIComponent(ROOM_1))}/?threadId=%24t2`;
      const returnState = withRoomThreadExitTargetState(undefined, {
        exitPath: threadsUrl,
        roomId: ROOM_1,
        threadId: '$t1',
        useHistoryBack: true,
        returnToOrigin: true,
      });

      const { router } = mountSpaceRouter(threadsUrl, size);
      try {
        const overview = screen.getByTestId('space-threads-page');
        await act(async () => {
          await router.navigate(threadAUrl, { state: returnState });
        });
        expect(overview.isConnected).toBe(true);

        const replaceThread = (state?: unknown) =>
          act(async () => router.navigate(threadBUrl, { replace: true, state }));
        await replaceThread(returnState);
        if (size === ScreenSize.Mobile) {
          expect(overview.isConnected).toBe(true);
          await replaceThread();
        }
        expect(overview.isConnected).toBe(false);
        expect(probe.underLayer?.hasWarmSpaceThreads() ?? false).toBe(false);
        await act(async () => router.navigate(-1));
        expect(screen.getByTestId('space-threads-page')).not.toBe(overview);
      } finally {
        router.dispose();
      }
    }
  );
});
