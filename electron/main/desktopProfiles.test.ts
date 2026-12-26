import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from './bundleProtocol';
import { createDesktopProfiles } from './desktopProfiles';
import { atomicWrite, createProfileRegistry } from './profiles';

const ipcHandle = vi.hoisted(() =>
  vi.fn<
    (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => void
  >()
);
vi.mock('electron', () => ({ ipcMain: { handle: ipcHandle } }));
vi.mock('./profileIcons', async (importOriginal) => {
  const icons = await importOriginal<typeof import('./profileIcons')>();
  return {
    ...icons,
    createProfileIcons: (dir: string, basePath: string) => ({
      ...icons.createProfileIcons(dir, basePath),
      get: () => ({}),
      refresh: () => false,
    }),
  };
});

let root: string;
let registry: ReturnType<typeof createProfileRegistry>;
const writeProfiles = (...names: string[]) => {
  const latest = registry.read();
  registry.write({
    ...latest,
    profiles: [
      ...latest.profiles.filter(({ id }) => id === 'default'),
      ...names.map((name) => ({
        id: 'work',
        name,
        icon: { kind: 'preset', preset: 'teal' } as const,
      })),
    ],
  });
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-desktop-profiles-'));
  registry = createProfileRegistry(root);
  fs.mkdirSync(registry.dir);
  writeProfiles('Work');
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  ipcHandle.mockClear();
  vi.useRealTimers();
});

it('keeps the last valid active identity when the refreshed registry omits it', () => {
  const profiles = createDesktopProfiles(registry, 'work', vi.fn(), vi.fn());
  try {
    expect(profiles.active().name).toBe('Work');
    writeProfiles('Operations');
    profiles.refresh();
    expect(profiles.active().name).toBe('Operations');
    writeProfiles();
    profiles.refresh();
    expect(profiles.menu().records.map(({ id }) => id)).toEqual(['default']);
    expect(profiles.active()).toMatchObject({ id: 'work', name: 'Operations', count: 1 });
  } finally {
    profiles.close();
  }
});

it('refreshes a different backup at the same revision and ignores an identical reload', () => {
  const onChange = vi.fn();
  const profiles = createDesktopProfiles(registry, 'work', vi.fn(), onChange);
  try {
    const backup = registry.read();
    backup.profiles = backup.profiles.map((profile) =>
      profile.id === 'work'
        ? { ...profile, name: 'Restored', icon: { kind: 'preset', preset: 'crimson' } }
        : profile
    );
    atomicWrite(registry.file, JSON.stringify(backup));
    profiles.refresh();
    expect(profiles.active()).toMatchObject({ name: 'Restored', icon: { preset: 'crimson' } });
    expect(profiles.menu().records).toEqual(backup.profiles);
    expect(onChange).toHaveBeenCalledOnce();

    atomicWrite(registry.file, JSON.stringify(backup));
    profiles.refresh();
    expect(onChange).toHaveBeenCalledOnce();
  } finally {
    profiles.close();
  }
});

it('watches a restored directory for sibling edits without polling a healthy watch', async () => {
  vi.useFakeTimers();
  // Exercise a non-temporary profile directory even when os.tmpdir() is used on macOS.
  const realpath = vi.spyOn(fs, 'realpathSync').mockReturnValue('/Users/test/profiles');
  const makeWatcher = () => Object.assign(new EventEmitter(), { close: vi.fn() });
  const initialWatcher = makeWatcher();
  type WatchDirectory = (
    dir: string,
    options: fs.WatchOptions,
    listener: fs.WatchListener<string>
  ) => fs.FSWatcher;
  const watch = vi
    .spyOn(fs as { watch: WatchDirectory }, 'watch')
    .mockReturnValueOnce(initialWatcher as unknown as fs.FSWatcher)
    .mockImplementation(() => makeWatcher() as unknown as fs.FSWatcher);
  const onChange = vi.fn();
  const profiles = createDesktopProfiles(registry, 'work', vi.fn(), onChange);
  try {
    profiles.refresh();
    fs.renameSync(registry.dir, path.join(root, 'old-profiles'));
    registry.locked(() => writeProfiles('Restored'));
    profiles.refresh();
    expect(profiles.active().name).toBe('Restored');
    expect(initialWatcher.close).toHaveBeenCalledOnce();
    expect(watch.mock.calls.map(([dir]) => dir)).toEqual([registry.dir, registry.dir]);
    expect(vi.getTimerCount()).toBe(0);

    onChange.mockClear();
    registry.locked(() => writeProfiles('Sibling edit'));
    watch.mock.calls[1]![2]('rename', 'profiles.json');
    await vi.runOnlyPendingTimersAsync();
    expect(profiles.active().name).toBe('Sibling edit');
    expect(onChange).toHaveBeenCalledOnce();
  } finally {
    profiles.close();
    watch.mockRestore();
    realpath.mockRestore();
  }
});

