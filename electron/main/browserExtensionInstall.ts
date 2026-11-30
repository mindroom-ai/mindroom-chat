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
  expectedExtensionId?: string;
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

/** Derives a 32-char Chromium extension ID (a-p) from a base64 manifest.json "key" value. */
export const deriveExtensionIdFromManifestKey = (manifestKey: string): string | null => {
  const normalized = manifestKey.replace(/\s+/g, '');
  if (!normalized || normalized.length % 4 !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(normalized)) {
    return null;
  }
  const keyBytes = Buffer.from(normalized, 'base64');
  if (keyBytes.length === 0) return null;
  const hex = crypto.createHash('sha256').update(keyBytes).digest('hex').slice(0, 32);
  return [...hex].map((ch) => String.fromCharCode(97 + parseInt(ch, 16))).join('');
};

const verifyBundledExtensionManifest = (bundledDir: string, expectedId: string): string | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(bundledDir, 'manifest.json'), 'utf8'));
  } catch (error) {
    return `Bundled extension manifest.json could not be parsed: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return 'Bundled extension manifest.json is not a JSON object.';
  }
  const rawKey = (parsed as Record<string, unknown>).key;
  if (typeof rawKey !== 'string' || !rawKey.trim()) {
    return 'Bundled extension manifest.json is missing its public "key" field.';
  }
  const derivedId = deriveExtensionIdFromManifestKey(rawKey);
  if (!derivedId) return 'Bundled extension manifest.json has an invalid base64 "key" field.';
  if (derivedId !== expectedId) {
    return `Bundled extension ID mismatch: expected ${expectedId}, got ${derivedId}.`;
  }
  return null;
};

/** Creates dirPath recursively, applying mode only to directories newly created by this call. */
const ensureDirMode = (dirPath: string, mode: number): void => {
  const created = fs.mkdirSync(dirPath, { recursive: true, mode });
  if (created === undefined) return;
  const createdRoot = path.resolve(created);
  for (let current = path.resolve(dirPath); ; current = path.dirname(current)) {
    if ((fs.statSync(current).mode & 0o777) !== mode) fs.chmodSync(current, mode);
    if (current === createdRoot || path.dirname(current) === current) break;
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
  if (existingStat && fs.readFileSync(targetPath).equals(contents)) {
    if ((existingStat.mode & 0o777) !== mode) fs.chmodSync(targetPath, mode);
    return false;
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
 * deleting stale entries, and normalizing newly created directory (0o755) and file (0o644) modes.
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

const getBrowserTargets = (platform: NodeJS.Platform, homeDir: string) => {
  const isDarwin = platform === 'darwin';
  const specs = isDarwin
    ? DARWIN_BROWSER_TARGETS
    : platform === 'linux'
      ? LINUX_BROWSER_TARGETS
      : [];
  const base = isDarwin
    ? path.join(homeDir, 'Library', 'Application Support')
    : path.join(homeDir, '.config');
  return specs.map(([name, segments, appBundle]) => ({
    name,
    nativeMessagingDir: path.join(base, ...segments, 'NativeMessagingHosts'),
    appBundle,
  }));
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
  const extensionId = options.expectedExtensionId ?? MINDROOM_BROWSER_EXTENSION_ID;
  const manifest = {
    name: NATIVE_MESSAGING_HOST_NAME,
    description: 'MindRoom Desktop Browser Control native messaging host',
    path: path.resolve(helperExecutablePath),
    type: 'stdio',
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const installedManifestBrowsers: string[] = [];
  const errors: string[] = [];
  for (const target of getBrowserTargets(platform, homeDir)) {
    const detected =
      fs.existsSync(path.dirname(target.nativeMessagingDir)) ||
      Boolean(
        platform === 'darwin' &&
        target.appBundle &&
        (fs.existsSync(path.join(applicationsDir, target.appBundle)) ||
          fs.existsSync(path.join(homeDir, 'Applications', target.appBundle)))
      );
    if (!detected) continue;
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

const inspectBundledExtension = (
  helperExecutablePath: string | null,
  options: BrowserExtensionInstallOptions = {}
): { status: BrowserExtensionInstallStatus; bundledDir: string | null } => {
  const extensionId = options.expectedExtensionId ?? MINDROOM_BROWSER_EXTENSION_ID;
  const extensionDir = resolveExtensionInstallDir(options.platform, options.homeDir);
  const base = { extensionId, extensionDir, installedManifestBrowsers: [] as string[] };
  const bundledDir = helperExecutablePath ? resolveBundledExtensionDir(helperExecutablePath) : null;
  if (!bundledDir) {
    return { status: { ...base, installed: false, syncError: null }, bundledDir: null };
  }
  const manifestError = verifyBundledExtensionManifest(bundledDir, extensionId);
  return {
    status: { ...base, installed: manifestError === null, syncError: manifestError },
    bundledDir: manifestError === null ? bundledDir : null,
  };
};

/** Read-only check for whether the helper bundles a verified extension without writing to disk. */
export const inspectBrowserExtensionAvailability = (
  helperExecutablePath: string | null,
  options: BrowserExtensionInstallOptions = {}
): BrowserExtensionInstallStatus => inspectBundledExtension(helperExecutablePath, options).status;

/**
 * Syncs bundled browser extension assets and Native Messaging host manifests when the helper
 * bundles a verified extension; fails closed on manifest key mismatch and skips older helpers.
 */
export const ensureBrowserExtensionInstalled = (
  helperExecutablePath: string | null,
  options: BrowserExtensionInstallOptions = {}
): BrowserExtensionInstallStatus => {
  const { status, bundledDir } = inspectBundledExtension(helperExecutablePath, options);
  if (!bundledDir || !helperExecutablePath) return status;
  try {
    syncBrowserExtensionFiles(bundledDir, status.extensionDir);
  } catch (error) {
    const syncError = error instanceof Error ? error.message : String(error);
    return { ...status, installed: false, syncError };
  }
  const { installedManifestBrowsers, errors } = writeNativeMessagingManifests(
    helperExecutablePath,
    options
  );
  return { ...status, installedManifestBrowsers, syncError: errors.join('; ') || null };
};
