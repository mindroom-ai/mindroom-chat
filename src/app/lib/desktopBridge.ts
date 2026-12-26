import type { LiveDesktopBridge } from './liveDesktop';
import type { MeetingCaptureEvent, MeetingCaptureHost } from './meetingCaptureTypes';

/** Shell-level events pushed from the Electron main process to the page. */
export type DesktopShellEvent =
  | { type: 'fullscreen'; value: boolean }
  | { type: 'zoom'; action: 'in' | 'out' | 'reset' }
  | { type: 'find'; action: 'open' | 'next' | 'previous' }
  | { type: 'window-hidden' } // Close-to-hide request, before any fullscreen animation.
  | { type: 'window-backgrounded' } // Native hide or minimize, not an ordinary focus change.
  | { type: 'window-focus'; focused: boolean }
  | { type: 'update-status' }
  | { type: 'swipe-tracking'; enabled: boolean }
  | { type: 'scroll-gesture'; phase: 'begin' | 'end' | 'cancel' }
  | { type: 'swipe'; direction: 'left' | 'right' }
  | { type: 'desktop-access-status'; snapshot: DesktopAccessSnapshot }
  | { type: 'shell-approval-status'; pending: DesktopShellApprovalRequest | null }
  | { type: 'open-desktop-access-settings' }
  | { type: 'meeting-capture'; event: MeetingCaptureEvent }
  | { type: 'profiles-changed' }
  | { type: 'open-profiles' };
export type DesktopResult<T> =
  { ok: true; value: T } | { ok: false; code: string; message?: string };
export const DESKTOP_PROFILE_PRESETS = [
  'teal',
  'cobalt',
  'emerald',
  'violet',
  'crimson',
  'graphite',
] as const;
export type DesktopProfilePreset = (typeof DESKTOP_PROFILE_PRESETS)[number];
export type DesktopAccountIdentity = { userId: string; baseUrl: string };
export type DesktopAccountLaunch = DesktopAccountIdentity & { server: string };
export const sameDesktopAccount = (a: DesktopAccountIdentity, b: DesktopAccountIdentity): boolean =>
  a.userId === b.userId && a.baseUrl.replace(/\/+$/, '') === b.baseUrl.replace(/\/+$/, '');
export const DESKTOP_ACCOUNT_LOGIN_PARAM = 'account';

export type DesktopProfileRecord = {
  id: string;
  name: string;
  icon: { kind: 'preset'; preset: DesktopProfilePreset } | { kind: 'custom'; fileName: string };
  openOnLaunch?: boolean;
  account?: DesktopAccountIdentity;
  openedFor?: DesktopAccountLaunch;
};
export const desktopAccountApp = (
  records: readonly Pick<DesktopProfileRecord, 'id' | 'account'>[] | undefined,
  currentId: string,
  session: DesktopAccountIdentity
): string | undefined =>
  records?.find(
    ({ id, account }) => id !== currentId && account && sameDesktopAccount(account, session)
  )?.id;

/** Check afresh before switching. An unreadable list falls back to this window. */
export async function openReportedAccountApp(
  profiles: DesktopProfilesBridge,
  account: DesktopAccountIdentity
): Promise<boolean> {
  const list = await profiles.list().catch(() => undefined);
  const id = list?.ok && desktopAccountApp(list.value.profiles, profiles.currentId, account);
  if (!id) return false;
  const result = await profiles.open(id);
  if (!result.ok) throw new Error(result.code);
  return true;
}

export type DesktopProfilePreview = { stageToken: string; previewDataUrl: string };
type DesktopProfileFields = {
  name: string;
  icon?: { preset: DesktopProfilePreset } | { stageToken: string };
  openOnLaunch: boolean;
};
/** An edit supplies only changed fields. A create supplies the initial name and launch setting. */
export type DesktopProfileSave =
  ({ id?: undefined } & DesktopProfileFields) | ({ id: string } & Partial<DesktopProfileFields>);