it('defers updates when a restored registry omits a running secondary', async () => {
  const launch = vi.fn(async () => undefined);
  const profiles = createDesktopProfiles(registry, 'default', launch, vi.fn());
  registry.markRunning('work');
  try {
    writeProfiles();
    await expect(profiles.closeSecondaries()).resolves.toBe(false);
    expect(launch).not.toHaveBeenCalled();

    // The persistent marker is no longer owned once the process is dead.
    const marker = registry.runningFile('work');
    fs.writeFileSync(marker, JSON.stringify({ pid: 2_147_483_647, startId: 'old' }));
    await expect(profiles.closeSecondaries()).resolves.toBe(true);
    expect(fs.existsSync(marker)).toBe(true);
    expect(launch).not.toHaveBeenCalled();
  } finally {
    profiles.close();
  }
});

it('reopens only the stopped secondary when another refuses to quit', async () => {
  const latest = registry.read();
  registry.write({
    ...latest,
    profiles: [...latest.profiles, { ...latest.profiles[1]!, id: 'busy' }],
  });
  registry.markRunning('work');
  registry.markRunning('busy');
  const launch = vi.fn(async (id: string, quit: boolean) => {
    if (quit && id === 'work') {
      fs.writeFileSync(
        registry.runningFile(id),
        JSON.stringify({ pid: 2_147_483_647, startId: 'old' })
      );
    }
  });
  const profiles = createDesktopProfiles(registry, 'default', launch, vi.fn());
  try {
    await expect(profiles.closeSecondaries()).resolves.toBe(false);
    await profiles.reopenSecondaries();
    await profiles.reopenSecondaries();
    expect(launch.mock.calls.filter(([, quit]) => !quit)).toEqual([['work', false]]);
  } finally {
    profiles.close();
  }
});

it('waits for the profile launch result before reporting success over IPC', async () => {
  const launch = vi.fn(async () => {
    throw new Error('AppImage not found');
  });
  const profiles = createDesktopProfiles(registry, 'default', launch, vi.fn());
  const senderFrame = { origin: APP_ORIGIN, url: `${APP_ORIGIN}/` };
  const sender = {
    mainFrame: senderFrame,
    isDestroyed: () => false,
  } as unknown as Electron.WebContents;
  try {
    profiles.register(() => [sender]);
    const [, open] = ipcHandle.mock.calls.find(([channel]) => channel === 'desktop:profiles-open')!;
    await expect(open({ sender, senderFrame }, 'work')).resolves.toEqual({
      ok: false,
      code: 'INTERNAL_ERROR',
    });
    expect(launch).toHaveBeenCalledExactlyOnceWith('work', false);
  } finally {
    profiles.close();
  }
});

it('rejects a missing staged image without changing the saved profile or its custom icon', async () => {
  const dir = path.join(registry.dir, 'icons');
  const fileName = 'work-0123456789abcdef.png';
  const file = path.join(dir, fileName);
  const png = Buffer.from('existing PNG');
  fs.mkdirSync(dir);
  fs.writeFileSync(file, png);
  const latest = registry.read();
  registry.write({
    ...latest,
    profiles: latest.profiles.map((profile) =>
      profile.id === 'work' ? { ...profile, icon: { kind: 'custom', fileName } } : profile
    ),
  });
  const previous = registry.read();
  const profiles = createDesktopProfiles(registry, 'default', vi.fn(), vi.fn());
  const senderFrame = { origin: APP_ORIGIN, url: `${APP_ORIGIN}/` };
  const sender = {
    mainFrame: senderFrame,
    isDestroyed: () => false,
  } as unknown as Electron.WebContents;
  try {
    profiles.register(() => [sender]);
    const [, save] = ipcHandle.mock.calls.find(([channel]) => channel === 'desktop:profiles-save')!;
    await expect(
      save(
        { sender, senderFrame },
        { id: 'work', name: 'Renamed', icon: { stageToken: 'a'.repeat(32) } }
      )
    ).resolves.toEqual({ ok: false, code: 'INVALID_IMAGE' });
    expect(registry.read()).toEqual(previous);
    expect(fs.readFileSync(file)).toEqual(png);
  } finally {
    profiles.close();
  }
});

