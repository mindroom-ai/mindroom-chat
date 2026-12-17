// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { MEETING_CAPTURE_PENDING_EVENT } from '../lib/meetingCaptureTypes';
import { getConnectPath } from '../routes/pathUtils';
import { followRouterSignalsInNode } from '../../test/utils/nodeSignalRequests';
import { createRouter } from './Router';

// Where the Activity section's addresses, and the Inbox's old ones, land. The route table is under test, not the pages: the account is
// signed in, and each page shows its name.
vi.mock('../local-mindroom/ConnectPage', () => ({ ConnectPage: () => null }));
vi.mock('../account/auth/AuthLayout', () => ({ AuthLayout: () => null }));
vi.mock('../account/auth/login/Login', () => ({ Login: () => null }));
vi.mock('../account/auth/register/Register', () => ({ Register: () => null }));
vi.mock('../account/auth/reset-password/ResetPassword', () => ({ ResetPassword: () => null }));
vi.mock('../navigation/routeSessionGuards', () => ({
  resolveProtectedRouteRedirect: () => null,
  resolveRootRouteRedirect: () => ({ redirectTo: '/home/' }),
}));
vi.mock('./ClientRoot', () => ({
  ClientRoot: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('../room/Room', () => ({ Room: () => null }));
vi.mock('./clientPages', () => ({
  SignedInChrome: () => <Outlet />,
  SectionPage: ({ nav }: { nav: ReactNode }) => (
    <>
      {nav}
      <Outlet />
    </>
  ),
  // As in clientPages.tsx: phones stay at the section's address, its list out in the drawer.
  SectionIndex: ({ page, phonePage = page }: { page: ReactNode; phonePage?: ReactNode }) => (
    <>{useScreenSizeContext() === ScreenSize.Mobile ? phonePage : page}</>
  ),
  RoomRoute: ({ children }: { children: ReactNode }) => (
    <>
      <p>Room route</p>
      {children}
    </>
  ),
  ActivityNav: () => <p>Activity list</p>,
  PageMain: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  AllThreadsPage: () => <p>All Threads overview</p>,
  Home: () => <p>Home navigation</p>,
  Direct: () => <p>Direct navigation</p>,
  WelcomePage: () => <p>Welcome page</p>,
  ActivityEmpty: () => <p>Activity empty</p>,
  AgentAuditPage: () => <p>Agent actions</p>,
  Invites: () => <p>Invites page</p>,
}));

followRouterSignalsInNode();

const renderRouter = (router: ReturnType<typeof createRouter>, screenSize: ScreenSize) =>
  render(
    <ScreenSizeProvider value={screenSize}>
      <RouterProvider router={router} />
    </ScreenSizeProvider>
  );

// The first signed-in route imports the page module twice at once, to preload it and for its
// first page, and under vitest two concurrent imports of a mocked module never both resolve. One
// render here loads it, so the cases render the pages directly, as the app does once it is in.
beforeAll(async () => {
  window.history.replaceState(null, '', '/activity/');
  const router = createRouter({});
  renderRouter(router, ScreenSize.Desktop);
  await act(async () => undefined);
  cleanup();
  router.dispose();
});

/** Opens `url` at `screenSize` and waits for `shows`; returns the address the router ends on. */
const open = async (url: string, screenSize: ScreenSize, shows: string): Promise<string> => {
  window.history.replaceState(null, '', url);
  const router = createRouter({});
  renderRouter(router, screenSize);
  await screen.findByText(shows);
  // A redirect still on its way would land now.
  await act(async () => undefined);
  const { pathname } = router.state.location;
  router.dispose();
  return pathname;
};

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

describe('the Activity routes', () => {
  it.each([ScreenSize.Desktop, ScreenSize.Mobile])(
    'show the Activity list beside its empty page (%s)',
    async (screenSize) => {
      expect(await open('/activity/', screenSize, 'Activity empty')).toBe('/activity/');
      expect(screen.getByText('Activity list')).toBeTruthy();
    }
  );

  it('show a room, and its thread, beside the list', async () => {
    const url = `/activity/${encodeURIComponent('!room:x')}/?threadId=${encodeURIComponent('$t')}`;
    expect(await open(url, ScreenSize.Desktop, 'Room route')).toBe(
      `/activity/${encodeURIComponent('!room:x')}/`
    );
    expect(screen.getByText('Activity list')).toBeTruthy();
  });

  it('keep the invite list under Activity', async () => {
    expect(await open('/activity/invites/', ScreenSize.Desktop, 'Invites page')).toBe(
      '/activity/invites/'
    );
  });

  it.each([ScreenSize.Desktop, ScreenSize.Mobile])(
    'shows Agent actions in the main landmark without the Activity column (%s)',
    async (size) => {
      expect(await open('/audit/', size, 'Agent actions')).toBe('/audit/');
      expect(screen.getByRole('main').textContent).toBe('Agent actions');
      expect(screen.queryByText('Activity list')).toBeNull();
    }
  );

  it.each(['/inbox/', '/inbox/invites/', '/inbox/notifications/'])(
    'send the old Inbox address %s to Activity',
    async (url) => {
      expect(await open(url, ScreenSize.Desktop, 'Activity empty')).toBe('/activity/');
    }
  );
});

describe('the Threads routes', () => {
  it.each([ScreenSize.Desktop, ScreenSize.Mobile])(
    'shows the full-width Threads overview (%s)',
    async (size) => {
      expect(await open('/threads/', size, 'All Threads overview')).toBe('/threads/');
      expect(screen.getByRole('main')).toBeTruthy();
    }
  );

  it('keeps room and thread deep links, without the overview beside them', async () => {
    const url = `/threads/${encodeURIComponent('!room:x')}/?threadId=${encodeURIComponent('$t')}`;
    expect(await open(url, ScreenSize.Desktop, 'Room route')).toBe(
      `/threads/${encodeURIComponent('!room:x')}/`
    );
    expect(screen.queryByText('All Threads overview')).toBeNull();
  });
});

describe('Home and Direct indexes', () => {
  it.each([ScreenSize.Desktop, ScreenSize.Mobile])('shows Welcome at Home (%s)', async (size) => {
    expect(await open('/home/', size, 'Welcome page')).toBe('/home/');
    expect(screen.getByText('Home navigation')).toBeTruthy();
    expect(screen.queryByText('All Threads overview')).toBeNull();
  });

  it('still shows Welcome at Direct', async () => {
    expect(await open('/direct/', ScreenSize.Desktop, 'Welcome page')).toBe('/direct/');
  });
});

describe('leaving the signed-in routes during meeting transcription', () => {
  it.each(['pairing', 'Back', 'browser'] as const)(
    'handles %s at the account boundary',
    async (flow) => {
      const base = '/desktop';
      const room = '/activity/!room:x/';
      const connect = getConnectPath('ABCD-EFGH');
      const veto = vi.fn((event: Event) => event.preventDefault());
      vi.stubGlobal('__APP_BASE_PATH__', base);
      if (flow !== 'browser') vi.stubGlobal('mindroomDesktop', { meetingCapture: {} });
      window.history.replaceState(null, '', `${base}/login/`);
      const router = createRouter({});
      window.addEventListener(MEETING_CAPTURE_PENDING_EVENT, veto);
      try {
        renderRouter(router, ScreenSize.Desktop);
        await act(() => router.navigate('/activity/'));
        await act(() => router.navigate(room, { replace: true }));
        await screen.findByText('Room route');
        expect(veto).not.toHaveBeenCalled();

        const leave = async () => {
          if (flow === 'Back') {
            // The title bar steps through the browser's history, not a new router push.
            await act(async () => {
              const popped = new Promise<void>((resolve) => {
                window.addEventListener('popstate', () => resolve(), { once: true });
              });
              window.history.back();
              await popped;
            });
          } else {
            await act(() => router.navigate(connect));
          }
        };
        const current = window.location.href;
        const index = window.history.state.idx;
        const count = window.history.length;
        await leave();
        if (flow !== 'browser') {
          expect(screen.queryByText('Room route')).not.toBeNull();
          expect(screen.getByRole('dialog').textContent).toContain('Finish meeting transcription');
          await waitFor(() => expect(window.location.href).toBe(current));
          expect(window.history.state.idx).toBe(index);
          expect(window.history.length).toBe(count);
          fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
          window.removeEventListener(MEETING_CAPTURE_PENDING_EVENT, veto);
          await leave();
        } else {
          expect(veto).not.toHaveBeenCalled();
        }
        expect(window.location.pathname).toBe(`${base}${flow === 'Back' ? '/login/' : '/connect'}`);
        expect(screen.queryByText('Room route')).toBeNull();
      } finally {
        window.removeEventListener(MEETING_CAPTURE_PENDING_EVENT, veto);
        router.dispose();
        vi.unstubAllGlobals();
      }
    }
  );
});
