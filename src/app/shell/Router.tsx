import { Suspense, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Navigate,
  Outlet,
  Route,
  createBrowserRouter,
  createHashRouter,
  createRoutesFromElements,
  matchPath,
  matchRoutes,
  useBlocker,
  useLocation,
  useRouteError,
} from 'react-router-dom';
import type { ClientConfig } from '../config/useClientConfig';
import { setAfterLoginRedirectPath } from '../routes/afterLoginRedirectPath';
import { HistoryStackProvider } from '../routes/historyStack';
import { decodeRouteParam, getAppRouterAddressing, getSpaceLobbyPath } from '../routes/pathUtils';
import { AUTH_PAGE_PATHS, AUTH_ROUTE_ID } from '../routes/brandedRoutes';
import { useActiveSession } from '../matrix/session/useSessionStore';
import {
  resolveProtectedRouteRedirect,
  resolveRootRouteRedirect,
} from '../navigation/routeSessionGuards';
import {
  CANVASES_PATH,
  USAGE_PATH,
  AUDIT_PATH,
  CONNECTIONS_PATH,
  CONNECTIONS_ALIAS_PATH,
  CONNECT_PATH,
  DIRECT_CREATE_PATH,
  DIRECT_PATH,
  DIRECT_ROOM_PATH,
  EXPLORE_FEATURED_PATH,
  EXPLORE_PATH,
  EXPLORE_SERVER_PATH,
  HOME_CREATE_PATH,
  HOME_JOIN_PATH,
  HOME_PATH,
  HOME_ROOM_PATH,
  HOME_SEARCH_PATH,
  INVITE_PATH,
  ACTIVITY_INVITES_PATH,
  ACTIVITY_PATH,
  ACTIVITY_ROOM_PATH,
  PLUGIN_ROOT_PATH,
  QUICK_CAPTURE_PATH,
  SHELL_APPROVAL_PATH,
  ROOT_PATH,
  ROOM_LINK_PATH,
  SETTINGS_PATH,
  UI_DESTINATION_PATH,
  UI_DESTINATION_ROOT_PATH,
  UI_DESTINATION_FAMILY_PATH,
  UI_DESTINATION_TARGET_PATH,
  SPACE_LOBBY_PATH,
  SPACE_PATH,
  SPACE_ROOM_PATH,
  SPACE_SEARCH_PATH,
  SPACE_THREADS_PATH,
  THREADS_PATH,
  THREADS_ROOM_PATH,
} from '../routes/paths';
import { meetingCapturePending } from '../lib/meetingCaptureTypes';
import { DESKTOP_ACCOUNT_LOGIN_PARAM } from '../lib/desktopBridge';
import { desktopBridge } from '../lib/nativeShell';
import { ActionDialog } from '../ui/ActionDialog';
import { KitButton } from '../ui/kit/Button';
import { moveWaitingUniversalLinkAfterHash } from '../native/nativeUniversalLinks';
import { markPageStartup } from '../lib/startupTimeline';
import {
  ParticleBackgroundSurface,
  usePersistentParticleBackground,
} from '../ui/particle-background/PersistentParticleBackground';
import { MindRoomSplashScreen } from '../ui/splash/BrandedSplashScreen';
import { AuthLayout } from '../account/auth/AuthLayout';
import { Login } from '../account/auth/login/Login';
import { ClientRoot } from './ClientRoot';
import { routeModule } from './routeModule';

// The signed-in pages load as their own chunks, so the sign-in pages start without them.
// ProtectedRoutes asks for them as soon as a signed-in route renders: they load while ClientRoot
// starts the account, which takes longer, so its splash never waits for them.
const { page: fromPages, load: loadClientPages } = routeModule(
  () => import('./clientPages'),
  () => markPageStartup('pages.loaded')
);
const { page: fromRoom, load: loadRoom } = routeModule(
  () => import('../room/Room'),
  () => markPageStartup('room.loaded')
);

