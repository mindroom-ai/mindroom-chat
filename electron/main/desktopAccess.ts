import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, dialog, shell } from 'electron';
import { tryDesktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import {
  needsDesktopAccessRevoke,
  selectPendingShellApproval,
} from '../../src/app/lib/desktopAccessStatus';
import type {
  DesktopAccessAccountSnapshot,
  DesktopAccessBrowserExtensionInstall,
  DesktopAccessControllerConfig,
  DesktopAccessDeviceStatus,
  DesktopAccessFinishSetupRequest,
  DesktopAccessHelperStatus,
  DesktopAccessLoginRequest,
  DesktopAccessOpenExtensionDirResult,
  DesktopAccessPairRequest,
  DesktopAccessPairResult,
  DesktopAccessSetBrowserConfigRequest,
  DesktopAccessSnapshot,
  DesktopAccessUpdateLimitsRequest,
  DesktopResult,
  DesktopShellDecisionRequest,
  InstalledMacApp,
} from '../../src/app/lib/desktopBridge';
import { errorMessage } from '../../src/app/lib/errorMessage';
import {
  ensureBrowserExtensionInstalled,
  inspectBrowserExtensionAvailability,
  resolveExtensionInstallDir,
  type BrowserExtensionInstallStatus,
} from './browserExtensionInstall';
import {
  MINDROOM_APP_IDS,
  normalizeInstalledApps,
  scanInstalledMacApps,
} from './desktopAccessApps';
import {
  createDesktopAccessCleanup,
  drainSetupStart,
  incompleteRevoke,
} from './desktopAccessCleanup';
import {
  clearAccountConsent,
  clearAllConsent,
  clearControllerConsent,
  hasAnyConsent,
  isControllerFullAccessForStatus,
  loadConsent,
  pruneStaleConsent,
  setControllerFullAccess,
  setManagedLoginItem,
  toPublicConsentMap,
} from './desktopAccessConsent';
import { registerDesktopAccessHandlers, type DesktopAccessOperations } from './desktopAccessIpc';
import { createDesktopPermissions } from './desktopAccessPermissions';
import {
  applyFinishSetup,
  applySetBrowserConfig,
  applyUpdateLimits,
  assertConsentBindingUnchanged,
  hasLocalCapability,
  isBridgeRunning,
  reapplyConsentedGrants,
  requireConsentBinding,
  type DesktopAccountClient,
  type DesktopBridgeClient,
  type DesktopGrantClient,
  type PolicyContext,
} from './desktopAccessPolicy';
import { createDesktopAccessTray } from './desktopAccessTray';
import { createDesktopControlHud, type DesktopControlHudHandle } from './desktopControlHud';
import {
  DesktopBridgeProcess,
  DesktopHelperError,
  type DesktopBridgeExit,
  type DesktopHelperResolution,
} from './desktopBridgeProcess';
import { createShellApprovalWindow } from './shellApprovalWindow';

export { MINDROOM_APP_IDS, registerDesktopAccessHandlers };
export type { DesktopBridgeClient };

const GESTURE_WINDOW_MS = 10_000;
const SETUP_AUTH_TTL_MS = 180_000;
const LOGIN_TIMEOUT_MS = 120_000;
type ControllerIdentity = Pick<DesktopAccessControllerConfig, 'user_id' | 'device_id' | 'ed25519'>;

const matchesController = (entry: ControllerIdentity, controller: ControllerIdentity): boolean =>
  entry.user_id === controller.user_id &&
  entry.device_id === controller.device_id &&
  entry.ed25519 === controller.ed25519;

// These failures do not prove a config write was rejected by the helper.
const unconfirmedUpsertCodes = new Set([
  'timeout',
  'helper_exited',
  'helper_stopped',
  'write_failed',
  'internal_error',
  'INCOMPATIBLE_HELPER',
  'ACCOUNT_NOT_FOUND',
  'controller_missing',
]);

/**
 * What one consent click still authorizes, in the order a setup runs. It only moves forward:
 * a sign-in or a pairing, then a pairing, then finishing the setup of the controller that paired.
 * A failed finish leaves only authorization to roll back that controller.
 */
type SetupAuth = { expiresAt: number; accountKey: string } & (
  | { stage: 'login_or_pair' | 'pair_only' }
  | { stage: 'upsert'; controller: ControllerIdentity; wasRunning: boolean }
  | {
      stage: 'finish' | 'abort';
      controllerKey: string;
      newlyAdded: boolean;
      startUnconfirmed?: true;
    }
);

type SetupRollbackAuth = Exclude<SetupAuth, { stage: 'login_or_pair' | 'pair_only' }>;

export type DesktopAccessOptions = {
  platform?: NodeJS.Platform;
  arch?: string;
  userDataDir: string;
  configPath?: string;
  storagePath?: string;
  preload: string;
  nativeBinaryPath?: string;
  nativeIconPath?: string;
  isQuitting: () => boolean;
  onBeforeRelaunch?: () => void;
  getMainWindow?: () => Electron.BrowserWindow | undefined;
  resolution: DesktopHelperResolution;
  isTestHelper?: boolean;
  enableLoginItem?: boolean;
  now?: () => number;
  isTrustedAccessibilityClient?: () => boolean;
  getScreenMediaAccessStatus?: () => string;
  homeDir?: string;
  applicationsDir?: string;
  openExternal?: (url: string) => Promise<void>;
  openPath?: (targetPath: string) => Promise<string>;
  inspectBrowserExtension?: (helperPath: string | null) => BrowserExtensionInstallStatus;
  ensureBrowserExtension?: (helperPath: string | null) => BrowserExtensionInstallStatus;
  readInstalledApps?: () => Promise<InstalledMacApp[]>;
  createBridgeProcess?: (callbacks: {
    onStatus: (status: DesktopAccessDeviceStatus) => void;
    onExit: (info: DesktopBridgeExit) => void;
  }) => DesktopBridgeClient;
  createControlHud?: (options: {
    onStop: () => void;
    platform: NodeJS.Platform;
    appNamesById: Readonly<Record<string, string>>;
    nativeBinaryPath?: string;
    nativeIconPath?: string;
  }) => DesktopControlHudHandle;
  enableControlHud?: boolean;
  onStatusChange: (snapshot: DesktopAccessSnapshot) => void;
  onOpenMainWindow: () => void;
  onOpenSettings: () => void;
};

export type DesktopAccessHandle = DesktopAccessOperations & {
  isAvailable(): boolean;
  noteGesture(): void;
  noteShellApprovalGesture(): void;
  start(): Promise<void>;
  stop(): Promise<void>;
  stopActiveControl(): Promise<DesktopAccessSnapshot>;
  shellApprovalContents(): Electron.WebContents | undefined;
  controlHudPid(): number | undefined;
};

const toError = <T>(error: unknown): DesktopResult<T> =>
  error instanceof DesktopHelperError
    ? { ok: false, code: error.code, message: error.message }
    : {
        ok: false,
        code: 'INTERNAL_ERROR',
        message: error instanceof Error ? error.message : String(error),
      };

export const createDesktopAccess = (options: DesktopAccessOptions): DesktopAccessHandle => {
  const platform = options.platform ?? process.platform;
  const isTestHelper = Boolean(options.isTestHelper);
  const testBridgeDir = path.join(options.userDataDir, 'desktop-bridge-test');
  const storagePath =
    options.storagePath ??
    (isTestHelper
      ? path.join(testBridgeDir, 'mindroom_data')
      : path.join(os.homedir(), '.mindroom', 'mindroom_data'));
  const configPath =
    options.configPath ??
    (isTestHelper
      ? path.join(testBridgeDir, 'config.yaml')
      : path.join(os.homedir(), '.mindroom', 'config.yaml'));
  const enableLoginItem = options.enableLoginItem ?? false;
  const now = options.now ?? Date.now;
  const extensionHomeDir = options.homeDir ?? (isTestHelper ? testBridgeDir : os.homedir());
  const extensionAppsDir =
    options.applicationsDir ??
    (isTestHelper ? path.join(testBridgeDir, 'Applications') : undefined);
  const openExternal = options.openExternal ?? ((url) => shell.openExternal(url));
  const openPath = options.openPath ?? ((targetPath) => shell.openPath(targetPath));
  const extensionInstallOpts = {
    platform,
    homeDir: extensionHomeDir,
    applicationsDir: extensionAppsDir,
  };
  const inspectExtension =
    options.inspectBrowserExtension ??
    ((helperPath) => inspectBrowserExtensionAvailability(helperPath, extensionInstallOpts));
  const ensureExtension =
    options.ensureBrowserExtension ??
    ((helperPath) => ensureBrowserExtensionInstalled(helperPath, extensionInstallOpts));
  const resolvedHelperPath =
    options.resolution.availability === 'available' ? options.resolution.binaryPath : null;
  const readApps =
    options.readInstalledApps ??
    (() => (platform === 'darwin' ? scanInstalledMacApps() : Promise.resolve([])));

  let gestureAt = -Infinity;
  let shellGestureAt = -Infinity;
  let setupAuth: SetupAuth | undefined;
  let setupGeneration = 0;
  let setupWork: Promise<DesktopResult<unknown>> | undefined;
  let helperError: string | null = null;
  let latestStatus: DesktopAccessDeviceStatus | null = null;
  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  let browserExtensionSynced = false;
  let browserExtensionStatus: DesktopAccessBrowserExtensionInstall | null = null;
  let revocationEpoch = 0;
  let stopControlEpoch = 0;
  let stopsInProgress = 0;
  const captureStopEpoch = () => (stopsInProgress === 0 ? stopControlEpoch : undefined);
  const startupGrantFences = new Set<() => Promise<void>>();
  // An undefined key fences the entire device; retain completed epochs for in-flight requests.
  const revocations = new Map<string | undefined, { epoch: number; active: boolean }>();
  const accountStorage = path.join(storagePath, 'accounts');
  const getHelperSlots = () => Object.entries(latestStatus?.accounts ?? {});
  const latestSlot = (key: string): DesktopAccessHelperStatus | null =>
    latestStatus?.accounts[key] ?? null;

  const isExtensionModeEnabled = (): boolean =>
    getHelperSlots().some(
      ([, status]) => status.browser?.configured && status.browser.mode === 'extension'
    );

  const syncBrowserExtension = (force = false): DesktopAccessBrowserExtensionInstall | null => {
    if (resolvedHelperPath === null) return null;
    const optedIn = force || isExtensionModeEnabled();
    if (force || (optedIn && !browserExtensionSynced)) {
      const status = ensureExtension(resolvedHelperPath);
      browserExtensionStatus = status;
      browserExtensionSynced = status.installed && !status.syncError;
      return status;
    }
    browserExtensionStatus ??= inspectExtension(resolvedHelperPath);
    return browserExtensionStatus;
  };

  const hasGuiControllers = (): boolean =>
    getHelperSlots().some(
      ([, slot]) => slot.config.controllers.length > 0 && slot.config.allowed_app_ids.length > 0
    );
  const devicePermissions = createDesktopPermissions({
    platform,
    isTestHelper,
    now,
    openExternal,
    isTrustedAccessibilityClient: options.isTrustedAccessibilityClient,
    getScreenMediaAccessStatus: options.getScreenMediaAccessStatus,
    getDevice: () => latestStatus?.device ?? null,
    hasGuiControllers,
  });

  const noteShellApprovalGesture = (): void => {
    shellGestureAt = now();
  };

  const shellWindow = createShellApprovalWindow({
    preload: options.preload,
    isQuitting: options.isQuitting,
    onGesture: noteShellApprovalGesture,
  });
  const appNamesById: Record<string, string> = {};
  const tray = createDesktopAccessTray(
    {
      onRevokeAll: () => {
        const showError = (message?: string) =>
          dialog.showErrorBox(
            'Could not revoke all computer access',
            message ||
              'Some access may still be enabled. Open Computer Access Settings and try again.'
          );
        void revokeAccess().then(
          (result) => {
            if (!result.ok) showError(result.message);
          },
          (error: unknown) => showError(error instanceof Error ? error.message : undefined)
        );
      },
      onOpenMainWindow: options.onOpenMainWindow,
      onOpenSettings: options.onOpenSettings,
    },
    { enabled: platform === 'darwin' }
  );
  const onStopActiveControl = (): void => {
    void stopActiveControl().catch((error: unknown) => {
      console.warn('[desktop control HUD] Could not stop control:', error);
    });
  };
  const hudOptions = {
    onStop: onStopActiveControl,
    platform,
    appNamesById,
    nativeBinaryPath: options.nativeBinaryPath,
    nativeIconPath: options.nativeIconPath,
  };
  const controlHud =
    platform === 'darwin' && (options.enableControlHud ?? Boolean(process.versions.electron))
      ? (options.createControlHud ?? createDesktopControlHud)(hudOptions)
      : undefined;
  const syncControlHud = (snapshot: DesktopAccessSnapshot): void => {
    try {
      controlHud?.update(snapshot);
    } catch (error) {
      console.warn('[desktop control HUD] Could not update:', error);
    }
  };

  const buildSnapshot = (forceExtensionSync = false): DesktopAccessSnapshot => {
    const consent = loadConsent(options.userDataDir);
    const { permissions, relaunchRequired } = devicePermissions.read();
    const accounts: Record<string, DesktopAccessAccountSnapshot> = {};
    for (const [accountKey, status] of getHelperSlots()) {
      const { homeserver, user_id: userId } = status.pairing;
      accounts[accountKey] = {
        accountKey,
        homeserver,
        userId,
        status,
        consent: toPublicConsentMap(consent, accountKey, status),
      };
    }
    return {
      availability: options.resolution.availability,
      helperRunning: !stopped && Boolean(bridge?.isRunning()),
      helperError: cleanup.pendingWarning() ?? helperError,
      helperVersion: latestStatus?.device.helper.version ?? null,
      accounts,
      permissions,
      relaunchRequired,
      browserExtension: syncBrowserExtension(forceExtensionSync),
      browserExtensionPeer: latestStatus?.device.extensionPeer ?? null,
    };
  };

  const syncUi = (forceExtensionSync = false): DesktopAccessSnapshot => {
    const snapshot = buildSnapshot(forceExtensionSync);
    if (stopped || stopPromise) return snapshot;
    tray.sync(snapshot);
    syncControlHud(snapshot);
    shellWindow.syncPending(selectPendingShellApproval(snapshot));
    options.onStatusChange(snapshot);
    return snapshot;
  };

  const acceptStatus = (next: DesktopAccessDeviceStatus, prune = true): void => {
    if (stopped || latestStatus === next) return;
    latestStatus = next;
    helperError = null;
    if (!prune) return;
    try {
      pruneConsentForStatus(next);
    } catch (error) {
      // A disk write failure must not interrupt delivery of the helper's status or RPC response.
      helperError = error instanceof Error ? error.message : String(error);
    }
  };

  const bridgeCallbacks = {
    onStatus: (next: DesktopAccessDeviceStatus) => {
      if (stopped) return;
      acceptStatus(next);
      syncUi();
      devicePermissions.maybeAdvance(bridge, syncUi);
    },
    onExit: ({ unexpected, wasReady }: DesktopBridgeExit) => {
      // Live grants belong to the exited helper; recovery only reconnects the transport.
      cleanup.reset();
      latestStatus = null;
      devicePermissions.cancelAutoAdvance();
      if (unexpected) helperError = 'MindRoom Desktop Helper exited unexpectedly.';
      if (stopped) return;
      syncUi();
      if (unexpected && wasReady) void recoverHelperAfterExit().catch(() => undefined);
    },
  };

  const bridge: DesktopBridgeClient | undefined =
    options.resolution.availability === 'available'
      ? (options.createBridgeProcess?.(bridgeCallbacks) ??
        new DesktopBridgeProcess({
          binaryPath: options.resolution.binaryPath,
          configPath,
          storagePath,
          ...bridgeCallbacks,
        }))
      : undefined;

  const consumeGesture = (): boolean => {
    if (now() - gestureAt > GESTURE_WINDOW_MS) return false;
    gestureAt = -Infinity;
    return true;
  };

  const consumeDecisionGesture = (): boolean => {
    if (now() - shellGestureAt > GESTURE_WINDOW_MS) return false;
    shellGestureAt = -Infinity;
    return true;
  };

  const activeSetupAuth = (): SetupAuth | undefined => {
    if (setupAuth && now() > setupAuth.expiresAt) setupAuth = undefined;
    return setupAuth;
  };

  const matchesSetupAccount = (accountKey: string): boolean => {
    const expected = activeSetupAuth()?.accountKey;
    return expected === undefined || accountKey === expected;
  };

  /** Spend the staged authorization before awaiting sign-in, including on failure. */
  const authorizeLogin = (accountKey: string): boolean => {
    if (!matchesSetupAccount(accountKey)) {
      consumeGesture();
      return false;
    }
    const staged = activeSetupAuth()?.stage === 'login_or_pair';
    if (!consumeGesture() && !staged) return false;
    setupAuth = undefined;
    return true;
  };

  const authorizePair = (accountKey: string): boolean => {
    const clicked = consumeGesture();
    if (!matchesSetupAccount(accountKey)) return false;
    const stage = activeSetupAuth()?.stage;
    return clicked || stage === 'login_or_pair' || stage === 'pair_only';
  };

  const authorizeFinishSetup = (controllerKey: string, accountKey: string): boolean => {
    const clicked = consumeGesture();
    if (!matchesSetupAccount(accountKey)) return false;
    const auth = activeSetupAuth();
    if (auth?.stage === 'abort' || auth?.stage === 'upsert') return false;
    return clicked || (auth?.stage === 'finish' && auth.controllerKey === controllerKey);
  };

  const hasSavedState = (consent = loadConsent(options.userDataDir)): boolean =>
    hasAnyConsent(consent) || fs.existsSync(accountStorage);

  let automaticRecoveryBlocked = false;
  let helperConnection: Promise<DesktopBridgeClient> | undefined;
  const connectHelper = (
    mode: 'automatic' | 'reconnect' | 'explicit' | 'startup'
  ): Promise<DesktopBridgeClient> | undefined => {
    if (!bridge || stopped) return undefined;
    const automatic = mode === 'automatic';
    if (!helperConnection) {
      const launch = !bridge.isRunning();
      if (!launch && latestStatus && mode !== 'startup') return Promise.resolve(bridge);
      if (automatic && automaticRecoveryBlocked) return undefined;
      if (launch && (automatic || mode === 'reconnect') && !hasSavedState()) return undefined;

      // A crash-triggered launch and a passive status read share one recovery attempt.
      if (launch && automatic) automaticRecoveryBlocked = true;
      helperConnection = (async () => {
        if (launch) await bridge.start();
        if (mode === 'startup' || !latestStatus) await fetchStatus(bridge);
        if (automatic) syncUi();
        return bridge;
      })()
        .catch((error: unknown) => {
          if (
            error instanceof DesktopHelperError &&
            error.code === 'unsupported_protocol_version'
          ) {
            automaticRecoveryBlocked = true;
          }
          helperError = error instanceof Error ? error.message : String(error);
          syncUi();
          throw error;
        })
        .finally(() => {
          helperConnection = undefined;
        });
    }

    // Only establishing a connection explicitly can re-arm automatic recovery.
    if (automatic) return helperConnection;
    return helperConnection.then((client) => {
      automaticRecoveryBlocked = false;
      return client;
    });
  };

  const recoverHelperAfterExit = async (): Promise<void> => {
    // The dead helper may still have a status request unwinding in connectHelper.
    if (helperConnection) await helperConnection.catch(() => undefined);
    if (stopped || bridge?.isRunning()) return;
    // Restore only the transport, not the account runtimes or their grants.
    await connectHelper('automatic');
  };

  const requireBridge = async (
    mode: 'explicit' | 'startup' = 'explicit'
  ): Promise<DesktopBridgeClient> => {
    const connection = connectHelper(mode);
    if (!connection) {
      throw new DesktopHelperError('UNAVAILABLE', 'Desktop helper is not available.');
    }
    return connection;
  };

  const runBridge = async <T>(
    authorize: () => boolean,
    fn: (client: DesktopBridgeClient) => Promise<T>,
    duringShutdown = false
  ): Promise<DesktopResult<T>> => {
    if (stopPromise && !duringShutdown) return { ok: false, code: 'APP_STOPPING' };
    if (!authorize()) return { ok: false, code: 'NO_USER_GESTURE' };
    try {
      const client = duringShutdown && bridge?.isRunning() ? bridge : await requireBridge();
      return { ok: true, value: await fn(client) };
    } catch (error) {
      if (
        !stopped &&
        error instanceof DesktopHelperError &&
        (error.code === 'INCOMPATIBLE_HELPER' || error.code === 'REVOKE_INCOMPLETE')
      ) {
        helperError = error.message;
        syncUi();
      }
      return toError(error);
    }
  };

  const fetchStatus = async (client: DesktopBridgeClient): Promise<DesktopAccessDeviceStatus> => {
    const previous = latestStatus;
    const { status } = await client.request<{ status?: DesktopAccessDeviceStatus }>('status', {});
    if (status && latestStatus === previous) acceptStatus(status);
    if (!status || !latestStatus)
      throw new DesktopHelperError('invalid_status', 'Helper returned no status.');
    return latestStatus;
  };

  const guardAccount = (epoch: number, key?: string): void => {
    const blocked = (scope?: string) => {
      const revocation = revocations.get(scope);
      return revocation && (revocation.active || revocation.epoch > epoch);
    };
    if (stopped || blocked() || (key !== undefined && blocked(key))) {
      throw new DesktopHelperError('ACCESS_REVOKED', 'Computer access was revoked.');
    }
  };

  const requestWithStatus = async <T>(
    client: DesktopBridgeClient,
    action: string,
    parameters: Record<string, unknown> = {},
    timeoutMs?: number
  ): Promise<T & { status?: DesktopAccessDeviceStatus }> => {
    const previous = latestStatus;
    const result = await client.request<T & { status?: DesktopAccessDeviceStatus }>(
      action,
      parameters,
      timeoutMs
    );
    // Real helper replies publish status before resolving. Never overwrite a newer notification.
    if (result.status && latestStatus === previous) {
      // Re-pairing clears and revokes this controller explicitly, including for a reply-only client.
      acceptStatus(result.status, action !== 'upsert_controller');
    }
    return result;
  };

  const requestForAccount = <T>(
    client: DesktopBridgeClient,
    key: string,
    action: string,
    parameters?: Record<string, unknown>,
    timeoutMs?: number
  ) => requestWithStatus<T>(client, action, { ...parameters, account_key: key }, timeoutMs);

  const guardNotStopping = (): void => {
    if (stopPromise)
      throw new DesktopHelperError('APP_STOPPING', 'Computer Access is shutting down.');
  };

  const accountClient = (
    client: DesktopBridgeClient,
    epoch: number,
    key: string,
    duringShutdown = false
  ): DesktopAccountClient => ({
    request: async <T>(action: string, params?: Record<string, unknown>, timeoutMs?: number) => {
      if (!duringShutdown) guardNotStopping();
      guardAccount(epoch, key);
      const result = await requestForAccount<T>(client, key, action, params, timeoutMs);
      guardAccount(epoch, key);
      return result;
    },
  });

  const startupGrantClient = (
    client: DesktopBridgeClient,
    scoped: DesktopAccountClient,
    key: string,
    stopEpoch: number | undefined
  ): DesktopGrantClient => ({
    async request(action, parameters) {
      if (stopEpoch !== stopControlEpoch) {
        throw new DesktopHelperError('CONTROL_PAUSED', 'Computer control was paused.');
      }
      const pending = scoped.request(action, parameters);
      // Stop must fence submitted grants again after the helper finishes processing them.
      const fence = async () => {
        await pending.catch(() => undefined);
        if (stopped || !client.isRunning()) return;
        const revoke = action === 'grant_control' ? 'revoke_control' : 'revoke_shell';
        await requestForAccount(client, key, revoke, { controller_key: parameters.controller_key });
      };
      startupGrantFences.add(fence);
      try {
        await pending;
      } finally {
        startupGrantFences.delete(fence);
      }
    },
  });

  const requireAccountStatus = (key: string): DesktopAccessHelperStatus => {
    const slot = latestSlot(key);
    if (!slot)
      throw new DesktopHelperError('ACCOUNT_NOT_FOUND', 'No matching Computer Access account.');
    return slot;
  };

  const runAccountBridge = <T>(
    authorize: () => boolean,
    key: string,
    fn: (scoped: DesktopAccountClient, client: DesktopBridgeClient) => Promise<T>
  ): Promise<DesktopResult<T>> => {
    const epoch = revocationEpoch;
    return runBridge(authorize, async (client) => {
      guardAccount(epoch, key);
      requireAccountStatus(key);
      return fn(accountClient(client, epoch, key), client);
    });
  };

  const restoreLoginItemIfUnused = (wasManaged: boolean): void => {
    if (!enableLoginItem || platform !== 'darwin' || !wasManaged) return;
    if (hasAnyConsent(loadConsent(options.userDataDir))) return;
    try {
      app.setLoginItemSettings({ openAtLogin: false });
    } catch {
      // Ignore login item restoration errors.
    }
    setManagedLoginItem(options.userDataDir, false);
  };

  const cleanup = createDesktopAccessCleanup({
    requestForAccount,
    fetchStatus,
    onRetryResolved: () => syncUi(),
  });

  const pruneConsentForStatus = (status: DesktopAccessDeviceStatus): void => {
    for (const [accountKey, slot] of Object.entries(status.accounts)) {
      const { wasManaged, prunedKeys } = pruneStaleConsent(options.userDataDir, accountKey, slot);
      if (bridge?.isRunning() && isBridgeRunning(slot)) {
        const client = bridge;
        const report = (error: unknown) => {
          if (!error || stopped || !client.isRunning()) return;
          helperError = errorMessage(error);
          syncUi();
        };
        for (const key of prunedKeys) {
          void cleanup
            .revokeControllerGrants(client, accountKey, key, slot.shell.enabled)
            .then(report, report)
            .catch((error: unknown) => {
              console.warn('[desktop access] Could not publish revocation status:', error);
            });
        }
      }
      if (prunedKeys.length) restoreLoginItemIfUnused(wasManaged);
    }
  };

  const saveFullConsent = (
    accountKey: string,
    controllerKey: string,
    status: DesktopAccessHelperStatus,
    agentName?: string
  ): void => {
    const binding = requireConsentBinding(status, controllerKey);
    const current = loadConsent(options.userDataDir);
    let shouldEnableLoginItem = false;
    if (enableLoginItem && platform === 'darwin' && !current.managedLoginItem) {
      try {
        shouldEnableLoginItem = !app.getLoginItemSettings().openAtLogin;
      } catch {
        shouldEnableLoginItem = false;
      }
    }
    setControllerFullAccess(options.userDataDir, accountKey, controllerKey, {
      binding,
      agentName,
    });
    if (!shouldEnableLoginItem) return;
    try {
      app.setLoginItemSettings({ openAtLogin: true });
    } catch {
      return;
    }
    try {
      setManagedLoginItem(options.userDataDir, true);
    } catch (error) {
      try {
        app.setLoginItemSettings({ openAtLogin: false });
      } catch {
        // Ignore rollback errors if macOS rejects the login item update.
      }
      throw error;
    }
  };

  const clearConsent = (controllerKey: string, accountKey: string): void => {
    const wasManaged = loadConsent(options.userDataDir).managedLoginItem;
    clearControllerConsent(options.userDataDir, accountKey, controllerKey);
    restoreLoginItemIfUnused(wasManaged);
  };

  const cleanupController = async (
    scoped: DesktopAccountClient,
    client: DesktopBridgeClient,
    accountKey: string,
    controllerKey: string,
    remove: boolean,
    refreshRevision = false
  ): Promise<void> => {
    const before = latestSlot(accountKey);
    let warning: DesktopHelperError | undefined;
    try {
      if (!before || isBridgeRunning(before))
        warning = await cleanup.revokeControllerGrants(
          client,
          accountKey,
          controllerKey,
          before?.shell.enabled ?? true
        );
    } finally {
      // Remove a newly installed pairing even if revocation needed the runtime-stop fallback.
      if (remove) {
        // A setup write may have committed despite a timed-out reply. Refresh only for
        // removal, after fencing authority even if status cannot be read.
        if (refreshRevision) await fetchStatus(client);
        const { config } = requireAccountStatus(accountKey);
        if (config.controllers.some((c) => c.controller_key === controllerKey)) {
          await scoped.request('remove_controller', {
            expected_revision: config.revision,
            controller_key: controllerKey,
          });
        }
      }
    }
    if (warning) helperError = warning.message;
  };

  const policyContext = (
    scoped: DesktopAccountClient,
    client: DesktopBridgeClient,
    key: string,
    stopEpoch: number | undefined
  ): PolicyContext => {
    const fenced = startupGrantClient(client, scoped, key, stopEpoch);
    return {
      client: scoped,
      grantClient: {
        async request(action, parameters) {
          try {
            await fenced.request(action, parameters);
          } catch (error) {
            if (!(error instanceof DesktopHelperError && error.code === 'CONTROL_PAUSED'))
              throw error;
          }
        },
      },
      getStatus: async () => requireAccountStatus(key),
      getLatest: () => latestSlot(key),
      hasFullConsent: (status, controllerKey) =>
        isControllerFullAccessForStatus(
          loadConsent(options.userDataDir),
          key,
          status,
          controllerKey
        ),
      fullConsentKeys: (status) =>
        Object.keys(toPublicConsentMap(loadConsent(options.userDataDir), key, status)),
      saveFullConsent: (controllerKey, status, agentName) =>
        saveFullConsent(key, controllerKey, status, agentName),
      clearConsent: (controllerKey) => clearConsent(controllerKey, key),
    };
  };

  const stopActiveControl = async (): Promise<DesktopAccessSnapshot> => {
    stopControlEpoch += 1;
    stopsInProgress += 1;
    try {
      if (!stopped && bridge?.isRunning()) {
        const client = bridge;
        const results = await Promise.allSettled([
          ...getHelperSlots().flatMap(([key, slot]) => {
            const hasGuiControl =
              slot.bridge.state === 'control' || slot.bridge.active_action !== null;
            return [
              ...(hasGuiControl ? [requestForAccount(client, key, 'revoke_control')] : []),
              // A bridge observing the desktop can still independently auto-approve shell requests.
              ...(slot.shell.enabled && isBridgeRunning(slot)
                ? [requestForAccount(client, key, 'revoke_shell')]
                : []),
            ];
          }),
          ...Array.from(startupGrantFences, (fence) => fence()),
        ]);
        const failure = results.find((result) => result.status === 'rejected');
        if (failure) {
          const error: unknown = failure.reason;
          if (!stopped && bridge.isRunning()) {
            helperError = `Could not stop control: ${error instanceof Error ? error.message : String(error)}`;
            syncUi();
          }
          throw error;
        }
      }
      return syncUi();
    } finally {
      stopsInProgress -= 1;
    }
  };

  const revocationSlots = (key?: string) =>
    getHelperSlots().filter(([accountKey]) => key === undefined || accountKey === key);

  const removeAccountControllers = async (
    client: DesktopBridgeClient,
    key: string,
    slot: DesktopAccessHelperStatus
  ): Promise<void> => {
    let current = slot;
    let failure: unknown;
    for (const { controller_key: controllerKey } of slot.config.controllers) {
      try {
        const result = await requestForAccount(client, key, 'remove_controller', {
          expected_revision: current.config.revision,
          controller_key: controllerKey,
        });
        if (!result.status) await fetchStatus(client);
      } catch (error) {
        failure ??= error;
        await fetchStatus(client).catch(() => undefined);
      }
      current = latestSlot(key) ?? current;
    }
    if (failure !== undefined) throw failure;
  };

  const revokeAccess = async (
    accountKey?: string
  ): Promise<DesktopResult<DesktopAccessSnapshot>> => {
    const inProgress =
      accountKey === undefined
        ? Array.from(revocations.values()).some(({ active }) => active)
        : revocations.get(undefined)?.active || revocations.get(accountKey)?.active;
    if (inProgress) return { ok: false, code: 'REVOKE_IN_PROGRESS' };
    const revocation = { epoch: ++revocationEpoch, active: true };
    revocations.set(accountKey, revocation);
    if (!accountKey || setupAuth?.accountKey === accountKey) setupAuth = undefined;
    if (!accountKey) devicePermissions.cancelAutoAdvance();
    const previousConsent = loadConsent(options.userDataDir);
    const saved = hasSavedState(previousConsent);
    let failure: unknown;
    try {
      // Remove saved consent even if the helper will not start. Do not skip the live fence if the disk write fails.
      try {
        if (accountKey) clearAccountConsent(options.userDataDir, accountKey);
        else clearAllConsent(options.userDataDir);
        restoreLoginItemIfUnused(previousConsent.managedLoginItem);
      } catch (error) {
        failure = error;
      }
      if (!bridge || stopped || (!bridge.isRunning() && !saved)) {
        if (saved)
          failure ??= incompleteRevoke(
            'The Desktop Helper is unavailable; saved pairings could not be removed.'
          );
        return failure === undefined ? { ok: true, value: syncUi() } : toError(failure);
      }
      const client = await requireBridge();
      // Fence the selected runtime(s) before removing saved controllers.
      const fence =
        accountKey === undefined
          ? requestWithStatus(client, 'stop', { all: true })
          : latestSlot(accountKey) && requestForAccount(client, accountKey, 'stop');
      if (fence)
        await fence.catch((error: unknown) => {
          if (
            accountKey !== undefined &&
            error instanceof DesktopHelperError &&
            error.code === 'not_running'
          ) {
            return;
          }
          failure ??= error;
        });
      const results = await Promise.allSettled(
        revocationSlots(accountKey).map(([key, slot]) =>
          removeAccountControllers(client, key, slot)
        )
      );
      for (const result of results) {
        if (result.status === 'rejected') failure ??= result.reason;
      }
      if (
        !latestStatus ||
        revocationSlots(accountKey).some(([, slot]) => needsDesktopAccessRevoke(slot))
      ) {
        failure ??= incompleteRevoke('Some saved pairings could not be removed from this Mac.');
      }
      if (failure instanceof DesktopHelperError && failure.code === 'REVOKE_INCOMPLETE') {
        helperError = failure.message;
      }
      const snapshot = syncUi();
      return failure === undefined ? { ok: true, value: snapshot } : toError(failure);
    } catch (error) {
      helperError = error instanceof Error ? error.message : String(error);
      syncUi();
      return toError(error);
    } finally {
      revocation.active = false;
    }
  };

  const rollbackSetup = async (auth: Extract<SetupAuth, { controllerKey: string }>) => {
    const { controllerKey, accountKey } = auth;
    // Keep only this controller's cleanup authorized until it succeeds.
    auth.stage = 'abort';
    auth.expiresAt = now() + SETUP_AUTH_TTL_MS;
    let consentError: unknown;
    try {
      clearConsent(controllerKey, accountKey);
    } catch (error) {
      consentError = error;
    }
    const epoch = revocationEpoch;
    const result = await runBridge(
      () => true,
      async (client) => {
        guardAccount(epoch, accountKey);
        const scoped = accountClient(client, epoch, accountKey, true);
        const guardSetupAttempt = (): void => {
          if (activeSetupAuth() !== auth) {
            throw new DesktopHelperError(
              'SETUP_SUPERSEDED',
              'Computer Access setup changed during rollback.'
            );
          }
        };
        guardSetupAttempt();
        if (auth.startUnconfirmed) {
          // The helper reports a pending start as stopped. Stop must drain it before removal.
          await drainSetupStart(() => {
            guardSetupAttempt();
            return scoped.request('stop');
          });
        }
        guardSetupAttempt();
        delete auth.startUnconfirmed;
        await cleanupController(scoped, client, accountKey, controllerKey, auth.newlyAdded, true);
        if (consentError !== undefined) throw consentError;
        return syncUi();
      },
      true
    );
    if (result.ok && setupAuth === auth) setupAuth = undefined;
    return result;
  };

  const rollbackPairing = async (
    auth: SetupRollbackAuth
  ): Promise<DesktopResult<DesktopAccessSnapshot>> => {
    if (auth.stage !== 'upsert') return rollbackSetup(auth);
    const { accountKey, controller } = auth;
    const epoch = revocationEpoch;
    const result = await runBridge(
      () => true,
      async (client) => {
        await fetchStatus(client);
        guardAccount(epoch, accountKey);
        if (setupAuth !== auth) {
          throw new DesktopHelperError(
            'SETUP_SUPERSEDED',
            'Computer Access setup changed during rollback.'
          );
        }
        const slot = requireAccountStatus(accountKey);
        const installed = slot.config.controllers.find((entry) =>
          matchesController(entry, controller)
        );
        if (!installed) {
          // A running helper can still be verifying the device before it writes the config.
          if (auth.wasRunning || isBridgeRunning(slot)) {
            throw new DesktopHelperError(
              'PAIR_UPSERT_UNCONFIRMED',
              'Could not confirm whether the controller was installed.'
            );
          }
          setupAuth = undefined;
          return undefined;
        }
        const cleanupAuth: Extract<SetupAuth, { controllerKey: string }> = {
          stage: 'abort',
          expiresAt: now() + SETUP_AUTH_TTL_MS,
          accountKey,
          controllerKey: installed.controller_key,
          newlyAdded: true,
        };
        setupAuth = cleanupAuth;
        return cleanupAuth;
      },
      true
    );
    if (!result.ok) return result;
    return result.value ? rollbackSetup(result.value) : { ok: true, value: syncUi() };
  };

  const trackSetupWork = <T>(work: Promise<DesktopResult<T>>): Promise<DesktopResult<T>> => {
    const pending = work.finally(() => {
      setupWork = undefined;
    });
    setupWork = pending;
    return pending;
  };

  return {
    isAvailable: () => options.resolution.availability === 'available',
    noteGesture: () => {
      gestureAt = now();
    },
    noteShellApprovalGesture,
    shellApprovalContents: () => shellWindow.contents(),
    controlHudPid: () => controlHud?.controlHudPid(),

    async start(): Promise<void> {
      if (stopped) return;
      syncBrowserExtension(false);
      try {
        restoreLoginItemIfUnused(loadConsent(options.userDataDir).managedLoginItem);
      } catch (error) {
        helperError = error instanceof Error ? error.message : String(error);
      }
      try {
        if (!bridge || !hasSavedState()) {
          syncUi();
          return;
        }
        const epoch = revocationEpoch;
        const stopEpoch = captureStopEpoch();
        const client = await requireBridge('startup');
        const slots = getHelperSlots();
        let failure: PromiseRejectedResult | undefined;
        // Leave headroom under the helper's four concurrent Matrix startups.
        const batchSize = 2;
        for (let offset = 0; offset < slots.length; offset += batchSize) {
          const results = await Promise.allSettled(
            slots.slice(offset, offset + batchSize).map(async ([key, initial]) => {
              const slot = latestSlot(key) ?? initial;
              if (
                !slot.config.enabled ||
                slot.config.controllers.length === 0 ||
                !hasLocalCapability(slot.config)
              )
                return;
              const scoped = accountClient(client, epoch, key);
              if (slot.bridge.state === 'stopped') await scoped.request('start');
              if (stopEpoch !== stopControlEpoch) return;
              try {
                await reapplyConsentedGrants(
                  startupGrantClient(client, scoped, key, stopEpoch),
                  latestSlot(key) ?? slot,
                  loadConsent(options.userDataDir),
                  key
                );
              } catch (error) {
                if (!(error instanceof DesktopHelperError && error.code === 'CONTROL_PAUSED')) {
                  throw error;
                }
              }
            })
          );
          failure ??= results.find((entry) => entry.status === 'rejected');
        }
        if (failure) throw failure.reason;
      } catch (error) {
        helperError = error instanceof Error ? error.message : String(error);
      }
      syncUi();
    },

    stop(): Promise<void> {
      stopPromise ??= (async () => {
        devicePermissions.cancelAutoAdvance();
        try {
          // Finish any submitted RPC, then roll back an uncommitted setup while the helper is alive.
          await setupWork;
          const auth = setupAuth;
          if (auth?.stage === 'finish' || auth?.stage === 'abort' || auth?.stage === 'upsert') {
            const result = await rollbackPairing(auth);
            if (!result.ok)
              throw new DesktopHelperError(result.code, result.message ?? result.code);
          }
        } finally {
          stopped = true;
          cleanup.reset();
          latestStatus = null;
          setupAuth = undefined;
          try {
            tray.destroy();
            controlHud?.dispose();
            shellWindow.destroy();
          } finally {
            await bridge?.stop();
          }
        }
      })();
      return stopPromise;
    },

    stopActiveControl,

    async getStatus(mode?: 'reconnect'): Promise<DesktopResult<DesktopAccessSnapshot>> {
      try {
        await connectHelper(mode ?? 'automatic');
      } catch (error) {
        if (mode === 'reconnect') return toError(error);
      }
      devicePermissions.maybeAdvance(bridge, syncUi);
      return { ok: true, value: buildSnapshot() };
    },

    getShellApproval: () => Promise.resolve({ ok: true, value: shellWindow.pending() }),

    // The renderer calls this on the consent click, before it waits for the agent's setup offer,
    // which may take longer than a click counts for.
    beginSetup(accountKey): Promise<DesktopResult<void>> {
      if (stopPromise || setupWork)
        return Promise.resolve({ ok: false, code: 'SETUP_IN_PROGRESS' });
      if (!consumeGesture()) return Promise.resolve({ ok: false, code: 'NO_USER_GESTURE' });
      try {
        guardAccount(revocationEpoch, accountKey);
      } catch (error) {
        return Promise.resolve(toError(error));
      }
      setupGeneration += 1;
      setupAuth = { expiresAt: now() + SETUP_AUTH_TTL_MS, stage: 'login_or_pair', accountKey };
      return Promise.resolve({ ok: true, value: undefined });
    },

    login: (req: DesktopAccessLoginRequest, key) => {
      const epoch = revocationEpoch;
      let generation = setupGeneration;
      return runBridge(
        () => {
          if (setupWork || !authorizeLogin(key)) return false;
          generation = ++setupGeneration;
          return true;
        },
        async (client) => {
          if (tryDesktopAccountKey(req.homeserver, req.userId) !== key) {
            throw new DesktopHelperError(
              'INVALID_ACCOUNT',
              'Computer Access account does not match the sign-in.'
            );
          }
          guardAccount(epoch, key);
          const scoped = accountClient(client, epoch, key);
          if (req.replace && isBridgeRunning(latestSlot(key))) await scoped.request('stop');
          const response = await scoped.request<{ account_key?: unknown }>(
            'login',
            {
              homeserver: req.homeserver,
              method: req.method,
              user_id: req.userId,
              ...(req.loginToken ? { login_token: req.loginToken } : {}),
              ...(req.replace !== undefined ? { replace: req.replace } : {}),
              ...(req.cloudflareAccess !== undefined
                ? { cloudflare_access: req.cloudflareAccess }
                : {}),
            },
            LOGIN_TIMEOUT_MS
          );
          if (response.account_key !== key) {
            throw new DesktopHelperError(
              'INVALID_ACCOUNT',
              'Desktop Helper signed in to a different account.'
            );
          }
          if (req.replace) {
            const wasManaged = loadConsent(options.userDataDir).managedLoginItem;
            clearAccountConsent(options.userDataDir, key);
            restoreLoginItemIfUnused(wasManaged);
          }
          if (setupGeneration === generation) {
            setupAuth = {
              expiresAt: now() + SETUP_AUTH_TTL_MS,
              stage: 'pair_only',
              accountKey: key,
            };
          }
          return syncUi();
        }
      );
    },

    pair: (req: DesktopAccessPairRequest, accountKey) => {
      if (setupWork) return Promise.resolve({ ok: false, code: 'SETUP_IN_PROGRESS' });
      return trackSetupWork(
        runAccountBridge(
          () => {
            if (!authorizePair(accountKey)) return false;
            setupGeneration += 1;
            setupAuth = undefined;
            return true;
          },
          accountKey,
          async (scoped, client): Promise<DesktopAccessPairResult> => {
            cleanup.assertPairAllowed(accountKey);
            const current = requireAccountStatus(accountKey);
            const controller: ControllerIdentity = {
              user_id: req.controller.userId,
              device_id: req.controller.deviceId,
              ed25519: req.controller.ed25519,
            };
            // A device already in the config is never removable by this attempt's rollback.
            const existedBefore = current.config.controllers.some(
              (entry) =>
                entry.user_id === controller.user_id && entry.device_id === controller.device_id
            );
            let rollbackAuth: SetupRollbackAuth | undefined;
            if (!existedBefore) {
              rollbackAuth = {
                stage: 'upsert',
                expiresAt: now() + SETUP_AUTH_TTL_MS,
                accountKey,
                controller,
                wasRunning: isBridgeRunning(current),
              };
              setupAuth = rollbackAuth;
            }
            try {
              await scoped.request('upsert_controller', {
                expected_revision: current.config.revision,
                controller,
                allowed_requester_ids: req.allowedRequesterIds,
                allowed_agent_names: req.allowedAgentNames,
              });
              const after = requireAccountStatus(accountKey);
              const matched = after.config.controllers.find((entry) =>
                matchesController(entry, controller)
              );
              if (!matched)
                throw new DesktopHelperError(
                  'controller_missing',
                  'Upserted controller not found.'
                );
              const auth: Extract<SetupAuth, { controllerKey: string }> = {
                stage: 'abort',
                expiresAt: now() + SETUP_AUTH_TTL_MS,
                accountKey,
                controllerKey: matched.controller_key,
                newlyAdded: !existedBefore,
              };
              if (auth.newlyAdded) {
                rollbackAuth = auth;
                setupAuth = auth;
              }
              type PairReply = {
                device_id?: string;
                device_ed25519?: string;
                verification?: string;
                confirmation_command?: string;
                agent_confirmation_command?: string;
              };
              clearConsent(matched.controller_key, accountKey);
              if (existedBefore && (isBridgeRunning(after) || isBridgeRunning(current))) {
                const warning = await cleanup.revokeControllerGrants(
                  client,
                  accountKey,
                  matched.controller_key,
                  after.shell.enabled || current.shell.enabled
                );
                if (warning) throw warning;
              }
              cleanup.assertPairAllowed(accountKey);
              const res = await scoped.request<PairReply>('pair', {
                code: req.code,
                expected_revision: after.config.revision,
                controller_key: matched.controller_key,
                ...(req.cloudflareAccess !== undefined
                  ? { cloudflare_access: req.cloudflareAccess }
                  : {}),
              });
              guardNotStopping();
              auth.stage = 'finish';
              auth.expiresAt = now() + SETUP_AUTH_TTL_MS;
              setupAuth = auth;
              return {
                controllerKey: matched.controller_key,
                deviceId: res.device_id ?? after.pairing.device_id ?? '',
                deviceEd25519: res.device_ed25519 ?? '',
                verification: res.verification ?? '',
                confirmationCommand: res.confirmation_command ?? '',
                ...(res.agent_confirmation_command
                  ? { agentConfirmationCommand: res.agent_confirmation_command }
                  : {}),
                snapshot: syncUi(),
              };
            } catch (error) {
              if (rollbackAuth && setupAuth === rollbackAuth) {
                if (
                  rollbackAuth.stage === 'upsert' &&
                  error instanceof DesktopHelperError &&
                  !unconfirmedUpsertCodes.has(error.code)
                ) {
                  setupAuth = undefined;
                } else if (!stopPromise) {
                  // Orderly shutdown owns rollback once it starts draining setupWork.
                  const result = await rollbackPairing(rollbackAuth);
                  if (!result.ok)
                    throw new DesktopHelperError(
                      error instanceof DesktopHelperError ? error.code : 'INTERNAL_ERROR',
                      `${errorMessage(error)} Pairing cleanup incomplete: ${result.message ?? result.code}`
                    );
                }
              }
              syncUi();
              throw error;
            }
          }
        )
      );
    },

    abortSetup: async (controllerKey, accountKey) => {
      const auth = activeSetupAuth();
      if (
        !auth ||
        (auth.stage !== 'finish' && auth.stage !== 'abort') ||
        auth.controllerKey !== controllerKey ||
        auth.accountKey !== accountKey
      ) {
        return { ok: false, code: 'NO_USER_GESTURE' };
      }
      if (stopPromise || setupWork) return { ok: false, code: 'SETUP_IN_PROGRESS' };
      return trackSetupWork(rollbackSetup(auth));
    },

    finishSetup: (req: DesktopAccessFinishSetupRequest, accountKey) => {
      if (setupWork) return Promise.resolve({ ok: false, code: 'SETUP_IN_PROGRESS' });
      const epoch = revocationEpoch;
      const stopEpoch = captureStopEpoch();
      const auth = activeSetupAuth();
      const staged =
        auth?.stage === 'finish' &&
        auth.accountKey === accountKey &&
        auth.controllerKey === req.controllerKey
          ? auth
          : undefined;
      return trackSetupWork(
        runAccountBridge(
          () => authorizeFinishSetup(req.controllerKey, accountKey),
          accountKey,
          async (scoped, client) => {
            devicePermissions.cancelAutoAdvance();
            const ctx = policyContext(scoped, client, accountKey, stopEpoch);
            if (staged) {
              ctx.onStartTimeout = () => {
                staged.startUnconfirmed = true;
              };
            }
            try {
              const consentStatus = await applyFinishSetup(ctx, req);
              if (!stopPromise)
                await devicePermissions.requestNext(
                  client,
                  Boolean(latestSlot(accountKey)?.config.allowed_app_ids.length)
                );
              guardNotStopping();
              guardAccount(epoch, accountKey);
              if (consentStatus) {
                const latest = requireAccountStatus(accountKey);
                assertConsentBindingUnchanged(
                  requireConsentBinding(consentStatus, req.controllerKey),
                  latest,
                  req.controllerKey
                );
                ctx.saveFullConsent(req.controllerKey, latest, req.agentName);
              }
              const snapshot = syncUi();
              if (setupAuth === auth) setupAuth = undefined;
              return snapshot;
            } catch (error) {
              if (staged && setupAuth === staged) {
                staged.stage = 'abort';
                staged.expiresAt = now() + SETUP_AUTH_TTL_MS;
              }
              throw error;
            }
          }
        )
      );
    },

    updateLimits: (req: DesktopAccessUpdateLimitsRequest, accountKey) => {
      const stopEpoch = captureStopEpoch();
      return runAccountBridge(consumeGesture, accountKey, async (scoped, client) => {
        const before = requireAccountStatus(accountKey);
        const ctx = policyContext(scoped, client, accountKey, stopEpoch);
        const hadNoGuiAppsBefore = before.config.allowed_app_ids.length === 0;
        const wasControllerFullBefore =
          req.controllerKey !== undefined && ctx.hasFullConsent(before, req.controllerKey);
        const shouldAutoRequest =
          hadNoGuiAppsBefore || (req.mode === 'full' && !wasControllerFullBefore);
        if (shouldAutoRequest) devicePermissions.cancelAutoAdvance();
        await applyUpdateLimits(ctx, req);
        const after = latestSlot(accountKey) ?? before;
        if (!hasGuiControllers()) {
          devicePermissions.cancelAutoAdvance();
        } else if (shouldAutoRequest && after.config.allowed_app_ids.length > 0) {
          await devicePermissions.requestNext(client, true);
        }
        return syncUi();
      });
    },

    removeController: (controllerKey, accountKey) =>
      runAccountBridge(consumeGesture, accountKey, async (scoped, client) => {
        clearConsent(controllerKey, accountKey);
        await cleanupController(scoped, client, accountKey, controllerKey, true);
        if (!hasGuiControllers()) devicePermissions.cancelAutoAdvance();
        return syncUi();
      }),

    revokeAccount: async (accountKey) =>
      consumeGesture() ? revokeAccess(accountKey) : { ok: false, code: 'NO_USER_GESTURE' },

    revokeAll: async () =>
      consumeGesture() ? revokeAccess() : { ok: false, code: 'NO_USER_GESTURE' },

    requestPermission: (permission: 'accessibility' | 'screen_recording') =>
      runBridge(consumeGesture, async (client) => {
        await devicePermissions.request(client, permission);
        return syncUi();
      }),

    async relaunch(): Promise<DesktopResult<void>> {
      if (!consumeGesture()) return { ok: false, code: 'NO_USER_GESTURE' };
      await this.stop();
      options.onBeforeRelaunch?.();
      app.relaunch();
      app.exit(0);
      return { ok: true, value: undefined };
    },

    async listInstalledApps(): Promise<DesktopResult<InstalledMacApp[]>> {
      try {
        const apps = normalizeInstalledApps(await readApps());
        for (const item of apps) {
          appNamesById[item.bundleId] = item.name;
        }
        return { ok: true, value: apps };
      } catch (error) {
        return toError(error);
      }
    },

    async pickFolder(): Promise<DesktopResult<string | null>> {
      if (!consumeGesture()) return { ok: false, code: 'NO_USER_GESTURE' };
      try {
        const win = options.getMainWindow?.();
        const result = win
          ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
          : await dialog.showOpenDialog({ properties: ['openDirectory'] });
        return { ok: true, value: result.canceled ? null : (result.filePaths[0] ?? null) };
      } catch (error) {
        return toError(error);
      }
    },

    decideShell: (req: DesktopShellDecisionRequest, accountKey) => {
      const epoch = revocationEpoch;
      return runBridge(consumeDecisionGesture, async (client) => {
        const pending = selectPendingShellApproval(buildSnapshot());
        if (pending?.account_key !== accountKey || pending.approval_id !== req.approvalId) {
          throw new DesktopHelperError(
            'SHELL_APPROVAL_STALE',
            'This shell request is no longer awaiting approval.'
          );
        }
        await accountClient(client, epoch, accountKey).request('decide_shell', {
          approval_id: req.approvalId,
          approved: req.approved,
          auto_approve_seconds: req.autoApproveSeconds ?? 0,
          ...(req.autoApproveUntilRevoked ? { auto_approve_until_revoked: true } : {}),
        });
        syncUi();
      });
    },

    killShellHandle: (handleId, accountKey) =>
      runAccountBridge(consumeGesture, accountKey, async (scoped) => {
        await scoped.request('kill_shell_handle', { handle: handleId });
        return syncUi();
      }),

    setBrowserConfig: (req: DesktopAccessSetBrowserConfigRequest, accountKey) => {
      const stopEpoch = captureStopEpoch();
      return runAccountBridge(consumeGesture, accountKey, async (scoped, client) => {
        const ctx = policyContext(scoped, client, accountKey, stopEpoch);
        await applySetBrowserConfig(ctx, req);
        return syncUi();
      });
    },

    browserConnect: (accountKey) =>
      runAccountBridge(consumeGesture, accountKey, async (scoped) => {
        await scoped.request('browser_connect');
        return syncUi();
      }),

    browserDisconnect: (accountKey) =>
      runAccountBridge(consumeGesture, accountKey, async (scoped) => {
        await scoped.request('browser_disconnect');
        return syncUi();
      }),

    async openBrowserExtensionDir(): Promise<DesktopResult<DesktopAccessOpenExtensionDirResult>> {
      if (!consumeGesture()) return { ok: false, code: 'NO_USER_GESTURE' };
      const status = syncUi(true).browserExtension;
      const extensionDir =
        status?.extensionDir ?? resolveExtensionInstallDir(platform, extensionHomeDir);
      if (!status || !status.installed) {
        return {
          ok: true,
          value: {
            ok: false,
            extensionDir,
            error:
              status?.syncError ??
              'Bundled browser extension is not available in this Desktop Helper.',
          },
        };
      }
      try {
        const openError = await openPath(extensionDir);
        if (openError) {
          return { ok: true, value: { ok: false, extensionDir, error: openError } };
        }
        return { ok: true, value: { ok: true, extensionDir } };
      } catch (error) {
        return {
          ok: true,
          value: {
            ok: false,
            extensionDir,
            error: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  };
};
