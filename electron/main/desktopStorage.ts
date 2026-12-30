import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { app, BrowserWindow } from 'electron';
import { APP_ORIGIN } from './bundleProtocol';

const FEATURE = 'IdbSqliteOnDiskRollout';
const PAGE = `${APP_ORIGIN}/_capacitor_desktop_storage.html`;
const exists = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
const remove = (file: string) => fs.rmSync(file, { recursive: true, force: true });

export type StorageMove = { leveldb: string; sqlite: string; backup: string };
type Blocked = { backup: string; blocked: 'restore' | 'override' };

function sync(file: string, tree = false): void {
  const entry = fs.statSync(file);
  if (tree && entry.isDirectory()) {
    for (const child of fs.readdirSync(file, { withFileTypes: true }))
      if (child.isFile() || child.isDirectory()) sync(path.join(file, child.name), true);
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    fs.fsyncSync(fd);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    const unsupported = ['EINVAL', 'ENOTSUP', 'ENOSYS'].includes(code ?? '');
    if (!entry.isDirectory() || !unsupported) throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function retire(backup: string): void {
  const draft = `${backup}.tmp`;
  fs.renameSync(backup, draft);
  sync(path.dirname(backup));
  remove(draft);
}

function directoryBytes(dir: string): number {
  if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Expected a storage directory: ${dir}`);
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).reduce((size, entry) => {
    if (entry.isDirectory()) return size;
    if (!entry.isFile()) throw new Error(`Cannot copy storage entry: ${entry.name}`);
    return size + fs.statSync(path.join(entry.parentPath, entry.name)).size;
  }, 0);
}

// Never downgrade below Electron 46 after enabling this: older Chromium deletes the SQLite data.
export function prepareDesktopStorage(
  profile: string,
  version: string,
  commandLine: Pick<Electron.CommandLine, 'getSwitchValue' | 'appendSwitch'>,
  allowMove = true
): StorageMove | Blocked | undefined {
  const sqlite = path.join(profile, 'IndexedDB', 'capacitor_localhost_0');
  const leveldb = `${sqlite}.indexeddb.leveldb`;
  const blob = `${sqlite}.indexeddb.blob`;
  const backup = path.join(profile, 'indexeddb-safety-copy');
  const draft = `${backup}.tmp`;
  const marker = path.join(profile, 'indexeddb-move-version');
  let hasSafetyCopy = true;
  try {
    hasSafetyCopy = exists(backup);
    const enabled = commandLine.getSwitchValue('enable-features');
    const disabled = commandLine.getSwitchValue('disable-features');
    const named = `${enabled},${disabled}`
      .split(',')
      .some((entry) => entry.trim().replace(/^\*/, '').split(/[:<]/, 1)[0] === FEATURE);
    if (named) return hasSafetyCopy ? { backup, blocked: 'override' } : undefined;
    remove(draft);
    if (hasSafetyCopy) {
      const savedLeveldb = path.join(backup, path.basename(leveldb));
      const savedBlob = path.join(backup, path.basename(blob));
      const indexeddb = path.dirname(leveldb);
      if (exists(savedLeveldb)) {
        remove(sqlite);
        remove(leveldb);
        fs.mkdirSync(indexeddb, { recursive: true });
        if (exists(savedBlob)) {
          remove(blob);
          fs.renameSync(savedBlob, blob);
        }
        // Last: if absent from the copy on restart, the restore is already done.
        fs.renameSync(savedLeveldb, leveldb);
      }
      if (exists(indexeddb)) sync(indexeddb);
      retire(backup);
      hasSafetyCopy = false;
    }
    if (exists(leveldb)) {
      if (!allowMove || (exists(marker) && fs.readFileSync(marker, 'utf8') === version))
        return undefined;
      const sources = exists(blob) ? [leveldb, blob] : [leveldb];
      const bytes = sources.reduce((sum, source) => sum + directoryBytes(source), 0);
      const { bavail, blocks, bsize } = fs.statfsSync(profile);
      // Chromium needs 2.5x plus 1% of the disk; macOS cp -c can need one more full copy.
      if (bavail * bsize <= 4 * bytes + 0.01 * blocks * bsize)
        throw new Error('Not enough free disk');
      fs.writeFileSync(marker, version);
      fs.mkdirSync(draft, { mode: 0o700 });
      try {
        const mac = process.platform === 'darwin';
        const flags = mac ? ['-Rc'] : ['-R', '--reflink=always'];
        execFileSync(mac ? '/bin/cp' : 'cp', [...flags, ...sources, draft], {
          timeout: 60_000,
          killSignal: 'SIGKILL',
        });
        sync(draft, true);
        fs.renameSync(draft, backup);
      } catch (error) {
        remove(draft);
        throw error;
      }
      hasSafetyCopy = true;
      sync(profile);
    }
    commandLine.appendSwitch(
      'enable-features',
      [enabled, `${FEATURE}:stage/MigrateDataToSqliteGentle`].filter(Boolean).join(',')
    );
    return hasSafetyCopy ? { leveldb, sqlite, backup } : undefined;
  } catch (error) {
    console.warn('[desktop storage] SQLite upgrade not started:', error);
    // A failed restore must not expose potentially incomplete data to Chromium.
    return hasSafetyCopy ? { backup, blocked: 'restore' } : undefined;
  }
}

export async function moveDesktopStorage(
  { leveldb, sqlite, backup }: StorageMove,
  isQuitting: () => boolean,
  execPath?: string
): Promise<false | (() => void)> {
  const deadline = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const quit = () => {
    if (!isQuitting()) app.quit();
  };
  try {
    const progress = new BrowserWindow({
      width: 340,
      height: 125,
      useContentSize: true,
      resizable: false,
      autoHideMenuBar: true,
      show: false,
      webPreferences: { sandbox: true },
    });
    progress.once('closed', quit);
    timer = setTimeout(() => {
      if (!isQuitting() && !progress.isDestroyed()) progress.show();
    }, 1000);
    await Promise.race([
      progress.loadURL(PAGE).then(async () => {
        await progress.webContents.executeJavaScript('indexedDB.databases()');
        let lastSqlite = performance.now();
        while (exists(leveldb)) {
          if (exists(sqlite)) lastSqlite = performance.now();
          else if (performance.now() - lastSqlite >= 30_000)
            throw new Error('Chromium skipped or failed the IndexedDB upgrade');
          await delay(200, undefined, { signal: deadline.signal });
        }
      }),
      delay(10 * 60_000, undefined, { signal: deadline.signal }).then(() => {
        throw new Error('IndexedDB upgrade timed out');
      }),
    ]);
    if (isQuitting()) return false;
    if (!exists(sqlite)) throw new Error('IndexedDB upgrade did not produce SQLite storage');
    sync(sqlite, true);
    sync(path.dirname(sqlite));
    retire(backup);
    return () => {
      progress.off('closed', quit);
      if (!progress.isDestroyed()) progress.destroy();
    };
  } catch (error) {
    if (isQuitting()) return false;
    console.warn('[desktop storage] SQLite upgrade failed, restarting:', error);
    // Electron reuses the original command line, including --profile.
    try {
      app.relaunch(execPath ? { execPath, args: process.argv.slice(1) } : undefined);
    } finally {
      app.exit(1);
    }
    return false;
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}