const preloadSignedInPages = (): void => {
  loadClientPages().catch(() => undefined);
  loadRoom().catch(() => undefined);
};

const DestinationRoute = fromPages((pages) => pages.DestinationRoute);
const SignedInChrome = fromPages((pages) => pages.SignedInChrome);
const SectionPage = fromPages((pages) => pages.SectionPage);
const SpaceSectionPage = fromPages((pages) => pages.SpaceSectionPage);
const SectionIndex = fromPages((pages) => pages.SectionIndex);
const CreateRoomPage = fromPages((pages) => pages.CreateRoomPage);
const JoinAddressPage = fromPages((pages) => pages.JoinAddressPage);
const PageMain = fromPages((pages) => pages.PageMain);
const ConnectionsRoute = fromPages((pages) => pages.ConnectionsRoute);
const HomeSearchPage = fromPages((pages) => pages.HomeSearchPage);
const SpaceSearchPage = fromPages((pages) => pages.SpaceSearchPage);
const WelcomePage = fromPages((pages) => pages.WelcomePage);
const RoomRoute = fromPages((pages) => pages.RoomRoute);
const Home = fromPages((pages) => pages.Home);
const Direct = fromPages((pages) => pages.Direct);
const DirectCreate = fromPages((pages) => pages.DirectCreate);
const SpaceRouteProvider = fromPages((pages) => pages.SpaceRouteProvider);
const Lobby = fromPages((pages) => pages.Lobby);
const SpaceThreadsPage = fromPages((pages) => pages.SpaceThreadsPage);
const AllThreadsPage = fromPages((pages) => pages.AllThreadsPage);
const Canvases = fromPages((pages) => pages.Canvases);
const UsagePage = fromPages((pages) => pages.UsagePage);
const AgentAuditPage = fromPages((pages) => pages.AgentAuditPage);
const FeaturedRooms = fromPages((pages) => pages.FeaturedRooms);
const PublicRooms = fromPages((pages) => pages.PublicRooms);
const Invites = fromPages((pages) => pages.Invites);
const ActivityNav = fromPages((pages) => pages.ActivityNav);
const ActivityEmpty = fromPages((pages) => pages.ActivityEmpty);
const ExploreNav = fromPages((pages) => pages.ExploreNav);
const PluginPageRoute = fromPages((pages) => pages.PluginPageRoute);
const InvitePage = fromPages((pages) => pages.InvitePage);
const Room = fromRoom((room) => room.Room);

// The sign-in page does not need the sign-up or password reset form until following its link.
const Register = routeModule(() => import('../account/auth/register/Register')).page(
  (page) => page.Register
);
const ResetPassword = routeModule(
  () => import('../account/auth/reset-password/ResetPassword')
).page((page) => page.ResetPassword);

// Only the local-device pairing route needs its page on a cold start.
const ConnectPage = routeModule(() => import('../local-mindroom/ConnectPage')).page(
  (page) => page.ConnectPage
);

// These floating windows run no Matrix client and load independently, outside ClientRoot.
const QuickCapturePage = routeModule(() => import('../quick-capture/QuickCapturePage')).page(
  (page) => page.QuickCapturePage
);
const ShellApprovalView = routeModule(() => import('../desktop-access/ShellApprovalView')).page(
  (page) => page.ShellApprovalView
);

const currentHref = (): string => (typeof window !== 'undefined' ? window.location.href : '');

/** A room address: the MindRoom room view once joined, else its summary. */
function RoomPage({ redirectToCanonical = false }: { redirectToCanonical?: boolean }) {
  return (
    <RoomRoute redirectToCanonical={redirectToCanonical}>
      <Room />
    </RoomRoute>
  );
}

/**
 * A route that failed to render passes its error on to the app's root error boundary
 * (AppErrorBoundary), so every failure gets the same screen, with Reload.
 */
function RethrowRouteError(): never {
  throw useRouteError();
}

