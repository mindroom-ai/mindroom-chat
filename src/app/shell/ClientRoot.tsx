import React, {
  ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Box, Icon, Icons, Spinner, Text, config, toRem, type RectCords } from 'folds';
import { KitButton } from '../ui/kit/Button';
import { PopOut } from '../ui/directional';
import { Dialog, Menu, MenuItem, IconButton } from '../ui/glass/GlassPrimitives';
import { FocusTrap } from 'focus-trap-react';
import { Navigate } from 'react-router-dom';
import { useStore } from 'jotai';
import { hasPendingUploadWork } from '../composer/pendingUploadSend';
import { detachedDictationSendsAtom } from '../composer/roomInputDrafts';
import { useTranslation } from 'react-i18next';
import { ClientEvent, SyncState, type MatrixClient } from 'matrix-js-sdk';
import type { ISyncStateData } from 'matrix-js-sdk/lib/sync';
import { HttpApiEvent } from 'matrix-js-sdk/lib/http-api/interface';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SplashScreen } from '../ui/splash/SplashScreen';
import { MindRoomSplashScreen } from '../ui/splash/BrandedSplashScreen';
import { ServerConfigsLoader } from '../matrix/ServerConfigsLoader';
import { useClientConfig } from '../config/useClientConfig';
import { getActiveSession } from '../matrix/session/sessions';
import { resolveRootRouteRedirect } from '../navigation/routeSessionGuards';
import { isBundledApp } from '../lib/nativeShell';
import { installIndexedDbLossRecovery } from '../account/lifecycle/indexedDbLossRecovery';
import { useActiveSession, useStoredSessions } from '../matrix/session/useSessionStore';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { CapabilitiesProvider } from '../matrix/hooks/useCapabilities';
import { MediaConfigProvider } from '../matrix/hooks/useMediaConfig';
import { createSyncEngine, SyncEngineProvider } from '../event-store/engine';
import type { SyncEngine } from '../event-store/engine';
import {
  useLivePrefetchConfig,
  usePrefetchConfigSubscription,
} from '../event-store/useLivePrefetchConfig';
import type { StoredSession } from '../matrix/session/sessions';
import { flushMindroomBeforeRevoke } from '../computer/mindroomTransportLifecycle';
import { closeClient } from '../matrix/client/closeClient';
import { registerThreadSeedMemoryGauge } from '../event-store/cache/threadOpenSeedCache';
import { observeThreadLinks } from '../event-store/thread-links/threadLinkIndex';
import { observeNewForkLinks } from '../threads/links/observeNewForkLinks';
import { observeSecondThreadRoom } from '../room/secondThreadSelection';
import { clearSecretStorageKeys } from '../matrix/client/secretStorageKeys';
import { initClient, logoutSessionWithoutStores } from '../account/lifecycle/initMatrix';
import { isLeavingForTabHandoff, leavePage } from '../../boot/inviteFragment';
import {
  clearAllCacheAndReload,
  logoutClient,
  removeCurrentClientSessionAndReload,
  removeSessionAndReload,
} from '../account/lifecycle/sessionLifecycle';
import { startClient } from '../matrix/client/clientSyncPolicy';
import { registerMatrixMemoryGauges } from '../matrix/client/memoryGauges';
import { getLoginPath, getOriginBaseUrl } from '../routes/pathUtils';
import { withAddAccountSearchIf } from '../navigation/addAccount';
import {
  isInteractionActive,
  isNavigationMotionActive,
  observeUserInteraction,
} from '../navigation/motionState';
import { ClientStartupProvider } from '../matrix/ClientStartupContext';
import { SpecVersions } from './SpecVersions';
import { SyncStatus } from './SyncStatus';
import { createLiveTab } from './liveTab';
import { reloadWouldLoseWork } from './reloadWouldLoseWork';
import { ReloadWouldLoseWorkContext } from '../ui/PartUnavailable';
import type { TFunction } from 'i18next';
import { describeKnownError } from '../lib/describeError';
import { claimClientStartup, clientStartupMarks } from '../lib/startupTimeline';
import { ErrorDetail } from '../ui/ErrorDetail';
import {
  DeviceIdentityVerificationError,
  MissingCryptoStoreError,
} from '../matrix/client/cryptoStoreContinuity';
import * as css from './ClientRoot.css';

