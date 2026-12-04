import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { app, dialog, shell, systemPreferences } from 'electron';
import { isDesktopAccountKey, tryDesktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import { selectPendingShellApproval } from '../../src/app/lib/desktopAccessStatus';
import type {
  DesktopAccessAccountSnapshot,
  DesktopAccessBrowserExtensionInstall,
  DesktopAccessDeviceStatus,
  DesktopAccessFinishSetupRequest,
  DesktopAccessHelperStatus,
  DesktopAccessLoginRequest,
  DesktopAccessOpenExtensionDirResult,
  DesktopAccessPairRequest,
  DesktopAccessPairResult,
  DesktopAccessPermissionState,
  DesktopAccessSetBrowserConfigRequest,
  DesktopAccessSnapshot,
  DesktopAccessUpdateLimitsRequest,
  DesktopResult,
  DesktopShellDecisionRequest,
  InstalledMacApp,
} from '../../src/app/lib/desktopBridge';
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
import {
  applyFinishSetup,
  applySetBrowserConfig,
  applyUpdateLimits,
  hasLocalCapability,
  isBridgeRunning,
  reapplyConsentedGrants,
  requireConsentBinding,
  resetLegacyBrowserConfig,
  type DesktopAccountClient,
  type DesktopBridgeClient,
  type PolicyContext,
} from './desktopAccessPolicy';
import {
  hasStoredAccountPairings,
  hasStoredAccountState,
  LEGACY_ACCOUNT_BINDING_FILENAME,
  MATRIX_SESSION_FILENAME,
  NATIVE_CONFIG_FILENAME,
  readDesktopStorageJson,
} from './desktopAccessStorage';
import { createDesktopAccessTray } from './desktopAccessTray';
import { createDesktopControlHud, type DesktopControlHudHandle } from './desktopControlHud';
import {
  DesktopBridgeProcess,
  DesktopHelperError,
  type DesktopHelperResolution,
} from './desktopBridgeProcess';
import { createShellApprovalWindow } from './shellApprovalWindow';

export { MINDROOM_APP_IDS, registerDesktopAccessHandlers };
export type { DesktopBridgeClient };

const GESTURE_WINDOW_MS = 10_000;
const SETUP_AUTH_TTL_MS = 180_000;
const AUTO_SCREEN_RECORDING_WINDOW_MS = 180_000;
const LOGIN_TIMEOUT_MS = 120_000;
const ACCESSIBILITY_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
const SCREEN_RECORDING_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';

/**
 * What one consent click still authorizes, in the order a setup runs. It only moves forward:
 * a sign-in or a pairing, then a pairing, then finishing the setup of the controller that paired.
 */
type SetupAuth = { expiresAt: number; accountKey?: string } & (
  | { stage: 'login_or_pair' | 'pair_only' }
  | { stage: 'finish'; controllerKey: string; newlyAdded: boolean }
);

export type DesktopAccessOptions = {
  platform?: NodeJS.Platform;
  arch?: string;
  userDataDir: string;
  configPath?: string;
  storagePath?: string;
  preload: string;
  hudPreload?: string;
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
    onExit: (info: {
      code: number | null;
      signal: NodeJS.Signals | null;
      unexpected: boolean;
    }) => void;
  }) => DesktopBridgeClient;
  createControlHud?: (options: {
    onStop: () => void;
    platform: NodeJS.Platform;
    appNamesById: Readonly<Record<string, string>>;
    preload?: string;
  }) => DesktopControlHudHandle;
  enableControlHud?: boolean;
  onStatusChange: () => void;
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
  const checkAx =
    options.isTrustedAccessibilityClient ??
    (() => systemPreferences.isTrustedAccessibilityClient(false));
  const checkScreen =
    options.getScreenMediaAccessStatus ?? (() => systemPreferences.getMediaAccessStatus('screen'));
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
  let helperError: string | null = null;
  let latestStatus: DesktopAccessDeviceStatus | null = null;
  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  let browserModeUnsupported = false;
  let browserExtensionSynced = false;
  let browserExtensionStatus: DesktopAccessBrowserExtensionInstall | null = null;
  let screenRecordingRequested = false;
  let autoScreenRecordingUntil = -Infinity;
  let revocationEpoch = 0;
  // An undefined key fences the entire device; retain completed epochs for in-flight requests.
  const revocations = new Map<string | undefined, { epoch: number; active: boolean }>();
  const helperStorage = path.join(storagePath, 'desktop_bridge');
  const accountStorage = path.join(helperStorage, 'accounts');
  const legacyBindingFile = path.join(helperStorage, LEGACY_ACCOUNT_BINDING_FILENAME);

  const supportsMultiAccount = (): boolean =>
    bridge?.supportsMultiAccount?.() ??
    latestStatus?.capabilities?.includes('multi_account') ??
    false;

  const statusAccountKey = (status: DesktopAccessHelperStatus | null): string | undefined =>
    tryDesktopAccountKey(status?.pairing.homeserver, status?.pairing.user_id) ?? undefined;

  // The legacy helper has one addressable root, even when its session has no identity.
  const getHelperSlots = (
    status = latestStatus
  ): [string | undefined, DesktopAccessHelperStatus][] => {
    if (!status) return [];
    return supportsMultiAccount()
      ? Object.entries(status.accounts ?? {})
      : [[statusAccountKey(status), status]];
  };

  const latestSlot = (key?: string | null): DesktopAccessHelperStatus | null =>
    supportsMultiAccount() && key !== null
      ? (key && latestStatus?.accounts?.[key]) || null
      : latestStatus;

  const isUnclaimedRoot = (status: DesktopAccessDeviceStatus): boolean => {
    const reported = status.device?.legacy_unclaimed;
    if (typeof reported === 'boolean') return reported;
    // Older helpers project the primary slot at the top level without an explicit flag.
    return !Object.values(status.accounts ?? {}).some(
      (slot) =>
        isDeepStrictEqual(slot.pairing, status.pairing) &&
        isDeepStrictEqual(slot.config, status.config)
    );
  };

  const isUnclaimedInvalidSession = (status: DesktopAccessDeviceStatus | null): boolean =>
    status?.pairing.session_state === 'invalid' &&
    !statusAccountKey(status) &&
    isUnclaimedRoot(status);

  const hasSavedConsent = (): boolean => hasAnyConsent(loadConsent(options.userDataDir));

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

  const hasGuiControllers = (status: DesktopAccessHelperStatus | null): boolean =>
    Boolean(
      status && status.config.controllers.length > 0 && status.config.allowed_app_ids.length > 0
    );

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
  const hasDisplay =
    platform === 'darwin' ||
    (platform === 'linux' && Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY));
  const onStopActiveControl = (): void => {
    void stopActiveControl().catch((error: unknown) => {
      console.warn('[desktop control HUD] Could not stop control:', error);
    });
  };
  const hudOptions = {
    onStop: onStopActiveControl,
    platform,
    appNamesById,
    preload: options.hudPreload,
  };
  const controlHud =
    options.createControlHud?.(hudOptions) ??
    createDesktopControlHud({
      ...hudOptions,
      enabled: options.enableControlHud ?? (Boolean(process.versions.electron) && hasDisplay),
    });
  const syncControlHud = (snapshot: DesktopAccessSnapshot): void => {
    try {
      controlHud.update(snapshot);
    } catch (error) {
      console.warn('[desktop control HUD] Could not update:', error);
    }
  };

  const readPermissions = (raw: DesktopAccessHelperStatus | null) => {
    const useDarwinLive = platform === 'darwin' && !isTestHelper;
    let accessibility: DesktopAccessPermissionState = raw?.permissions.accessibility ?? 'unknown';
    let screenRecording: DesktopAccessPermissionState =
      raw?.permissions.screen_recording ?? 'unknown';
    let diskScreenGranted = false;
    if (useDarwinLive) {
      try {
        accessibility = checkAx() ? 'granted' : 'missing';
      } catch {
        // Keep helper permission state if native lookup fails.
      }
      try {
        diskScreenGranted = checkScreen() === 'granted';
        if (raw === null) screenRecording = diskScreenGranted ? 'granted' : 'missing';
      } catch {
        // Ignore screen media check failure.
      }
    }
    if (screenRecording === 'granted') screenRecordingRequested = false;
    const relaunchRequired =
      screenRecording !== 'granted' &&
      (screenRecordingRequested || (useDarwinLive && raw !== null && diskScreenGranted));
    return {
      permissions: {
        accessibility,
        screen_recording: screenRecording,
        gui_permissions_ready: accessibility === 'granted' && screenRecording === 'granted',
      },
      relaunchRequired,
    };
  };

  const buildSnapshot = (forceExtensionSync = false): DesktopAccessSnapshot => {
    const consent = loadConsent(options.userDataDir);
    const { permissions, relaunchRequired } = readPermissions(latestStatus);
    const withDevicePermissions = (
      status: DesktopAccessHelperStatus
    ): DesktopAccessHelperStatus => ({
      ...status,
      permissions,
      ...(browserModeUnsupported && status.browser
        ? { browser: { ...status.browser, mode: null } }
        : {}),
    });
    const accounts: Record<string, DesktopAccessAccountSnapshot> = {};
    const repairAccountKeys: string[] = [];
    if (!stopped) {
      for (const [accountKey, slot] of getHelperSlots()) {
        if (!accountKey) continue;
        if (slot.pairing.session_state === 'invalid') repairAccountKeys.push(accountKey);
        const { homeserver, user_id: userId } = slot.pairing;
        if (!homeserver || !userId || statusAccountKey(slot) !== accountKey) continue;
        accounts[accountKey] = {
          accountKey,
          homeserver,
          userId,
          status: withDevicePermissions(slot),
          consent: toPublicConsentMap(consent, accountKey, slot),
        };
      }
    }
    const slots = Object.values(accounts);
    const single = slots.length === 1 ? slots[0] : undefined;
    // Keep the legacy status projection for lone unclaimed controllers, without adding an account.
    const unclaimed =
      !stopped && slots.length === 0 && latestStatus?.config.controllers.length
        ? withDevicePermissions(latestStatus)
        : null;
    const multiAccount = supportsMultiAccount();
    return {
      availability: options.resolution.availability,
      helperRunning: !stopped && Boolean(bridge?.isRunning()),
      helperError,
      supportsMultiAccount: multiAccount,
      accounts,
      hasRevocableAccess:
        !stopped &&
        (revocationSlots().some(([, slot]) => needsRevoke(slot)) ||
          (!multiAccount && hasStoredAccountPairings(accountStorage))),
      status: single?.status ?? unclaimed,
      consent: single?.consent ?? {},
      permissions,
      relaunchRequired,
      browserExtension: syncBrowserExtension(forceExtensionSync),
      browserExtensionPeer: latestStatus?.extensionPeer ?? null,
      sessionRepair: {
        accountKeys: repairAccountKeys,
        unclaimed: !stopped && isUnclaimedInvalidSession(latestStatus),
      },
    };
  };

  const syncUi = (forceExtensionSync = false): DesktopAccessSnapshot => {
    const snapshot = buildSnapshot(forceExtensionSync);
    if (stopped) return snapshot;
    tray.sync(snapshot, hasSavedConsent());
    syncControlHud(snapshot);
    shellWindow.syncPending(selectPendingShellApproval(snapshot));
    options.onStatusChange();
    return snapshot;
  };

  const acceptStatus = (next: DesktopAccessDeviceStatus, prune = true): void => {
    if (stopped || latestStatus === next || (supportsMultiAccount() && !next.accounts)) return;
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
      maybeAutoAdvanceScreenRecording();
    },
    onExit: ({
      unexpected,
    }: {
      code: number | null;
      signal: NodeJS.Signals | null;
      unexpected: boolean;
    }) => {
      browserModeUnsupported = false;
      latestStatus = null;
      autoScreenRecordingUntil = -Infinity;
      if (unexpected) helperError = 'MindRoom Desktop Helper exited unexpectedly.';
      if (!stopped) syncUi();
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

  const matchesSetupAccount = (accountKey?: string): boolean => {
    const expected = activeSetupAuth()?.accountKey;
    return expected === undefined || accountKey === expected;
  };

  /** Spend the staged authorization before awaiting sign-in, including on failure. */
  const authorizeLogin = (accountKey?: string): boolean => {
    if (!matchesSetupAccount(accountKey)) {
      consumeGesture();
      return false;
    }
    const staged = activeSetupAuth()?.stage === 'login_or_pair';
    if (!consumeGesture() && !staged) return false;
    setupAuth = undefined;
    return true;
  };

  const authorizePair = (accountKey?: string): boolean => {
    const clicked = consumeGesture();
    if (!matchesSetupAccount(accountKey)) return false;
    const stage = activeSetupAuth()?.stage;
    return clicked || stage === 'login_or_pair' || stage === 'pair_only';
  };

  const authorizeFinishSetup = (controllerKey: string, accountKey?: string): boolean => {
    const clicked = consumeGesture();
    if (!matchesSetupAccount(accountKey)) return false;
    const auth = activeSetupAuth();
    return clicked || (auth?.stage === 'finish' && auth.controllerKey === controllerKey);
  };

  const requireBridge = async (): Promise<DesktopBridgeClient> => {
    if (!bridge || stopped) {
      throw new DesktopHelperError('UNAVAILABLE', 'Desktop helper is not available.');
    }
    if (!bridge.isRunning()) {
      await bridge.start();
      helperError = null;
    }
    return bridge;
  };

  const runBridge = async <T>(
    authorize: () => boolean,
    fn: (client: DesktopBridgeClient) => Promise<T>
  ): Promise<DesktopResult<T>> => {
    if (!authorize()) return { ok: false, code: 'NO_USER_GESTURE' };
    try {
      return { ok: true, value: await fn(await requireBridge()) };
    } catch (error) {
      return toError(error);
    }
  };

  const fetchStatus = async (client: DesktopBridgeClient): Promise<DesktopAccessDeviceStatus> => {
    const previous = latestStatus;
    const res = await client.request<{ status?: DesktopAccessDeviceStatus }>('status', {});
    if (latestStatus === previous) {
      const next = res.status ?? client.lastStatus();
      if (next) acceptStatus(next);
    }
    if (!latestStatus) throw new DesktopHelperError('invalid_status', 'Helper returned no status.');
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

  const requestForAccount = async <T>(
    client: DesktopBridgeClient,
    key: string | null | undefined,
    action: string,
    parameters: Record<string, unknown> = {},
    timeoutMs?: number
  ): Promise<T> => {
    const multi = supportsMultiAccount();
    if (multi && key === undefined) {
      throw new DesktopHelperError('ACCOUNT_KEY_REQUIRED', 'Choose a Computer Access account.');
    }
    const params = multi && key !== null ? { ...parameters, account_key: key } : parameters;
    const previous = latestStatus;
    const result = await client.request<T & { status?: DesktopAccessDeviceStatus }>(
      action,
      params,
      timeoutMs
    );
    // Real helper replies publish status before resolving. Never overwrite a newer notification.
    if (result.status && latestStatus === previous) {
      // Re-pairing clears and revokes this controller explicitly, including for a reply-only client.
      acceptStatus(result.status, action !== 'upsert_controller');
    }
    return result;
  };

  const accountClient = (
    client: DesktopBridgeClient,
    epoch: number,
    key?: string
  ): DesktopAccountClient => ({
    request: async <T>(action: string, params?: Record<string, unknown>, timeoutMs?: number) => {
      guardAccount(epoch, key);
      const result = await requestForAccount<T>(client, key, action, params, timeoutMs);
      guardAccount(epoch, key);
      return result;
    },
  });

  const requireAccountStatus = async (client: DesktopBridgeClient, key?: string) => {
    if (!latestStatus) await fetchStatus(client);
    const slot = latestSlot(key);
    if (!slot)
      throw new DesktopHelperError('ACCOUNT_NOT_FOUND', 'No matching Computer Access account.');
    return slot;
  };

  const resolveAccount = (key?: string): string | undefined => {
    if (!supportsMultiAccount()) {
      const current = statusAccountKey(latestStatus);
      if (key && key !== current) {
        throw new DesktopHelperError('ACCOUNT_NOT_FOUND', 'No matching Computer Access account.');
      }
      return current;
    }
    if (key && latestSlot(key)) return key;
    const slots = getHelperSlots();
    if (!key && slots.length === 1) return slots[0]?.[0];
    throw new DesktopHelperError(
      key ? 'ACCOUNT_NOT_FOUND' : 'ACCOUNT_KEY_REQUIRED',
      key ? 'No matching Computer Access account.' : 'Choose a Computer Access account.'
    );
  };

  const runAccountBridge = <T>(
    authorize: () => boolean,
    requestedKey: string | undefined,
    fn: (client: DesktopBridgeClient, scoped: DesktopAccountClient, key?: string) => Promise<T>
  ): Promise<DesktopResult<T>> => {
    const epoch = revocationEpoch;
    return runBridge(authorize, async (client) => {
      guardAccount(epoch, requestedKey);
      if (!latestStatus) await fetchStatus(client);
      const key = resolveAccount(requestedKey);
      guardAccount(epoch, key);
      return fn(client, accountClient(client, epoch, key), key);
    });
  };

  const requestPermissionInternal = async (
    client: DesktopBridgeClient,
    permission: 'accessibility' | 'screen_recording',
    { markRelaunchOnPending = true } = {}
  ): Promise<void> => {
    if (permission === 'screen_recording') autoScreenRecordingUntil = -Infinity;
    await client.request('request_permission', { permission });
    if (
      markRelaunchOnPending &&
      permission === 'screen_recording' &&
      readPermissions(latestStatus).permissions.screen_recording !== 'granted'
    ) {
      screenRecordingRequested = true;
    }
    if (platform === 'darwin' && !isTestHelper && client.isRunning()) {
      const url =
        permission === 'accessibility' ? ACCESSIBILITY_SETTINGS_URL : SCREEN_RECORDING_SETTINGS_URL;
      await openExternal(url).catch(() => undefined);
    }
  };

  const autoRequestNextPermission = async (
    client: DesktopBridgeClient,
    status: DesktopAccessHelperStatus | null
  ): Promise<void> => {
    if (platform !== 'darwin' || isTestHelper) return;
    if (!status || status.config.allowed_app_ids.length === 0) {
      autoScreenRecordingUntil = -Infinity;
      return;
    }
    const { permissions, relaunchRequired } = readPermissions(status);
    try {
      if (permissions.accessibility !== 'granted') {
        await requestPermissionInternal(client, 'accessibility');
        const current = latestStatus ?? status;
        const nextPermissions = readPermissions(current);
        if (
          client.isRunning() &&
          getHelperSlots().some(([, slot]) => hasGuiControllers(slot)) &&
          nextPermissions.permissions.screen_recording !== 'granted' &&
          !nextPermissions.relaunchRequired
        ) {
          autoScreenRecordingUntil = now() + AUTO_SCREEN_RECORDING_WINDOW_MS;
        }
        return;
      }
      autoScreenRecordingUntil = -Infinity;
      if (permissions.screen_recording !== 'granted' && !relaunchRequired) {
        await requestPermissionInternal(client, 'screen_recording', {
          markRelaunchOnPending: false,
        });
      }
    } catch {
      // Never fail pairing or setup if requesting macOS permissions fails.
    }
  };

  const maybeAutoAdvanceScreenRecording = (): void => {
    if (autoScreenRecordingUntil === -Infinity) return;
    const status = latestStatus;
    if (
      platform !== 'darwin' ||
      isTestHelper ||
      autoScreenRecordingUntil <= now() ||
      !getHelperSlots().some(([, slot]) => hasGuiControllers(slot))
    ) {
      autoScreenRecordingUntil = -Infinity;
      return;
    }
    const { permissions, relaunchRequired } = readPermissions(status);
    if (permissions.accessibility !== 'granted') return;
    autoScreenRecordingUntil = -Infinity;
    if (bridge?.isRunning() && permissions.screen_recording !== 'granted' && !relaunchRequired) {
      void requestPermissionInternal(bridge, 'screen_recording', {
        markRelaunchOnPending: false,
      })
        .then(() => {
          if (bridge.isRunning()) syncUi();
        })
        .catch(() => undefined);
    }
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

  const revokeControllerGrants = async (
    client: DesktopAccountClient,
    controllerKey: string,
    shellEnabled: boolean
  ): Promise<void> => {
    const params = { controller_key: controllerKey };
    await Promise.all([
      client.request('revoke_control', params).catch(() => undefined),
      ...(shellEnabled ? [client.request('revoke_shell', params).catch(() => undefined)] : []),
    ]);
  };

  const pruneConsentForStatus = (status: DesktopAccessDeviceStatus): void => {
    // The pinned helper needs consent as ownership evidence when the paired session is lost.
    const sessionState = status.pairing.session_state;
    if (
      !supportsMultiAccount() &&
      (sessionState === 'invalid' ||
        (sessionState === 'missing' && status.config.controllers.length > 0))
    )
      return;
    const slots = new Map(getHelperSlots(status));
    // Before multi-account storage existed there was only one physical session to replace.
    if (!supportsMultiAccount() && !fs.existsSync(accountStorage)) {
      for (const key of Object.keys(loadConsent(options.userDataDir).accounts))
        slots.set(key, status);
    }
    for (const [accountKey, slot] of slots) {
      if (!accountKey) continue;
      const { pruned, wasManaged, prunedKeys } = pruneStaleConsent(
        options.userDataDir,
        accountKey,
        slot
      );
      if (bridge && isBridgeRunning(slot) && prunedKeys.length > 0) {
        const scoped = accountClient(bridge, revocationEpoch, accountKey);
        for (const key of prunedKeys) void revokeControllerGrants(scoped, key, slot.shell.enabled);
      }
      if (pruned) restoreLoginItemIfUnused(wasManaged);
    }
  };

  const saveFullConsent: PolicyContext['saveFullConsent'] = (controllerKey, status, agentName) => {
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
    setControllerFullAccess(options.userDataDir, statusAccountKey(status) ?? '', controllerKey, {
      binding,
      agentName,
      managedLoginItem: current.managedLoginItem,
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

  const clearConsent = (controllerKey: string, accountKey?: string): void => {
    if (!accountKey) return;
    const wasManaged = loadConsent(options.userDataDir).managedLoginItem;
    clearControllerConsent(options.userDataDir, accountKey, controllerKey);
    restoreLoginItemIfUnused(wasManaged);
  };

  const policyContext = (
    client: DesktopBridgeClient,
    scoped: DesktopAccountClient,
    key?: string
  ): PolicyContext => ({
    client: scoped,
    getStatus: () => requireAccountStatus(client, key),
    getLatest: () => latestSlot(key),
    hasFullConsent: (status, controllerKey) =>
      Boolean(
        key &&
        isControllerFullAccessForStatus(
          loadConsent(options.userDataDir),
          key,
          status,
          controllerKey
        )
      ),
    saveFullConsent,
    clearConsent: (controllerKey) => clearConsent(controllerKey, key),
  });

  const hasSavedState = (consent = loadConsent(options.userDataDir)): boolean =>
    hasAnyConsent(consent) ||
    fs.existsSync(accountStorage) ||
    fs.existsSync(path.join(helperStorage, NATIVE_CONFIG_FILENAME)) ||
    fs.existsSync(path.join(helperStorage, MATRIX_SESSION_FILENAME));

  const stopActiveControl = async (): Promise<DesktopAccessSnapshot> => {
    if (!stopped && bridge?.isRunning()) {
      const client = bridge;
      const legacy = !supportsMultiAccount();
      const results = await Promise.allSettled(
        getHelperSlots().flatMap(([key, slot]) => {
          const hasGuiControl =
            slot.bridge.state === 'control' || slot.bridge.active_action !== null;
          return [
            ...(legacy || hasGuiControl ? [requestForAccount(client, key, 'revoke_control')] : []),
            // A bridge observing the desktop can still independently auto-approve shell requests.
            ...(slot.shell.enabled && (legacy || isBridgeRunning(slot))
              ? [requestForAccount(client, key, 'revoke_shell')]
              : []),
          ];
        })
      );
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
  };

  const needsRevoke = ({ config }: DesktopAccessHelperStatus): boolean =>
    config.controllers.length > 0 || config.state === 'invalid';

  const revocationSlots = (accountKey?: string): [string | null, DesktopAccessHelperStatus][] => {
    if (!latestStatus) return [];
    if (accountKey) {
      const slot = latestSlot(accountKey);
      return slot ? [[accountKey, slot]] : [];
    }
    const slots: [string | null, DesktopAccessHelperStatus][] = Object.entries(
      latestStatus.accounts ?? {}
    );
    if (needsRevoke(latestStatus) && isUnclaimedRoot(latestStatus))
      slots.push([null, latestStatus]);
    return slots;
  };

  const removeAccountControllers = async (
    client: DesktopBridgeClient,
    key: string | null,
    slot: DesktopAccessHelperStatus
  ): Promise<void> => {
    let current = slot;
    let failure: unknown;
    for (const { controller_key: controllerKey } of slot.config.controllers) {
      try {
        const result = await requestForAccount<{ status?: DesktopAccessDeviceStatus }>(
          client,
          key,
          'remove_controller',
          {
            expected_revision: current.config.revision,
            controller_key: controllerKey,
            ...(key === null && supportsMultiAccount() ? { legacy: true } : {}),
          }
        );
        if (!result.status) await fetchStatus(client);
      } catch (error) {
        failure ??= error;
        await fetchStatus(client).catch(() => undefined);
      }
      current = latestSlot(key) ?? current;
    }
    if (failure !== undefined) throw failure;
  };

  const consentOwnsRoot = (status: DesktopAccessHelperStatus, key: string): boolean => {
    const binding = readDesktopStorageJson(legacyBindingFile);
    if (binding !== undefined && binding !== key) return false;
    const accounts = Object.entries(loadConsent(options.userDataDir).accounts);
    return status.config.controllers.every(
      ({ controller_key: controllerKey, pairing_id: pairingId }) => {
        if (!pairingId) return false;
        const owners = accounts.filter(
          ([, { controllers }]) => controllers[controllerKey]?.binding.pairingId === pairingId
        );
        return owners.length === 1 && owners[0]?.[0] === key;
      }
    );
  };

  const requireNoKeyedState = (key?: string): void => {
    if (!supportsMultiAccount() && key && hasStoredAccountState(accountStorage, key)) {
      throw new DesktopHelperError(
        'ACCOUNT_ALREADY_PAIRED',
        'This account already has saved Computer Access on this Mac. Update the Desktop Helper to use or revoke that pairing.'
      );
    }
  };

  const incompleteRevoke = (message: string): DesktopHelperError =>
    new DesktopHelperError('REVOKE_INCOMPLETE', message);

  const revokeAccess = async (
    accountKey?: string
  ): Promise<DesktopResult<DesktopAccessSnapshot>> => {
    if (revocations.get(undefined)?.active || revocations.get(accountKey)?.active) {
      return { ok: false, code: 'REVOKE_IN_PROGRESS' };
    }
    const revocation = { epoch: ++revocationEpoch, active: true };
    revocations.set(accountKey, revocation);
    if (!accountKey || setupAuth?.accountKey === accountKey) setupAuth = undefined;
    if (!accountKey) autoScreenRecordingUntil = -Infinity;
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
      if (!bridge.isRunning()) await bridge.start();
      // Some helpers advertise support only in status. If hello already did, fence immediately.
      if (!latestStatus && (accountKey || !supportsMultiAccount())) await fetchStatus(bridge);
      const multiAccount = supportsMultiAccount();
      if (!accountKey && multiAccount) {
        // This RPC fences every runtime before it waits for any one runtime to drain.
        await requestForAccount(bridge, null, 'stop', { all: true }).catch((error: unknown) => {
          failure ??= error;
        });
      } else {
        const key = resolveAccount(accountKey);
        for (const action of ['revoke_control', 'revoke_shell', 'stop'] as const) {
          await requestForAccount(bridge, key, action).catch((error: unknown) => {
            if (
              action === 'stop' &&
              !(error instanceof DesktopHelperError && error.code === 'not_running')
            ) {
              failure ??= error;
            }
          });
        }
      }
      if (!latestStatus) await fetchStatus(bridge);
      const client = bridge;
      const results = await Promise.allSettled(
        revocationSlots(accountKey).map(([key, slot]) =>
          removeAccountControllers(client, key, slot)
        )
      );
      for (const result of results) {
        if (result.status === 'rejected') failure ??= result.reason;
      }
      if (!latestStatus || revocationSlots(accountKey).some(([, slot]) => needsRevoke(slot))) {
        failure ??= incompleteRevoke('Some saved pairings could not be removed from this Mac.');
      }
      if (!accountKey && !multiAccount && hasStoredAccountPairings(accountStorage)) {
        failure ??= incompleteRevoke(
          'This Desktop Helper cannot remove saved pairings for other accounts. Update the helper and try again.'
        );
      }
      if (failure instanceof DesktopHelperError && failure.code === 'REVOKE_INCOMPLETE') {
        helperError = failure.message;
      }
      const snapshot = syncUi();
      return failure === undefined ? { ok: true, value: snapshot } : toError(failure);
    } catch (error) {
      syncUi();
      return toError(error);
    } finally {
      revocation.active = false;
    }
  };

  return {
    isAvailable: () => options.resolution.availability === 'available',
    noteGesture: () => {
      gestureAt = now();
    },
    noteShellApprovalGesture,
    shellApprovalContents: () => shellWindow.contents(),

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
          const snapshot = buildSnapshot();
          tray.sync(snapshot, hasSavedConsent());
          syncControlHud(snapshot);
          return;
        }
        const epoch = revocationEpoch;
        await bridge.start();
        await fetchStatus(bridge);
        const client = bridge;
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
              if (key) {
                await reapplyConsentedGrants(
                  scoped,
                  latestSlot(key) ?? slot,
                  loadConsent(options.userDataDir),
                  key
                );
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
        stopped = true;
        latestStatus = null;
        setupAuth = undefined;
        autoScreenRecordingUntil = -Infinity;
        try {
          tray.destroy();
          controlHud.dispose();
          shellWindow.destroy();
        } finally {
          await bridge?.stop();
        }
      })();
      return stopPromise;
    },

    stopActiveControl,

    async getStatus(): Promise<DesktopResult<DesktopAccessSnapshot>> {
      if (!stopped && bridge && !bridge.isRunning() && hasSavedState()) {
        try {
          await bridge.start();
          await fetchStatus(bridge);
        } catch (error) {
          helperError = error instanceof Error ? error.message : String(error);
        }
      }
      maybeAutoAdvanceScreenRecording();
      return { ok: true, value: buildSnapshot() };
    },

    // The renderer calls this on the consent click, before it waits for the agent's setup offer,
    // which may take longer than a click counts for.
    beginSetup(accountKey): Promise<DesktopResult<void>> {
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

    login: (req: DesktopAccessLoginRequest, accountKey) => {
      const expected = tryDesktopAccountKey(req.homeserver, req.userId) ?? undefined;
      let key = accountKey ?? expected ?? activeSetupAuth()?.accountKey;
      const epoch = revocationEpoch;
      let generation = setupGeneration;
      return runBridge(
        () => {
          if (!authorizeLogin(key)) return false;
          generation = ++setupGeneration;
          return true;
        },
        async (client) => {
          if ((req.userId !== undefined && !expected) || (key && expected && key !== expected)) {
            throw new DesktopHelperError(
              'INVALID_ACCOUNT',
              'Computer Access account does not match the sign-in.'
            );
          }
          guardAccount(epoch, key);
          const status = latestStatus ?? (await fetchStatus(client));
          const multiAccount = supportsMultiAccount();
          if (multiAccount && !key) {
            throw new DesktopHelperError(
              'ACCOUNT_KEY_REQUIRED',
              'Choose a Computer Access account.'
            );
          }
          const slot = latestSlot(key);
          // A new keyed login may reuse the unclaimed root instead of opening a separate slot.
          const usesRoot =
            !multiAccount ||
            (!slot &&
              isUnclaimedRoot(status) &&
              (Object.keys(status.accounts ?? {}).length === 0 ||
                status.pairing.session_state === 'missing'));
          const previous = usesRoot ? status : slot;
          let previousKey = statusAccountKey(previous);
          let userId = req.userId;
          if (usesRoot) {
            const paired = status.config.controllers.length > 0;
            if (paired) userId ??= status.pairing.user_id ?? undefined;
            const requested = tryDesktopAccountKey(req.homeserver, userId) ?? undefined;
            const ownsPairing =
              paired &&
              requested &&
              (!key || key === requested) &&
              (status.pairing.session_state === 'ready'
                ? requested === previousKey
                : consentOwnsRoot(status, requested));
            if (status.config.state === 'invalid' || (paired && !ownsPairing)) {
              throw new DesktopHelperError(
                'ACCOUNT_ALREADY_PAIRED',
                'This Mac still has paired agents whose account could not be verified for this sign-in. Revoke access before switching accounts.'
              );
            }
            if (paired) previousKey = key = requested;
            requireNoKeyedState(key ?? requested);
            if (!multiAccount && !paired) {
              const sameOwner =
                status.pairing.session_state === 'ready' &&
                requested !== undefined &&
                requested === previousKey;
              if (status.config.state === 'ready' && !sameOwner) {
                // Revoking the last controller leaves browser settings on disk. Clear them before
                // login so a failed reset cannot leave the new owner bound to the old policy.
                await resetLegacyBrowserConfig(
                  accountClient(client, epoch, key),
                  status.config.revision
                );
              }
              // The pinned helper cannot release a modern binding when an empty root changes owners.
              fs.rmSync(legacyBindingFile, { force: true });
            }
          }
          const scoped = accountClient(client, epoch, key);
          if (req.replace && isBridgeRunning(previous)) await scoped.request('stop');
          const response = await scoped.request<{ account_key?: unknown }>(
            'login',
            {
              homeserver: req.homeserver,
              method: req.method,
              ...(userId ? { user_id: userId } : {}),
              ...(req.loginToken ? { login_token: req.loginToken } : {}),
              ...(req.replace !== undefined ? { replace: req.replace } : {}),
              ...(req.cloudflareAccess !== undefined
                ? { cloudflare_access: req.cloudflareAccess }
                : {}),
            },
            LOGIN_TIMEOUT_MS
          );
          if (
            multiAccount &&
            (!isDesktopAccountKey(response.account_key) || response.account_key !== key)
          ) {
            throw new DesktopHelperError(
              'INVALID_ACCOUNT',
              'Desktop Helper signed in to a different account.'
            );
          }
          if (req.replace && previousKey) {
            const wasManaged = loadConsent(options.userDataDir).managedLoginItem;
            clearAccountConsent(options.userDataDir, previousKey);
            restoreLoginItemIfUnused(wasManaged);
          }
          if (setupGeneration === generation) {
            setupAuth = {
              expiresAt: now() + SETUP_AUTH_TTL_MS,
              stage: 'pair_only',
              accountKey: key ?? statusAccountKey(latestStatus),
            };
          }
          return syncUi();
        }
      );
    },

    pair: (req: DesktopAccessPairRequest, accountKey) => {
      const requestedKey = accountKey ?? activeSetupAuth()?.accountKey;
      let generation = setupGeneration;
      return runAccountBridge(
        () => {
          if (!authorizePair(requestedKey)) return false;
          generation = ++setupGeneration;
          setupAuth = undefined;
          return true;
        },
        requestedKey,
        async (client, scoped, key): Promise<DesktopAccessPairResult> => {
          requireNoKeyedState(key);
          const current = await requireAccountStatus(client, key);
          const existedBefore = current.config.controllers.some(
            (c) =>
              c.user_id === req.controller.userId &&
              c.device_id === req.controller.deviceId &&
              c.ed25519 === req.controller.ed25519
          );
          await scoped.request('upsert_controller', {
            expected_revision: current.config.revision,
            controller: {
              user_id: req.controller.userId,
              device_id: req.controller.deviceId,
              ed25519: req.controller.ed25519,
            },
            allowed_requester_ids: req.allowedRequesterIds,
            allowed_agent_names: req.allowedAgentNames,
          });
          const after = await requireAccountStatus(client, key);
          const matched = after.config.controllers.find(
            (c) =>
              c.user_id === req.controller.userId &&
              c.device_id === req.controller.deviceId &&
              c.ed25519 === req.controller.ed25519
          );
          if (!matched)
            throw new DesktopHelperError('controller_missing', 'Upserted controller not found.');
          clearConsent(matched.controller_key, key);
          if (existedBefore && (isBridgeRunning(after) || isBridgeRunning(current))) {
            await revokeControllerGrants(
              scoped,
              matched.controller_key,
              after.shell.enabled || current.shell.enabled
            );
          }
          let res: {
            device_id?: string;
            device_ed25519?: string;
            verification?: string;
            confirmation_command?: string;
            agent_confirmation_command?: string;
          };
          try {
            res = await scoped.request('pair', {
              code: req.code,
              expected_revision: after.config.revision,
              controller_key: matched.controller_key,
              ...(req.cloudflareAccess !== undefined
                ? { cloudflare_access: req.cloudflareAccess }
                : {}),
            });
          } catch (error) {
            if (!existedBefore) {
              const rollbackStatus = latestSlot(key) ?? after;
              await scoped
                .request('remove_controller', {
                  expected_revision: rollbackStatus.config.revision,
                  controller_key: matched.controller_key,
                })
                .catch(() => undefined);
            }
            syncUi();
            throw error;
          }
          if (setupGeneration === generation) {
            setupAuth = {
              expiresAt: now() + SETUP_AUTH_TTL_MS,
              stage: 'finish',
              accountKey: key,
              controllerKey: matched.controller_key,
              newlyAdded: !existedBefore,
            };
          }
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
        }
      );
    },

    abortSetup: (controllerKey, accountKey) => {
      const auth = activeSetupAuth();
      const key = accountKey ?? auth?.accountKey;
      if (
        !auth ||
        auth.stage !== 'finish' ||
        auth.controllerKey !== controllerKey ||
        !matchesSetupAccount(key)
      ) {
        return Promise.resolve({ ok: false, code: 'NO_USER_GESTURE' });
      }
      setupAuth = undefined;
      if (!auth.newlyAdded) return Promise.resolve({ ok: true, value: syncUi() });
      return runAccountBridge(
        () => true,
        key,
        async (client, scoped, resolvedKey) => {
          const current = await requireAccountStatus(client, resolvedKey);
          await scoped.request('remove_controller', {
            expected_revision: current.config.revision,
            controller_key: controllerKey,
          });
          return syncUi();
        }
      );
    },

    finishSetup: (req: DesktopAccessFinishSetupRequest, accountKey) => {
      const auth = activeSetupAuth();
      const requestedKey = accountKey ?? auth?.accountKey;
      return runAccountBridge(
        () => authorizeFinishSetup(req.controllerKey, requestedKey),
        requestedKey,
        async (client, scoped, key) => {
          autoScreenRecordingUntil = -Infinity;
          await applyFinishSetup(policyContext(client, scoped, key), req);
          if (setupAuth === auth) setupAuth = undefined;
          await autoRequestNextPermission(client, latestSlot(key));
          return syncUi();
        }
      );
    },

    updateLimits: (req: DesktopAccessUpdateLimitsRequest, accountKey) =>
      runAccountBridge(consumeGesture, accountKey, async (client, scoped, key) => {
        const before = await requireAccountStatus(client, key);
        const ctx = policyContext(client, scoped, key);
        const hadNoGuiAppsBefore = before.config.allowed_app_ids.length === 0;
        const wasControllerFullBefore =
          req.controllerKey !== undefined && ctx.hasFullConsent(before, req.controllerKey);
        const shouldAutoRequest =
          hadNoGuiAppsBefore || (req.mode === 'full' && !wasControllerFullBefore);
        if (shouldAutoRequest) autoScreenRecordingUntil = -Infinity;
        await applyUpdateLimits(ctx, req);
        const after = latestSlot(key) ?? before;
        if (!getHelperSlots().some(([, slot]) => hasGuiControllers(slot))) {
          autoScreenRecordingUntil = -Infinity;
        } else if (shouldAutoRequest && after.config.allowed_app_ids.length > 0) {
          await autoRequestNextPermission(client, after);
        }
        return syncUi();
      }),

    removeController: (controllerKey, accountKey) =>
      runAccountBridge(consumeGesture, accountKey, async (client, scoped, key) => {
        clearConsent(controllerKey, key);
        const before = await requireAccountStatus(client, key);
        if (isBridgeRunning(before))
          await revokeControllerGrants(scoped, controllerKey, before.shell.enabled);
        const current = await requireAccountStatus(client, key);
        await scoped.request('remove_controller', {
          expected_revision: current.config.revision,
          controller_key: controllerKey,
        });
        if (!getHelperSlots().some(([, slot]) => hasGuiControllers(slot)))
          autoScreenRecordingUntil = -Infinity;
        return syncUi();
      }),

    revokeAccount: async (accountKey) =>
      consumeGesture() ? revokeAccess(accountKey) : { ok: false, code: 'NO_USER_GESTURE' },

    revokeAll: async () =>
      consumeGesture() ? revokeAccess() : { ok: false, code: 'NO_USER_GESTURE' },

    requestPermission: (permission: 'accessibility' | 'screen_recording') =>
      runBridge(consumeGesture, async (client) => {
        await requestPermissionInternal(client, permission);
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
        const id = req.approvalId ?? req.commandId;
        if (
          supportsMultiAccount() &&
          (!pending?.account_key ||
            (pending.approval_id ?? pending.command_id) !== id ||
            (accountKey === undefined
              ? getHelperSlots().length !== 1
              : pending.account_key !== accountKey))
        ) {
          throw new DesktopHelperError(
            'SHELL_APPROVAL_STALE',
            'This shell request is no longer awaiting approval.'
          );
        }
        const key = resolveAccount(accountKey ?? pending?.account_key);
        await accountClient(client, epoch, key).request('decide_shell', {
          ...(req.approvalId ? { approval_id: req.approvalId } : { command_id: req.commandId }),
          approved: req.approved,
          auto_approve_seconds: req.autoApproveSeconds ?? 0,
          ...(req.autoApproveUntilRevoked ? { auto_approve_until_revoked: true } : {}),
        });
        return syncUi();
      });
    },

    killShellHandle: (handleId, accountKey) =>
      runAccountBridge(consumeGesture, accountKey, async (_client, scoped) => {
        await scoped.request('kill_shell_handle', { handle: handleId });
        return syncUi();
      }),

    setBrowserConfig: (req: DesktopAccessSetBrowserConfigRequest, accountKey) =>
      runAccountBridge(consumeGesture, accountKey, async (client, scoped, key) => {
        const result = await applySetBrowserConfig(policyContext(client, scoped, key), req, {
          allowMode: !browserModeUnsupported,
        });
        if (result.modeFallback) browserModeUnsupported = true;
        else if (result.modeSent) browserModeUnsupported = false;
        return syncUi();
      }),

    browserConnect: (accountKey) =>
      runAccountBridge(consumeGesture, accountKey, async (_client, scoped) => {
        await scoped.request('browser_connect');
        return syncUi();
      }),

    browserDisconnect: (accountKey) =>
      runAccountBridge(consumeGesture, accountKey, async (_client, scoped) => {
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
