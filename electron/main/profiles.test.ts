import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DesktopProfileRecord } from '../../src/app/lib/desktopBridge';
import {
  autoLaunchProfiles,
  containedPath,
  createProfileRegistry,
  processStartId,
  profileCommand,
  QUIT_PROFILE,
  selectedProfile,
  spawnProfile,
  validProfileId,
} from './profiles';

let root: string;
let registry: ReturnType<typeof createProfileRegistry>;
const record = (id: string, openOnLaunch = false): DesktopProfileRecord => ({
  id,
  name: id,
  icon: { kind: 'preset', preset: 'violet' },
  openOnLaunch,
});
const add = (...profiles: DesktopProfileRecord[]) =>
  registry.locked(() => {
    const latest = registry.read();
    registry.write({ ...latest, profiles: [...latest.profiles, ...profiles] });
  });
const deadPid = 2_147_483_647;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-profiles-test-'));
  registry = createProfileRegistry(root);
});
afterEach(() => fs.rmSync(root, { force: true, recursive: true }));

it('does not touch disk for a fresh registry and never silently accepts an invalid or unknown flag', () => {
  expect(selectedProfile(['electron'], registry.read)).toBe('default');
  expect(registry.read()).toMatchObject({ version: 1, revision: 0, profiles: [{ id: 'default' }] });
  for (const arg of [
    '--profile',
    '--profile=',
    '--profile=default',
    '--profile=../other',
    '--profile=a/b',
    '--profile=Work',
    '--profile=unknown',
  ]) {
    expect(() => selectedProfile([arg], registry.read)).toThrow('registered secondary');
  }
  expect(fs.readdirSync(root)).toEqual([]);
  expect(validProfileId('a'.repeat(48))).toBe(true);
  for (const invalid of ['a'.repeat(49), '-a', 'a\n', 'a.b', 'é'])
    expect(validProfileId(invalid)).toBe(false);
  add(record('team_2-west'));
  expect(selectedProfile(['--profile=team_2-west'], registry.read)).toBe('team_2-west');
  expect(() =>
    selectedProfile(['--profile=team_2-west', '--profile=team_2-west'], registry.read)
  ).toThrow();
});

it('recovers a stale lock with a live PID and commits CRUD as atomic replacements', () => {
  fs.mkdirSync(registry.dir);
  const lock = path.join(registry.dir, '.profiles.lock');
  fs.writeFileSync(lock, String(process.pid));
  fs.utimesSync(lock, 0, 0);
  add(record('work'));
  const reader = fs.openSync(registry.file, 'r');
  try {
    registry.locked(() => {
      const latest = registry.read();
      registry.write({
        ...latest,
        profiles: latest.profiles.map((p) => (p.id === 'work' ? { ...p, name: 'Work' } : p)),
      });
    });
    expect(JSON.parse(fs.readFileSync(reader, 'utf8'))).toMatchObject({
      revision: 1,
      profiles: [{ id: 'default' }, { name: 'work' }],
    });
    expect(registry.read()).toMatchObject({
      revision: 2,
      profiles: [{ id: 'default' }, { name: 'Work' }],
    });
  } finally {
    fs.closeSync(reader);
  }
  expect(registry.remove('work', 'default', vi.fn())).toBeUndefined();
  expect(registry.read()).toMatchObject({ revision: 3, profiles: [{ id: 'default' }] });
  expect(fs.readdirSync(registry.dir)).toEqual(['profiles.json']);
});

it('does not treat a dangling registry symlink as a fresh install', () => {
  fs.mkdirSync(registry.dir);
  const target = path.join(root, 'unavailable-registry');
  fs.symlinkSync(target, registry.file);
  expect(registry.read).toThrow('not a regular file');
  expect(() => add(record('work'))).toThrow('not a regular file');
  expect(fs.readlinkSync(registry.file)).toBe(target);
});