export type DesktopProfilesBridge = {
  currentId: string;
  list: () => Promise<
    DesktopResult<{
      profiles: (Omit<DesktopProfileRecord, 'icon'> & {
        previewDataUrl: string;
        running: boolean;
        preset?: DesktopProfilePreset;
      })[];
      presets: Record<DesktopProfilePreset, string>;
    }>
  >;
  open: (id: string) => Promise<DesktopResult<void>>;
  openAccount: (
    input: DesktopAccountLaunch & { name: string; iconPng?: Uint8Array }
  ) => Promise<DesktopResult<void>>;
  reportAccount: (account: DesktopAccountIdentity | null) => Promise<DesktopResult<void>>;
  chooseImage: () => Promise<DesktopResult<DesktopProfilePreview | null>>;
  save: (input: DesktopProfileSave) => Promise<DesktopResult<string>>;
  remove: (id: string) => Promise<DesktopResult<void>>;
};

export type DesktopSignInRequest = { homeserver: string; callback: string };
export type DesktopUpdateCheckOutcome = 'none' | 'found' | 'error';
export type DesktopUpdateCheckResult = { outcome: DesktopUpdateCheckOutcome; version?: string };
export type DesktopUpdateBridge = {
  status: () => Promise<{ version?: string }>;
  check: () => Promise<DesktopUpdateCheckResult>;
  install: () => Promise<void>;
};
export type DesktopQuickCaptureBridge = {
  hide: () => Promise<void>;
  openScreenRecordingSettings: () => Promise<void>;
  vibrancy?: boolean;
  captureScreenshot?: (
    target: 'window' | 'screen'
  ) => Promise<DesktopResult<{ bytes: Uint8Array; name: string }>>;
};

export type DesktopAccessAvailability =
  'available' | 'unsupported_platform' | 'unsupported_arch' | 'helper_missing';

export type DesktopAccessPermissionState = 'granted' | 'missing' | 'unknown';
export type DesktopAccessMode = 'full' | 'restricted';
export type DesktopBrowserMode = 'profile' | 'cdp' | 'extension';
export type DesktopBrowserRuntimeState = 'available' | 'missing' | 'unknown';
export type DesktopBrowserConnectionState = 'connected' | 'disconnected' | 'disabled';

export interface DesktopAccessExtensionPeer {
  state: 'connected' | 'waiting';
  browserName: string | null;
  extensionVersion: string | null;
  bundledExtensionVersion?: string | null;
  outdated?: boolean;
  paused: boolean;
  attachedTabCount: number;
  connectedBrowsers: string[];
}

export type DesktopAccessBrowserExtensionInstall = {
  extensionId: string;
  extensionDir: string;
  bundledVersion?: string | null;
  installed: boolean;
  installedManifestBrowsers: string[];
  syncError: string | null;
};

export type DesktopAccessOpenExtensionDirResult = {
  ok: boolean;
  extensionDir: string;
  error?: string;
};

export type DesktopAccessBrowserStatus = {
  configured: boolean;
  /** Non-null when the running desktop helper advertises browser connection modes. */
  mode: DesktopBrowserMode | null;
  cdp_url: string | null;
  /** Non-null when the running desktop helper advertises loopback access policy. */
  allow_loopback: boolean | null;
  executable_path: string | null;
  user_data_dir: string | null;
  runtime: DesktopBrowserRuntimeState;
  extension: DesktopBrowserConnectionState;
  reconnect_token_configured: boolean;
  last_error: string | null;
  stable_targeting: boolean;
};

export type DesktopAccessControllerConfig = {
  controller_key: string;
  pairing_id?: string | null;
  user_id: string;
  device_id: string;
  ed25519: string;
  allowed_requester_ids: string[];
  allowed_agent_names: string[];
};

export type DesktopAccessControllerAuthority = {
  control_available: boolean;
  lease_remaining_seconds: number;
  control_scope: string;
};

