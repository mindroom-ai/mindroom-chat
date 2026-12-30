import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { prepareDesktopStorage } from './desktopStorage';

vi.mock('electron', () => ({}));
vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));

const feature = 'IdbSqliteOnDiskRollout';
const rollout = `${feature}:stage/MigrateDataToSqliteGentle`;
const version = '2.0.0';
const copy = vi.mocked(execFileSync);
const remove = (dir: string) => fs.rmSync(dir, { recursive: true, force: true });
const put = (dir: string, text: string) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'data'), text);
};
const get = (dir: string) => fs.readFileSync(path.join(dir, 'data'), 'utf8');
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-storage-'));
  const sqlite = path.join(root, 'IndexedDB', 'capacitor_localhost_0');
  const leveldb = `${sqlite}.indexeddb.leveldb`;
  const blob = `${sqlite}.indexeddb.blob`;
  const backup = path.join(root, 'indexeddb-safety-copy');
  return {
    root,
    sqlite,
    leveldb,
    blob,
    backup,
    savedLeveldb: path.join(backup, path.basename(leveldb)),
    savedBlob: path.join(backup, path.basename(blob)),
    draft: `${backup}.tmp`,
    marker: path.join(root, 'indexeddb-move-version'),
    append: vi.fn(),
    warn: vi.spyOn(console, 'warn').mockImplementation(() => {}),
  };
}
let f: ReturnType<typeof fixture>;
beforeEach(() => {
  f = fixture();
  copy.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
  remove(f.root);
});
const prepare = (enabled = 'OtherEnabled', disabled = 'OtherDisabled') =>
  prepareDesktopStorage(f.root, version, {
    getSwitchValue: (key) => (key === 'enable-features' ? enabled : disabled),
    appendSwitch: f.append,
  });
const expectEnabled = () =>
  expect(f.append).toHaveBeenCalledExactlyOnceWith('enable-features', `OtherEnabled,${rollout}`);
const freeDisk = (bavail: number) => {
  const current = fs.statfsSync(f.root);
  return vi
    .spyOn(fs, 'statfsSync')
    .mockImplementation(() => ({ ...current, bavail, blocks: 1_000, bsize: 4_096 }));
};

it.each(['new', 'moved', 'retired'])(
  'uses SQLite for a %s profile and ignores a half-deleted draft',
  (state) => {
    if (state !== 'new') put(f.sqlite, 'SQLite data');
    if (state === 'retired') put(path.join(f.draft, path.basename(f.leveldb)), 'old copy');
    expect(prepare()).toBeUndefined();
    expectEnabled();
    expect(fs.existsSync(f.backup)).toBe(false);
    expect(fs.existsSync(f.draft)).toBe(false);
    if (state !== 'new') expect(get(f.sqlite)).toBe('SQLite data');
    expect(f.warn).not.toHaveBeenCalled();
  }
);

it.each(['finished-looking', 0, 1, 2, 3, 4, 5])('restores a published copy: %s', (completed) => {
  put(f.sqlite, 'discard');
  put(f.leveldb, 'incomplete');
  put(f.blob, 'incomplete');
  put(f.savedLeveldb, 'saved db');
  put(f.savedBlob, 'saved blob');
  fs.writeFileSync(f.marker, version);
  if (typeof completed !== 'number') remove(f.leveldb);
  else
    [
      () => remove(f.sqlite),
      () => remove(f.leveldb),
      () => remove(f.blob),
      () => fs.renameSync(f.savedBlob, f.blob),
      () => fs.renameSync(f.savedLeveldb, f.leveldb),
    ]
      .slice(0, completed)
      .forEach((step) => step());
  expect(prepare()).toBeUndefined();
  expect(get(f.leveldb)).toBe('saved db');
  expect(get(f.blob)).toBe('saved blob');
  expect(fs.existsSync(f.sqlite)).toBe(false);
  expect(fs.existsSync(f.backup)).toBe(false);
  expect(f.append).not.toHaveBeenCalled();
  expect(f.warn).not.toHaveBeenCalled();
});