it('serializes concurrent writers in separate OS processes without losing revisions', async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `import { createProfileRegistry } from './profiles';
        const [root, id] = process.argv.slice(1);
        const r = createProfileRegistry(root);
        r.locked(() => {
          const latest = r.read();
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
          r.write({ ...latest, profiles: [...latest.profiles, { id, name: id, icon: { kind: 'preset', preset: 'teal' } }] });
        });`,
      resolveDir: path.dirname(fileURLToPath(import.meta.url)),
    },
    bundle: true,
    platform: 'node',
    write: false,
  });
  await Promise.all(
    ['east', 'west'].map((id) =>
      promisify(execFile)(process.execPath, ['-e', outputFiles[0]!.text, root, id])
    )
  );
  expect(registry.read().revision).toBe(2);
  expect(
    registry
      .read()
      .profiles.map(({ id }) => id)
      .sort()
  ).toEqual(['default', 'east', 'west']);
});

it.each([deadPid, process.pid])(
  'restores a stale backup and permits launch and deletion (pid=%s)',
  (pid) => {
    add(record('work'));
    const dir = registry.profileDir('work');
    fs.mkdirSync(dir);
    const marker = registry.runningFile('work');
    fs.mkdirSync(path.dirname(marker));
    const restored = JSON.stringify({ pid, startId: 'foreign-start-id' });
    fs.writeFileSync(marker, restored);
    expect(registry.runningProfilePid('work')).toBeUndefined();

    registry.markRunning('work');
    expect(registry.runningProfilePid('work')).toBe(process.pid);
    fs.writeFileSync(marker, restored);
    expect(registry.remove('work', 'default', vi.fn())).toBeUndefined();
    expect(fs.existsSync(dir)).toBe(false);
  }
);

it('ignores a hostname change and old Chromium lock when deciding liveness', () => {
  add(record('work'));
  const dir = registry.profileDir('work');
  const hostname = vi.spyOn(os, 'hostname').mockReturnValue('before-rename');
  try {
    fs.mkdirSync(dir);
    fs.symlinkSync(`before-rename-${deadPid}`, path.join(dir, 'SingletonLock'));
    hostname.mockReturnValue('after-rename');
    expect(registry.runningProfilePid('work')).toBeUndefined();
    registry.markRunning('work');
    expect(registry.runningProfilePid('work')).toBe(process.pid);
  } finally {
    hostname.mockRestore();
  }
});

it('protects unreadable and malformed markers from removal but heals corrupt JSON at launch', () => {
  add(record('work'));
  const file = registry.runningFile('work');
  fs.mkdirSync(file, { recursive: true }); // A directory at the marker path cannot be read as JSON.
  const prune = vi.fn();
  expect(registry.runningProfilePid('work')).toBeNull();
  expect(registry.remove('work', 'default', prune)).toBe('PROFILE_RUNNING');
  fs.rmdirSync(file);
  const invalid = ['{', '{"pid":0,"startId":"start"}'];
  if (process.platform === 'darwin' || process.platform === 'linux') {
    invalid.push(JSON.stringify({ pid: deadPid }), JSON.stringify({ pid: deadPid, startId: '' }));
  }
  for (const contents of invalid) {
    fs.writeFileSync(file, contents);
    expect(registry.runningProfilePid('work')).toBeNull();
    expect(registry.remove('work', 'default', prune)).toBe('PROFILE_RUNNING');
  }
  expect(prune).not.toHaveBeenCalled();
  registry.markRunning('work'); // The singleton lock has already succeeded.
  expect(registry.runningProfilePid('work')).toBe(process.pid);
  expect(registry.remove('work', 'default', prune)).toBe('PROFILE_RUNNING');
});