/**
 * Whether the client restored rooms from its store, so the shell can render
 * before the first sync. A saved sync token alone does not count: without
 * rooms the shell would be empty.
 */
export const hasCachedClientShell = (mx: MatrixClient): boolean => mx.getRooms().length > 0;

type StartupState =
  | { status: 'loading'; mx?: MatrixClient }
  | { status: 'started'; mx: MatrixClient }
  | { status: 'error'; mx?: MatrixClient; error: unknown };

// The SDK keeps one WASM instance per page, so only a reload brings a new one.
const isWasmTrap = (error: unknown): boolean =>
  typeof WebAssembly !== 'undefined' && error instanceof WebAssembly.RuntimeError;

/**
 * What the client's sync loop reported so far. `reported` turns on with the
 * first state of any kind (an error included), so the live status banner can
 * explain it; `live` only once rooms reflect the server. `restoredRooms`
 * records whether the store had rooms before that first report; it decides
 * the versions gate and is not revised later, so the gate never switches
 * under a mounted shell.
 */
type SyncProgress = { reported: boolean; live: boolean; restoredRooms: boolean };

// The states after which the SDK's rooms are ready (Matrix JS SDK `SyncState`).
const ROOMS_READY_STATES: ReadonlySet<SyncState> = new Set([
  SyncState.Catchup,
  SyncState.Prepared,
  SyncState.Syncing,
]);

const NO_SYNC_YET: SyncProgress = { reported: false, live: false, restoredRooms: false };

const noteSyncReport = (
  known: SyncProgress,
  state: SyncState | null,
  hasRooms: boolean
): SyncProgress => {
  if (state === null) return known;
  const live = known.live || ROOMS_READY_STATES.has(state);
  if (known.reported) return known.live === live ? known : { ...known, live };
  return { reported: true, live, restoredRooms: known.restoredRooms || hasRooms };
};

const noteStoreRestored = (known: SyncProgress, hasRooms: boolean): SyncProgress =>
  known.reported || known.restoredRooms === hasRooms
    ? known
    : { ...known, restoredRooms: hasRooms };

type RecoveryAction = 'logout' | 'remove-account' | 'clear-cache' | 'sign-in-again';

/**
 * The ways out of a start that hangs or fails: sign out (with a client), clear the cache, remove
 * the account, or sign in again as a new device. One runs at a time; each ends in a reload, so
 * only a failure hands the controls back.
 */
function useRecoveryActions(session: StoredSession, mx: MatrixClient | undefined) {
  const { t } = useTranslation();
  const runningRef = useRef(false);
  const [running, setRunning] = useState<RecoveryAction>();

  const run = (action: RecoveryAction, perform: () => Promise<void>) => {
    if (runningRef.current) return;
    runningRef.current = true;
    setRunning(action);
    perform().catch(() => {
      runningRef.current = false;
      setRunning(undefined);
    });
  };

  const clearing = running === 'clear-cache';
  return {
    busy: running !== undefined,
    clearing,
    signingInAgain: running === 'sign-in-again',
    clearCacheLabel: clearing
      ? t('sharedUi.clientRoot.clearing')
      : t('sharedUi.clientRoot.clearCacheAndReload'),
    logout: mx && (() => run('logout', () => logoutClient(mx))),
    clearCache: () => run('clear-cache', () => clearAllCacheAndReload(mx)),
    removeAccount: () => run('remove-account', () => removeSessionAndReload(session, mx)),
    signInAgain: (loginHref: string) =>
      run('sign-in-again', () => logoutSessionWithoutStores(session, loginHref)),
  };
}

/** The recovery menu closes on an outside click or Escape and leaves focus where it landed. */
const MENU_FOCUS_TRAP = {
  clickOutsideDeactivates: true,
  escapeDeactivates: true,
  returnFocusOnDeactivate: false,
  initialFocus: false,
} as const;

type StartupScreenProps = { session: StoredSession; mx?: MatrixClient };

