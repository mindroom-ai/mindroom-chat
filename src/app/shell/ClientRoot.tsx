import React, { ReactNode, Suspense, useCallback, useEffect, useRef, useState } from 'react';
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
import { reloadForNewVersion } from '../config/appUpdate';
import { useClientConfig } from '../config/useClientConfig';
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
import { closeClientAndWait, isClientDeactivated } from '../matrix/client/closeClient';
import { registerThreadSeedMemoryGauge } from '../event-store/cache/threadOpenSeedCache';
import { observeThreadLinks } from '../event-store/thread-links/threadLinkIndex';
import { observeNewForkLinks } from '../threads/links/observeNewForkLinks';
import { clearSecretStorageKeys } from '../matrix/client/secretStorageKeys';
import {
  cancelConnectingSession,
  initClient,
  logoutSessionWithoutStores,
} from '../account/lifecycle/initMatrix';
import { leavePage } from '../../boot/inviteFragment';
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
import { reloadWouldLoseWork } from './reloadWouldLoseWork';
import { ReloadWouldLoseWorkContext } from '../ui/PartUnavailable';
import type { TFunction } from 'i18next';
import { describeKnownError, isBuildFileLoadError } from '../lib/describeError';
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

type StartupError = {
  status: 'error';
  mx?: MatrixClient;
  error: unknown;
  reload?: 'page';
  keysLost?: boolean;
};

type StartupState = (
  { status: 'loading'; mx?: MatrixClient } | { status: 'started'; mx: MatrixClient } | StartupError
) & { cacheClearCommitted?: true };

// The SDK keeps one WASM instance per page, so only a reload brings a new one.
const isWasmTrap = (error: unknown): boolean =>
  typeof WebAssembly !== 'undefined' && error instanceof WebAssembly.RuntimeError;

const startupReload = (error: unknown, reload?: StartupError['reload']) =>
  reload ?? (isBuildFileLoadError(error) ? 'update' : isWasmTrap(error) ? 'page' : undefined);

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

type RecoveryAction =
  'reload' | 'logout' | 'remove-account' | 'clear-cache' | 'sign-in-again' | 'cancel-connection';

type DeferWhileRecovering = (resume: () => void) => boolean;

/**
 * The ways out of a start that hangs or fails: sign out (with a client), clear the cache, remove
 * the account, sign in again as a new device, or reload. One runs at a time, across startup
 * screens. A plain reload may return without leaving the page.
 */