it('enforces strict containment and protects active, primary, running and symlinked profiles', () => {
  add(record('work'), record('link'));
  expect(() => containedPath(registry.dir, '..', 'profiles-elsewhere')).toThrow();
  expect(() => containedPath(registry.dir, '.')).toThrow();
  expect(() => containedPath(registry.dir, path.resolve(root, 'outside'))).toThrow();
  const dir = registry.profileDir('work');
  fs.mkdirSync(dir);
  registry.markRunning('work');
  const prune = vi.fn();
  expect(registry.remove('default', 'work', prune)).toBe('PROTECTED_PROFILE');
  expect(registry.remove('work', 'work', prune)).toBe('PROTECTED_PROFILE');
  expect(registry.remove('work', 'default', prune)).toBe('PROFILE_RUNNING');
  fs.symlinkSync(root, registry.profileDir('link'));
  expect(registry.remove('link', 'default', prune)).toBe('PROFILE_RUNNING');
  expect(prune).not.toHaveBeenCalled();
  fs.writeFileSync(registry.runningFile('work'), JSON.stringify({ pid: deadPid, startId: 'old' }));
  expect(registry.remove('work', 'default', prune)).toBeUndefined();
  expect(fs.existsSync(registry.profileDir('work'))).toBe(false);
  expect(prune).toHaveBeenCalledExactlyOnceWith(registry.read().profiles);
});