function StartupRecoveryMenu({ session, mx }: StartupScreenProps) {
  const { t } = useTranslation();
  const recovery = useRecoveryActions(session, mx);
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();

  const hideMenu = () => setMenuAnchor(undefined);
  const { busy } = recovery;

  const recoveryItems = (
    <Menu>
      <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
        {recovery.logout && (
          <MenuItem size="300" radii="300" disabled={busy} onClick={recovery.logout}>
            <Text size="T300">{t('sharedUi.clientRoot.logout')}</Text>
          </MenuItem>
        )}
        <MenuItem
          size="300"
          radii="300"
          disabled={busy}
          after={recovery.clearing ? <Spinner size="100" variant="Secondary" /> : undefined}
          onClick={recovery.clearCache}
        >
          <Text size="T300">{recovery.clearCacheLabel}</Text>
        </MenuItem>
        <MenuItem
          size="300"
          radii="300"
          variant="Critical"
          disabled={busy}
          onClick={recovery.removeAccount}
        >
          <Text size="T300">{t('sharedUi.clientRoot.removeAccount')}</Text>
        </MenuItem>
      </Box>
    </Menu>
  );

  const recoveryMenu = (
    <FocusTrap focusTrapOptions={{ ...MENU_FOCUS_TRAP, onDeactivate: hideMenu }}>
      {recoveryItems}
    </FocusTrap>
  );

  return (
    <Box
      className={css.StartupRecoveryFade}
      style={{
        position: 'absolute',
        insetInlineEnd: config.space.S400,
        insetBlockStart: `calc(${config.space.S400} + var(--app-inset-top, env(safe-area-inset-top, 0px)))`,
      }}
    >
      <PopOut anchor={menuAnchor} align="End" position="Bottom" offset={4} content={recoveryMenu}>
        <IconButton
          aria-label={t('sharedUi.clientRoot.startupRecoveryOptions')}
          aria-haspopup="menu"
          aria-expanded={menuAnchor !== undefined}
          variant="Secondary"
          fill="None"
          size="300"
          radii="300"
          onClick={(event: React.MouseEvent<HTMLButtonElement>) =>
            setMenuAnchor(event.currentTarget.getBoundingClientRect())
          }
        >
          <Icon src={Icons.VerticalDots} size="200" />
        </IconButton>
      </PopOut>
    </Box>
  );
}

/** The particle splash while the client opens its stores and starts syncing. */
function StartupSplash({ session, mx }: StartupScreenProps) {
  const loadingMessages = useClientConfig().splash?.loadingMessages;
  return (
    <MindRoomSplashScreen loadingMessages={loadingMessages}>
      <StartupRecoveryMenu session={session} mx={mx} />
    </MindRoomSplashScreen>
  );
}

type StartupFailureProps = StartupScreenProps & { error: unknown; onRetry: () => void };

/**
 * Why startup failed, translated: the device identity check says what to do (its own text is
 * English and says the same, so it is not repeated), anything else what it can. Lost encryption
 * keys have their own screen.
 */
const startupFailureReason = (
  t: TFunction,
  error: unknown
): { reason: string; showDetail: boolean } => {
  if (error instanceof DeviceIdentityVerificationError) {
    return { reason: t('errors.deviceIdentityUnverified'), showDetail: false };
  }
  return { reason: describeKnownError(t, error) ?? '', showDetail: true };
};

/**
 * The device's encryption keys are gone from this browser, and its homeserver keeps the old ones:
 * no retry can help, so the way on is a new sign-in (a new device) on the same homeserver.
 */
function EncryptionKeysLost({ session }: { session: StoredSession }) {
  const { t } = useTranslation();
  const { hashRouter } = useClientConfig();
  const recovery = useRecoveryActions(session, undefined);
  const { busy } = recovery;
  const otherAccounts = useStoredSessions().some(
    (stored) => stored.sessionId !== session.sessionId
  );
  const loginHref = `${getOriginBaseUrl(hashRouter)}${withAddAccountSearchIf(
    getLoginPath(session.baseUrl),
    otherAccounts
  )}`;

  return (
    <SplashScreen>
      <Box
        grow="Yes"
        direction="Column"
        alignItems="Center"
        justifyContent="Center"
        style={{ padding: config.space.S400 }}
      >
        <Dialog>
          <Box
            direction="Column"
            gap="300"
            style={{ padding: config.space.S400, maxWidth: toRem(440) }}
          >
            <Text as="h2" size="H4">
              {t('sharedUi.clientRoot.keysLostTitle')}
            </Text>
            {/* A user ID has no spaces, and a long one must still wrap on a phone. */}
            <Text role="alert" size="T300" style={{ overflowWrap: 'anywhere' }}>
              {t('sharedUi.clientRoot.keysLost', { userId: session.userId })}
            </Text>
            <KitButton
              size="lg"
              fullWidth
              tone="primary"
              disabled={busy}
              before={
                recovery.signingInAgain ? <Spinner size="100" variant="Primary" /> : undefined
              }
              onClick={() => recovery.signInAgain(loginHref)}
            >
              <Text as="span" size="B400">
                {t('sharedUi.clientRoot.signInAgain')}
              </Text>
            </KitButton>
            <KitButton
              size="lg"
              fullWidth
              tone="critical"
              fill="None"
              disabled={busy}
              onClick={recovery.removeAccount}
            >
              <Text as="span" size="B400">
                {t('sharedUi.clientRoot.removeAccount')}
              </Text>
            </KitButton>
          </Box>
        </Dialog>
      </Box>
    </SplashScreen>
  );
}

