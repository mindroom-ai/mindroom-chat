import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MINDROOM_BROWSER_EXTENSION_ID = 'jihdpbhkelcipolllkdcioljjlipmjfo';
export const NATIVE_MESSAGING_HOST_NAME = 'chat.mindroom.browser';

export interface BrowserExtensionInstallStatus {
  extensionId: string;
  extensionDir: string;
  installed: boolean;
  installedManifestBrowsers: string[];
  syncError: string | null;
}

export interface BrowserExtensionInstallOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
  applicationsDir?: string;
}

export interface NativeMessagingManifestSyncResult {
  installedManifestBrowsers: string[];
  errors: string[];
}

type BrowserTargetSpec = readonly [name: string, segments: readonly string[], appBundle?: string];

const DARWIN_BROWSER_TARGETS: readonly BrowserTargetSpec[] = [
  ['Brave', ['BraveSoftware', 'Brave-Browser'], 'Brave Browser.app'],
  ['Chrome', ['Google', 'Chrome'], 'Google Chrome.app'],
  ['Chrome Beta', ['Google', 'Chrome Beta'], 'Google Chrome Beta.app'],
  ['Chrome Canary', ['Google', 'Chrome Canary'], 'Google Chrome Canary.app'],
  ['Chromium', ['Chromium'], 'Chromium.app'],
  ['Microsoft Edge', ['Microsoft Edge'], 'Microsoft Edge.app'],
  ['Arc', ['Arc', 'User Data'], 'Arc.app'],
  ['Vivaldi', ['Vivaldi'], 'Vivaldi.app'],
];

const LINUX_BROWSER_TARGETS: readonly BrowserTargetSpec[] = [
  ['Chrome', ['google-chrome']],
  ['Chromium', ['chromium']],
  ['Brave', ['BraveSoftware', 'Brave-Browser']],
  ['Microsoft Edge', ['microsoft-edge']],
];

const isRegularFile = (filePath: string): boolean => {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
};

const ensureDirMode = (dirPath: string, mode: number): void => {
  fs.mkdirSync(dirPath, { recursive: true, mode });
  if ((fs.statSync(dirPath).mode & 0o777) !== mode) {
    fs.chmodSync(dirPath, mode);
  }
};

const writeFileAtomicIfChanged = (targetPath: string, contents: Buffer, mode = 0o644): boolean => {
  let existingStat: fs.Stats | null = null;
  try {
    existingStat = fs.lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  if (existingStat && !existingStat.isFile()) {
    fs.rmSync(targetPath, { recursive: true, force: true });
    existingStat = null;
  }

  if (existingStat) {
    if (fs.readFileSync(targetPath).equals(contents)) {
      if ((existingStat.mode & 0o777) !== mode) fs.chmodSync(targetPath, mode);
      return false;
    }
  }

  const tmpPath = path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  );
  try {
    fs.writeFileSync(tmpPath, contents, { mode });
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, targetPath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure for a partial temp file.
    }
    throw error;
  }
  return true;
};

/** Locates the bundled browser-extension directory beside a helper executable, or null if absent. */
export const resolveBundledExtensionDir = (helperExecutablePath: string): string | null => {
  const trimmed = helperExecutablePath.trim();
  if (!trimmed) return null;
  const contentsDir = path.resolve(path.dirname(trimmed), '..');
  for (const subdir of ['Resources', 'Frameworks'] as const) {
    const candidate = path.join(contentsDir, subdir, 'browser-extension');
    if (isRegularFile(path.join(candidate, 'manifest.json'))) return candidate;
  }
  return null;
};

/** Returns the per-user install directory for unpacked MindRoom browser extension files. */
export const resolveExtensionInstallDir = (
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir()
): string =>
  platform === 'darwin'
    ? path.join(homeDir, 'Library', 'Application Support', 'MindRoom', 'browser-extension')
    : path.join(homeDir, '.local', 'share', 'mindroom', 'browser-extension');

/**
 * Recursively mirrors extension files from sourceDir to targetDir, skipping unchanged files,
 * deleting stale entries, and normalizing directory (0o755) and file (0o644) permissions.
 */
export const syncBrowserExtensionFiles = (sourceDir: string, targetDir: string): void => {
  ensureDirMode(targetDir, 0o755);
  const expectedNames = new Set<string>();

  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      expectedNames.add(entry.name);
      try {
        if (!fs.lstatSync(targetPath).isDirectory()) {
          fs.rmSync(targetPath, { recursive: true, force: true });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      syncBrowserExtensionFiles(sourcePath, targetPath);
    } else if (entry.isFile()) {
      expectedNames.add(entry.name);
      writeFileAtomicIfChanged(targetPath, fs.readFileSync(sourcePath), 0o644);
    }
  }

  for (const existing of fs.readdirSync(targetDir, { withFileTypes: true })) {
    if (!expectedNames.has(existing.name)) {
      fs.rmSync(path.join(targetDir, existing.name), { recursive: true, force: true });
    }
  }
};