it('keeps a live sibling protected across profile data restores until its PID no longer matches', () => {
  add(record('work'));
  const backup = registry.read();
  const dir = registry.profileDir('work');
  fs.mkdirSync(dir);
  const marker = registry.runningFile('work');
  fs.mkdirSync(path.dirname(marker));
  const pid = process.ppid;
  const startId = processStartId(pid);
  fs.writeFileSync(marker, JSON.stringify({ pid, startId }));
  expect(registry.runningProfilePid('work')).toBe(pid);

  fs.renameSync(registry.dir, path.join(root, 'old-profiles'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(registry.file, JSON.stringify(backup));
  expect(registry.runningSecondaries()).toEqual([{ id: 'work', pid }]);
  expect(registry.remove('work', 'default', vi.fn())).toBe('PROFILE_RUNNING');
  expect(fs.existsSync(dir)).toBe(true);
  expect(() => registry.markRunning('work')).toThrow('Profile is still shutting down');

  fs.writeFileSync(marker, JSON.stringify({ pid, startId: `${startId}-old` }));
  expect(registry.runningSecondaries()).toEqual([]);
  expect(registry.remove('work', 'default', vi.fn())).toBeUndefined();
  expect(fs.existsSync(marker)).toBe(false);
});

it('writes and prunes under the registry lock, then deletes profile data outside it', () => {
  add(record('work'));
  const dir = registry.profileDir('work');
  fs.mkdirSync(dir);
  const lock = path.join(registry.dir, '.profiles.lock');
  const prune = vi.fn(() => {
    expect(fs.existsSync(lock)).toBe(true);
    expect(fs.existsSync(dir)).toBe(true);
    expect(registry.read().profiles).not.toContainEqual(record('work'));
  });
  const rmSync = fs.rmSync;
  const remove = vi.spyOn(fs, 'rmSync').mockImplementation((target, options) => {
    if (target === dir) expect(fs.existsSync(lock)).toBe(false);
    rmSync(target, options);
  });
  try {
    expect(registry.remove('work', 'default', prune)).toBeUndefined();
    expect(prune).toHaveBeenCalledOnce();
    expect(fs.existsSync(dir)).toBe(false);
  } finally {
    remove.mockRestore();
  }
});

it('launches the correct executable and passes each command argument separately', () => {
  const args = {
    appPath: '/source path',
    execPath: '/Applications/MindRoom Chat.app/Contents/MacOS/MindRoom Chat',
    packaged: true,
  };
  expect(profileCommand({ ...args, platform: 'darwin' }, 'work', true)).toEqual([
    'open',
    ['-n', '-a', '/Applications/MindRoom Chat.app', '--args', '--profile=work', QUIT_PROFILE],
  ]);
  expect(
    profileCommand({ ...args, platform: 'linux', appImage: '/tmp/file.AppImage' }, 'work', false)
  ).toEqual(['/tmp/file.AppImage', ['--profile=work']]);
  expect(
    profileCommand(
      { ...args, platform: 'linux', isDeb: true, appImage: '/tmp/inherited.AppImage' },
      'work',
      false
    )
  ).toEqual([args.execPath, ['--profile=work']]);
  expect(
    profileCommand({ ...args, platform: 'darwin', packaged: false }, 'default', false)
  ).toEqual([args.execPath, [args.appPath]]);
});

it('rejects when a moved AppImage cannot be spawned', async () => {
  await expect(
    spawnProfile(
      {
        platform: 'linux',
        packaged: true,
        appPath: root,
        execPath: process.execPath,
        appImage: path.join(root, 'MindRoom-2026.12.0.AppImage'),
      },
      'default',
      false
    )
  ).rejects.toMatchObject({ code: 'ENOENT' });
});

it('autolaunches only opted-in stopped secondaries, from the primary', async () => {
  add(record('work', true), record('running', true), record('manual'));
  registry.markRunning('running');
  const open = vi.fn(async () => true);
  const options = {
    registry,
    open,
    isPrimary: true,
    testOrHeadless: true,
    optIn: false,
    isQuitting: () => false,
  };
  await autoLaunchProfiles(options);
  await autoLaunchProfiles({ ...options, optIn: true, isPrimary: false });
  expect(open).not.toHaveBeenCalled();
  await autoLaunchProfiles({ ...options, optIn: true });
  expect(open).toHaveBeenCalledExactlyOnceWith('work');
});

it('consumes a restart record once, merging it with open-on-launch profiles', async () => {
  add(record('work'), record('automatic', true), record('running'), record('closed'));
  registry.markRunning('running');
  const pending = path.join(registry.dir, '.reopen-after-update.json');
  fs.writeFileSync(
    pending,
    JSON.stringify(['work', 'work', 'automatic', 'running', 'deleted', '../bad', 'default'])
  );
  const open = vi.fn(async () => true);
  const options = {
    registry,
    open,
    isPrimary: true,
    testOrHeadless: false,
    optIn: false,
    isQuitting: () => false,
  };
  await autoLaunchProfiles({ ...options, isPrimary: false });
  expect(fs.existsSync(pending)).toBe(true);
  const launch = () => {
    const reopenAfterUpdate = registry.takeReopenAfterUpdate();
    expect(fs.existsSync(pending)).toBe(false);
    return autoLaunchProfiles({ ...options, reopenAfterUpdate });
  };
  await launch();
  expect(open.mock.calls).toEqual([['work'], ['automatic']]);
  open.mockClear();
  await launch();
  expect(open).toHaveBeenCalledExactlyOnceWith('automatic');
  open.mockClear();
  fs.writeFileSync(pending, 'invalid JSON');
  await launch();
  expect(open.mock.calls).toEqual([['automatic']]);
});

it('validates optional account and move metadata without requiring either on old records', () => {
  const account = {
    userId: '@opal:matrix.example',
    baseUrl: 'https://matrix.example/chat',
    deviceId: 'OLD',
  };
  const moving = { userId: account.userId, baseUrl: account.baseUrl, from: 'default' };
  add(record('other'), { ...record('studio'), account, moving });
  expect(registry.read().profiles[2]).toMatchObject({ account, moving });
  const valid = registry.read();
  for (const patch of [
    { account: { ...account, userId: 'opal' } },
    { account: { ...account, deviceId: 'x'.repeat(256) } },
    { account: { ...account, baseUrl: 'file:///tmp/chat' } },
    { account: { ...account, baseUrl: `https://matrix.example/${'x'.repeat(2048)}` } },
    { moving: { ...moving, from: '../default' } },
    { moving: { ...moving, baseUrl: 'https://' } },
    { moving: { ...moving, sourceLoginId: '../unsafe' } },
    { moving: null },
  ]) {
    registry.write({
      ...valid,
      profiles: [{ ...record('studio'), ...patch } as DesktopProfileRecord],
    });
    expect(registry.read).toThrow('Invalid profile record');
  }
});