/** Startup threw: say why, and offer another try or a way out. */
function StartupFailure({ session, mx, error, onRetry }: StartupFailureProps) {
  const { t } = useTranslation();
  const recovery = useRecoveryActions(session, mx);
  const { busy } = recovery;
  const { reason, showDetail } = startupFailureReason(t, error);
  const needsReload = isWasmTrap(error);
  const retryOrReload = needsReload ? () => leavePage() : onRetry;

  return (
    <SplashScreen>
      <Box
        grow="Yes"
        direction="Column"
        alignItems="Center"
        justifyContent="Center"
        style={{ padding: config.space.S400 }}
      >
        <Dialog>
          <Box
            direction="Column"
            gap="300"
            style={{ padding: config.space.S400, maxWidth: toRem(440) }}
          >
            <Text role="alert" size="T300">
              {t('sharedUi.clientRoot.failedToStartAccountValue1Value2', {
                value1: session.userId,
                value2: reason,
              })}
              {showDetail && <ErrorDetail error={error} />}
            </Text>
            <KitButton size="lg" fullWidth tone="primary" disabled={busy} onClick={retryOrReload}>
              <Text as="span" size="B400">
                {needsReload
                  ? t('sharedUi.partUnavailable.reload')
                  : t('sharedUi.clientRoot.retry')}
              </Text>
            </KitButton>
            <KitButton
              size="lg"
              fullWidth
              disabled={busy}
              before={recovery.clearing ? <Spinner size="100" variant="Secondary" /> : undefined}
              onClick={recovery.clearCache}
            >
              <Text as="span" size="B400">
                {recovery.clearCacheLabel}
              </Text>
            </KitButton>
            <KitButton
              size="lg"
              fullWidth
              tone="critical"
              fill="None"
              disabled={busy}
              onClick={recovery.removeAccount}
            >
              <Text as="span" size="B400">
                {t('sharedUi.clientRoot.removeAccount')}
              </Text>
            </KitButton>
          </Box>
        </Dialog>
      </Box>
    </SplashScreen>
  );
}

type AccountProvidersProps = {
  mx: MatrixClient;
  engine: SyncEngine;
  sync: SyncProgress;
  children: ReactNode;
};

/** Everything the signed-in pages read from context, plus how the connection is. */
function AccountProviders({ mx, engine, sync, children }: AccountProvidersProps) {
  const store = useStore();
  const wouldLoseWork = useCallback(() => reloadWouldLoseWork(store, mx), [store, mx]);
  useEffect(() => liveTab?.watchWork(wouldLoseWork), [wouldLoseWork]);
  return (
    <ServerConfigsLoader mx={mx}>
      {(serverConfigs) => (
        <MatrixClientProvider value={mx}>
          <ReloadWouldLoseWorkContext value={wouldLoseWork}>
            <SyncEngineProvider engine={engine}>
              <CapabilitiesProvider value={serverConfigs.capabilities ?? {}}>
                <MediaConfigProvider value={serverConfigs.mediaConfig ?? {}}>
                  <ClientStartupProvider hasCompletedInitialSync={sync.live}>
                    {/* One live region for how the connection is, so a change is read out. The
                        pill floats over the page (SyncStatus), from here until the layout offers
                        its place. */}
                    <div role="status" aria-live="polite" style={{ position: 'relative' }}>
                      <SyncStatus mx={mx} reported={sync.reported} />
                    </div>
                    {children}
                  </ClientStartupProvider>
                </MediaConfigProvider>
              </CapabilitiesProvider>
            </SyncEngineProvider>
          </ReloadWouldLoseWorkContext>
        </MatrixClientProvider>
      )}
    </ServerConfigsLoader>
  );
}