export type DesktopAccessShellPending = {
  approval_id: string;
  command: string;
  cwd: string;
  requester_id?: string;
  agent_name?: string;
  controller_key?: string;
  expires_at_ms?: number;
};

/** Only the selected request and the identities displayed by the separate approval window. */
export type DesktopShellApprovalRequest = Pick<
  DesktopAccessShellPending,
  'approval_id' | 'command' | 'cwd' | 'requester_id' | 'agent_name'
> & {
  account_key: string;
  account_user_id: string;
  account_homeserver: string;
  controller_user_id?: string;
};

export type DesktopAccessShellHandle = {
  handle: string;
  command: string;
  state: string;
  started_at_ms?: number;
};

export type DesktopAccessShellControllerState = {
  auto_approve_remaining_seconds: number;
  auto_approve_until_revoked: boolean;
};

export type DesktopAccessActiveAction =
  | string
  | {
      action?: string | null;
      app_id?: string | null;
      label?: string | null;
    };

export type DesktopAccessHelperStatus = {
  config: {
    state: 'ready' | 'missing' | 'invalid';
    revision: number;
    enabled: boolean;
    controllers: DesktopAccessControllerConfig[];
    allowed_app_ids: string[];
    file_roots: string[];
    shell_enabled: boolean;
  };
  pairing: {
    state: string;
    session_state: string;
    homeserver: string | null;
    user_id: string | null;
    device_id: string | null;
  };
  bridge: {
    state: 'stopped' | 'observe_only' | 'control' | 'stopping' | 'faulted';
    active_action: DesktopAccessActiveAction | null;
    last_error: string | null;
  };
  authority: {
    control_available: boolean;
    lease_remaining_seconds: number;
    control_scope: string;
    controllers: Record<string, DesktopAccessControllerAuthority>;
  };
  shell: {
    enabled: boolean;
    ready: boolean;
    pending: DesktopAccessShellPending | null;
    auto_approve_remaining_seconds: number;
    auto_approve_until_revoked: boolean;
    active_request_id: string | null;
    handles: DesktopAccessShellHandle[];
    controllers: Record<string, DesktopAccessShellControllerState>;
  };
  browser?: DesktopAccessBrowserStatus;
};

export type DesktopAccessComputerInfo = {
  hostname?: string;
  computer_name?: string;
  platform?: string;
};

export type DesktopAccessDeviceStatus = {
  device: DesktopAccessComputerInfo & {
    helper: {
      state: string;
      version: string;
    };
    permissions: {
      accessibility: DesktopAccessPermissionState;
      screen_recording: DesktopAccessPermissionState;
      gui_permissions_ready: boolean;
      direct_capture_check_supported?: true;
    };
    extensionPeer: DesktopAccessExtensionPeer | null;
  };
  accounts: Record<string, DesktopAccessHelperStatus>;
};

export type DesktopAccessConsentRecord = {
  mode: 'full';
  grantedAt: number;
  agentName?: string;
};

export type DesktopAccessAccountSnapshot = {
  accountKey: string;
  homeserver: string | null;
  userId: string | null;
  status: DesktopAccessHelperStatus;
  consent: Record<string, DesktopAccessConsentRecord>;
};

export type DesktopAccessSnapshot = DesktopAccessComputerInfo & {
  accounts: Record<string, DesktopAccessAccountSnapshot>;
  /** An empty account list can be temporary while the helper reconnects. */
  accountsKnown: boolean;
  availability: DesktopAccessAvailability;
  helperRunning: boolean;
  helperError: string | null;
  helperVersion: string | null;
  permissions: DesktopAccessDeviceStatus['device']['permissions'];
  relaunchRequired: boolean;
  browserExtension: DesktopAccessBrowserExtensionInstall | null;
  browserExtensionPeer: DesktopAccessExtensionPeer | null;
};

