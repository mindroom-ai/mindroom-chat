import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { app, dialog, powerMonitor, shell } from 'electron';
import { tryDesktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import {
  hasActiveControlAuthority,
  hasDesktopGuiPolicy,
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
import { MEETING_SHUTDOWN_BLOCKED } from './meetingCaptureIpc';
import { createDesktopControlHud, type DesktopControlHudHandle } from './desktopControlHud';
import {
  DesktopBridgeProcess,
  DesktopHelperError,
  type DesktopBridgeExit,
  type DesktopHudFrame,
  type DesktopHelperResolution,
  type DesktopHelperRetirement,
} from './desktopBridgeProcess';
import {
  confirmsNoControllerGrants,
  confirmsNoShellGrants,
  hasControllerConfig,
  normalizeBrowserExtensionInstall,
  parseBrowserExtensionInstall,
} from './desktopBridgeStatus';
import { registerLiveDesktopCapture, type LiveCaptureProvider } from './liveDesktop';
import { NativeOverlayHud } from './nativeOverlayHud';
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

const incompleteRevoke = (message: string): DesktopHelperError =>
  new DesktopHelperError('REVOKE_INCOMPLETE', message);

type KnownPairing = {
  stage: 'finish' | 'abort';
  expiresAt: number;
  accountKey: string;
  controller: DesktopAccessControllerConfig;
  newlyAdded: boolean;
  warning?: string;
};
type SetupAuth =
  KnownPairing | { stage: 'login_or_pair' | 'pair_only'; expiresAt: number; accountKey: string };

type PendingRevocation = {
  accountKey: string;
  attempt?: Promise<DesktopHelperError | undefined>;
  warning?: DesktopHelperError;
};

const EXTENSION_UNAVAILABLE_MESSAGE =
  'Bundled browser extension is not available in this Desktop Helper.';
const unavailableExtension: DesktopAccessBrowserExtensionInstall = {
  extensionId: '',
  extensionDir: '',
  bundledVersion: null,
  installed: false,
  installedManifestBrowsers: [],
  syncError: null,
};

const isUnsupportedExtensionAction = (error: unknown): boolean =>
  error instanceof DesktopHelperError &&
  (['unknown_action', 'unsupported_action', 'not_supported', 'unsupported'].includes(error.code) ||
    (error.code === 'invalid_request' &&
      error.message === 'Native desktop action is unsupported.'));

export type DesktopAccessOptions = {
  platform?: NodeJS.Platform;
  arch?: string;
  userDataDir: string;
  configPath?: string;
  storagePath?: string;
  preload: string;
  nativeOverlayPath?: string;
  nativeBinaryPath?: string;
  nativeIconPath?: string;
  isQuitting: () => boolean;
  relaunchBlocked?: () => Promise<boolean>;
  releaseIdleMeeting?: () => Promise<boolean>;
  onBeforeRelaunch?: () => void;
  getMainWindow?: () => Electron.BrowserWindow | undefined;
  liveCapture?: LiveCaptureProvider;
  resolution: DesktopHelperResolution;
  isTestHelper?: boolean;
  enableLoginItem?: boolean;
  now?: () => number;
  isTrustedAccessibilityClient?: () => boolean;
  getScreenMediaAccessStatus?: () => string;
  openExternal?: (url: string) => Promise<void>;
  openPath?: (targetPath: string) => Promise<string>;
  readInstalledApps?: () => Promise<InstalledMacApp[]>;
  createBridgeProcess?: (callbacks: {
    onHudFrame: (frame: DesktopHudFrame) => void;
    onOverlayReady: () => void;
    onStatus: (status: DesktopAccessDeviceStatus) => void;
    onTransportLoss: (retirement: DesktopHelperRetirement) => void;
    onExit: (info: DesktopBridgeExit) => void;
  }) => DesktopBridgeClient;
  createControlHud?: (options: {
    onWindows: (ids: number[]) => void;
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
  const openExternal = options.openExternal ?? ((url) => shell.openExternal(url));
  const openPath = options.openPath ?? ((targetPath) => shell.openPath(targetPath));
  const readApps =
    options.readInstalledApps ??
    (() => (platform === 'darwin' ? scanInstalledMacApps() : Promise.resolve([])));

  let gestureAt = -Infinity;
  let shellGestureAt = -Infinity;
  let setupAuth: SetupAuth | undefined;
  const knownPairing = () => (setupAuth && 'controller' in setupAuth ? setupAuth : undefined);
  let setupGeneration = 0;
  let setupWork: Promise<DesktopResult<unknown>> | undefined;
  let helperError: string | null = null;
  let latestStatus: DesktopAccessDeviceStatus | null = null;
  let stopped = false;
  let stopPromise: Promise<void> | undefined;
  let browserExtensionSynced = false;
  let browserExtensionUnsupported = false;
  let browserExtensionStatus: DesktopAccessBrowserExtensionInstall | undefined;
  let extensionHelperGeneration = 0;
  let pendingExtension:
    | {
        install: boolean;
        result: Promise<DesktopAccessBrowserExtensionInstall | null>;
      }
    | undefined;
  let revocationEpoch = 0;
  let stopControlEpoch = 0;
  let stopsInProgress = 0;
  const captureStopEpoch = () => (stopsInProgress === 0 ? stopControlEpoch : undefined);
  const startupGrantFences = new Set<() => Promise<void>>();
  // An undefined key fences the entire device; retain completed epochs for in-flight requests.
  const revocations = new Map<string | undefined, { epoch: number; active: boolean }>();
  const pendingRevocations = new Map<string, PendingRevocation>();
  let upsertRevocation: { key: string; attempt?: PendingRevocation['attempt'] } | undefined;
  const revocationId = (accountKey: string, controllerKey: string) =>
    JSON.stringify([accountKey, controllerKey]);
  const accountStorage = path.join(storagePath, 'accounts');
  const hasSavedState = (consent = loadConsent(options.userDataDir)): boolean =>
    hasAnyConsent(consent) || fs.existsSync(accountStorage);
  const getHelperSlots = () => Object.entries(latestStatus?.accounts ?? {});
  const latestSlot = (key: string): DesktopAccessHelperStatus | null =>
    latestStatus?.accounts[key] ?? null;

  const usesBrowserExtension = (slot: DesktopAccessHelperStatus | null): boolean =>
    slot?.browser?.configured === true && slot.browser.mode === 'extension';
  const isExtensionModeEnabled = (): boolean =>
    getHelperSlots().some(([, slot]) => usesBrowserExtension(slot));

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
  let overlay: NativeOverlayHud | undefined;
  let retiringOverlay: Promise<void> | undefined;
  let transportStop: (DesktopHelperRetirement & { control: boolean }) | undefined;
  let controlWindows: number[] = [];
  let locked = false;
  const syncOverlay = () => {
    if (!overlay) return;
    const grants = new Set<string>();
    if (!locked && !stopsInProgress && !revocations.get(undefined)?.active && !stopPromise) {
      for (const [key, status] of getHelperSlots()) {
        if (
          !revocations.get(key)?.active &&
          hasActiveControlAuthority({
            availability: options.resolution.availability,
            helperRunning: Boolean(bridge?.isRunning()),
            status,
          })
        )
          grants.add(key);
      }
    }
    overlay.update(grants);
  };
  const lock = () => {
    locked = true;
    syncOverlay();
  };
  const unlock = () => {
    locked = false;
    syncOverlay();
  };
  if (platform === 'darwin' && options.nativeOverlayPath) {
    powerMonitor.on('lock-screen', lock);
    powerMonitor.on('unlock-screen', unlock);
  }
  const hudOptions = {
    onWindows: (ids: number[]) => {
      controlWindows = ids;
      overlay?.setControlWindows(ids);
    },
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
      syncOverlay();
      controlHud?.update(snapshot, transportStop?.control);
    } catch (error) {
      console.warn('[desktop control HUD] Could not update:', error);
    }
  };

  const buildSnapshot = (): DesktopAccessSnapshot => {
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
    const helperRunning = !stopped && Boolean(bridge?.isRunning());
    return {
      availability: options.resolution.availability,
      helperRunning,
      helperError:
        knownPairing()?.warning ??
        Array.from(pendingRevocations.values()).find((entry) => entry.warning)?.warning?.message ??
        helperError,
      helperVersion: latestStatus?.device.helper.version ?? null,
      hostname: latestStatus?.device.hostname ?? os.hostname(),
      computer_name: latestStatus?.device.computer_name,
      platform: latestStatus?.device.platform ?? platform,
      accounts,
      accountsKnown: latestStatus !== null || !hasSavedState(consent),
      permissions,
      relaunchRequired,
      browserExtension: (helperRunning && browserExtensionStatus) || unavailableExtension,
      browserExtensionPeer: latestStatus?.device.extensionPeer ?? null,
    };
  };

  const syncUi = (): DesktopAccessSnapshot => {
    const snapshot = buildSnapshot();
    if (stopped || stopPromise) return snapshot;
    tray.sync(snapshot);
    syncControlHud(snapshot);
    shellWindow.syncPending(selectPendingShellApproval(snapshot));
    options.onStatusChange(snapshot);
    return snapshot;
  };

  const acceptStatus = (next: DesktopAccessDeviceStatus, prune = true): void => {
    if (stopped || latestStatus === next) return;
    const previous = latestStatus;
    latestStatus = next;
    helperError = null;
    if (!prune) return;
    try {
      pruneConsentForStatus(next, previous);
    } catch (error) {
      // A disk write failure must not interrupt delivery of the helper's status or RPC response.
      helperError = error instanceof Error ? error.message : String(error);
    }
  };

  let live: ReturnType<typeof registerLiveDesktopCapture> | undefined;
  const liveReadinessChanged = () => {
    live?.check();
    if (!stopped && !stopPromise) options.onStatusChange(buildSnapshot());
  };
  const retireHelper = (unexpected: boolean) => {
    live?.close();
    overlay?.dispose();
    retiringOverlay = overlay?.waitForExit();
    overlay = undefined;
    // Live grants belong to this generation; recovery only reconnects the transport.
    pendingRevocations.clear();
    latestStatus = null;
    extensionHelperGeneration += 1;
    browserExtensionStatus = undefined;
    browserExtensionSynced = false;
    browserExtensionUnsupported = false;
    devicePermissions.cancelAutoAdvance();
    if (unexpected)
      helperError = transportStop
        ? 'MindRoom Desktop Helper disconnected unexpectedly.'
        : 'MindRoom Desktop Helper exited unexpectedly.';
    if (stopped) return;
    syncUi();
  };
  const bridgeCallbacks = {
    onTransportLoss: (retirement: DesktopHelperRetirement) => {
      // Keep only an emergency Stop route, never authority from the last status.
      const control = getHelperSlots().some(
        ([, slot]) => slot.bridge.state === 'control' || slot.bridge.active_action !== null
      );
      transportStop = { ...retirement, control };
      if (stopsInProgress || isRevoking()) retirement.terminate();
      retireHelper(true);
    },
    onOverlayReady: () => {
      if (!bridge || platform !== 'darwin' || stopped || stopPromise) return;
      overlay?.dispose();
      overlay = new NativeOverlayHud(
        (...args) => bridge.request(...args),
        options.nativeOverlayPath,
        controlWindows,
        liveReadinessChanged
      );
    },
    onHudFrame: (frame: DesktopHudFrame) => {
      if (stopped) return;
      if (frame.type === 'overlay') overlay?.command(frame.account_key, frame.command);
      else controlHud?.setYielding(frame.account_key, frame.yielding);
    },
    onLiveDesktop: (event: Record<string, unknown>) => live?.host(event),
    onStatus: (next: DesktopAccessDeviceStatus) => {
      if (stopped) return;
      acceptStatus(next);
      live?.check();
      syncUi();
      void syncBrowserExtension().catch(() => undefined);
      devicePermissions.maybeAdvance(bridge, syncUi);
    },
    onExit: ({ unexpected, wasReady }: DesktopBridgeExit) => {
      if (transportStop) {
        transportStop = undefined;
        syncUi();
      } else retireHelper(unexpected);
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
          testHomeDir: isTestHelper ? testBridgeDir : undefined,
          ...bridgeCallbacks,
        }))
      : undefined;

  const isRevoking = (): boolean => [...revocations.values()].some(({ active }) => active);

  const syncBrowserExtension = async (
    mode: 'inspect' | 'install' | 'force' | 'repair' = 'inspect'
  ): Promise<DesktopAccessBrowserExtensionInstall> => {
    if (
      !bridge ||
      stopped ||
      stopPromise ||
      !bridge.supportsBrowserExtensionInstall() ||
      isRevoking()
    ) {
      return unavailableExtension;
    }
    const generation = extensionHelperGeneration;
    const epoch = revocationEpoch;
    const isCurrent = () =>
      !stopped &&
      !stopPromise &&
      bridge.isRunning() &&
      generation === extensionHelperGeneration &&
      epoch === revocationEpoch;
    // Passive status updates must not launch a writer while an account is starting.
    const shouldInstall = () => mode === 'force' || (mode === 'install' && !browserExtensionSynced);
    const repair = mode === 'repair';

    // Connect waits for earlier staging work but always needs a fresh inspection.
    while (pendingExtension) {
      const pending = pendingExtension;
      const status = await pending.result;
      if (!isCurrent()) return unavailableExtension;
      if (!repair && status && (pending.install || !shouldInstall())) return status;
    }
    if (browserExtensionUnsupported) return unavailableExtension;
    const install = shouldInstall();
    if (!repair && !install && browserExtensionStatus?.extensionDir) return browserExtensionStatus;
    const result = (async () => {
      let status: DesktopAccessBrowserExtensionInstall | null = null;
      let write = install;
      try {
        const inspected = await bridge.request<unknown>('inspect_browser_extension', {});
        if (!isCurrent()) return null;
        const inspection = parseBrowserExtensionInstall(inspected, 'inspect_browser_extension');
        if (repair && !inspection) return null;
        status = inspection?.status ?? unavailableExtension;
        if (repair && inspection?.canRepairRegistrations) write = true;
        const { extensionDir } = status;
        if (write && extensionDir) {
          // Released helpers replace the destination wholesale. Keep the old installer's guard
          // until the RPC enforces it, using the helper's current path rather than a cached one.
          const target = fs.lstatSync(extensionDir, { throwIfNoEntry: false });
          if (target?.isSymbolicLink()) {
            throw new Error(
              `Extension install directory must not be a symbolic link: ${extensionDir}`
            );
          }
          if (target && !target.isDirectory()) {
            throw new Error(`Extension install directory is not a directory: ${extensionDir}`);
          }
          const installed = await bridge.request<unknown>('install_browser_extension', {});
          status =
            normalizeBrowserExtensionInstall(installed, 'install_browser_extension') ??
            unavailableExtension;
        }
      } catch (error) {
        // An inconclusive Connect probe does not invalidate the staged copy.
        if (!isCurrent() || (repair && !status)) return null;
        browserExtensionUnsupported = isUnsupportedExtensionAction(error);
        status = browserExtensionUnsupported
          ? unavailableExtension
          : {
              ...(status ?? unavailableExtension),
              installed: repair && browserExtensionSynced && status?.installed === true,
              syncError: error instanceof Error ? error.message : String(error),
            };
      }
      if (!isCurrent()) return null;
      browserExtensionStatus = status;
      if (write) {
        // A failed repair can keep the prior staging latch, but cannot set it.
        browserExtensionSynced =
          status.installed && (!status.syncError || (repair && browserExtensionSynced));
      }
      syncUi();
      return status;
    })().finally(() => {
      pendingExtension = undefined;
    });
    pendingExtension = { install, result };
    return (await result) ?? unavailableExtension;
  };

  const consumeGesture = (): boolean => {
    if (now() - gestureAt > GESTURE_WINDOW_MS) return false;
    gestureAt = -Infinity;
    return true;
  };

  if (platform === 'darwin' && bridge && options.liveCapture && options.getMainWindow) {
    live = registerLiveDesktopCapture({
      bridge,
      capture: options.liveCapture,
      getMainWindow: options.getMainWindow,
      overlayReady: (account) => overlay?.liveReady(account) === true,
      consumeGesture: () =>
        !stopped && !stopPromise && stopsInProgress === 0 && !isRevoking() && consumeGesture(),
    });
  }

  const consumeDecisionGesture = (): boolean => {
    if (now() - shellGestureAt > GESTURE_WINDOW_MS) return false;
    shellGestureAt = -Infinity;
    return true;
  };

  const activeSetupAuth = (): SetupAuth | undefined =>
    setupAuth && now() <= setupAuth.expiresAt ? setupAuth : undefined;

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

  let automaticRecoveryBlocked = false;
  let helperConnection: Promise<DesktopBridgeClient> | undefined;
  const connectHelper = (
    mode: 'automatic' | 'reconnect' | 'explicit' | 'startup'
  ): Promise<DesktopBridgeClient> | undefined => {
    if (!bridge || stopped || stopPromise) return undefined;
    const automatic = mode === 'automatic';
    if (!helperConnection) {
      const launch = !bridge.isRunning();
      if (!launch && latestStatus && mode !== 'startup') return Promise.resolve(bridge);
      if (automatic && automaticRecoveryBlocked) return undefined;
      if (launch && (automatic || mode === 'reconnect') && !hasSavedState()) return undefined;

      // A crash-triggered launch and a passive status read share one recovery attempt.
      if (launch && automatic) automaticRecoveryBlocked = true;
      helperConnection = (async () => {
        if (launch && (transportStop || retiringOverlay)) {
          await Promise.all([transportStop?.untilExit, retiringOverlay]);
          retiringOverlay = undefined;
          if (stopPromise || stopped)
            throw new DesktopHelperError('helper_stopped', 'Desktop helper stopped.');
        }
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
    fn: (client: DesktopBridgeClient) => Promise<T>
  ): Promise<DesktopResult<T>> => {
    if (stopPromise) return { ok: false, code: 'APP_STOPPING' };
    if (!authorize()) return { ok: false, code: 'NO_USER_GESTURE' };
    try {
      const client = await requireBridge();
      guardNotStopping();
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
    if (!status) throw new DesktopHelperError('invalid_status', 'Helper returned no status.');
    return status;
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
    let pending = client.request<T & { status?: DesktopAccessDeviceStatus }>(
      action,
      parameters,
      timeoutMs
    );
    if (action === 'start' && live) {
      liveReadinessChanged();
      pending = pending.finally(liveReadinessChanged);
    }
    const result = await pending;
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
    key: string
  ): DesktopAccountClient => ({
    request: async <T>(action: string, params?: Record<string, unknown>, timeoutMs?: number) => {
      guardNotStopping();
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
      if (stopEpoch !== stopControlEpoch) return;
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

  const stopAccount = async (client: DesktopBridgeClient, accountKey: string): Promise<void> => {
    try {
      await requestForAccount(client, accountKey, 'stop');
    } catch (error) {
      if (!(error instanceof DesktopHelperError && error.code === 'not_running')) throw error;
    }
  };

  const publishHelperError = (message: string): void => {
    helperError = message;
    try {
      if (stopPromise) console.warn('[desktop access]', message);
      else syncUi();
    } catch (error) {
      console.warn('[desktop access] Could not publish cleanup status:', error);
    }
  };

  const revokeControllerGrants = (
    client: DesktopBridgeClient,
    accountKey: string,
    controllerKey: string,
    revokeShell: boolean
  ): Promise<DesktopHelperError | undefined> => {
    const id = revocationId(accountKey, controllerKey);
    const existing = pendingRevocations.get(id);
    if (existing?.attempt) return existing.attempt;
    if (existing?.warning) return Promise.reject(existing.warning);
    const entry: PendingRevocation = { accountKey };
    pendingRevocations.set(id, entry);
    const isCurrent = () => pendingRevocations.get(id) === entry && client.isRunning();
    entry.attempt = (async () => {
      const params = { controller_key: controllerKey };
      const results = await Promise.allSettled([
        requestForAccount(client, accountKey, 'revoke_control', params),
        ...(revokeShell ? [requestForAccount(client, accountKey, 'revoke_shell', params)] : []),
      ]);
      const failures = results.filter((result) => result.status === 'rejected');
      if (!failures.length || !isCurrent()) return;
      const fresh = await fetchStatus(client).catch(() => null);
      if (!isCurrent() || confirmsNoControllerGrants(fresh?.accounts[accountKey], controllerKey))
        return;
      const message = `Could not confirm revocation of computer access: ${failures.map(({ reason }) => errorMessage(reason)).join('; ')}`;
      try {
        await stopAccount(client, accountKey).catch(async (error: unknown) => {
          if (!(error instanceof DesktopHelperError && error.code === 'busy')) throw error;
          await delay(250);
          if (isCurrent()) await stopAccount(client, accountKey);
        });
      } catch (error) {
        if (isCurrent()) {
          entry.warning = incompleteRevoke(
            `${message} Account stop failed: ${errorMessage(error)} (old access may still be active).`
          );
          publishHelperError(entry.warning.message);
          throw entry.warning;
        }
      }
      publishHelperError(message);
      // The fallback fenced live access, but the re-pair that needed it must fail.
      return incompleteRevoke(message);
    })().finally(() => {
      delete entry.attempt;
      if (!entry.warning && pendingRevocations.get(id) === entry) pendingRevocations.delete(id);
    });
    if (upsertRevocation?.key === id) upsertRevocation.attempt = entry.attempt;
    return entry.attempt;
  };

  const clearRevocations = (accountKey?: string): void => {
    for (const [id, entry] of pendingRevocations) {
      if (accountKey === undefined || entry.accountKey === accountKey)
        pendingRevocations.delete(id);
    }
  };

  const pruneConsentForStatus = (
    status: DesktopAccessDeviceStatus,
    previous: DesktopAccessDeviceStatus | null
  ): void => {
    for (const [accountKey, slot] of Object.entries(status.accounts)) {
      const { wasManaged, prunedKeys } = pruneStaleConsent(options.userDataDir, accountKey, slot);
      if (bridge?.isRunning()) {
        const prior = previous?.accounts[accountKey];
        for (const key of prunedKeys) {
          const revokeShell =
            !confirmsNoShellGrants(slot, key) ||
            (prior !== undefined && !confirmsNoShellGrants(prior, key));
          if (!revokeShell && !isBridgeRunning(slot) && confirmsNoControllerGrants(slot, key))
            continue;
          void revokeControllerGrants(bridge, accountKey, key, revokeShell).catch(
            (error: unknown) => console.warn('[desktop access] Revocation incomplete:', error)
          );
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

  const policyContext = (
    scoped: DesktopAccountClient,
    client: DesktopBridgeClient,
    key: string,
    stopEpoch: number | undefined
  ): PolicyContext => {
    const epoch = revocationEpoch;
    return {
      client: scoped,
      grantClient: startupGrantClient(client, scoped, key, stopEpoch),
      startBridge: async () => {
        guardAccount(epoch, key);
        if (usesBrowserExtension(latestSlot(key))) await syncBrowserExtension('install');
        await scoped.request('start');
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
      saveFullConsent: (controllerKey, status, agentName) => {
        guardNotStopping();
        saveFullConsent(key, controllerKey, status, agentName);
      },
      clearConsent: (controllerKey) => clearConsent(controllerKey, key),
    };
  };

  const revokeActiveControl = async (): Promise<DesktopAccessSnapshot> => {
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
  };

  const stopActiveControl = async (): Promise<DesktopAccessSnapshot> => {
    live?.close();
    stopControlEpoch += 1;
    stopsInProgress += 1;
    syncOverlay();
    try {
      if (transportStop) {
        transportStop.terminate();
        await transportStop.untilExit;
        return syncUi();
      }
      return await revokeActiveControl();
    } finally {
      stopsInProgress -= 1;
      syncOverlay();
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
    if (stopPromise) return { ok: false, code: 'APP_STOPPING' };
    const staged = knownPairing();
    const inProgress =
      accountKey === undefined
        ? isRevoking()
        : revocations.get(undefined)?.active || revocations.get(accountKey)?.active;
    if (inProgress) return { ok: false, code: 'REVOKE_IN_PROGRESS' };
    transportStop?.terminate();
    const revocation = { epoch: ++revocationEpoch, active: true };
    live?.close(accountKey);
    revocations.set(accountKey, revocation);
    syncOverlay();
    if (!accountKey || setupAuth?.accountKey === accountKey) {
      if (staged) staged.stage = 'abort';
      else setupAuth = undefined;
    }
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
      let fenced = false;
      try {
        if (accountKey === undefined) {
          await requestWithStatus(client, 'stop', { all: true });
          fenced = true;
        } else if (latestSlot(accountKey)) {
          await stopAccount(client, accountKey);
          fenced = true;
        }
      } catch (error) {
        failure ??= error;
      }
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
      if (failure === undefined && fenced) {
        clearRevocations(accountKey);
        if (setupAuth === staged && (!accountKey || staged?.accountKey === accountKey))
          setupAuth = undefined;
      }
      const snapshot = syncUi();
      return failure === undefined ? { ok: true, value: snapshot } : toError(failure);
    } catch (error) {
      helperError = error instanceof Error ? error.message : String(error);
      syncUi();
      return toError(error);
    } finally {
      revocation.active = false;
      syncOverlay();
    }
  };

  const rollbackSetup = async (
    auth: KnownPairing,
    cause?: DesktopHelperError,
    stopOnTimeout = false
  ): Promise<DesktopResult<DesktopAccessSnapshot>> => {
    auth.stage = 'abort';
    const { accountKey, controller, newlyAdded } = auth;
    const key = controller.controller_key;
    const epoch = revocationEpoch;
    const failures: string[] = [];
    let fallback: DesktopHelperError | undefined;
    try {
      clearConsent(key, accountKey);
    } catch (error) {
      failures.push(errorMessage(error));
    }
    try {
      // Do not launch a helper just to clean up during quit.
      const client = bridge?.isRunning() ? bridge : stopPromise ? undefined : await requireBridge();
      guardAccount(epoch, accountKey);
      if (!client && newlyAdded)
        throw new Error('The helper exited before the controller could be removed.');
      if (client) {
        const id = revocationId(accountKey, key);
        const pending = pendingRevocations.get(id);
        const slot = latestSlot(accountKey);
        try {
          const startMayBePending = stopOnTimeout && cause?.code === 'timeout';
          if (startMayBePending || (!cause && pending?.warning && !pending.attempt)) {
            // A pending start can look stopped. Fence it before requesting the removal revision.
            await stopAccount(client, accountKey).then(
              () => clearRevocations(accountKey),
              (error: unknown) => {
                const warning = incompleteRevoke(
                  `Account stop failed: ${errorMessage(error)} (old access may still be active).`
                );
                if (client.isRunning()) pendingRevocations.set(id, { accountKey, warning });
                throw warning;
              }
            );
          } else if (pending || !confirmsNoControllerGrants(slot ?? undefined, key)) {
            fallback = await revokeControllerGrants(
              client,
              accountKey,
              key,
              !confirmsNoShellGrants(slot ?? undefined, key)
            );
          }
        } catch (error) {
          failures.push(errorMessage(error));
        }
        if (newlyAdded) {
          const fresh = (await fetchStatus(client)).accounts[accountKey];
          guardAccount(epoch, accountKey);
          if (!fresh || !hasControllerConfig(fresh))
            throw new Error('Could not read the controller removal revision.');
          const installed = fresh.config.controllers.find((entry) => entry.controller_key === key);
          if (installed) {
            if (
              !matchesController(installed, controller) ||
              installed.pairing_id !== controller.pairing_id
            ) {
              throw new Error('The controller pairing changed; its replacement was not removed.');
            }
            await requestForAccount(client, accountKey, 'remove_controller', {
              expected_revision: fresh.config.revision,
              controller_key: key,
            });
          }
        }
      }
    } catch (error) {
      failures.push(errorMessage(error));
    }
    if (failures.length) {
      if (fallback) failures.unshift(fallback.message);
      const message = `${cause ? `${cause.message} ` : ''}Setup cleanup was incomplete: ${failures.join('; ')}`;
      auth.warning = message;
      publishHelperError(message);
      return { ok: false, code: 'SETUP_CLEANUP_INCOMPLETE', message };
    }
    if (setupAuth === auth) setupAuth = undefined;
    if (helperError === auth.warning) helperError = null;
    return cause
      ? { ok: false, code: 'SETUP_ROLLED_BACK', message: cause.message }
      : { ok: true, value: syncUi() };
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
      if (stopPromise) return;
      const stopEpoch = captureStopEpoch();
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
        const client = await requireBridge('startup');
        if (epoch === revocationEpoch && isExtensionModeEnabled()) {
          await syncBrowserExtension('install');
        }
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
              await reapplyConsentedGrants(
                startupGrantClient(client, scoped, key, stopEpoch),
                latestSlot(key) ?? slot,
                loadConsent(options.userDataDir),
                key
              );
            })
          );
          failure ??= results.find((entry) => entry.status === 'rejected');
        }
        if (failure) throw failure.reason;
      } catch (error) {
        helperError = error instanceof Error ? error.message : String(error);
      }
      await syncBrowserExtension();
      syncUi();
    },

    stop(): Promise<void> {
      live?.close();
      stopPromise ??= (async () => {
        overlay?.update(new Set());
        if (platform === 'darwin' && options.nativeOverlayPath) {
          powerMonitor.off('lock-screen', lock);
          powerMonitor.off('unlock-screen', unlock);
        }
        devicePermissions.cancelAutoAdvance();
        try {
          // Finish any submitted RPC, then roll back an uncommitted setup while the helper is alive.
          await setupWork;
          const auth = knownPairing();
          if (auth) await rollbackSetup(auth);
        } catch (error) {
          console.warn('[desktop access] Setup cleanup during quit failed:', error);
        } finally {
          if (transportStop) await transportStop.untilExit;
          stopped = true;
          pendingRevocations.clear();
          latestStatus = null;
          setupAuth = undefined;
          try {
            overlay?.dispose();
            overlay = undefined;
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
      await syncBrowserExtension(isExtensionModeEnabled() ? 'install' : 'inspect');
      return { ok: true, value: buildSnapshot() };
    },

    getShellApproval: () => Promise.resolve({ ok: true, value: shellWindow.pending() }),

    // The renderer calls this on the consent click, before it waits for the agent's setup offer,
    // which may take longer than a click counts for.
    async beginSetup(accountKey): Promise<DesktopResult<void>> {
      if (stopPromise || setupWork) return { ok: false, code: 'SETUP_IN_PROGRESS' };
      if (!consumeGesture()) return { ok: false, code: 'NO_USER_GESTURE' };
      const auth = knownPairing();
      if (auth) {
        if (auth.stage === 'finish' && activeSetupAuth())
          return { ok: false, code: 'SETUP_IN_PROGRESS' };
        const result = await trackSetupWork(rollbackSetup(auth));
        return result.ok
          ? {
              ok: false,
              code: 'SETUP_RECOVERED',
              message: 'Previous setup was cleaned up. Start pairing again.',
            }
          : result;
      }
      try {
        guardAccount(revocationEpoch, accountKey);
      } catch (error) {
        return toError(error);
      }
      setupGeneration += 1;
      setupAuth = { expiresAt: now() + SETUP_AUTH_TTL_MS, stage: 'login_or_pair', accountKey };
      return { ok: true, value: undefined };
    },

    login: (req: DesktopAccessLoginRequest, key) => {
      const epoch = revocationEpoch;
      let generation = setupGeneration;
      return runBridge(
        () => {
          if (setupWork || knownPairing() || !authorizeLogin(key)) return false;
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
          if (!stopPromise && setupGeneration === generation) {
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
      const work = runAccountBridge(
        () => {
          if (!authorizePair(accountKey) || knownPairing()) return false;
          setupGeneration += 1;
          setupAuth = undefined;
          return true;
        },
        accountKey,
        async (scoped, client): Promise<DesktopAccessPairResult> => {
          const pending = [...pendingRevocations.values()].filter(
            (entry) => entry.accountKey === accountKey
          );
          if (pending.length) {
            if (pending.some((entry) => entry.attempt !== undefined))
              throw incompleteRevoke('Computer access revocation is still in progress.');
            await stopAccount(client, accountKey).catch((error: unknown) => {
              throw incompleteRevoke(
                `${pending[0]?.warning?.message ?? ''} Recovery failed: ${errorMessage(error)}`
              );
            });
            clearRevocations(accountKey);
            helperError = null;
            syncUi();
            throw new DesktopHelperError(
              'REVOKE_RECOVERED',
              'Old computer access was stopped. Start pairing again.'
            );
          }
          const current = requireAccountStatus(accountKey);
          const controller = {
            user_id: req.controller.userId,
            device_id: req.controller.deviceId,
            ed25519: req.controller.ed25519,
          };
          const previous = current.config.controllers.find(
            (entry) =>
              entry.user_id === controller.user_id && entry.device_id === controller.device_id
          );
          const oldKey = previous?.controller_key;
          // An upsert can publish stale-consent pruning before its reply resolves.
          const observing: typeof upsertRevocation = oldKey
            ? { key: revocationId(accountKey, oldKey) }
            : undefined;
          upsertRevocation = observing;
          const upsert = await requestForAccount(client, accountKey, 'upsert_controller', {
            expected_revision: current.config.revision,
            controller,
            allowed_requester_ids: req.allowedRequesterIds,
            allowed_agent_names: req.allowedAgentNames,
          }).finally(() => {
            upsertRevocation = undefined;
          });
          const after = upsert.status
            ? upsert.status.accounts[accountKey]
            : requireAccountStatus(accountKey);
          const matched = after?.config.controllers.find((entry) =>
            matchesController(entry, controller)
          );
          if (!after || !matched)
            throw new DesktopHelperError('controller_missing', 'Upserted controller not found.');
          const auth: KnownPairing = {
            stage: 'abort',
            expiresAt: now() + SETUP_AUTH_TTL_MS,
            accountKey,
            controller: matched,
            newlyAdded: !previous,
          };
          setupAuth = auth;
          try {
            if (oldKey && oldKey !== matched.controller_key) clearConsent(oldKey, accountKey);
            clearConsent(matched.controller_key, accountKey);
            if (oldKey) {
              const warning = await (observing?.attempt ??
                (!confirmsNoControllerGrants(current, oldKey) ||
                !confirmsNoControllerGrants(after, oldKey)
                  ? revokeControllerGrants(
                      client,
                      accountKey,
                      oldKey,
                      !confirmsNoShellGrants(current, oldKey) ||
                        !confirmsNoShellGrants(after, oldKey)
                    )
                  : undefined));
              if (warning) throw warning;
            }
            if (
              Array.from(pendingRevocations.values()).some(
                (entry) => entry.accountKey === accountKey
              )
            ) {
              throw incompleteRevoke('Computer access revocation is still unresolved.');
            }
            const res = await scoped.request<{
              device_id?: string;
              device_ed25519?: string;
              verification?: string;
              confirmation_command?: string;
              agent_confirmation_command?: string;
            }>('pair', {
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
            const cause =
              error instanceof DesktopHelperError
                ? error
                : new DesktopHelperError('INTERNAL_ERROR', errorMessage(error));
            if (setupAuth === auth) {
              const result = await rollbackSetup(auth, cause);
              if (!result.ok && result.code === 'SETUP_CLEANUP_INCOMPLETE')
                throw new DesktopHelperError(cause.code, result.message ?? result.code);
            }
            throw cause;
          }
        }
      );
      return trackSetupWork(work);
    },

    abortSetup: async (controllerKey, accountKey) => {
      if (stopPromise || setupWork) return { ok: false, code: 'SETUP_IN_PROGRESS' };
      const auth = activeSetupAuth();
      if (
        !auth ||
        !('controller' in auth) ||
        auth.controller.controller_key !== controllerKey ||
        auth.accountKey !== accountKey
      ) {
        return { ok: false, code: 'NO_USER_GESTURE' };
      }
      return trackSetupWork(rollbackSetup(auth));
    },

    finishSetup: async (req: DesktopAccessFinishSetupRequest, accountKey) => {
      if (stopPromise) return { ok: false, code: 'APP_STOPPING' };
      if (setupWork) return { ok: false, code: 'SETUP_IN_PROGRESS' };
      const epoch = revocationEpoch;
      const stopEpoch = captureStopEpoch();
      const clicked = consumeGesture();
      const auth = knownPairing();
      const matching =
        auth?.accountKey === accountKey && auth.controller.controller_key === req.controllerKey;
      const staged = matching && auth.stage === 'finish' && activeSetupAuth() ? auth : undefined;
      if (!matchesSetupAccount(accountKey) || (!staged && (matching || !clicked))) {
        return { ok: false, code: 'NO_USER_GESTURE' };
      }
      const work = runAccountBridge(
        () => true,
        accountKey,
        async (scoped, client) => {
          guardAccount(epoch, accountKey);
          if (staged) {
            const target = requireAccountStatus(accountKey).config.controllers.find(
              (entry) => entry.controller_key === req.controllerKey
            );
            if (
              !target ||
              !matchesController(target, staged.controller) ||
              target.pairing_id !== staged.controller.pairing_id
            ) {
              throw new DesktopHelperError(
                'SETUP_SUPERSEDED',
                'The controller pairing changed during setup.'
              );
            }
          }
          devicePermissions.cancelAutoAdvance();
          const ctx = policyContext(scoped, client, accountKey, stopEpoch);
          const consentStatus = await applyFinishSetup(ctx, req);
          guardNotStopping();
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
          if (staged && setupAuth === staged) setupAuth = undefined;
          return snapshot;
        }
      )
        .catch((error: unknown) => toError<DesktopAccessSnapshot>(error))
        .then((result) =>
          !result.ok && staged
            ? rollbackSetup(
                staged,
                new DesktopHelperError(result.code, result.message ?? result.code),
                true
              )
            : result
        );
      return trackSetupWork(work);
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
        live?.close(accountKey);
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
        const auth = knownPairing();
        live?.close(accountKey);
        clearConsent(controllerKey, accountKey);
        const before = requireAccountStatus(accountKey);
        let revocationError: string | undefined;
        let fallback: DesktopHelperError | undefined;
        if (isBridgeRunning(before) || !confirmsNoControllerGrants(before, controllerKey)) {
          try {
            fallback = await revokeControllerGrants(
              client,
              accountKey,
              controllerKey,
              !confirmsNoShellGrants(before, controllerKey)
            );
          } catch (error) {
            revocationError = errorMessage(error);
          }
        }
        try {
          await scoped.request('remove_controller', {
            expected_revision: requireAccountStatus(accountKey).config.revision,
            controller_key: controllerKey,
          });
        } catch (error) {
          const revoke = revocationError ?? fallback?.message;
          if (!revoke) throw error;
          throw incompleteRevoke(`${revoke} Controller removal failed: ${errorMessage(error)}`);
        }
        if (
          setupAuth === auth &&
          auth?.accountKey === accountKey &&
          auth.controller.controller_key === controllerKey
        )
          setupAuth = undefined;
        if (revocationError) throw incompleteRevoke(revocationError);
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

    async checkDirectCapture(): Promise<DesktopResult<void>> {
      if (!consumeGesture()) return { ok: false, code: 'NO_USER_GESTURE' };
      // This optional check only talks to the running helper. It never connects or starts one.
      const unavailable = { ok: false, code: 'DIRECT_CAPTURE_CHECK_UNAVAILABLE' } as const;
      if (
        stopped ||
        stopPromise ||
        setupWork ||
        isRevoking() ||
        !bridge?.isRunning() ||
        !getHelperSlots().some(([, slot]) => hasDesktopGuiPolicy(slot.config))
      )
        return unavailable;
      const { permissions, relaunchRequired } = devicePermissions.read();
      if (
        !permissions.gui_permissions_ready ||
        relaunchRequired ||
        !permissions.direct_capture_check_supported
      )
        return unavailable;
      try {
        await bridge.request('check_direct_capture', {});
        return { ok: true, value: undefined };
      } catch {
        return { ok: false, code: 'DIRECT_CAPTURE_CHECK_FAILED' };
      }
    },

    async relaunch(): Promise<DesktopResult<void>> {
      if (!consumeGesture()) return { ok: false, code: 'NO_USER_GESTURE' };
      if (await options.relaunchBlocked?.()) return MEETING_SHUTDOWN_BLOCKED;
      if (options.isQuitting() || setupWork || stopPromise)
        return { ok: false, code: 'SETUP_IN_PROGRESS' };
      const auth = knownPairing();
      if (auth) {
        const result = await trackSetupWork(rollbackSetup(auth));
        if (!result.ok) return result;
      }
      if (options.isQuitting()) return { ok: false, code: 'SETUP_IN_PROGRESS' };
      if ((await options.releaseIdleMeeting?.()) === false) return MEETING_SHUTDOWN_BLOCKED;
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
      const epoch = revocationEpoch;
      const stopEpoch = captureStopEpoch();
      return runAccountBridge(consumeGesture, accountKey, async (scoped, client) => {
        const ctx = policyContext(scoped, client, accountKey, stopEpoch);
        await applySetBrowserConfig(ctx, req);
        guardAccount(epoch, accountKey);
        const slot = latestSlot(accountKey);
        // A restart already tried to stage the extension. A status refresh can retry.
        await syncBrowserExtension(
          usesBrowserExtension(slot) && !isBridgeRunning(slot) ? 'install' : 'inspect'
        );
        guardAccount(epoch, accountKey);
        return syncUi();
      });
    },

    browserConnect: (accountKey) =>
      runAccountBridge(consumeGesture, accountKey, async (scoped) => {
        if (usesBrowserExtension(latestSlot(accountKey))) await syncBrowserExtension('repair');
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
      const epoch = revocationEpoch;
      let status = unavailableExtension;
      if (!isRevoking()) {
        const client = await connectHelper('explicit')?.catch(() => undefined);
        if (client && epoch === revocationEpoch) status = await syncBrowserExtension('force');
      }
      const { extensionDir } = status;
      if (!status.installed || stopped || epoch !== revocationEpoch || !bridge?.isRunning()) {
        return {
          ok: true,
          value: {
            ok: false,
            extensionDir,
            error: status.syncError ?? EXTENSION_UNAVAILABLE_MESSAGE,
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