type ClientSessionProps = { session: StoredSession; children: ReactNode };

/** Clients whose account is being removed after the server ended its session. */
const clientsLeavingAfterLogout = new WeakSet<MatrixClient>();

// A quick switch back (or a retry) must not open the outgoing client's crypto store while
// it is still syncing to receive call-leave replies. Other accounts may start immediately.
const closingSessions = new Map<string, Promise<void>>();

const closeSessionClient = (sessionId: string, client: MatrixClient) => {
  const closing = flushMindroomBeforeRevoke(client).finally(() => {
    closingSessions.delete(sessionId);
    closeClient(client);
  });
  closingSessions.set(sessionId, closing);
  void closing.catch((error: unknown) => {
    // eslint-disable-next-line no-console
    console.warn('[client] could not close the account session', error);
  });
};

/**
 * One account's client, from opening its stores to a running sync. Mounted
 * with the session ID as key, so switching accounts unmounts the previous
 * account's tree in the same render; credential rotations keep the client.
 */
function ClientSession({ session, children }: ClientSessionProps) {
  const store = useStore();
  const latestSession = useRef(session);
  const [attempt, setAttempt] = useState(0);
  const autoRetriedHiddenFailureRef = useRef(false);
  const [startup, setStartup] = useState<StartupState>({ status: 'loading' });
  const [engine, setEngine] = useState<SyncEngine>();
  const [sync, setSync] = useState<SyncProgress>(NO_SYNC_YET);
  const [cancelling, setCancelling] = useState(false);
  const [queryClient] = useState(() => new QueryClient());
  const getPrefetchConfig = useLivePrefetchConfig();
  const subscribePrefetchConfig = usePrefetchConfigSubscription();
  const { mx } = startup;
  const { userId } = session;

  useEffect(() => {
    latestSession.current = session;
  }, [session]);

  // Account teardown: keys unlocked for this account and its cached queries go with it. What its
  // pages kept in the app-wide store goes when they unmount (`ClientBindAtoms`, `accountState.ts`).
  useEffect(
    () => () => {
      clearSecretStorageKeys();
      queryClient.clear();
    },
    [queryClient]
  );

  // Opening the stores; a retry opens a fresh client with the latest credentials.
  useEffect(() => {
    let abandoned = false;
    let opened: MatrixClient | undefined;
    const page = typeof document === 'undefined' ? undefined : document;
    let hiddenDuringAttempt = page?.visibilityState === 'hidden';
    const noteVisibility = () => {
      if (page?.visibilityState === 'hidden') hiddenDuringAttempt = true;
    };
    const retryWhenVisible = () => {
      if (page?.visibilityState !== 'visible') return;
      page.removeEventListener('visibilitychange', retryWhenVisible);
      setAttempt((count) => count + 1);
    };
    page?.addEventListener('visibilitychange', noteVisibility);
    setStartup({ status: 'loading' });
    setSync(NO_SYNC_YET);
    const markStartup = claimClientStartup(() => !abandoned);
    const closing = closingSessions.get(session.sessionId);
    const open = () => initClient(latestSession.current, markStartup);
    const opening = closing ? closing.then(() => (abandoned ? undefined : open())) : open();
    opening.then(
      (client) => {
        page?.removeEventListener('visibilitychange', noteVisibility);
        if (!client) return;
        if (abandoned) {
          closeClient(client);
          return;
        }
        opened = client;
        if (markStartup) clientStartupMarks.set(client, markStartup);
        setStartup({ status: 'loading', mx: client });
      },
      (error: unknown) => {
        page?.removeEventListener('visibilitychange', noteVisibility);
        if (abandoned) return;
        if (
          hiddenDuringAttempt &&
          !autoRetriedHiddenFailureRef.current &&
          !isWasmTrap(error) &&
          !(error instanceof MissingCryptoStoreError)
        ) {
          autoRetriedHiddenFailureRef.current = true;
          // Store startup can reject after the page has already returned to the foreground.
          if (page?.visibilityState === 'hidden') {
            page.addEventListener('visibilitychange', retryWhenVisible);
          } else {
            setAttempt((count) => count + 1);
          }
        } else {
          setStartup({ status: 'error', error });
        }
      }
    );
    return () => {
      abandoned = true;
      page?.removeEventListener('visibilitychange', noteVisibility);
      page?.removeEventListener('visibilitychange', retryWhenVisible);
      if (opened) closeSessionClient(session.sessionId, opened);
    };
  }, [session.sessionId, attempt]);

  // The effects below are declared in the order they must subscribe: the engine
  // first, then the startup listeners, and only then the sync loop starts.
  useEffect(() => {
    if (!mx) return undefined;
    const stopThreadLinks = observeThreadLinks(mx);
    const stopForkLinks = observeNewForkLinks(mx);
    const created = createSyncEngine({ mx, getPrefetchConfig, subscribePrefetchConfig });
    created.start();
    setEngine(created);
    return () => {
      stopForkLinks();
      stopThreadLinks();
      created.stop();
      setEngine((current) => (current === created ? undefined : current));
    };
  }, [mx, getPrefetchConfig, subscribePrefetchConfig]);

  useEffect(() => {
    if (!mx) return undefined;
    const markStartup = clientStartupMarks.get(mx);
    const noteSync = (state: SyncState | null, _prev?: SyncState | null, data?: ISyncStateData) => {
      // The SDK emits Prepared again after applying the first live response, before
      // waiting for crypto's onSyncCompleted. Catchup only signals connectivity.
      if (state === SyncState.Prepared && data) {
        markStartup?.(data.fromCache ? 'sync.prepared.cache' : 'sync.first_live');
      }
      const hasRooms = state !== null && hasCachedClientShell(mx);
      setSync((known) => noteSyncReport(known, state, hasRooms));
    };
    // Every request the server refuses after a logout reports it; the account is removed once.
    const leaveAfterServerLogout = () => {
      if (clientsLeavingAfterLogout.has(mx)) return;
      clientsLeavingAfterLogout.add(mx);
      // A failure that throws before its promise exists is shown the same way.
      Promise.resolve()
        .then(() => removeCurrentClientSessionAndReload(mx, latestSession.current))
        .catch((error: unknown) => setStartup({ status: 'error', mx, error }));
    };
    noteSync(mx.getSyncState());
    mx.on(ClientEvent.Sync, noteSync);
    mx.on(HttpApiEvent.SessionLoggedOut, leaveAfterServerLogout);
    return () => {
      mx.removeListener(ClientEvent.Sync, noteSync);
      mx.removeListener(HttpApiEvent.SessionLoggedOut, leaveAfterServerLogout);
    };
  }, [mx]);

  // The deep trace's memory samples count this client's rooms and events while it runs.
  useEffect(() => (mx ? registerMatrixMemoryGauges(mx) : undefined), [mx]);
  useEffect(() => (mx ? registerThreadSeedMemoryGauge(() => mx.getRooms()) : undefined), [mx]);

  useEffect(() => observeUserInteraction(), []);
  useEffect(
    () => (mx ? observeSecondThreadRoom(mx, store, userId) : undefined),
    [mx, store, userId]
  );

  useEffect(() => {
    if (!mx) return undefined;
    let abandoned = false;
    startClient(mx, isNavigationMotionActive, isInteractionActive).then(
      () => {
        if (abandoned) return;
        clientStartupMarks.get(mx)?.('sync.started');
        const hasRooms = hasCachedClientShell(mx);
        setSync((known) => noteStoreRestored(known, hasRooms));
        setStartup({ status: 'started', mx });
      },
      (error: unknown) => {
        if (!abandoned) setStartup({ status: 'error', mx, error });
      }
    );
    return () => {
      abandoned = true;
    };
  }, [mx]);

  const retry = useCallback(() => {
    autoRetriedHiddenFailureRef.current = false;
    setAttempt((count) => count + 1);
  }, []);

  if (!cancelling && startup.status === 'error') {
    if (startup.error instanceof MissingCryptoStoreError) {
      return <EncryptionKeysLost session={session} />;
    }
    return (
      <StartupFailure session={session} mx={startup.mx} error={startup.error} onRetry={retry} />
    );
  }

  const shellEngine = mx && engine?.mx === mx ? engine : undefined;
  const shellReady = sync.reported || (startup.status === 'started' && sync.restoredRooms);

  return (
    <QueryClientProvider client={queryClient}>
      <SpecVersions
        baseUrl={session.baseUrl}
        allowCachedContent={sync.restoredRooms}
        mx={mx}
        onCancellingChange={setCancelling}
      >
        {mx && shellEngine && shellReady ? (
          // The signed-in pages load as their own chunk (Router.tsx); the splash stays until then.
          <Suspense fallback={<StartupSplash session={session} mx={mx} />}>
            <AccountProviders mx={mx} engine={shellEngine} sync={sync}>
              {children}
            </AccountProviders>
          </Suspense>
        ) : (
          <StartupSplash session={session} mx={mx} />
        )}
      </SpecVersions>
    </QueryClientProvider>
  );
}