it.each([undefined, '1.9.0'])(
  'copies storage before enabling migration (previous marker: %s)',
  (previous) => {
    put(f.leveldb, 'stored db');
    if (previous) {
      fs.writeFileSync(f.marker, previous);
      put(f.blob, 'stored blob');
    }
    freeDisk(100);
    const sources = previous ? [f.leveldb, f.blob] : [f.leveldb];
    const mac = process.platform === 'darwin';
    copy.mockImplementation((file, args, options) => {
      expect(file).toBe(mac ? '/bin/cp' : 'cp');
      expect(args).toEqual([...(mac ? ['-Rc'] : ['-R', '--reflink=always']), ...sources, f.draft]);
      expect(options?.timeout).toBe(60_000);
      expect(fs.readFileSync(f.marker, 'utf8')).toBe(version);
      expect(f.append).not.toHaveBeenCalled();
      for (const dir of sources)
        fs.cpSync(dir, path.join(f.draft, path.basename(dir)), { recursive: true });
      return Buffer.alloc(0);
    });
    expect(prepare()).toMatchObject({ leveldb: f.leveldb, backup: f.backup });
    expectEnabled();
    expect(copy).toHaveBeenCalledOnce();
    expect(get(f.savedLeveldb)).toBe('stored db');
    if (previous) expect(get(f.savedBlob)).toBe('stored blob');
    expect(fs.existsSync(f.draft)).toBe(false);
  }
);

it.each(['low disk', 'same version', 'copy error', 'copy timeout'])(
  'leaves LevelDB untouched on %s',
  (reason) => {
    const original = 'x'.repeat(4_096);
    put(f.leveldb, original);
    put(f.blob, 'original blob');
    if (reason === 'same version') fs.writeFileSync(f.marker, version);
    freeDisk(reason === 'low disk' ? 14 : 100);
    copy.mockImplementation(() => {
      put(path.join(f.draft, 'partial'), 'incomplete');
      throw Object.assign(new Error(reason), {
        code: reason === 'copy timeout' ? 'ETIMEDOUT' : 'ENOTSUP',
      });
    });
    expect(prepare()).toBeUndefined();
    expect(f.append).not.toHaveBeenCalled();
    expect(f.warn).toHaveBeenCalledTimes(reason === 'same version' ? 0 : 1);
    expect(copy).toHaveBeenCalledTimes(reason.startsWith('copy') ? 1 : 0);
    expect(fs.existsSync(f.marker)).toBe(reason !== 'low disk');
    expect(fs.existsSync(f.backup)).toBe(false);
    expect(fs.existsSync(f.draft)).toBe(false);
    expect(get(f.leveldb)).toBe(original);
    expect(get(f.blob)).toBe('original blob');
  }
);

it.each([
  [`Other,${rollout}`, ''],
  ['', `Other,${feature}`],
  [`*${feature}<Trial`, ''],
])('does not change anything with explicit feature switches (%s / %s)', (enabled, disabled) => {
  put(f.draft, 'partial copy');
  expect(prepare(enabled, disabled)).toBeUndefined();
  expect(get(f.draft)).toBe('partial copy');
  expect(f.append).not.toHaveBeenCalled();
  expect(f.warn).not.toHaveBeenCalled();
});

it('never lets Chromium start with a safety copy that could not be restored', () => {
  put(f.savedLeveldb, 'saved db');
  const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
    throw new Error('Denied');
  });
  expect(prepare('', feature)).toEqual({ backup: f.backup, blocked: 'override' });
  expect(rename).not.toHaveBeenCalled();
  expect(prepare()).toEqual({ backup: f.backup, blocked: 'restore' });
  expect(f.append).not.toHaveBeenCalled();
  expect(f.warn).toHaveBeenCalledOnce();
  expect(get(f.savedLeveldb)).toBe('saved db');
});