const getBrowserTargets = (
  platform: NodeJS.Platform,
  homeDir: string
): Array<{ name: string; nativeMessagingDir: string; appBundle?: string }> => {
  if (platform === 'darwin') {
    const base = path.join(homeDir, 'Library', 'Application Support');
    return DARWIN_BROWSER_TARGETS.map(([name, segments, appBundle]) => ({
      name,
      nativeMessagingDir: path.join(base, ...segments, 'NativeMessagingHosts'),
      appBundle,
    }));
  }
  if (platform === 'linux') {
    const base = path.join(homeDir, '.config');
    return LINUX_BROWSER_TARGETS.map(([name, segments]) => ({
      name,
      nativeMessagingDir: path.join(base, ...segments, 'NativeMessagingHosts'),
    }));
  }
  return [];
};

const isBrowserDetected = (
  target: { nativeMessagingDir: string; appBundle?: string },
  platform: NodeJS.Platform,
  homeDir: string,
  applicationsDir: string
): boolean => {
  if (fs.existsSync(path.dirname(target.nativeMessagingDir))) return true;
  if (platform === 'darwin' && target.appBundle) {
    return (
      fs.existsSync(path.join(applicationsDir, target.appBundle)) ||
      fs.existsSync(path.join(homeDir, 'Applications', target.appBundle))
    );
  }
  return false;
};

/**
 * Writes the Native Messaging host manifest atomically for every detected Chromium-family browser,
 * collecting per-browser errors without throwing so one unwritable directory does not abort sync.
 */
export const writeNativeMessagingManifests = (
  helperExecutablePath: string,
  options: BrowserExtensionInstallOptions = {}
): NativeMessagingManifestSyncResult => {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const applicationsDir = options.applicationsDir ?? '/Applications';
  const manifestBytes = Buffer.from(
    `${JSON.stringify(
      {
        name: NATIVE_MESSAGING_HOST_NAME,
        description: 'MindRoom Desktop Browser Control native messaging host',
        path: path.resolve(helperExecutablePath),
        type: 'stdio',
        allowed_origins: [`chrome-extension://${MINDROOM_BROWSER_EXTENSION_ID}/`],
      },
      null,
      2
    )}\n`,
    'utf8'
  );

  const installedManifestBrowsers: string[] = [];
  const errors: string[] = [];

  for (const target of getBrowserTargets(platform, homeDir)) {
    if (!isBrowserDetected(target, platform, homeDir, applicationsDir)) continue;
    try {
      ensureDirMode(target.nativeMessagingDir, 0o755);
      const manifestPath = path.join(
        target.nativeMessagingDir,
        `${NATIVE_MESSAGING_HOST_NAME}.json`
      );
      writeFileAtomicIfChanged(manifestPath, manifestBytes, 0o644);
      installedManifestBrowsers.push(target.name);
    } catch (error) {
      errors.push(`${target.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { installedManifestBrowsers, errors };
};

/**
 * Syncs bundled browser extension assets and Native Messaging host manifests when the helper
 * bundles the extension; leaves Native Messaging untouched for older helpers without it.
 */
export const ensureBrowserExtensionInstalled = (
  helperExecutablePath: string | null,
  options: BrowserExtensionInstallOptions = {}
): BrowserExtensionInstallStatus => {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const extensionDir = resolveExtensionInstallDir(platform, homeDir);
  const notInstalled = (syncError: string | null = null): BrowserExtensionInstallStatus => ({
    extensionId: MINDROOM_BROWSER_EXTENSION_ID,
    extensionDir,
    installed: false,
    installedManifestBrowsers: [],
    syncError,
  });

  if (!helperExecutablePath) return notInstalled();
  const bundledDir = resolveBundledExtensionDir(helperExecutablePath);
  if (!bundledDir) return notInstalled();

  try {
    syncBrowserExtensionFiles(bundledDir, extensionDir);
  } catch (error) {
    return notInstalled(error instanceof Error ? error.message : String(error));
  }

  const { installedManifestBrowsers, errors } = writeNativeMessagingManifests(
    helperExecutablePath,
    { platform, homeDir, applicationsDir: options.applicationsDir }
  );

  return {
    extensionId: MINDROOM_BROWSER_EXTENSION_ID,
    extensionDir,
    installed: true,
    installedManifestBrowsers,
    syncError: errors.length > 0 ? errors.join('; ') : null,
  };
};