// The document owns the lock even when the signed-in tree temporarily unmounts.
let liveTab: ReturnType<typeof createLiveTab> | undefined;
const noSubscription = () => () => undefined;
const starting = () => 'starting' as const;

function PausedTab({ tab }: { tab: ReturnType<typeof createLiveTab> }) {
  const { t } = useTranslation();
  const status = tab.getSnapshot();
  return (
    <SplashScreen>
      <Box
        grow="Yes"
        direction="Column"
        alignItems="Center"
        justifyContent="Center"
        style={{ padding: config.space.S400 }}
      >
        <Dialog>
          <Box
            direction="Column"
            gap="300"
            style={{ padding: config.space.S400, maxWidth: toRem(440) }}
          >
            <Text as="h2" size="H4">
              {t('sharedUi.clientRoot.pausedTabTitle')}
            </Text>
            <Text role="status" size="T300">
              {status === 'busy'
                ? t('sharedUi.clientRoot.pausedTabBusy')
                : status === 'waiting'
                  ? t('sharedUi.clientRoot.pausedTabWaiting')
                  : t('sharedUi.clientRoot.pausedTab')}
            </Text>
            <KitButton
              size="lg"
              fullWidth
              tone="primary"
              onClick={() => tab.bid(status === 'busy')}
            >
              {status === 'busy'
                ? t('sharedUi.clientRoot.useHereAnyway')
                : t('sharedUi.clientRoot.useHere')}
            </KitButton>
          </Box>
        </Dialog>
      </Box>
    </SplashScreen>
  );
}

