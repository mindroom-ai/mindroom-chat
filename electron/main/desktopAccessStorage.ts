import fs from 'node:fs';
import path from 'node:path';
import { isDesktopAccountKey } from '../../src/app/lib/desktopAccountKey';
import { isRecord } from './desktopBridgeStatus';

// Keep these names in sync with the helper's native_config.py and native_host_slots.py.
export const NATIVE_CONFIG_FILENAME = 'native_config.json';
export const MATRIX_SESSION_FILENAME = 'matrix_session.json';
export const LEGACY_ACCOUNT_BINDING_FILENAME = 'legacy_account_key.json';

/** Missing and unreadable state must be distinguishable when verifying a revocation. */
export const readDesktopStorageJson = (filename: string): unknown => {
  try {
    const fd = fs.openSync(
      filename,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    );
    try {
      if (!fs.fstatSync(fd).isFile()) return null;
      const data: unknown = JSON.parse(fs.readFileSync(fd, 'utf8'));
      return data;
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : null;
  }
};

export const hasStoredAccountPairings = (accountStorage: string): boolean => {
  try {
    if (!fs.lstatSync(accountStorage).isDirectory()) return false;
    return fs.readdirSync(accountStorage, { withFileTypes: true }).some((entry) => {
      if (!entry.isDirectory() || !isDesktopAccountKey(entry.name)) return false;
      const config = readDesktopStorageJson(
        path.join(accountStorage, entry.name, 'desktop_bridge', NATIVE_CONFIG_FILENAME)
      );
      if (config === undefined) return false;
      if (!isRecord(config)) return true; // Do not claim success if the config is unreadable.
      if (config.enabled === true || config.controller != null) return true;
      return !Array.isArray(config.controllers) || config.controllers.length > 0;
    });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
};

export const hasStoredAccountState = (accountStorage: string, key: string): boolean =>
  isDesktopAccountKey(key) &&
  [MATRIX_SESSION_FILENAME, NATIVE_CONFIG_FILENAME].some((filename) => {
    // The modern helper reserves a slot for either saved file, even if the config is empty.
    try {
      fs.lstatSync(path.join(accountStorage, key, 'desktop_bridge', filename));
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  });
