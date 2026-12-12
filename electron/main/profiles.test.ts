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
  isProfileRunning,
  markProfileRunning,
  profileCommand,
  QUIT_PROFILE,
  runningProfilePid,
  selectedProfile,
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

it('commits CRUD as atomic replacements with increasing revisions and cleans stale locks', () => {
  fs.mkdirSync(registry.dir);
  const lock = path.join(registry.dir, '.profiles.lock');
  fs.writeFileSync(lock, String(deadPid));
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

it('uses both ownership markers, treating malformed or unreadable evidence as running', () => {
  const dir = registry.profileDir('work');
  const clear = markProfileRunning(dir, false);
  expect(isProfileRunning(dir)).toBe(true);
  clear();
  expect(isProfileRunning(dir)).toBe(false);
  const marker = path.join(dir, 'running.json');
  const singleton = path.join(dir, 'SingletonLock');
  fs.writeFileSync(marker, JSON.stringify({ pid: deadPid, host: os.hostname(), startedAt: 0 }));
  expect(isProfileRunning(dir)).toBe(false);
  fs.symlinkSync(`${os.hostname()}-${deadPid}`, singleton);
  expect(isProfileRunning(dir)).toBe(false);
  fs.unlinkSync(singleton);
  fs.symlinkSync(`${os.hostname()}-${process.pid}`, singleton);
  expect(runningProfilePid(dir)).toBe(process.pid);
  fs.unlinkSync(singleton);
  fs.writeFileSync(singleton, 'not a symlink');
  expect(isProfileRunning(dir)).toBe(true);
  fs.unlinkSync(singleton);
  fs.writeFileSync(marker, '{}');
  expect(isProfileRunning(dir)).toBe(true);
});

it.each(['SingletonLock', 'running.json', 'stopping.json'])(
  'protects a profile with a foreign %s even when the PID is absent locally',
  (file) => {
    add(record('work'));
    const dir = registry.profileDir('work');
    fs.mkdirSync(dir);
    const owner = path.join(dir, file);
    const foreignHost = `other-host-${os.hostname()}`;
    if (file === 'SingletonLock') fs.symlinkSync(`${foreignHost}-${deadPid}`, owner);
    else fs.writeFileSync(owner, JSON.stringify({ pid: deadPid, host: foreignHost, startedAt: 0 }));
    const session = path.join(dir, 'Cookies');
    fs.writeFileSync(session, 'session');

    expect(registry.remove('work', 'default', vi.fn())).toBe('PROFILE_RUNNING');
    expect(runningProfilePid(dir)).toBeNull();
    expect(fs.readFileSync(session, 'utf8')).toBe('session');
    expect(registry.read().profiles).toContainEqual(record('work'));
  }
);

it('treats a marker with an unverifiable host as ambiguous', () => {
  const dir = registry.profileDir('work');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'stopping.json'), JSON.stringify({ pid: deadPid, startedAt: 0 }));
  expect(runningProfilePid(dir)).toBeNull();
});

it('protects a profile on another machine even when both machines have the same hostname', () => {
  add(record('work'));
  const dir = registry.profileDir('work');
  fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dir, 'stopping.json'),
    JSON.stringify({ pid: deadPid, machineId: '0'.repeat(64), host: os.hostname(), startedAt: 0 })
  );
  expect(registry.remove('work', 'default', vi.fn())).toBe('PROFILE_RUNNING');
  expect(() => markProfileRunning(dir, true)).toThrow('still shutting down');
});

it('enforces strict containment and protects active, primary, running and symlinked profiles', () => {
  add(record('work'), record('link'));
  expect(() => containedPath(registry.dir, '..', 'profiles-elsewhere')).toThrow();
  expect(() => containedPath(registry.dir, '.')).toThrow();
  expect(() => containedPath(registry.dir, path.resolve(root, 'outside'))).toThrow();
  const clear = markProfileRunning(registry.profileDir('work'), false);
  const prune = vi.fn();
  expect(registry.remove('default', 'work', prune)).toBe('PROTECTED_PROFILE');
  expect(registry.remove('work', 'work', prune)).toBe('PROTECTED_PROFILE');
  expect(registry.remove('work', 'default', prune)).toBe('PROFILE_RUNNING');
  fs.symlinkSync(root, registry.profileDir('link'));
  expect(registry.remove('link', 'default', prune)).toBe('PROFILE_RUNNING');
  expect(prune).not.toHaveBeenCalled();
  clear();
  expect(registry.remove('work', 'default', prune)).toBeUndefined();
  expect(fs.existsSync(registry.profileDir('work'))).toBe(false);
  expect(prune).toHaveBeenCalledExactlyOnceWith(registry.read().profiles);
});