function useRecoveryActions(
  session: StoredSession,
  mx: MatrixClient | undefined,
  takeClientForRecovery: (publishedOnly?: boolean) => MatrixClient | undefined,
  resumeStartup: (deferWhileRecovering: DeferWhileRecovering) => void,
  reportDeviceExitFailure: (error: unknown) => void,
  markCacheClearCommitted: (client: MatrixClient) => void
) {
  const { t } = useTranslation();
  const lockRef = useRef<{ running: boolean; deviceEnding?: true; resume?: () => void }>({
    running: false,
  });
  const [running, setRunning] = useState<RecoveryAction>();
  const startupAllowed = useCallback(() => !lockRef.current.deviceEnding, []);
  const beginDeviceExit = useCallback(() => {
    const lock = lockRef.current;
    if (lock.deviceEnding) return false;
    // The server may already have revoked this device when cleanup fails.
    lock.deviceEnding = true;
    lock.resume = undefined;
    return true;
  }, []);
  const deferWhileRecovering = useCallback<DeferWhileRecovering>((resume) => {
    const lock = lockRef.current;
    if (lock.deviceEnding) return true;
    if (!lock.running) return false;
    lock.resume = resume;
    return true;
  }, []);

  const run = (
    action: RecoveryAction,
    perform: (take: () => MatrixClient | undefined) => Promise<void>
  ) => {
    const lock = lockRef.current;
    if (lock.running) return;
    const endsDevice =
      action === 'logout' || action === 'cancel-connection' || action === 'sign-in-again';
    if (endsDevice) beginDeviceExit();
    lock.running = true;
    setRunning(action);
    const release = () => {
      // Rollback can become ready during another action, even one that refuses before take.
      const resume = lock.resume;
      lock.resume = undefined;
      lock.running = false;
      setRunning(undefined);
      if (!lock.deviceEnding) resume?.();
    };
    let accepted = false;
    const take = () => {
      accepted = true;
      return takeClientForRecovery();
    };
    void perform(take).then(action === 'reload' ? release : undefined, (error: unknown) => {
      if (endsDevice) reportDeviceExitFailure(error);
      release();
      if (accepted && !lock.deviceEnding) resumeStartup(deferWhileRecovering);
    });
  };

  const clearing = running === 'clear-cache';
  return {
    busy: running !== undefined,
    startupAllowed,
    beginDeviceExit,
    deferWhileRecovering,
    clearing,
    cancelling: running === 'cancel-connection',
    signingInAgain: running === 'sign-in-again',
    clearCacheLabel: clearing
      ? t('sharedUi.clientRoot.clearing')
      : t('sharedUi.clientRoot.clearCacheAndReload'),
    reload: (newVersion: boolean) =>
      run('reload', async () => {
        if (newVersion) await reloadForNewVersion();
        else leavePage();
      }),
    logout:
      mx &&
      (() => {
        if (takeClientForRecovery(true) === mx) run('logout', () => logoutClient(mx));
      }),
    clearCache: () =>
      run('clear-cache', (take) => clearAllCacheAndReload(take, markCacheClearCommitted)),
    removeAccount: () => run('remove-account', (take) => removeSessionAndReload(session, take())),
    cancelConnection: (loginHref: string) =>
      run('cancel-connection', (take) => cancelConnectingSession(session, loginHref, take())),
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

type RecoveryProps = { recovery: ReturnType<typeof useRecoveryActions> };

function StartupRecoveryMenu({ recovery }: RecoveryProps) {
  const { t } = useTranslation();
  const [menuAnchor, setMenuAnchor] = useState<RectCords>();

  const hideMenu = () => setMenuAnchor(undefined);
  const { busy } = recovery;
  const anchor = busy ? undefined : menuAnchor;
  const select = (action: () => void) => () => {
    hideMenu();
    action();
  };

  const recoveryItems = (
    <Menu>
      <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
        {recovery.logout && (
          <MenuItem size="300" radii="300" onClick={select(recovery.logout)}>
            <Text size="T300">{t('sharedUi.clientRoot.logout')}</Text>
          </MenuItem>
        )}
        <MenuItem size="300" radii="300" onClick={select(recovery.clearCache)}>
          <Text size="T300">{recovery.clearCacheLabel}</Text>
        </MenuItem>
        <MenuItem
          size="300"
          radii="300"
          variant="Critical"
          onClick={select(recovery.removeAccount)}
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
      <PopOut anchor={anchor} align="End" position="Bottom" offset={4} content={recoveryMenu}>
        <IconButton
          aria-label={t('sharedUi.clientRoot.startupRecoveryOptions')}
          aria-haspopup="menu"
          aria-expanded={anchor !== undefined}
          disabled={busy}
          variant="Secondary"
          fill="None"
          size="300"
          radii="300"
          onClick={(event: React.MouseEvent<HTMLButtonElement>) => {
            if (!busy) setMenuAnchor(event.currentTarget.getBoundingClientRect());
          }}
        >
          <Icon src={Icons.VerticalDots} size="200" />
        </IconButton>
      </PopOut>
    </Box>
  );
}

/** The particle splash while the client opens its stores and starts syncing. */
function StartupSplash({ recovery }: RecoveryProps) {
  const loadingMessages = useClientConfig().splash?.loadingMessages;
  return (
    <MindRoomSplashScreen
      loadingMessages={loadingMessages}
      message={
        recovery.clearing ? <span role="status">{recovery.clearCacheLabel}</span> : undefined
      }
    >
      <StartupRecoveryMenu recovery={recovery} />
    </MindRoomSplashScreen>
  );
}

type StartupFailureProps = RecoveryProps & {
  session: StoredSession;
  failure: StartupError;
  onRetry: () => void;
};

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
function EncryptionKeysLost({
  session,
  recovery,
  failure,
}: RecoveryProps & { session: StoredSession; failure?: StartupError }) {
  const { t } = useTranslation();
  const { hashRouter } = useClientConfig();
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
              {failure && <ErrorDetail error={failure.error} />}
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
            {failure && (
              <KitButton size="lg" fullWidth disabled={busy} onClick={() => recovery.reload(false)}>
                <Text as="span" size="B400">
                  {t('sharedUi.partUnavailable.reload')}
                </Text>
              </KitButton>
            )}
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
function StartupFailure({ session, recovery, failure, onRetry }: StartupFailureProps) {
  const { t } = useTranslation();
  const { busy } = recovery;
  const { error } = failure;
  const { reason, showDetail } = startupFailureReason(t, error);
  // A browser can remember a failed dynamic import for the lifetime of this page.
  const reload = startupReload(error, failure.reload);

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
            <KitButton
              size="lg"
              fullWidth
              tone="primary"
              disabled={busy}
              onClick={reload ? () => recovery.reload(reload === 'update') : onRetry}
            >
              <Text as="span" size="B400">
                {reload ? t('sharedUi.partUnavailable.reload') : t('sharedUi.clientRoot.retry')}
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

type Opening = {
  client?: MatrixClient;
  published?: boolean;
  revoked?: boolean;
  settled?: Promise<StartupError | undefined>;
};

// A replacement must not open the same stores while a revoked opening or an outgoing live
// client is still using them. Other accounts may start immediately.
const closingSessions = new Map<string, Promise<unknown>>();

const retireOpening = (sessionId: string, { client, published, settled }: Opening) => {
  const work = !client
    ? settled
    : published
      ? flushMindroomBeforeRevoke(client).finally(() => closeClientAndWait(client))
      : closeClientAndWait(client);
  if (!work) return;
  const closing = work.finally(() => {
    if (closingSessions.get(sessionId) === closing) closingSessions.delete(sessionId);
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
  const latestSession = useRef(session);
  const [attempt, setAttempt] = useState(0);
  const autoRetriedHiddenFailureRef = useRef(false);
  const opening = useRef<Opening>(undefined);
  const [startup, setStartup] = useState<StartupState>({ status: 'loading' });
  const [engine, setEngine] = useState<SyncEngine>();
  const [sync, setSync] = useState<SyncProgress>(NO_SYNC_YET);
  const [queryClient] = useState(() => new QueryClient());
  const getPrefetchConfig = useLivePrefetchConfig();
  const subscribePrefetchConfig = usePrefetchConfigSubscription();
  const { mx } = startup;

  useEffect(() => {
    latestSession.current = session;
  }, [session]);

  const takeClientForRecovery = (publishedOnly = false) => {
    const current = opening.current;
    if (!current || current.revoked) return undefined;
    if (current.published) return current.client;
    if (publishedOnly) return undefined;
    current.revoked = true;
    setStartup({ status: 'loading' });
    // Recovery can proceed now; only a replacement waits for this attempt to close.
    retireOpening(session.sessionId, current);
    return undefined;
  };
  const resumeStartup = (deferWhileRecovering: DeferWhileRecovering) => {
    const current = opening.current;
    if (!current || (startup.status === 'error' && startupReload(startup.error, startup.reload)))
      return;
    if (!current.revoked && !(current.client && isClientDeactivated(current.client))) return;
    const resume = (failure?: StartupError) => {
      if (opening.current !== current) return;
      const apply = () => {
        if (opening.current !== current) return;
        if (current.revoked || !failure) opening.current = undefined;
        if (failure) {
          setStartup(failure);
        } else {
          if (!current.revoked) retireOpening(session.sessionId, current);
          setAttempt((count) => count + 1);
        }
      };
      if (!deferWhileRecovering(apply)) apply();
    };
    void current.settled?.then(resume, () => resume());
  };
  const reportDeviceExitFailure = useCallback((error: unknown) => {
    setStartup((known) => {
      if (known.status === 'error' && known.reload) return known;
      return {
        status: 'error',
        mx: known.mx,
        error,
        reload: 'page',
        keysLost: known.status === 'error' && known.error instanceof MissingCryptoStoreError,
      };
    });
  }, []);
  const keysLost =
    startup.status === 'error' &&
    (startup.keysLost || startup.error instanceof MissingCryptoStoreError);
  const recovery = useRecoveryActions(
    session,
    keysLost ? undefined : mx,
    takeClientForRecovery,
    resumeStartup,
    reportDeviceExitFailure,
    (client) =>
      setStartup((known) => (known.mx === client ? { ...known, cacheClearCommitted: true } : known))
  );
  const { deferWhileRecovering, beginDeviceExit, startupAllowed } = recovery;

  // Account teardown: keys unlocked for this account and its cached queries go with it. What its
  // pages kept in the app-wide store goes when they unmount (`ClientBindAtoms`, `accountState.ts`).
  useEffect(
    () => () => {
      if (opening.current?.revoked) opening.current = undefined;
      clearSecretStorageKeys();
      queryClient.clear();
    },
    [queryClient]
  );

  // Opening the stores; a retry opens a fresh client with the latest credentials.
  useEffect(() => {
    if (opening.current?.revoked || !startupAllowed()) return undefined;
    const current: Opening = {};
    opening.current = current;
    const isCurrent = () => opening.current === current && !current.revoked;
    const canOpen = () => isCurrent() && startupAllowed();
    const page = typeof document === 'undefined' ? undefined : document;
    let hiddenDuringAttempt = page?.visibilityState === 'hidden';
    const noteVisibility = () => {
      if (page?.visibilityState === 'hidden') hiddenDuringAttempt = true;
    };
    const retryWhenVisible = () => {
      if (page?.visibilityState !== 'visible') return;
      page.removeEventListener('visibilitychange', retryWhenVisible);
      if (canOpen()) setAttempt((count) => count + 1);
    };
    page?.addEventListener('visibilitychange', noteVisibility);
    setStartup({ status: 'loading' });
    setSync(NO_SYNC_YET);
    const markStartup = claimClientStartup(canOpen);
    const closing = closingSessions.get(session.sessionId);
    const open = () => {
      // A later action can acquire the lock before React runs a scheduled replacement.
      const deferred = deferWhileRecovering(() => {
        if (canOpen()) setAttempt((count) => count + 1);
      });
      return deferred ? Promise.resolve(undefined) : initClient(latestSession.current, markStartup);
    };
    const pending = closing ? closing.then(() => (canOpen() ? open() : undefined)) : open();
    current.settled = pending.then(
      (client) => {
        page?.removeEventListener('visibilitychange', noteVisibility);
        if (!client) return undefined;
        if (!canOpen()) return closeClientAndWait(client).then(() => undefined);
        current.client = client;
        if (markStartup) clientStartupMarks.set(client, markStartup);
        setStartup({ status: 'loading', mx: client });
        return undefined;
      },
      (error: unknown): StartupError | undefined => {
        page?.removeEventListener('visibilitychange', noteVisibility);
        if (!canOpen()) {
          return current.revoked && startupReload(error) ? { status: 'error', error } : undefined;
        }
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
          opening.current = undefined;
          setStartup({ status: 'error', error });
        }
        return undefined;
      }
    );
    return () => {
      page?.removeEventListener('visibilitychange', noteVisibility);
      page?.removeEventListener('visibilitychange', retryWhenVisible);
      if (!isCurrent()) return;
      opening.current = undefined;
      retireOpening(session.sessionId, current);
    };
  }, [session.sessionId, attempt, deferWhileRecovering, startupAllowed]);

  // The effects below are declared in the order they must subscribe: the engine
  // first, then the startup listeners, and only then the sync loop starts.
  useEffect(() => {
    const current = opening.current;
    if (!mx || current?.client !== mx || isClientDeactivated(mx)) return undefined;
    current.published = true;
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
    if (!mx || isClientDeactivated(mx)) return undefined;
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
      if (opening.current?.client !== mx || !beginDeviceExit()) return;
      // A failure that throws before its promise exists is shown the same way.
      Promise.resolve()
        .then(() => removeCurrentClientSessionAndReload(mx, latestSession.current))
        .catch(reportDeviceExitFailure);
    };
    noteSync(mx.getSyncState());
    mx.on(ClientEvent.Sync, noteSync);
    mx.on(HttpApiEvent.SessionLoggedOut, leaveAfterServerLogout);
    return () => {
      mx.removeListener(ClientEvent.Sync, noteSync);
      mx.removeListener(HttpApiEvent.SessionLoggedOut, leaveAfterServerLogout);
    };
  }, [mx, beginDeviceExit, reportDeviceExitFailure]);

  // The deep trace's memory samples count this client's rooms and events while it runs.
  useEffect(
    () => (mx && !isClientDeactivated(mx) ? registerMatrixMemoryGauges(mx) : undefined),
    [mx]
  );
  useEffect(
    () =>
      mx && !isClientDeactivated(mx)
        ? registerThreadSeedMemoryGauge(() => mx.getRooms())
        : undefined,
    [mx]
  );

  useEffect(() => observeUserInteraction(), []);

  useEffect(() => {
    const current = opening.current;
    if (!mx || current?.client !== mx || !startupAllowed() || isClientDeactivated(mx))
      return undefined;
    let abandoned = false;
    const canPublish = () => !abandoned && startupAllowed() && !isClientDeactivated(mx);
    // Deactivation suppresses stale UI, not the reload-only outcome needed by rollback.
    current.settled = startClient(mx, isNavigationMotionActive, isInteractionActive).then(
      () => {
        if (!canPublish()) return undefined;
        clientStartupMarks.get(mx)?.('sync.started');
        const hasRooms = hasCachedClientShell(mx);
        setSync((known) => noteStoreRestored(known, hasRooms));
        setStartup({ status: 'started', mx });
        return undefined;
      },
      (error: unknown): StartupError | undefined => {
        if (abandoned) return undefined;
        const failure: StartupError = { status: 'error', mx, error };
        if (canPublish()) setStartup(failure);
        return startupReload(error) ? failure : undefined;
      }
    );
    return () => {
      abandoned = true;
    };
  }, [mx, startupAllowed]);

  const retry = useCallback(() => {
    autoRetriedHiddenFailureRef.current = false;
    setAttempt((count) => count + 1);
  }, []);

  // Startup Clear owns this splash; direct logout still owns its signed-in error dialog.
  const shellClient = startup.cacheClearCommitted ? undefined : mx;

  if (!recovery.cancelling && startup.status === 'error') {
    if (keysLost) {
      return (
        <EncryptionKeysLost
          session={session}
          recovery={recovery}
          failure={startup.reload ? startup : undefined}
        />
      );
    }
    return (
      <StartupFailure session={session} recovery={recovery} failure={startup} onRetry={retry} />
    );
  }

  const shellEngine = shellClient && engine?.mx === shellClient ? engine : undefined;
  const shellReady = sync.reported || (startup.status === 'started' && sync.restoredRooms);

  return (
    <QueryClientProvider client={queryClient}>
      <SpecVersions
        baseUrl={session.baseUrl}
        allowCachedContent={sync.restoredRooms}
        cancelling={recovery.cancelling}
        onCancel={recovery.cancelConnection}
        cacheRecovery={{
          busy: recovery.busy,
          clearing: recovery.clearing,
          clearCache: recovery.clearCache,
        }}
      >
        {shellClient && shellEngine && shellReady ? (
          // The signed-in pages load as their own chunk (Router.tsx); the splash stays until then.
          <Suspense fallback={<StartupSplash recovery={recovery} />}>
            <AccountProviders mx={shellClient} engine={shellEngine} sync={sync}>
              {children}
            </AccountProviders>
          </Suspense>
        ) : (
          <StartupSplash recovery={recovery} />
        )}
      </SpecVersions>
    </QueryClientProvider>
  );
}

/**
 * The signed-in root: starts the active account's Matrix client and provides
 * it to the pages below, or sends a visitor without an account to login.
 */
export function ClientRoot({ children }: { children: ReactNode }) {
  const session = useActiveSession();
  const store = useStore();
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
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
  }, [store]);
  if (!session) return <Navigate to={getLoginPath()} replace />;
  return (
    <ClientSession key={session.sessionId} session={session}>
      {children}
    </ClientSession>
  );
}
