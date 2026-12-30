import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import {
  DESKTOP_PROFILE_PRESETS,
  type DesktopAccountIdentity,
  type DesktopAccountLaunch,
  type DesktopProfileRecord,
} from '../../src/app/lib/desktopBridge';

export const PRIMARY_PROFILE = 'default';
export const QUIT_PROFILE = '--mindroom-profile-quit';
export const validProfileId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(id);
export const validProfileName = (name: unknown): name is string =>
  typeof name === 'string' && !!name.trim() && name.length <= 80;
export const validPreset = (preset: unknown): preset is (typeof DESKTOP_PROFILE_PRESETS)[number] =>
  DESKTOP_PROFILE_PRESETS.some((value) => value === preset);
const bounded = (s: unknown, max: number): s is string =>
  typeof s === 'string' && s.length <= max && !!s.trim() && s.isWellFormed() && !/\p{Cc}/u.test(s);
export function validAccountIdentity(value: unknown): value is DesktopAccountIdentity {
  const { userId, baseUrl } = (value ?? {}) as Partial<DesktopAccountIdentity>;
  if (
    !bounded(userId, 255) ||
    !/^@[^:\s]+:[^/\s]+$/.test(userId) ||
    !bounded(baseUrl, 2048) ||
    !/^https?:\/\//i.test(baseUrl)
  )
    return false;
  const url = URL.parse(baseUrl);
  return !!url && !url.username && !url.password && !url.search && !url.hash;
}
export function validAccountLaunch(value: unknown): value is DesktopAccountLaunch {
  if (!validAccountIdentity(value)) return false;
  const { server } = value as DesktopAccountLaunch;
  return bounded(server, 2048) && server !== '.' && server !== '..';
}

export const missing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

const defaultProfile = (): DesktopProfileRecord => ({
  id: PRIMARY_PROFILE,
  name: 'Default',
  icon: { kind: 'preset', preset: 'teal' },
});
type Registry = { version: 1; revision: number; profiles: DesktopProfileRecord[] };
const readJson = (file: string): unknown => JSON.parse(fs.readFileSync(file, 'utf8'));
const isSecondaryId = (id: unknown): id is string =>
  validProfileId(id) && id !== PRIMARY_PROFILE && id !== 'icons';
export const containedPath = (root: string, ...segments: string[]): string => {
  const target = path.resolve(root, ...segments);
  const relative = path.relative(root, target);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error('Path is outside the profiles directory');
  }
  return target;
};
export const checkDirectory = (dir: string): void => {
  try {
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('Not a profile directory');
  } catch (error) {
    if (!missing(error)) throw error;
  }
};

export function selectedProfile(argv: string[], registry: () => Registry): string {
  const flags = argv.filter((arg) => arg === '--profile' || arg.startsWith('--profile='));
  if (flags.length === 0) return PRIMARY_PROFILE;
  const id = flags[0]?.slice('--profile='.length);
  if (flags.length !== 1 || !isSecondaryId(id) || !registry().profiles.some((p) => p.id === id)) {
    throw new Error('Expected --profile=<registered secondary profile ID>');
  }
  return id;
}

export const atomicWrite = (target: string, contents: string | Buffer): void => {
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, contents, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
};

export function pidIsLive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
const validPid = (pid: unknown): pid is number =>
  typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;

export function processStartId(pid: number): string | undefined {
  if (process.platform === 'linux') {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The command name may contain spaces or parentheses. The start clock tick is field 22.
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    if (!ticks || !boot) throw new Error('Could not read Linux process start identity');
    return `linux:${boot}:${ticks}`;
  }
  if (process.platform === 'darwin') {
    const start = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      env: { LC_ALL: 'C', TZ: 'UTC' },
      timeout: 1_000,
    }).trim();
    if (!start) throw new Error('Could not read macOS process start identity');
    return `darwin:${start}`;
  }
  return undefined;
}

