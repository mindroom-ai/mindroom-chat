import {
  lazy,
  Suspense,
  ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import { Provider as JotaiProvider, useSetAtom } from 'jotai';
import { RouterProvider } from 'react-router-dom';
import { ErrorBoundary } from 'react-error-boundary';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SplashScreen } from '@capacitor/splash-screen';
import { ClientConfigLoader } from '../config/ClientConfigLoader';
import type { ClientConfig } from '../config/useClientConfig';
import { ScreenSizeProvider, useScreenSize } from '../lib/hooks/useScreenSize';
import { getActiveSession } from '../matrix/session/sessions';
import { getOriginBaseUrl } from '../routes/pathUtils';
import { useActiveSession } from '../matrix/session/useSessionStore';
import { watchComposerAccount } from '../composer/roomInputDrafts';
import { parkLiveCapture } from '../composer/capture/liveCapture';
import {
  ThemeContextProvider,
  deploymentThemesAtom,
  resolveDeploymentThemes,
  useAppTheme,
} from '../theme/useTheme';
import { usePageZoom } from '../theme/usePageZoom';
import { useGlassBlur } from '../theme/useGlassBlur';
import { useMobileKeyboardViewportFix } from '../native/useMobileKeyboardViewportFix';
import { isNativeAndroid, isNativeApp } from '../native/nativeSso';
import { installStatusBarTapScroll } from '../native/statusBarTapScroll';
import { watchDesktopQueryFocus, watchDesktopWindowHidden } from '../native/desktopShellLifecycle';
import {
  createRouterAppPathNavigator,
  setNativeAppPathNavigator,
} from '../native/nativeUniversalLinks';
import { useReconcileNativeNotifications } from '../notifications/push/useReconcileNativeNotifications';
import { appJotaiStore, setImperativeJotaiStore } from '../lib/state/jotaiStore';
import { applyAppTheme } from '../theme/appliedTheme';
import { NoticeLayout } from '../notifications/notices/NoticeBanners';
import type { DesktopBridge, DesktopProfilesBridge } from '../lib/desktopBridge';
import { NewVersionNotice } from './NewVersionNotice';
import { AppErrorBoundary } from './AppErrorBoundary';
import { installOverlayFocus } from '../lib/overlayFocus';
import { desktopBridge, hasCustomTitlebar, isDesktopApp } from '../lib/nativeShell';
import { useErrorReporting } from '../bug-reports/error-reporting/errorReporting';
import { ConfigConfigError, ConfigConfigLoading } from './ConfigConfig';
import { LiveTabGate, takePreviousTabSession } from './LiveTabGate';
import { createRouter } from './Router';
import { isInitialBrandedRoute } from '../theme/themeBootstrap';
import { usesDeploymentBranding } from '../routes/brandedRoutes';
import { skipActiveLiveSlide } from '../navigation/phonePageSlide';
import { PersistentParticleBackgroundProvider } from '../ui/particle-background/PersistentParticleBackground';
import { deploymentBranding } from '../ui/branding/deploymentBranding';
import '../ui/particle-background/particleCanvasReveal.css';

const ProfilesHost = lazy(() => import('../desktop-profiles/ProfilesHost'));

