import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { APP_ORIGIN } from './bundleProtocol';
import { createDesktopProfiles } from './desktopProfiles';
import { createProfileRegistry } from './profiles';

const ipcHandle = vi.hoisted(() =>
  vi.fn<
    (channel: string, handler: (event: unknown, ...args: unknown[]) => Promise<unknown>) => void
  >()
);
vi.mock('electron', () => ({ ipcMain: { handle: ipcHandle } }));
vi.mock('./profileIcons', () => ({
  createProfileIcons: () => ({ get: () => ({}), refresh: vi.fn(), prune: vi.fn() }),
}));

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
