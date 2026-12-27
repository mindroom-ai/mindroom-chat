import { openableHref } from '../../src/app/lib/externalUrl';
import { looksLikeMediaRequest } from '../../src/sw/swMediaAuth';
import {
  APP_ORIGIN,
  MEETING_MIC_ORIGIN,
  MEETING_MIC_URL,
  isAllowedAppPage,
  isFramePage,
  parseAppUrl,
} from './bundleProtocol';
import { handle } from './ipc';

const NETWORK_PERMISSIONS = new Set(['local-network', 'local-network-access', 'loopback-network']);
const ALLOWED_PERMISSIONS = new Set([
  'media',
  'notifications',
  'clipboard-sanitized-write',
  'fullscreen',
  'persistent-storage',
  ...NETWORK_PERMISSIONS,
]);

export const isOpenable = (url: string): boolean => openableHref(url) !== undefined;

let blockedUrlRecorder: ((url: string) => void) | undefined;

export const setBlockedUrlRecorder = (recorder: ((url: string) => void) | undefined): void => {
  blockedUrlRecorder = recorder;
};

export const isQuickCaptureUrl = (url: string): boolean => {
  const parsed = parseAppUrl(url);
  return (
    parsed !== undefined &&
    (parsed.pathname === '/quick-capture' || parsed.pathname === '/quick-capture/')
  );
};