function DesktopProfilesGate({
  bridge,
  profiles,
}: {
  bridge: DesktopBridge;
  profiles: DesktopProfilesBridge;
}) {
  const session = useActiveSession();
  const { userId, baseUrl } = session ?? {};
  useEffect(() => {
    let needsReport = true;
    const report = async () => {
      if (!needsReport || !profiles.reportAccount) return;
      needsReport = false;
      try {
        const result = await profiles.reportAccount(userId && baseUrl ? { userId, baseUrl } : null);
        needsReport = !result.ok;
      } catch {
        needsReport = true;
      }
    };
    const onFocus = () => void report();
    onFocus();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [profiles, userId, baseUrl]);
  // Subscribe before the desktop-only modal chunk loads. An early native menu action waits in the atom.
  useLayoutEffect(
    () =>
      bridge.onShellEvent(({ type }) => {
        if (type === 'open-profiles') {
          void import('../desktop-profiles/desktopProfilesModal')
            .then(({ openDesktopProfiles }) => openDesktopProfiles())
            .catch(() => undefined);
        }
      }),
    [bridge]
  );
  return (
    <ErrorBoundary fallback={null}>
      <Suspense fallback={null}>
        <ProfilesHost bridge={bridge} profiles={profiles} />
      </Suspense>
    </ErrorBoundary>
  );
}

const queryClient = new QueryClient();
setImperativeJotaiStore(appJotaiStore);

type RouterInstance = ReturnType<typeof createRouter>;

/**
 * Applies the reading and workspace themes. Auth and pairing use deployment branding even
 * with an active session.
 */
export function AppTheme({ children, router }: { children: ReactNode; router?: RouterInstance }) {
  const subscribe = useCallback(
    (changed: () => void) => router?.subscribe(changed) ?? (() => undefined),
    [router]
  );
  const brandedRoute = useSyncExternalStore(subscribe, () => {
    if (!router) return isInitialBrandedRoute();
    return usesDeploymentBranding(router.state.matches);
  });
  const session = useActiveSession();
  const theme = useAppTheme(!!session && !brandedRoute);
  usePageZoom();
  useGlassBlur();

  useLayoutEffect(() => {
    applyAppTheme(theme);
  }, [theme]);

  return <ThemeContextProvider value={theme}>{children}</ThemeContextProvider>;
}

function AppRouter({
  clientConfig,
  onRouter,
}: {
  clientConfig: ClientConfig;
  onRouter: (router: RouterInstance) => void;
}) {
  const screenSize = useScreenSize();
  // One router while the app is mounted: a refreshed configuration replaces this one only when it
  // routes the same (ClientConfigLoader), so pages keep their state. Screen size reaches pages by context.
  const [router] = useState(() => {
    const previous = takePreviousTabSession();
    const active = getActiveSession();
    if (previous && active && previous !== active.sessionId) {
      window.history.replaceState(null, '', `${getOriginBaseUrl(clientConfig.hashRouter)}/`);
    }
    return createRouter(clientConfig);
  });
  useLayoutEffect(() => onRouter(router), [onRouter, router]);
  // Error reports, when the configuration names a collector, follow the router's pages.
  useErrorReporting(clientConfig, router);
  // Universal Links the native app is opened with navigate through this router, so the pages
  // know they were opened from outside and a phone's drawer and members close for them.
  useLayoutEffect(() => {
    const navigateNative = createRouterAppPathNavigator(router);
    return setNativeAppPathNavigator((appPath, opts) => {
      skipActiveLiveSlide();
      navigateNative(appPath, opts);
    });
  }, [router]);
  return (
    <ScreenSizeProvider value={screenSize}>
      {/* Each new location renders at once, as before React Router 7, which would otherwise make
          every router update a transition. */}
      <RouterProvider router={router} useTransitions={false} />
    </ScreenSizeProvider>
  );
}

function ConfiguredApp(props: Parameters<typeof AppRouter>[0]) {
  const { clientConfig } = props;
  // A configured brand names the browser tab too. A layout effect, so the unread count's title
  // (UnreadTitle, a passive effect) starts from it.
  const { pageTitle } = deploymentBranding(clientConfig);
  useLayoutEffect(() => {
    if (pageTitle !== undefined) document.title = pageTitle;
  }, [pageTitle]);
  // Replace the last configuration's default and Custom choice together.
  const setDeploymentThemes = useSetAtom(deploymentThemesAtom);
  const deploymentThemes = resolveDeploymentThemes(clientConfig);
  useLayoutEffect(() => {
    setDeploymentThemes(deploymentThemes);
  }, [setDeploymentThemes, deploymentThemes]);
  return (
    <LiveTabGate>
      <AppRouter {...props} />
    </LiveTabGate>
  );
}

/** The app: client configuration, shared providers, and the router. */
function App() {
  const bridge = desktopBridge();
  const [router, setRouter] = useState<RouterInstance>();
  useEffect(() => {
    // Android 12 can stall animation frames while the native launch splash is visible.
    if (isNativeApp()) void SplashScreen.hide().catch(() => undefined);
  }, []);
  // Phones that pan only the visual viewport for the keyboard get #root sized to what is visible.
  useMobileKeyboardViewportFix();
  // What a signed-out account still shares with the iOS notification extension is removed, also
  // on the sign-in pages.
  useReconcileNativeNotifications();
  useLayoutEffect(() => watchComposerAccount(appJotaiStore), []);
  useEffect(() => watchDesktopWindowHidden(() => parkLiveCapture(appJotaiStore)), []);
  useEffect(() => watchDesktopQueryFocus(), []);
  useEffect(() => {
    if (!isDesktopApp()) return undefined;
    let cancelled = false;
    let stop: (() => void) | undefined;
    void import('../navigation/desktopHistorySwipe')
      .then(({ installDesktopHistorySwipe }) => {
        if (!cancelled) stop = installDesktopHistorySwipe(window);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      stop?.();
    };
  }, []);
  // Menus and dialogs opened from the keyboard take focus, and give it back when they close.
  useEffect(() => installOverlayFocus(document), []);
  // A tap on the iOS status bar scrolls the view under it to the top.
  useEffect(() => installStatusBarTapScroll(window), []);
  // Android hardware and gesture back closes overlays, Settings, drawer, panels, or navigates back.
  useEffect(() => {
    if (!isNativeAndroid()) return undefined;
    let cancelled = false;
    let stop: (() => void) | undefined;
    void import('./androidBackDelegates')
      .then(({ installAppAndroidBackButton }) => {
        if (!cancelled) stop = installAppAndroidBackButton(appJotaiStore);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      stop?.();
    };
  }, []);
  return (
    <JotaiProvider store={appJotaiStore}>
      {hasCustomTitlebar() && <div data-titlebar-drag="" aria-hidden="true" />}
      <AppTheme router={router}>
        {bridge?.profiles && <DesktopProfilesGate bridge={bridge} profiles={bridge.profiles} />}
        <QueryClientProvider client={queryClient}>
          {/* One particle renderer for the sign-in pages and every splash in turn: a new one per
              screen would start black each time and restart its animation. */}
          <PersistentParticleBackgroundProvider>
            {/* Operator notices sit above every screen, sign-in and config loading included. */}
            <NoticeLayout>
              {/* After a deployment, over every screen: a new version is available. A broken notice
                  must never take the app down with it. */}
              <ErrorBoundary fallback={null}>
                <NewVersionNotice />
              </ErrorBoundary>
              {/* A screen that fails to render shows what happened and Reload, never a blank page. */}
              <AppErrorBoundary>
                <ClientConfigLoader
                  fallback={() => <ConfigConfigLoading />}
                  error={(error, retry, ignore, authenticate) => (
                    <ConfigConfigError
                      error={error}
                      retry={retry}
                      ignore={ignore}
                      authenticate={authenticate}
                    />
                  )}
                >
                  {(clientConfig) => (
                    <ConfiguredApp clientConfig={clientConfig} onRouter={setRouter} />
                  )}
                </ClientConfigLoader>
              </AppErrorBoundary>
            </NoticeLayout>
          </PersistentParticleBackgroundProvider>
        </QueryClientProvider>
      </AppTheme>
    </JotaiProvider>
  );
}

export default App;