export type DesktopAccessLoginRequest = {
  homeserver: string;
  userId: string;
  method: 'sso' | 'auto' | 'password';
  loginToken?: string;
  replace?: boolean;
  cloudflareAccess?: boolean;
};

export type DesktopAccessPairRequest = {
  controller: {
    userId: string;
    deviceId: string;
    ed25519: string;
  };
  allowedRequesterIds: string[];
  allowedAgentNames: string[];
  code: string;
  cloudflareAccess?: boolean;
};

export type DesktopAccessPairResult = {
  controllerKey: string;
  deviceId: string;
  deviceEd25519: string;
  verification: string;
  confirmationCommand: string;
  agentConfirmationCommand?: string;
  snapshot: DesktopAccessSnapshot;
};

export type DesktopAccessFinishSetupRequest = {
  controllerKey: string;
  agentName?: string;
  mode: DesktopAccessMode;
  allowedAppIds?: string[];
  fileRoots?: string[];
  shellEnabled?: boolean;
  controlDurationSeconds?: number;
  shellAutoApproveSeconds?: number;
  shellAutoApproveUntilRevoked?: boolean;
};

export type DesktopAccessUpdateLimitsRequest = {
  controllerKey?: string;
  agentName?: string;
  mode?: DesktopAccessMode;
  resumeOnly?: boolean;
  allowedAppIds?: string[];
  fileRoots?: string[];
  shellEnabled?: boolean;
  controlDurationSeconds?: number;
  revokeControl?: boolean;
  shellAutoApproveSeconds?: number;
  shellAutoApproveUntilRevoked?: boolean;
  revokeShell?: boolean;
};

export type DesktopAccessSetBrowserConfigRequest = {
  enabled: boolean;
  mode?: DesktopBrowserMode;
  cdpUrl?: string | null;
  allowLoopback?: boolean;
};

export type DesktopShellDecisionRequest = {
  approvalId: string;
  approved: boolean;
  autoApproveSeconds?: number;
  autoApproveUntilRevoked?: boolean;
};

export type InstalledMacApp = {
  bundleId: string;
  name: string;
  path: string;
};