/** `/`: the last route of the active account, or login. */
function RootRedirect() {
  const session = useActiveSession();
  const persistentBackground = usePersistentParticleBackground();
  const decision = resolveRootRouteRedirect(currentHref(), session);
  if (decision.afterLoginPath) setAfterLoginRedirectPath(decision.afterLoginPath);
  const navigate = <Navigate to={decision.redirectTo} replace />;
  if (!persistentBackground) return navigate;
  return (
    <>
      {session ? <MindRoomSplashScreen /> : <ParticleBackgroundSurface position="fixed" />}
      {navigate}
    </>
  );
}

/**
 * A space's own address on a desktop: its lobby, at the address the app's links to it use. Not the
 * relative `lobby`, which React Router 7 resolves from the address as typed, encoding the `%` of
 * an escaped `/` in the space's ID again. The ID comes from the address's own segment, decoded
 * once: the route's parameter has its escaped `/` decoded already, so a `%2F` in the ID itself
 * would be lost.
 */
function SpaceLobbyRedirect() {
  const { pathname, search, hash, state } = useLocation();
  const [, segment = ''] = pathname.split('/');
  return (
    <Navigate
      to={{ pathname: getSpaceLobbyPath(decodeRouteParam(segment)), search, hash }}
      state={state}
      replace
    />
  );
}

const SIGNED_IN_ROUTE_ID = 'signed-in';
type IsSignedInPath = (pathname: string) => boolean;

/** Leaving this branch unmounts the account’s meeting capture and its audio queue. */
function MeetingRouteBlocker({ isSignedInPath }: { isSignedInPath: IsSignedInPath }) {
  const { t } = useTranslation();
  const blocker = useBlocker(
    ({ nextLocation }) => !isSignedInPath(nextLocation.pathname) && meetingCapturePending()
  );
  return blocker.state === 'blocked' ? (
    <ActionDialog
      label={t('sharedUi.partUnavailable.finishMeeting')}
      onClose={blocker.reset}
      busy={false}
    >
      <KitButton onClick={blocker.reset}>{t('threadActions.cancel')}</KitButton>
    </ActionDialog>
  ) : null;
}

/** Signed-in routes send signed-out visitors to login and remember where they were going. */
function ProtectedRoutes({
  hashRouter,
  isSignedInPath,
}: {
  hashRouter: ClientConfig['hashRouter'];
  isSignedInPath: IsSignedInPath;
}) {
  const decision = resolveProtectedRouteRedirect(currentHref(), hashRouter);
  if (decision) {
    if (decision.afterLoginPath) setAfterLoginRedirectPath(decision.afterLoginPath);
    return <Navigate to={decision.redirectTo} replace />;
  }
  preloadSignedInPages();
  return (
    <SignedInHistory>
      {desktopBridge()?.meetingCapture && <MeetingRouteBlocker isSignedInPath={isSignedInPath} />}
      <ClientRoot>
        <SignedInChrome />
      </ClientRoot>
    </SignedInHistory>
  );
}

function SignedInHistory({ children }: { children: ReactNode }) {
  return (
    <HistoryStackProvider sessionId={useActiveSession()?.sessionId}>
      {children}
    </HistoryStackProvider>
  );
}