it('protects profile data after Chromium releases its lock but while the PID is still live', () => {
  add(record('work'));
  const dir = registry.profileDir('work');
  const finish = markProfileRunning(dir, true);
  const singleton = path.join(dir, 'SingletonLock');
  fs.symlinkSync(`${os.hostname()}-${process.pid}`, singleton);
  const session = path.join(dir, 'Cookies');
  fs.writeFileSync(session, 'session');

  finish();
  fs.unlinkSync(singleton);
  expect(fs.existsSync(path.join(dir, 'running.json'))).toBe(false);
  expect(registry.remove('work', 'default', vi.fn())).toBe('PROFILE_RUNNING');
  expect(fs.readFileSync(session, 'utf8')).toBe('session');
  expect(() => markProfileRunning(dir, true)).toThrow('still shutting down');

  const probe = vi.spyOn(process, 'kill').mockImplementationOnce(() => {
    throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
  });
  try {
    expect(registry.remove('work', 'default', vi.fn())).toBeUndefined();
    expect(probe).toHaveBeenCalledExactlyOnceWith(process.pid, 0);
    expect(fs.existsSync(dir)).toBe(false);
  } finally {
    probe.mockRestore();
  }
});

it('allows relaunch and deletion after a stopped profile PID is reused', () => {
  add(record('work'));
  const dir = registry.profileDir('work');
  const finish = markProfileRunning(dir, true);
  finish();
  const stopping = path.join(dir, 'stopping.json');
  const owner = JSON.parse(fs.readFileSync(stopping, 'utf8')) as {
    pid: number;
    host: string;
    startId: string;
  };
  expect(owner).toMatchObject({ pid: process.pid, host: os.hostname() });
  expect(owner.startId).toMatch(/^(darwin|linux):.+$/);

  // The PID still answers a liveness probe, but belongs to a different process creation.
  const reusePid = () =>
    fs.writeFileSync(stopping, JSON.stringify({ ...owner, startId: `${owner.startId}-old` }));
  reusePid();
  expect(isProfileRunning(dir)).toBe(false);
  const stopNewOwner = markProfileRunning(dir, true);
  expect(fs.existsSync(stopping)).toBe(false);
  expect(isProfileRunning(dir)).toBe(true);
  stopNewOwner();
  reusePid();
  expect(registry.remove('work', 'default', vi.fn())).toBeUndefined();
  expect(fs.existsSync(dir)).toBe(false);
});

it('recovers a completed local shutdown after a hostname change', () => {
  add(record('work'));
  const dir = registry.profileDir('work');
  markProfileRunning(dir, true)();
  const stopping = path.join(dir, 'stopping.json');
  const owner = JSON.parse(fs.readFileSync(stopping, 'utf8')) as { host: string };
  // The stored hostname is now out of date, but this is still the same machine.
  const oldMarker = JSON.stringify({ ...owner, host: `old-${os.hostname()}` });
  fs.writeFileSync(stopping, oldMarker);

  expect(() => markProfileRunning(dir, true)).toThrow('still shutting down');
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
    throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
  });
  try {
    const stop = markProfileRunning(dir, true);
    expect(fs.existsSync(stopping)).toBe(false);
    stop();
    fs.writeFileSync(stopping, oldMarker);
    expect(isProfileRunning(dir)).toBe(false);
    expect(registry.remove('work', 'default', vi.fn())).toBeUndefined();
    expect(fs.existsSync(dir)).toBe(false);
  } finally {
    probe.mockRestore();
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

it('autolaunches only opted-in stopped secondaries, from the primary', async () => {
  add(record('work', true), record('running', true), record('manual'));
  markProfileRunning(registry.profileDir('running'), true);
  const open = vi.fn();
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
