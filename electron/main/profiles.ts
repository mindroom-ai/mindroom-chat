import { execFileSync, spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DESKTOP_PROFILE_PRESETS,
  type DesktopProfileRecord,
} from '../../src/app/lib/desktopBridge';

export const PRIMARY_PROFILE = 'default';
export const QUIT_PROFILE = '--mindroom-profile-quit';
export const validProfileId = (id: unknown): id is string =>
  typeof id === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(id);
export const validPreset = (preset: unknown): preset is (typeof DESKTOP_PROFILE_PRESETS)[number] =>
  DESKTOP_PROFILE_PRESETS.some((value) => value === preset);
export const missing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

const defaultProfile: DesktopProfileRecord = {
  id: PRIMARY_PROFILE,
  name: 'Default',
  icon: { kind: 'preset', preset: 'teal' },
};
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

let cachedMachineId: string | undefined;
function localMachineId(): string | undefined {
  if (cachedMachineId === undefined) {
    cachedMachineId = '';
    try {
      let id: string | undefined;
      if (process.platform === 'linux') {
        id = /^[a-f0-9]{32}$/i.exec(fs.readFileSync('/etc/machine-id', 'utf8').trim())?.[0];
      } else if (process.platform === 'darwin') {
        const platform = execFileSync(
          '/usr/sbin/ioreg',
          ['-rd1', '-c', 'IOPlatformExpertDevice', '-k', 'IOPlatformUUID'],
          { encoding: 'utf8', timeout: 1_000, stdio: ['ignore', 'pipe', 'ignore'] }
        );
        id = /"IOPlatformUUID"\s*=\s*"([a-f0-9-]{36})"/i.exec(platform)?.[1];
      }
      if (id && /[1-9a-f]/i.test(id)) {
        // Keep the raw OS identifier out of profile files, which may be shared across machines.
        cachedMachineId = createHmac('sha256', 'mindroom-desktop-profile-owner')
          .update(`${process.platform}:${id.toLowerCase()}`)
          .digest('hex');
      }
    } catch {
      // On systems without a readable machine ID, new markers can still use the hostname.
    }
  }
  return cachedMachineId || undefined;
}

function processStartId(pid: number): string | undefined {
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
function markerPid(file: string): number | null | undefined {
  try {
    const record = readJson(file) as {
      pid?: unknown;
      machineId?: unknown;
      host?: unknown;
      startId?: unknown;
    } | null;
    if (!validPid(record?.pid)) return null;
    const { pid, machineId, host, startId } = record;
    // Verify locality before probing a PID. A machine ID takes precedence over a mutable hostname.
    const local =
      machineId === undefined ? host && host === hostname() : machineId === localMachineId();
    if (!local) return null;
    if (!pidIsLive(pid)) return undefined;
    if (startId === undefined) return pid;
    if (typeof startId !== 'string' || !startId) return null;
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

export function runningProfilePid(dir: string): number | null | undefined {
  try {
    checkDirectory(dir);
    const running = markerPid(path.join(dir, 'running.json'));
    if (running !== undefined) return running;
    const stopping = markerPid(path.join(dir, 'stopping.json'));
    if (stopping !== undefined) return stopping;
    const [, host, rawPid] =
      /^(.+)-(\d+)$/.exec(fs.readlinkSync(path.join(dir, 'SingletonLock'))) ?? [];
    if (!host || host !== hostname()) return null;
    const pid = Number(rawPid);
    return validPid(pid) ? (pidIsLive(pid) ? pid : undefined) : null;
  } catch (error) {
    return missing(error) ? undefined : null;
  }
}
export const isProfileRunning = (dir: string): boolean => runningProfilePid(dir) !== undefined;
export function markProfileRunning(dir: string, protectShutdown: boolean): () => void {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'running.json');
  const stopping = path.join(dir, 'stopping.json');
  if (protectShutdown) {
    if (markerPid(stopping) !== undefined) throw new Error('Profile is still shutting down');
    fs.rmSync(stopping, { force: true });
  }
  const startId = protectShutdown ? processStartId(process.pid) : undefined;
  atomicWrite(
    file,
    JSON.stringify({
      pid: process.pid,
      machineId: localMachineId(),
      host: hostname(),
      startedAt: Date.now(),
      startId,
    })
  );
  return () => {
    // Electron releases SingletonLock before flushing Chromium's cookies and DOM storage.
    // Move the owner record atomically so other instances can see it until this process exits.
    if (protectShutdown) fs.renameSync(file, stopping);
    else fs.rmSync(file, { force: true });
  };
}

const waitCell = new Int32Array(new SharedArrayBuffer(4));
export function createProfileRegistry(primaryDir: string) {
  const dir = path.join(primaryDir, 'profiles');
  const file = path.join(dir, 'profiles.json');
  const profileDir = (id: string): string => {
    if (id === PRIMARY_PROFILE) return primaryDir;
    if (!isSecondaryId(id)) throw new Error('Invalid profile ID');
    return containedPath(dir, id);
  };
  const read = (): Registry => {
    checkDirectory(dir);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return { version: 1, revision: 0, profiles: [defaultProfile] };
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
        typeof record.name !== 'string' ||
        !record.name.trim() ||
        record.name.length > 80 ||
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
    if (!ids.has(PRIMARY_PROFILE)) value.profiles.unshift(defaultProfile);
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
          if (stat.isFile() && Date.now() - stat.mtimeMs > 10_000) {
            const pid = Number(fs.readFileSync(lock, 'utf8'));
            if ((!validPid(pid) || !pidIsLive(pid)) && fs.lstatSync(lock).ino === stat.ino) {
              fs.rmSync(lock, { force: true });
              continue;
            }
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
  const remove = (
    id: string,
    activeId: string,
    prune: (profiles: DesktopProfileRecord[]) => void
  ): string | undefined => {
    if (id === PRIMARY_PROFILE || id === activeId) return 'PROTECTED_PROFILE';
    if (!read().profiles.some((record) => record.id === id)) return 'UNKNOWN_PROFILE';
    return locked(() => {
      const registry = read();
      const profiles = registry.profiles.filter((record) => record.id !== id);
      if (profiles.length === registry.profiles.length) return 'UNKNOWN_PROFILE';
      const target = profileDir(id);
      if (isProfileRunning(target)) return 'PROFILE_RUNNING';
      fs.rmSync(target, { recursive: true, force: true });
      write({ ...registry, profiles });
      prune(profiles);
      return undefined;
    });
  };
  return { dir, file, profileDir, read, locked, write, remove };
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
export function spawnProfile(options: LaunchOptions, id: string, quit: boolean): void {
  const [command, args] = profileCommand(options, id, quit);
  spawn(command, args, { detached: true, stdio: 'ignore' })
    .on('error', (error) => console.error('Could not open desktop profile:', error.message))
    .unref();
}
export async function autoLaunchProfiles(options: {
  isPrimary: boolean;
  testOrHeadless: boolean;
  optIn: boolean;
  registry: ProfileRegistry;
  open: (id: string) => void;
  isQuitting: () => boolean;
}): Promise<void> {
  if (!options.isPrimary || (options.testOrHeadless && !options.optIn)) return;
  for (const { id, openOnLaunch } of options.registry.read().profiles) {
    if (options.isQuitting()) return;
    if (
      id === PRIMARY_PROFILE ||
      !openOnLaunch ||
      isProfileRunning(options.registry.profileDir(id))
    )
      continue;
    options.open(id);
    await delay(200, undefined, { ref: false });
  }
}
