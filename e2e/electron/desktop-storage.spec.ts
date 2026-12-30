import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { assertNoUnexpectedViolations, launchDesktop } from '../helpers/electronApp';

const origin = 'capacitor://localhost/';
const blobContents = 'large blob.'.repeat(12_000);
const remove = (dir: string) => fs.rmSync(dir, { recursive: true, force: true });

test.afterEach(assertNoUnexpectedViolations);

for (const restore of [false, true]) {
  test(
    restore
      ? 'recovers storage from an interrupted move'
      : 'moves LevelDB to SQLite or reopens it when safety copies are unsupported',
    async () => {
      const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-storage-e2e-'));
      const sqlite = path.join(userData, 'IndexedDB', 'capacitor_localhost_0');
      const leveldb = `${sqlite}.indexeddb.leveldb`;
      const blob = `${sqlite}.indexeddb.blob`;
      const backup = path.join(userData, 'indexeddb-safety-copy');
      try {
        let migrated = !restore;
        if (!restore && process.platform === 'linux') {
          const probe = path.join(userData, 'clone-source');
          fs.writeFileSync(probe, 'probe');
          const result = spawnSync('cp', ['--reflink=always', probe, `${probe}.copy`], {
            timeout: 5_000,
          });
          if (result.error) throw result.error;
          expect([0, 1]).toContain(result.status);
          migrated = result.status === 0;
        }
        const old = await launchDesktop({
          userData,
          disabledFeatures: 'IdbSqliteOnDiskRollout',
        });
        let version: string;
        try {
          version = await old.app.evaluate(({ app }) => app.getVersion());
          await old.page.evaluate(
            async (blobContents) =>
              new Promise<void>((resolve, reject) => {
                const open = indexedDB.open('storage-probe', 3);
                open.onupgradeneeded = () => {
                  open.result.createObjectStore('store');
                };
                open.onerror = () => reject(open.error ?? new Error('Cannot seed IndexedDB'));
                open.onsuccess = () => {
                  const db = open.result;
                  const tx = db.transaction('store', 'readwrite');
                  const store = tx.objectStore('store');
                  store.put('keep me', 'value');
                  store.put(new Blob([blobContents]), 'blob');
                  tx.oncomplete = () => {
                    db.close();
                    resolve();
                  };
                  tx.onerror = () => reject(tx.error ?? new Error('Cannot seed IndexedDB'));
                };
              }),
            blobContents
          );
        } finally {
          await old.close();
        }
        expect(fs.existsSync(leveldb)).toBe(true);
        expect(fs.readdirSync(blob, { recursive: true }).length).toBeGreaterThan(0);
        if (restore) {
          fs.mkdirSync(backup);
          for (const dir of [leveldb, blob]) {
            fs.renameSync(dir, path.join(backup, path.basename(dir)));
          }
          fs.mkdirSync(sqlite); // Finished looking, but not necessarily durable.
          fs.writeFileSync(path.join(userData, 'indexeddb-move-version'), version);
        }
        // On a filesystem without clones, also check the next launch stays on LevelDB.
        for (let opens = !migrated && !restore ? 2 : 1; opens > 0; opens--) {
          const desktop = await launchDesktop({
            userData,
            appWindow: async (app) => {
              let page: Page | undefined;
              await expect
                .poll(() => {
                  page = app
                    .windows()
                    .find(
                      (win) =>
                        win.url().startsWith(origin) &&
                        !win.url().startsWith(`${origin}_capacitor_`)
                    );
                  return page !== undefined;
                })
                .toBe(true);
              if (!page) throw new Error('Main window did not open');
              return page;
            },
          });
          try {
            expect(fs.existsSync(leveldb)).toBe(!migrated);
            expect(fs.existsSync(sqlite)).toBe(migrated);
            expect(fs.existsSync(backup)).toBe(false);
            expect(
              await desktop.page.evaluate(async () => {
                const db = await new Promise<IDBDatabase>((resolve, reject) => {
                  const open = indexedDB.open('storage-probe');
                  open.onupgradeneeded = () => open.transaction?.abort();
                  open.onerror = () =>
                    reject(open.error ?? new Error('Cannot read migrated database'));
                  open.onsuccess = () => resolve(open.result);
                });
                const store = db.transaction('store').objectStore('store');
                const read = (key: string) =>
                  new Promise<unknown>((resolve, reject) => {
                    const request = store.get(key);
                    request.onsuccess = () => resolve(request.result);
                    request.onerror = () =>
                      reject(request.error ?? new Error('Cannot read record'));
                  });
                const [value, blob] = await Promise.all([read('value'), read('blob')]);
                db.close();
                return {
                  version: db.version,
                  value,
                  text: blob instanceof Blob ? await blob.text() : null,
                };
              })
            ).toEqual({ version: 3, value: 'keep me', text: blobContents });
          } finally {
            await desktop.close();
          }
        }
      } finally {
        remove(userData);
      }
    }
  );
}