/**
 * The signed-in root: starts the active account's Matrix client and provides
 * it to the pages below, or sends a visitor without an account to login.
 */
export function ClientRoot({ children }: { children: ReactNode }) {
  const session = useActiveSession();
  const sessionId = session?.sessionId;
  const { hashRouter } = useClientConfig();
  const store = useStore();
  const [tab, setTab] = useState(liveTab);
  const status = useSyncExternalStore(
    tab?.subscribe ?? noSubscription,
    tab?.getSnapshot ?? starting
  );
  useEffect(() => {
    if (!sessionId) return;
    liveTab ??= createLiveTab(
      isBundledApp() ? undefined : globalThis.window?.navigator.locks,
      sessionId,
      (previous) => {
        const active = getActiveSession();
        if (active && active.sessionId !== previous) {
          const { redirectTo } = resolveRootRouteRedirect(window.location.href, active);
          window.history.replaceState(
            window.history.state,
            '',
            `${getOriginBaseUrl(hashRouter)}${redirectTo}`
          );
          leavePage(undefined, { tabHandoff: true });
          return false;
        }
        try {
          installIndexedDbLossRecovery();
        } catch {
          // The optional sentinel must not block startup.
        }
        return true;
      },
      () => getActiveSession()?.sessionId ?? sessionId
    );
    setTab(liveTab);
  }, [hashRouter, sessionId]);
  useEffect(() => {
    if (status !== 'live') return undefined;
    const warn = (event: BeforeUnloadEvent) => {
      if (isLeavingForTabHandoff()) return;
      if (
        !hasPendingUploadWork(store) &&
        ![...store.get(detachedDictationSendsAtom).values()].some((send) => send.warnBeforeUnload)
      )
        return;
      event.preventDefault();
      event.returnValue = true;
    };
    globalThis.addEventListener?.('beforeunload', warn);
    return () => globalThis.removeEventListener?.('beforeunload', warn);
  }, [status, store]);
  if (!session) return <Navigate to={getLoginPath()} replace />;
  if (!tab || status === 'starting') return <MindRoomSplashScreen />;
  if (status !== 'live') return <PausedTab tab={tab} />;
  return (
    <ClientSession key={session.sessionId} session={session}>
      {children}
    </ClientSession>
  );
}