// Undefined means stopped; null means ambiguous. Never delete on ambiguous evidence.
function readProfileOwner(file: string): number | null | undefined {
  try {
    checkDirectory(path.dirname(file));
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile()) return null;
    const record = readJson(file) as {
      pid?: unknown;
      startId?: unknown;
    } | null;
    if (!validPid(record?.pid)) return null;
    const { pid, startId } = record;
    const needsStartId = process.platform === 'darwin' || process.platform === 'linux';
    if ((needsStartId || startId !== undefined) && (typeof startId !== 'string' || !startId)) {
      return null;
    }
    if (!pidIsLive(pid)) return undefined;
    if (startId === undefined) return pid;
    try {
      return processStartId(pid) === startId ? pid : undefined;
    } catch {
      // The owner may have exited between the liveness probe and the identity lookup.
      return pidIsLive(pid) ? null : undefined;
    }
  } catch (error) {
    return missing(error) ? undefined : null;
  }
}
const waitCell = new Int32Array(new SharedArrayBuffer(4));
export function createProfileRegistry(primaryDir: string) {
  const dir = path.join(primaryDir, 'profiles');
  const file = path.join(dir, 'profiles.json');
  const reopenFile = path.join(dir, '.reopen-after-update.json');
  // Keep the single PID/start-ID marker per profile outside the replaceable profiles tree.
  const ownersDir = path.join(primaryDir, 'profile-owners');
  const runningFile = (id: string): string => {
    if (id !== PRIMARY_PROFILE && !isSecondaryId(id)) throw new Error('Invalid profile ID');
    return path.join(ownersDir, `${id}.json`);
  };
  const runningProfilePid = (id: string) => readProfileOwner(runningFile(id));
  const isProfileRunning = (id: string) => runningProfilePid(id) !== undefined;
  const waitForPreviousPrimary = (): boolean => {
    const deadline = performance.now() + 15_000;
    for (;;) {
      const owner = runningProfilePid(PRIMARY_PROFILE);
      if (owner === undefined || owner === process.pid) return true;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return owner === null;
      Atomics.wait(waitCell, 0, 0, Math.min(200, remaining));
    }
  };
  const markRunning = (id: string): void => {
    const marker = runningFile(id);
    checkDirectory(ownersDir);
    fs.mkdirSync(ownersDir, { recursive: true, mode: 0o700 });
    if (id !== PRIMARY_PROFILE) {
      const owner = readProfileOwner(marker);
      if (typeof owner === 'number' && owner !== process.pid) {
        throw new Error('Profile is still shutting down or already running');
      }
    }
    // Node's exit event can precede Chromium's storage flush. Leave the marker for the next
    // reader to check, and for the next launch to overwrite.
    atomicWrite(marker, JSON.stringify({ pid: process.pid, startId: processStartId(process.pid) }));
  };
  const profileDir = (id: string): string => {
    if (id === PRIMARY_PROFILE) return primaryDir;
    if (!isSecondaryId(id)) throw new Error('Invalid profile ID');
    return containedPath(dir, id);
  };
  const read = (): Registry => {
    checkDirectory(dir);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { version: 1, revision: 0, profiles: [defaultProfile()] };
    if (!stat.isFile()) throw new Error('Profile registry is not a regular file');
    const value = readJson(file) as Registry;
    if (
      value?.version !== 1 ||
      !Number.isSafeInteger(value.revision) ||
      value.revision < 0 ||
      !Array.isArray(value.profiles)
    ) {
      throw new Error('Invalid profile registry');
    }
    const ids = new Set<string>();
    for (const record of value.profiles) {
      if (
        !record ||
        (record.id !== PRIMARY_PROFILE && !isSecondaryId(record.id)) ||
        ids.has(record.id) ||
        !validProfileName(record.name) ||
        (record.account !== undefined && !validAccountIdentity(record.account)) ||
        (record.openedFor !== undefined && !validAccountLaunch(record.openedFor)) ||
        (record.openOnLaunch !== undefined && typeof record.openOnLaunch !== 'boolean') ||
        !(record.icon?.kind === 'preset'
          ? validPreset(record.icon.preset)
          : record.icon?.kind === 'custom' &&
            typeof record.icon.fileName === 'string' &&
            new RegExp(`^${record.id}-[a-f0-9]{16}\\.png$`).test(record.icon.fileName))
      ) {
        throw new Error('Invalid profile record');
      }
      ids.add(record.id);
    }
    if (!ids.has(PRIMARY_PROFILE)) value.profiles.unshift(defaultProfile());
    return value;
  };
  const locked = <T>(work: () => T): T => {
    checkDirectory(dir);
    fs.mkdirSync(dir, { recursive: true });
    const lock = path.join(dir, '.profiles.lock');
    const deadline = Date.now() + 1200;
    for (;;) {
      let fd: number;
      try {
        fd = fs.openSync(lock, 'wx', 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        try {
          const stat = fs.lstatSync(lock);
          if (
            stat.isFile() &&
            Date.now() - stat.mtimeMs > 10_000 &&
            fs.lstatSync(lock).ino === stat.ino
          ) {
            fs.rmSync(lock, { force: true });
            continue;
          }
        } catch (failure) {
          if (!missing(failure)) throw failure;
        }
        if (Date.now() >= deadline) throw new Error('Profile registry is busy', { cause: error });
        Atomics.wait(waitCell, 0, 0, 20);
        continue;
      }
      try {
        fs.writeFileSync(fd, String(process.pid));
        return work();
      } finally {
        fs.closeSync(fd);
        fs.rmSync(lock, { force: true });
      }
    }
  };
  const write = (registry: Registry): void => {
    atomicWrite(file, JSON.stringify({ ...registry, revision: registry.revision + 1 }));
  };
  const takeReopenAfterUpdate = (): Set<unknown> => {
    try {
      checkDirectory(dir);
      let value: unknown;
      try {
        if (fs.lstatSync(reopenFile).isFile()) value = readJson(reopenFile);
      } finally {
        fs.unlinkSync(reopenFile);
      }
      return new Set<unknown>(Array.isArray(value) ? value : []);
    } catch (error) {
      if (!missing(error) && !(error instanceof SyntaxError))
        console.warn('[desktop profiles] Could not consume update restart record:', error);
      return new Set();
    }
  };
  const saveReopenAfterUpdate = (ids: string[]): void => {
    if (!ids.length) return;
    try {
      checkDirectory(dir);
      atomicWrite(reopenFile, JSON.stringify(ids));
    } catch (error) {
      console.warn('[desktop profiles] Could not save update restart record:', error);
    }
  };
  const remove = (
    id: string,
    activeId: string,
    prune: (profiles: DesktopProfileRecord[]) => void
  ): string | undefined => {
    if (id === PRIMARY_PROFILE || id === activeId) return 'PROTECTED_PROFILE';
    const result = locked(() => {
      const registry = read();
      const profiles = registry.profiles.filter((record) => record.id !== id);
      if (profiles.length === registry.profiles.length) return 'UNKNOWN_PROFILE';
      const target = profileDir(id);
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if ((stat && !stat.isDirectory()) || isProfileRunning(id)) return 'PROFILE_RUNNING';
      fs.rmSync(runningFile(id), { force: true });
      write({ ...registry, profiles });
      prune(profiles);
      return { target };
    });
    if (typeof result === 'string') return result;
    fs.rmSync(result.target, { recursive: true, force: true });
    return undefined;
  };
  const runningSecondaries = (): { id: string; pid: number | null }[] => {
    try {
      checkDirectory(ownersDir);
      return fs.readdirSync(ownersDir).flatMap((name) => {
        if (!name.endsWith('.json')) return [];
        const id = name.slice(0, -'.json'.length);
        if (!isSecondaryId(id)) return [];
        const pid = runningProfilePid(id);
        return pid === undefined ? [] : [{ id, pid }];
      });
    } catch (error) {
      if (!missing(error)) throw error;
      return [];
    }
  };
  return {
    dir,
    file,
    profileDir,
    read,
    locked,
    write,
    remove,
    runningFile,
    markRunning,
    runningProfilePid,
    waitForPreviousPrimary,
    isProfileRunning,
    runningSecondaries,
    saveReopenAfterUpdate,
    takeReopenAfterUpdate,
  };
}

export type ProfileRegistry = ReturnType<typeof createProfileRegistry>;
type LaunchOptions = {
  platform: NodeJS.Platform;
  packaged: boolean;
  execPath: string;
  appPath: string;
  appImage?: string;
  isDeb?: boolean;
};
export function profileCommand(
  options: LaunchOptions,
  id: string,
  quit: boolean
): [string, string[]] {
  const args = id === PRIMARY_PROFILE ? [] : [`--profile=${id}`];
  if (quit) args.push(QUIT_PROFILE);
  if (!options.packaged) return [options.execPath, [options.appPath, ...args]];
  if (options.platform === 'darwin') {
    const bundle = path.resolve(options.execPath, '../../..');
    return ['open', ['-n', '-a', bundle, ...(args.length ? ['--args', ...args] : [])]];
  }
  return [
    options.platform === 'linux' && !options.isDeb && options.appImage
      ? options.appImage
      : options.execPath,
    args,
  ];
}
export async function spawnProfile(
  options: LaunchOptions,
  id: string,
  quit: boolean
): Promise<void> {
  const [command, args] = profileCommand(options, id, quit);
  if (options.platform === 'darwin' && options.packaged) {
    // `open` can start successfully but fail to resolve or launch the app bundle.
    await promisify(execFile)(command, args);
    return;
  }
  await new Promise<void>((resolve, reject) => {
    spawn(command, args, { detached: true, stdio: 'ignore' })
      .once('error', reject)
      .once('spawn', resolve)
      .unref();
  });
}
export async function autoLaunchProfiles(options: {
  isPrimary: boolean;
  testOrHeadless: boolean;
  optIn: boolean;
  registry: ProfileRegistry;
  open: (id: string) => Promise<boolean>;
  isQuitting: () => boolean;
}): Promise<void> {
  if (!options.isPrimary || (options.testOrHeadless && !options.optIn)) return;
  const { profiles } = options.registry.read();
  const reopenAfterUpdate = options.registry.takeReopenAfterUpdate();
  for (const { id, openOnLaunch } of profiles) {
    if (options.isQuitting()) return;
    const shouldOpen = openOnLaunch || reopenAfterUpdate.has(id);
    if (id === PRIMARY_PROFILE || !shouldOpen || options.registry.isProfileRunning(id)) continue;
    try {
      await options.open(id);
    } catch (error) {
      console.warn('[desktop profiles] Could not auto-launch profile:', error);
    }
    await delay(200, undefined, { ref: false });
  }
}