it('keeps the staged image available to retry a failed registry write', async () => {
  const dir = path.join(registry.dir, 'icons');
  const stageToken = 'b'.repeat(32);
  const staged = path.join(dir, `.staged-${stageToken}.png`);
  fs.mkdirSync(dir);
  fs.writeFileSync(staged, 'staged PNG');
  const write = vi.spyOn(registry, 'write').mockImplementationOnce(() => {
    throw new Error('Disk full');
  });
  const profiles = createDesktopProfiles(registry, 'default', vi.fn(), vi.fn());
  const senderFrame = { origin: APP_ORIGIN, url: `${APP_ORIGIN}/` };
  const sender = {
    mainFrame: senderFrame,
    isDestroyed: () => false,
  } as unknown as Electron.WebContents;
  try {
    profiles.register(() => [sender]);
    const [, save] = ipcHandle.mock.calls.find(([channel]) => channel === 'desktop:profiles-save')!;
    const invoke = () => save({ sender, senderFrame }, { id: 'work', icon: { stageToken } });
    await expect(invoke()).resolves.toEqual({ ok: false, code: 'INTERNAL_ERROR' });
    expect(fs.readFileSync(staged, 'utf8')).toBe('staged PNG');
    await expect(invoke()).resolves.toEqual({ ok: true, value: 'work' });
    expect(registry.read().profiles.find(({ id }) => id === 'work')?.icon).toMatchObject({
      kind: 'custom',
      fileName: expect.stringMatching(/^work-[a-f0-9]{16}\.png$/),
    });
    expect(fs.existsSync(staged)).toBe(false);
  } finally {
    profiles.close();
    write.mockRestore();
  }
});

it('requires an unexpired gesture for deletion and only consumes it after parsing the ID', async () => {
  vi.useFakeTimers();
  const profiles = createDesktopProfiles(registry, 'default', vi.fn(), vi.fn());
  const senderFrame = { origin: APP_ORIGIN, url: `${APP_ORIGIN}/` };
  const owner = {
    mainFrame: senderFrame,
    isDestroyed: () => false,
  } as unknown as Electron.WebContents;
  try {
    profiles.register(() => [owner]);
    const [, remove] = ipcHandle.mock.calls.find(
      ([channel]) => channel === 'desktop:profiles-remove'
    )!;
    const invoke = (id: string) => remove({ sender: owner, senderFrame }, id);
    const noGesture = { ok: false, code: 'NO_USER_GESTURE' };
    await expect(invoke('work')).resolves.toEqual(noGesture);
    profiles.noteGesture();
    vi.advanceTimersByTime(10_001);
    await expect(invoke('work')).resolves.toEqual(noGesture);
    expect(registry.read().profiles).toContainEqual(expect.objectContaining({ id: 'work' }));

    profiles.noteGesture();
    await expect(invoke('../work')).resolves.toEqual({ ok: false, code: 'BAD_ARGUMENTS' });
    await expect(invoke('work')).resolves.toEqual({ ok: true, value: undefined });
    expect(registry.read().profiles.map(({ id }) => id)).toEqual(['default']);
    await expect(invoke('work')).resolves.toEqual(noGesture);
  } finally {
    profiles.close();
  }
});

const studio = { userId: '@opal:matrix.example', baseUrl: 'https://matrix.example' };
const ok = { ok: true, value: undefined };
function register(activeId: string) {
  const launch = vi.fn<(id: string, quit: boolean) => Promise<void>>().mockResolvedValue(undefined);
  const desktop = createDesktopProfiles(registry, activeId, launch, vi.fn());
  const senderFrame = { origin: APP_ORIGIN, url: `${APP_ORIGIN}/` };
  const sender = {
    mainFrame: senderFrame,
    isDestroyed: () => false,
  } as unknown as Electron.WebContents;
  ipcHandle.mockClear();
  desktop.register(() => [sender]);
  const handlers = new Map(ipcHandle.mock.calls);
  return {
    launch,
    close: desktop.close,
    invoke: (method: string, ...args: unknown[]) =>
      handlers.get(`desktop:profiles-${method}`)!({ sender, senderFrame }, ...args),
  };
}