export type DesktopAccessBridge = {
  /**
   * Reconnect can retry a stopped helper and returns an error if the attempt fails.
   * Passive reads and skipped reconnects still return a snapshot.
   */
  status: (mode?: 'reconnect') => Promise<DesktopResult<DesktopAccessSnapshot>>;
  /**
   * Opens the setup authorization from the click that just happened, so `login`, `pair` and
   * `finishSetup` still pass when the steps before them (the agent's setup offer, sign-in) outlast
   * the few seconds a click counts for. Call it first, before any waiting.
   */
  beginSetup: (accountKey: string) => Promise<DesktopResult<void>>;
  login: (
    request: DesktopAccessLoginRequest,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  pair: (
    request: DesktopAccessPairRequest,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessPairResult>>;
  abortSetup: (
    controllerKey: string,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  finishSetup: (
    request: DesktopAccessFinishSetupRequest,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  updateLimits: (
    request: DesktopAccessUpdateLimitsRequest,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  removeController: (
    controllerKey: string,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  revokeAccount: (accountKey: string) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  revokeAll: () => Promise<DesktopResult<DesktopAccessSnapshot>>;
  requestPermission: (
    permission: 'accessibility' | 'screen_recording'
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  checkDirectCapture: () => Promise<DesktopResult<void>>;
  relaunch: () => Promise<DesktopResult<void>>;
  listInstalledApps: () => Promise<DesktopResult<InstalledMacApp[]>>;
  pickFolder: () => Promise<DesktopResult<string | null>>;
  killShellHandle: (
    handle: string,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  setBrowserConfig: (
    request: DesktopAccessSetBrowserConfigRequest,
    accountKey: string
  ) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  browserConnect: (accountKey: string) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  browserDisconnect: (accountKey: string) => Promise<DesktopResult<DesktopAccessSnapshot>>;
  openBrowserExtensionDir: () => Promise<DesktopResult<DesktopAccessOpenExtensionDirResult>>;
};

export type DesktopShellApprovalBridge = {
  status: () => Promise<DesktopResult<DesktopShellApprovalRequest | null>>;
  decideShell: (
    request: DesktopShellDecisionRequest,
    accountKey: string
  ) => Promise<DesktopResult<void>>;
};

/** What hands the page a URL the system opened: Capacitor's App plugin, or the desktop bridge. */
export type AppUrlPlugin = {
  addListener(
    eventName: 'appUrlOpen',
    listener: (event: { url?: string }) => void
  ): Promise<unknown>;
  getLaunchUrl(): Promise<{ url?: string } | undefined>;
};

export type DesktopProvisioningRequest = {
  method: 'GET' | 'POST' | 'DELETE';
  url: string;
  openIdToken: string;
  body?: string;
};

export type DesktopPasteSource = 'none' | 'code' | 'vscode';

export type DesktopProvisioningResponse = { status: number; text: string };

/** False is a normal stop; true is an unspecified failure. */
export type CopilotStop = boolean | 'no-windows' | 'unverified' | 'live-timeout';
export type CopilotCaptureMode = 'stills' | 'openai_live_video';
export type CopilotSelection = { mode: CopilotCaptureMode; kind: 'window' | 'display' };

/** No source IDs or pixels flow into main from the page. Empty JPEG means privacy pause. */
export type CopilotCaptureBridge = {
  /** This shell understands the optional native video offer on start. */
  nativeVideo?: true;
  start(request: {
    agentId: string;
    mediaE2EE: boolean;
    nativeVideo?: true;
  }): Promise<DesktopResult<string>>;
  // False means cancelled; legacy true only ever grants still assistance.
  ready(shareId: string): Promise<DesktopResult<CopilotSelection | CopilotCaptureMode | boolean>>;
  frame(shareId: string): Promise<DesktopResult<string>>;
  stop(shareId: string): Promise<DesktopResult<void>>;
  openSettings(): Promise<DesktopResult<void>>;
  onStop(listener: (shareId: string, reason: CopilotStop) => void): () => void;
};

/**
 * The preload bridge exposed on `window.mindroomDesktop` in the Electron desktop app.
 * Later phases extend this type alongside `electron/preload.ts`.
 */
export type DesktopBridge = {
  onShellEvent: (listener: (event: DesktopShellEvent) => void) => () => void;
  startSignIn: (request: DesktopSignInRequest) => Promise<DesktopResult<string>>;
  openSignIn: (url: string) => Promise<DesktopResult<void>>;
  showMainWindow: () => Promise<DesktopResult<void>>;
  setBadge: (count: number) => void;
  prepareNotifications?: () => void;
  setDebugMode?: (enabled: boolean) => void;
  isWindowFocused: () => boolean;
  getPasteSource?: () => DesktopPasteSource;
  screenShare: boolean;
  copilotCapture?: CopilotCaptureBridge;
  customTitlebar?: boolean;
  titlebarControlsLeft?: number;
  appUrl: AppUrlPlugin;
  update?: DesktopUpdateBridge;
  quickCapture?: DesktopQuickCaptureBridge;
  provisioningRequest?: (
    req: DesktopProvisioningRequest
  ) => Promise<DesktopResult<DesktopProvisioningResponse>>;
  desktopAccess?: DesktopAccessBridge;
  liveDesktop?: LiveDesktopBridge;
  shellApproval?: DesktopShellApprovalBridge;
  profiles?: DesktopProfilesBridge;
  meetingCapture?: MeetingCaptureHost;
  /** Internal account cleanup. Blocks reacquisition from the outgoing document. */
  releaseMeetingCapture?: (mode?: 'if-idle') => Promise<boolean>;
};

declare global {
  interface Window {
    mindroomDesktop?: DesktopBridge;
  }
}