export const createRouter = (clientConfig: ClientConfig) => {
  // Only these fields: ClientConfigLoader keeps a refreshed configuration that changes them for the
  // next load, and applies any other change to the mounted router's pages at once.
  const { hashRouter, sidebar } = clientConfig;
  // A deployment that turns Local MindRoom off has no pairing page. /connect still needs its own
  // route, which sends it to `/`: without one it would open as a space named "connect".
  const localMindroomOffered = sidebar?.showMindRoom ?? true;
  const isSignedInPath: IsSignedInPath = (pathname) =>
    matchRoutes(routes, pathname)?.some(({ route }) => route.id === SIGNED_IN_ROUTE_ID) ?? false;
  const routes = createRoutesFromElements(
    <Route errorElement={<RethrowRouteError />}>
      <Route path={ROOT_PATH} element={<RootRedirect />} />
      <Route
        path={CONNECT_PATH}
        element={
          localMindroomOffered ? (
            <Suspense fallback={null}>
              <ConnectPage />
            </Suspense>
          ) : (
            <Navigate to={ROOT_PATH} replace />
          )
        }
      />
      {/* The widget a signed-in app serves over a BroadcastChannel; signed out, it says so. Its
          own route, or it would open as a space named "quick-capture" behind sign-in. */}
      <Route
        path={QUICK_CAPTURE_PATH}
        element={
          <Suspense fallback={null}>
            <QuickCapturePage />
          </Suspense>
        }
      />
      {/* The floating shell-approval window renders immediately without waiting for Matrix login. */}
      <Route
        path={SHELL_APPROVAL_PATH}
        element={
          <Suspense fallback={null}>
            <ShellApprovalView />
          </Suspense>
        }
      />
      <Route id={AUTH_ROUTE_ID} element={<AuthLayout />}>
        <Route path={AUTH_PAGE_PATHS.login} Component={Login} />
        <Route
          path={AUTH_PAGE_PATHS.register}
          element={
            <Suspense fallback={null}>
              <Register />
            </Suspense>
          }
        />
        <Route
          path={AUTH_PAGE_PATHS.resetPassword}
          element={
            <Suspense fallback={null}>
              <ResetPassword />
            </Suspense>
          }
        />
      </Route>
      <Route
        id={SIGNED_IN_ROUTE_ID}
        element={<ProtectedRoutes hashRouter={hashRouter} isSignedInPath={isSignedInPath} />}
      >
        {/* The portal hand-off asks the signed-in client for an OpenID token. */}
        {[CONNECTIONS_PATH, CONNECTIONS_ALIAS_PATH].map((path) => (
          <Route
            key={path}
            path={path}
            element={
              <PageMain>
                <ConnectionsRoute />
              </PageMain>
            }
          />
        ))}
        {/* A mailed invitation link. Its own route, or it would open as a space named "invite". */}
        <Route path={INVITE_PATH} element={<InvitePage />} />
        <Route
          path={HOME_PATH}
          element={<SectionPage indexPath={HOME_PATH} navId="home" nav={<Home />} />}
        >
          <Route index element={<SectionIndex page={<WelcomePage />} />} />
          <Route path={HOME_CREATE_PATH} element={<CreateRoomPage />} />
          <Route path={HOME_JOIN_PATH} element={<JoinAddressPage />} />
          <Route path={HOME_SEARCH_PATH} element={<HomeSearchPage />} />
          <Route path={HOME_ROOM_PATH} element={<RoomPage />} />
        </Route>
        <Route
          path={DIRECT_PATH}
          element={<SectionPage indexPath={DIRECT_PATH} navId="direct" nav={<Direct />} />}
        >
          <Route index element={<SectionIndex page={<WelcomePage />} />} />
          <Route path={DIRECT_CREATE_PATH} element={<DirectCreate />} />
          <Route path={DIRECT_ROOM_PATH} element={<RoomPage />} />
        </Route>
        <Route path={SETTINGS_PATH} element={<DestinationRoute />} />
        {/* Reserve short destination URLs before the equally ranked generic Space sections. */}
        <Route path={UI_DESTINATION_ROOT_PATH} element={<DestinationRoute />} />
        <Route path={UI_DESTINATION_FAMILY_PATH} element={<DestinationRoute />} />
        <Route path={UI_DESTINATION_TARGET_PATH} element={<DestinationRoute />} />
        <Route path={UI_DESTINATION_PATH} element={<DestinationRoute />} />
        <Route
          path={THREADS_PATH}
          element={
            <PageMain>
              <Outlet />
            </PageMain>
          }
        >
          <Route index element={<AllThreadsPage />} />
          <Route path={THREADS_ROOM_PATH} element={<RoomPage />} />
        </Route>
        <Route
          path={CANVASES_PATH}
          element={
            <PageMain>
              <Canvases />
            </PageMain>
          }
        />
        <Route
          path={USAGE_PATH}
          element={
            <PageMain>
              <UsagePage />
            </PageMain>
          }
        />
        <Route
          path={AUDIT_PATH}
          element={
            <PageMain>
              <AgentAuditPage />
            </PageMain>
          }
        />
        <Route
          path={EXPLORE_PATH}
          element={<SectionPage indexPath={EXPLORE_PATH} nav={<ExploreNav />} />}
        >
          <Route index element={<SectionIndex page={<FeaturedRooms />} />} />
          <Route path={EXPLORE_FEATURED_PATH} element={<FeaturedRooms />} />
          <Route path={EXPLORE_SERVER_PATH} element={<PublicRooms />} />
        </Route>
        {/* A plugin's pages, never a space's. Its root is an index route, which outranks a
            space's `search/` and `lobby/` pages for a plugin with that id. */}
        <Route path={PLUGIN_ROOT_PATH}>
          <Route index element={<PluginPageRoute />} />
          <Route path="*" element={<PluginPageRoute />} />
        </Route>
        <Route
          path={ACTIVITY_PATH}
          element={<SectionPage indexPath={ACTIVITY_PATH} nav={<ActivityNav />} />}
        >
          <Route index element={<SectionIndex page={<ActivityEmpty />} />} />
          <Route path={ACTIVITY_INVITES_PATH} element={<Invites />} />
          <Route path={ACTIVITY_ROOM_PATH} element={<RoomPage />} />
        </Route>
        {/* The Inbox became Activity; its old addresses, kept in bookmarks and notifications. */}
        <Route path="/inbox/*" element={<Navigate to={ACTIVITY_PATH} replace />} />
        <Route path={ROOM_LINK_PATH} element={<RoomPage redirectToCanonical />} />
        <Route
          path={SPACE_PATH}
          element={
            <SpaceRouteProvider>
              <SpaceSectionPage />
            </SpaceRouteProvider>
          }
        >
          {/* A space opens on its lobby; phones stay here, its room list out over the lobby. */}
          <Route
            index
            element={<SectionIndex page={<SpaceLobbyRedirect />} phonePage={<Lobby />} />}
          />
          <Route path={SPACE_LOBBY_PATH} element={<Lobby />} />
          <Route path={SPACE_THREADS_PATH} element={<SpaceThreadsPage />} />
          <Route path={SPACE_SEARCH_PATH} element={<SpaceSearchPage />} />
          <Route path={SPACE_ROOM_PATH} element={<RoomPage />} />
        </Route>
      </Route>
      <Route path="*" element={<Navigate to={ROOT_PATH} replace />} />
    </Route>
  );

  // The hash router keeps routes after `#`, for hosts that cannot send every path to index.html;
  // the browser router lives under the deployment base path.
  const { hashMode, basename } = getAppRouterAddressing(hashRouter);
  // A Universal Link the native app was opened with, before this router: where it starts.
  if (hashMode) {
    moveWaitingUniversalLinkAfterHash(basename);
    // Electron loads the account sign-in address before it knows the router configuration.
    const { hash, pathname, search } = window.location;
    const accountLaunch =
      !hash &&
      desktopBridge() &&
      matchPath(AUTH_PAGE_PATHS.login, pathname) &&
      new URLSearchParams(search).has(DESKTOP_ACCOUNT_LOGIN_PARAM);
    if (accountLaunch) {
      const route = `${basename.replace(/\/+$/, '')}${pathname}${search}`;
      window.history.replaceState(window.history.state, '', `/#${route}`);
    }
  }
  const makeRouter = hashMode ? createHashRouter : createBrowserRouter;
  return makeRouter(routes, { basename });
};