const sourceLoginId = '964fadbb-47ac-4efa-b66c-e64425e282d3';

it('does not create a profiles directory for the first signed-out primary report', async () => {
  fs.rmSync(registry.dir, { recursive: true });
  const primary = register('default');
  try {
    await expect(primary.invoke('report-account', null)).resolves.toEqual(ok);
    expect(fs.existsSync(registry.dir)).toBe(false);
    await expect(
      primary.invoke('report-account', { ...studio, deviceId: 'PRIMARY' })
    ).resolves.toEqual(ok);
    await expect(primary.invoke('report-account', null)).resolves.toEqual(ok);
    expect(registry.read().profiles[0]?.account).toBeUndefined();
    expect(registry.read().revision).toBe(2);
    fs.rmSync(registry.file);
    expect(registry.read().profiles[0]?.account).toBeUndefined();
  } finally {
    primary.close();
  }
});

it('reuses secondary apps by reported account or pending move and does not overwrite their branding', async () => {
  const source = register('default');
  const work = register('work');
  try {
    await work.invoke('report-account', { ...studio, deviceId: 'WORK' });
    await expect(
      source.invoke('open-account', { ...studio, sourceLoginId, name: 'Opal' })
    ).resolves.toEqual(ok);
    expect(source.launch).toHaveBeenCalledExactlyOnceWith('work', false, true);
    await work.invoke('report-account', null);
    await expect(
      source.invoke('open-account', { ...studio, sourceLoginId, name: 'Opal' })
    ).resolves.toEqual(ok);
    expect(source.launch).toHaveBeenLastCalledWith('work', false, true);
    expect(registry.read().profiles).toEqual([
      expect.objectContaining({ id: 'default' }),
      expect.objectContaining({
        id: 'work',
        name: 'Work',
        moving: { ...studio, from: 'default', sourceLoginId },
      }),
    ]);
  } finally {
    source.close();
    work.close();
  }
});

it('creates a distinct app if only the primary or caller matches, even with an invalid PNG', async () => {
  const source = register('work');
  const primary = register('default');
  try {
    await primary.invoke('report-account', { ...studio, deviceId: 'PRIMARY' });
    await source.invoke('report-account', { ...studio, deviceId: 'WORK' });
    await expect(
      source.invoke('open-account', {
        ...studio,
        sourceLoginId,
        userId: 'not a matrix id',
        name: 'Studio',
      })
    ).resolves.toEqual({ ok: false, code: 'BAD_ARGUMENTS' });
    await expect(
      source.invoke('open-account', {
        ...studio,
        sourceLoginId,
        name: 'Studio',
        iconPng: Uint8Array.of(0),
      })
    ).resolves.toEqual(ok);
    const created = registry.read().profiles[2]!;
    expect(created.id).not.toMatch(/^(?:default|work)$/);
    expect(created).toMatchObject({
      name: 'Studio',
      icon: { kind: 'preset', preset: 'cobalt' },
      moving: { ...studio, from: 'work', sourceLoginId },
    });
    expect(source.launch).toHaveBeenCalledExactlyOnceWith(created.id, false, true);
  } finally {
    source.close();
    primary.close();
  }
});

it('reports only for the caller, preserves both fields across saves, and only lets the source finish', async () => {
  const source = register('default');
  const work = register('work');
  const account = { ...studio, deviceId: 'NEW' };
  try {
    await expect(work.invoke('report-account', { ...account, id: 'default' })).resolves.toEqual(ok);
    expect(registry.read().profiles[0]?.account).toBeUndefined();
    const revision = registry.read().revision;
    await expect(work.invoke('report-account', account)).resolves.toEqual(ok);
    expect(registry.read().revision).toBe(revision);
    await source.invoke('open-account', { ...studio, sourceLoginId, name: 'Opal' });
    await source.invoke('save', { id: 'work', name: 'Renamed' });
    await work.invoke('finish-move', 'work');
    await expect(source.invoke('list')).resolves.toMatchObject({
      value: {
        profiles: [
          expect.anything(),
          expect.objectContaining({
            name: 'Renamed',
            account,
            moving: { ...studio, from: 'default', sourceLoginId },
          }),
        ],
      },
    });
    await source.invoke('finish-move', 'work');
    expect(registry.read().profiles[1]?.moving).toBeUndefined();
    expect(registry.read().profiles[1]?.account).toEqual(account);
  } finally {
    source.close();
    work.close();
  }
});