export const guardWebContents = (
  contents: Electron.WebContents,
  isAllowedUrl: (url: string) => boolean = isAllowedAppPage
): void => {
  contents.setWindowOpenHandler(({ url }) => {
    blockedUrlRecorder?.(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (isAllowedUrl(url)) return;
    event.preventDefault();
    blockedUrlRecorder?.(url);
  });
};

/** Whether the host is macOS with a major version at least `minMajor`. */
export const isMacOSAtLeast = (
  platform: NodeJS.Platform,
  systemVersion: string,
  minMajor: number
): boolean => {
  if (platform !== 'darwin') return false;
  const match = /^(\d+)(?:\.|$)/.exec(systemVersion.trim());
  return match !== null && Number(match[1]) >= minMajor;
};

/**
 * Whether this host supports macOS 15+ system screen sharing (SCContentSharingPicker).
 * Unpackaged tests may pass an explicit `'1'` or `'0'` override.
 */
export const supportsSystemScreenShare = (
  platform: NodeJS.Platform,
  systemVersion: string,
  testOverride?: string
): boolean => {
  if (testOverride === '1') return true;
  if (testOverride === '0') return false;
  return isMacOSAtLeast(platform, systemVersion, 15);
};

/**
 * Whether this host supports Quick Capture screenshots (macOS 14+ SCScreenshotManager).
 */
export const supportsQuickCaptureScreenshots = (
  platform: NodeJS.Platform,
  systemVersion: string
): boolean => isMacOSAtLeast(platform, systemVersion, 14);

export const UNSANDBOXED_APPIMAGE_ERROR =
  'MindRoom Chat cannot start with Chromium sandboxing disabled. On Ubuntu 24.04+ and distributions that restrict unprivileged user namespaces, install the .deb package (which includes an AppArmor profile) instead of the AppImage.';

export const shouldRefuseUnsandboxedAppImage = (options: {
  isPackaged: boolean;
  platform: NodeJS.Platform;
  appImageEnv?: string;
  hasNoSandboxSwitch: boolean;
}): boolean =>
  options.isPackaged &&
  options.platform === 'linux' &&
  Boolean(options.appImageEnv?.trim()) &&
  options.hasNoSandboxSwitch;

/** Auth belongs to the Matrix media endpoint, not to any of its redirect destinations. */
export const stripMediaRedirectAuth = (ses: Electron.Session): void => {
  const filter = { urls: ['http://*/*', 'https://*/*'] };
  const redirectedMediaIds = new Set<number>();
  ses.webRequest.onBeforeRedirect(filter, ({ id, url }) => {
    if (looksLikeMediaRequest(url)) redirectedMediaIds.add(id);
  });
  // Strip Authorization on every hop after a Matrix media redirect.
  ses.webRequest.onBeforeSendHeaders(filter, ({ id, requestHeaders }, callback) => {
    let removed = false;
    try {
      if (redirectedMediaIds.has(id)) {
        for (const name of Object.keys(requestHeaders)) {
          if (name.toLowerCase() === 'authorization') {
            delete requestHeaders[name];
            removed = true;
          }
        }
      }
    } finally {
      callback(removed ? { requestHeaders } : {});
    }
  });
  const forget = ({ id }: { id: number }) => {
    redirectedMediaIds.delete(id);
  };
  ses.webRequest.onCompleted(filter, forget);
  ses.webRequest.onErrorOccurred(filter, forget);
};

export const guardSession = (
  session: Electron.Session,
  isMainWindow: (contents: Electron.WebContents) => boolean,
  onNetworkPermission?: (permission: string) => void,
  options?: { screenShare?: boolean }
): void => {
  const screenShare = options?.screenShare ?? false;
  const allowedPermissions = screenShare
    ? new Set([...ALLOWED_PERMISSIONS, 'display-capture'])
    : ALLOWED_PERMISSIONS;

  session.webRequest.onBeforeRequest({ urls: [`${APP_ORIGIN}/*`] }, (details, callback) => {
    const parsed = parseAppUrl(details.url);
    callback({
      cancel:
        parsed !== undefined && isFramePage(parsed.pathname) && details.resourceType !== 'subFrame',
    });
  });

  const canGrant = (
    wc: Electron.WebContents | null,
    perm: string,
    isMainFrame: boolean,
    url: string | undefined,
    origin?: string
  ): boolean => {
    if (NETWORK_PERMISSIONS.has(perm)) onNetworkPermission?.(perm);
    return (
      isMainFrame &&
      allowedPermissions.has(perm) &&
      wc !== null &&
      isMainWindow(wc) &&
      wc.mainFrame.origin === APP_ORIGIN &&
      isAllowedAppPage(wc.mainFrame.url) &&
      (origin === undefined || parseAppUrl(origin) !== undefined) &&
      (url === undefined || isAllowedAppPage(url))
    );
  };

  session.setPermissionCheckHandler((wc, perm, origin, d) =>
    canGrant(wc, perm, d.isMainFrame, d.requestingUrl, origin)
  );
  session.setPermissionRequestHandler((wc, perm, cb, d) => {
    cb(canGrant(wc, perm, d.isMainFrame, d.requestingUrl));
  });
  session.setDisplayMediaRequestHandler(
    (_request, callback) => {
      callback({});
    },
    screenShare ? { useSystemPicker: true } : { useSystemPicker: false }
  );
};

// This partition never hosts app pages and has no display or device permissions by default.
export const guardMeetingMicSession = (
  session: Electron.Session,
  current: () => Electron.WebContents | undefined,
  mayOpen: () => boolean
): void => {
  session.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: details.url !== MEETING_MIC_URL || details.resourceType !== 'mainFrame' });
  });
  const allowed = (
    wc: Electron.WebContents | null,
    permission: string,
    main: boolean,
    url?: string
  ) =>
    !!wc &&
    wc === current() &&
    permission === 'media' &&
    main &&
    url === MEETING_MIC_URL &&
    wc.mainFrame.url === MEETING_MIC_URL &&
    wc.mainFrame.origin === MEETING_MIC_ORIGIN;
  session.setPermissionCheckHandler(
    (wc, permission, origin, details) =>
      // Electron may serialize the requesting origin with a slash, unlike the frame origin.
      (origin === MEETING_MIC_ORIGIN || origin === `${MEETING_MIC_ORIGIN}/`) &&
      details.mediaType === 'audio' &&
      allowed(wc, permission, details.isMainFrame, details.requestingUrl)
  );
  session.setPermissionRequestHandler((wc, permission, callback, details) => {
    callback(
      mayOpen() &&
        allowed(wc, permission, details.isMainFrame, details.requestingUrl) &&
        'mediaTypes' in details &&
        details.mediaTypes?.length === 1 &&
        details.mediaTypes[0] === 'audio'
    );
  });
  session.setDisplayMediaRequestHandler((_request, callback) => callback({}));
};

export const registerExternalOpenHandler = (
  owners: () => readonly Electron.WebContents[],
  openUrl: (url: string) => Promise<void>
): void => {
  handle(
    'desktop:open-external',
    owners,
    (args) =>
      args.length === 1 && typeof args[0] === 'string' ? openableHref(args[0]) : undefined,
    async (url) => ({ ok: true, value: await openUrl(url) })
  );
};
