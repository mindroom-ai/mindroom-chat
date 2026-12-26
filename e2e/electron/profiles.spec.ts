import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  chromium,
  expect,
  test,
  type Browser,
  type Page,
  type ElectronApplication,
  type Locator,
} from '@playwright/test';
import { atomicWrite, createProfileRegistry } from '../../electron/main/profiles';
import {
  createSessionId,
  getSessionIndexedDbStoreName,
  getSessionRustCryptoStoreNames,
  type StoredSession,
} from '../../src/app/matrix/session/sessions';
import {
  expectActiveStoredUsername,
  logoutActiveAccount,
  readSessionStore,
} from '../helpers/accounts';
import { activeAccountButton, chooseFromAccountMenu, waitForLoggedInShell } from '../helpers/auth';
import { inspectLaunchedApp } from '../helpers/electronProfileChild';
import { startMockMatrixServer } from '../helpers/mockMatrixServer';
import {
  assertNoUnexpectedViolations,
  launchDesktop,
  type DesktopSession,
} from '../helpers/electronApp';

const title = (app: ElectronApplication) =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.getTitle());
const badgeCount = (electron: ElectronApplication) =>
  electron.evaluate(({ app }) => app.getBadgeCount());
// Electron exposes setters but no getter, so record the native image passed on live refresh.
const watchIcon = (app: ElectronApplication) =>
  app.evaluate(({ app, BrowserWindow }) => {
    const target = app.dock ?? BrowserWindow.getAllWindows()[0];
    if (!target) throw new Error('Missing native icon target');
    const apply = target.setIcon.bind(target);
    target.setIcon = (image: Electron.NativeImage | string) => {
      if (typeof image !== 'string')
        Object.assign(globalThis, { profileIcon: image.resize({ width: 32 }).toDataURL() });
      apply(image);
    };
  });
const iconApplied = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as { profileIcon?: string }).profileIcon);
const profileMenu = (app: ElectronApplication) =>
  app.evaluate(({ Menu }) =>
    Menu.getApplicationMenu()
      ?.items[0]?.submenu?.items.find((item) => item.label === 'Accounts')
      ?.submenu?.items.map(({ label, checked }) => ({ label, checked }))
  );
const manage = (app: ElectronApplication, duringNavigation = false) =>
  app.evaluate(({ BrowserWindow, Menu }, duringNavigation) => {
    const win = BrowserWindow.getAllWindows()[0];
    const submenu = Menu.getApplicationMenu()?.items[0]?.submenu?.items.find(
      (item) => item.label === 'Accounts'
    )?.submenu;
    const item = submenu?.items.find((item) => item.label === 'Manage Accounts…');
    if (!win || !item) throw new Error('Missing window or Manage Accounts menu item');
    const click = () => {
      if (process.platform === 'darwin') win.hide();
      item.click();
      return win.isVisible();
    };
    if (!duringNavigation) return click();

    const contents = win.webContents;
    const target = new URL(contents.getURL());
    target.pathname += '/profiles-menu-same-document';
    return new Promise<boolean>((resolve, reject) => {
      const onNavigate = (_event: Electron.Event, url: string, isMainFrame: boolean) => {
        if (!isMainFrame || url !== target.href) return;
        contents.off('did-navigate-in-page', onNavigate);
        // Click before Electron clears the loading state for the history update.
        resolve(click());
      };
      contents.on('did-navigate-in-page', onNavigate);
      contents
        .executeJavaScript(
          `history.replaceState(history.state, '', ${JSON.stringify(target.href)})`
        )
        .catch(reject);
    });
  }, duringNavigation);

async function confirmDelete(dialog: Locator, name: string): Promise<void> {
  await dialog.getByRole('button', { name: 'Edit' }).nth(1).click();
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(
    dialog.getByText(`Delete ${name} and its local accounts and data from this device?`)
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
}

test.afterEach(assertNoUnexpectedViolations);

test('the Separate apps dialog keeps Close and New separate app in view at 150% zoom', async () => {
  const { app, page, close } = await launchDesktop({ offline: true });
  try {
    await expect(page.locator('input[name="serverInput"]')).toBeVisible();
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setContentSize(490, 560);
    });
    await page.evaluate(async () => {
      // Page Zoom scales rem without changing the viewport size.
      document.documentElement.style.fontSize = '150%';
      const profiles = window.mindroomDesktop?.profiles;
      for (let i = 2; i <= 6; i += 1) {
        const result = await profiles?.save({ name: `App ${i}`, openOnLaunch: false });
        if (!result?.ok) throw new Error(`Could not seed app ${i}`);
      }
    });
    expect(await manage(app)).toBe(true);
    const dialog = page.getByRole('dialog', { name: 'Separate apps' });
    const closeButton = dialog.getByRole('button', { name: 'Close' });
    const createButton = dialog.getByRole('button', { name: 'New separate app' });
    const lastEdit = dialog.getByRole('button', { name: 'Edit' }).last();
    await expect(dialog.getByRole('listitem')).toHaveCount(6);
    await expect(dialog).toBeInViewport({ ratio: 1 });
    await expect(closeButton).toBeInViewport({ ratio: 1 });
    await expect(createButton).toBeInViewport({ ratio: 1 });
    await expect(lastEdit).not.toBeInViewport({ ratio: 1 });
    await lastEdit.scrollIntoViewIfNeeded();
    await expect(lastEdit).toBeInViewport({ ratio: 1 });
    await expect(closeButton).toBeInViewport({ ratio: 1 });
    await expect(createButton).toBeInViewport({ ratio: 1 });
  } finally {
    await close();
  }
});

test('Manage accounts keeps its actions reachable at 150% zoom', async () => {
  const mock = await startMockMatrixServer([], { userId: JADE, otherUserId: OPAL });
  const desktop = await launchDesktop();
  const { app, page } = desktop;
  try {
    const registry = createProfileRegistry(desktop.userData);
    const baseUrl = mock.baseUrl;
    const sessions = [JADE, OPAL, '@ruby:localhost'].map((userId, i): StoredSession => ({
      userId,
      baseUrl,
      sessionId: createSessionId(baseUrl, userId),
      deviceId: 'E2EDEVICE',
      accessToken: `account-${i}`,
      lastUsedAt: 3 - i,
    }));
    registry.locked(() => {
      const data = registry.read();
      sessions.slice(1).forEach(({ userId }, i) => {
        data.profiles.push({
          id: `app-${i}`,
          name: `App ${i + 1}`,
          icon: { kind: 'preset', preset: 'teal' },
          openOnLaunch: false,
          account: { userId, baseUrl },
        });
      });
      registry.write(data);
    });
    await page.evaluate((sessions) => {
      localStorage.setItem(
        'mindroom_multi_account_store',
        JSON.stringify({ version: 1, sessions, activeSessionId: sessions[0]?.sessionId })
      );
    }, sessions);
    await dismissWelcomeOverlays(page);
    await page.reload();
    await waitForLoggedInShell(page);
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setContentSize(700, 480);
    });
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '150%';
    });
    await chooseFromAccountMenu(page, 'Manage accounts');
    const dialog = page.getByRole('dialog', { name: 'Accounts', exact: true });
    const separateApps = dialog.getByRole('button', { name: 'Separate apps…' });
    const close = dialog.getByRole('button', { name: 'Close' });
    const warning = dialog.getByText(/check its encrypted messages before removing this copy/);
    await expect(warning).toHaveCount(2);
    await expect(separateApps).toBeInViewport({ ratio: 1 });
    await expect(close).toBeInViewport({ ratio: 1 });
    await expect(warning.last()).not.toBeInViewport({ ratio: 1 });
    await warning.last().scrollIntoViewIfNeeded();
    await expect(warning.last()).toBeInViewport({ ratio: 1 });
    await expect(close).toBeInViewport({ ratio: 1 });
    await expect(separateApps).toBeInViewport({ ratio: 1 });
    await separateApps.click();
    await expect(page.getByRole('dialog', { name: 'Separate apps' })).toBeVisible();
  } finally {
    await desktop.close().finally(() => mock.close());
  }
});

test('Manage Accounts opens during same-document navigation', async () => {
  const { app, page, close } = await launchDesktop({ offline: true });
  try {
    await expect(page.locator('input[name="serverInput"]')).toBeVisible();
    expect(await manage(app, true)).toBe(true);
    await expect(page.getByRole('dialog', { name: 'Separate apps' })).toBeVisible();
  } finally {
    await close();
  }
});

test('desktop profiles isolate instances and live-sync independent native identities', async () => {
  test.setTimeout(90_000);
  // Chromium's Unix singleton socket should use short paths on macOS.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-profiles-'));
  const registry = createProfileRegistry(root);
  let primary: DesktopSession | undefined;
  let secondary: DesktopSession | undefined;
  try {
    primary = await launchDesktop({ userData: root, offline: true });
    const { app: primaryApp, page: primaryPage } = primary;
    await expect(primary.page.locator('input[name="serverInput"]')).toBeVisible();
    expect(fs.existsSync(path.join(root, 'profiles'))).toBe(false);
    expect(await manage(primary.app)).toBe(true);
    const primaryDialog = primary.page.getByRole('dialog', { name: 'Separate apps' });
    await primaryDialog.getByRole('button', { name: 'New separate app' }).click();
    await primaryDialog.getByRole('textbox', { name: 'App name' }).fill('Work');
    await primaryDialog.getByRole('radio', { name: 'Cobalt' }).check();
    for (const image of await primaryDialog.getByRole('radiogroup').locator('img').all()) {
      expect(
        await image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth === 128)
      ).toBe(true);
    }
    await primaryDialog.getByRole('button', { name: 'Save' }).click();
    await expect(primaryDialog.getByText('Work', { exact: true })).toBeVisible();
    const work = await primary.page.evaluate(async () => {
      const res = await window.mindroomDesktop?.profiles?.list();
      if (!res?.ok) throw new Error('Could not list profiles');
      const record = res.value.profiles.find(({ name }) => name === 'Work');
      if (!record) throw new Error('Missing Work profile');
      localStorage.setItem('profile-isolation', 'primary');
      return record;
    });
    await primary.page.evaluate(() => window.mindroomDesktop?.setBadge(7));
    await expect.poll(() => badgeCount(primaryApp)).toBe(7);
    secondary = await launchDesktop({ userData: root, profile: work.id, offline: true });
    const { app: secondaryApp, page: secondaryPage } = secondary;
    await expect(secondaryPage.locator('input[name="serverInput"]')).toBeVisible();
    expect(secondaryApp.process().pid).not.toBe(primaryApp.process().pid);
    const dataPaths = (app: ElectronApplication) =>
      app.evaluate(({ app }) => [app.getPath('userData'), app.getPath('sessionData')]);
    expect((await dataPaths(primaryApp))[0]).toBe(root);
    expect(await dataPaths(secondaryApp)).toEqual(
      Array<string>(2).fill(path.join(root, 'profiles', work.id))
    );
    expect(
      await secondaryPage.evaluate(() => {
        const bridge = window.mindroomDesktop;
        bridge?.setBadge(3);
        return {
          currentId: bridge?.profiles?.currentId,
          singletonBridgesAbsent: [
            bridge?.update,
            bridge?.quickCapture,
            bridge?.desktopAccess,
            bridge?.shellApproval,
          ].every((item) => item === undefined),
          storage: localStorage.getItem('profile-isolation'),
        };
      })
    ).toEqual({ currentId: work.id, singletonBridgesAbsent: true, storage: null });
    await expect.poll(() => badgeCount(secondaryApp)).toBe(3);
    expect(await badgeCount(primaryApp)).toBe(7);
    const linuxWorkEntry = path.join(
      root,
      'xdg-data',
      'applications',
      `mindroom-chat-${work.id}.desktop`
    );
    if (process.platform === 'linux') {
      const desktopName = (app: ElectronApplication) =>
        app.evaluate(() => process.env.CHROME_DESKTOP);
      expect(await desktopName(primaryApp)).toBe('mindroom-chat.desktop');
      expect(await desktopName(secondaryApp)).toBe(path.basename(linuxWorkEntry));
      expect(fs.readFileSync(linuxWorkEntry, 'utf8')).toContain(
        `StartupWMClass=mindroom-chat-${work.id}`
      );
    }
    const menu = await profileMenu(secondaryApp);
    expect(menu).toEqual(
      expect.arrayContaining([
        { label: 'Default', checked: false },
        { label: 'Work', checked: true },
      ])
    );
    expect(await manage(secondaryApp)).toBe(true);
    const secondaryDialog = secondaryPage.getByRole('dialog', { name: 'Separate apps' });
    await expect(secondaryDialog.getByText('Work', { exact: true })).toBeVisible();

    await watchIcon(primaryApp);
    await watchIcon(secondaryApp);
    await confirmDelete(primaryDialog, 'Work');
    await expect(primaryDialog.getByRole('alert')).toHaveText('Close this app before deleting it.');
    await primaryDialog.getByRole('button', { name: 'Cancel' }).click();
    await secondaryPage.evaluate(() => {
      document.title = '(3) MindRoom Chat';
    });
    await expect.poll(() => title(secondaryApp)).toBe('(3) MindRoom Chat — Work');

    // Both editors open before either saves. A later icon-only save must preserve the other edit.
    await primaryDialog.getByRole('button', { name: 'Edit' }).nth(1).click();
    await secondaryDialog.getByRole('button', { name: 'Edit' }).nth(1).click();
    await secondaryDialog.getByRole('textbox', { name: 'App name' }).fill('Operations');
    await secondaryDialog.getByRole('checkbox', { name: 'Open on launch' }).check();
    await secondaryDialog.getByRole('button', { name: 'Save' }).click();
    await expect(primaryDialog.getByText('Operations', { exact: true })).toBeVisible();
    const cobaltIcon = await iconApplied(secondaryApp);
    await primaryDialog.getByRole('radio', { name: 'Crimson' }).check();
    await primaryDialog.getByRole('button', { name: 'Save' }).click();
    await expect(primaryDialog.getByRole('button', { name: 'Save' })).toBeHidden();
    const savedWork = await primaryPage.evaluate(async (id) => {
      const res = await window.mindroomDesktop?.profiles?.list();
      return res?.ok ? res.value.profiles.find((record) => record.id === id) : undefined;
    }, work.id);
    expect(savedWork).toMatchObject({ name: 'Operations', openOnLaunch: true, preset: 'crimson' });
    await expect.poll(() => title(secondaryApp)).toBe('(3) MindRoom Chat — Operations');
    await expect(secondaryDialog.getByText('Operations', { exact: true })).toBeVisible();
    await expect
      .poll(() => profileMenu(secondaryApp))
      .toContainEqual({ label: 'Operations', checked: true });
    await expect.poll(() => iconApplied(secondaryApp)).not.toBe(cobaltIcon);
    const workIcon = await iconApplied(secondaryApp);
    expect(workIcon).toMatch(/^data:image\/png;/);

    // Restoring a different registry with the same revision must refresh all native surfaces.
    const backup = registry.read();
    atomicWrite(
      registry.file,
      JSON.stringify({
        ...backup,
        profiles: backup.profiles.map((profile) =>
          profile.id === work.id
            ? { ...profile, name: 'Restored Work', icon: { kind: 'preset', preset: 'emerald' } }
            : profile
        ),
      })
    );
    await expect.poll(() => title(secondaryApp)).toBe('(3) MindRoom Chat — Restored Work');
    await expect(secondaryDialog.getByText('Restored Work', { exact: true })).toBeVisible();
    await expect
      .poll(() => profileMenu(secondaryApp))
      .toContainEqual({ label: 'Restored Work', checked: true });
    await expect.poll(() => iconApplied(secondaryApp)).not.toBe(workIcon);

    // Exercise the real decoder and mask, stubbing only the OS file picker.
    const artwork = path.resolve(
      'ios/App/App/Assets.xcassets/AppIcon.appiconset/Icon-Mac-512x512@2x.png'
    );
    await secondaryApp.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, artwork);
    await secondaryPage.evaluate(async () => {
      const profiles = window.mindroomDesktop?.profiles;
      const image = await profiles?.chooseImage();
      if (!image?.ok || !image.value?.previewDataUrl.startsWith('data:image/png;'))
        throw new Error('Could not stage custom icon');
      const saved = await profiles?.save({
        id: 'default',
        name: 'Personal',
        icon: { stageToken: image.value.stageToken },
      });
      if (!saved?.ok) throw new Error('Could not save custom icon');
    });
    await expect.poll(() => title(primaryApp)).toMatch(/ — Personal$/);
    await expect(primaryDialog.getByText('Personal', { exact: true })).toBeVisible();
    const personalIcon = await iconApplied(primaryApp);
    expect(personalIcon).toMatch(/^data:image\/png;/);
    expect(personalIcon).not.toBe(workIcon);

    // Artwork changes outside the registry are picked up when the window regains focus.
    const refreshOnFocus = () =>
      primaryApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.emit('focus'));
    const personal = registry.read().profiles.find(({ id }) => id === 'default');
    if (personal?.icon.kind !== 'custom') throw new Error('Missing custom icon record');
    const customPath = path.join(registry.dir, 'icons', personal.icon.fileName);
    const savedPath = path.join(root, 'saved-icon.png');
    fs.renameSync(customPath, savedPath);
    await refreshOnFocus();
    await expect.poll(() => iconApplied(primaryApp)).not.toBe(personalIcon);
    fs.renameSync(savedPath, customPath);
    await refreshOnFocus();
    await expect.poll(() => iconApplied(primaryApp)).toBe(personalIcon);

    // Capture ownership from Electron's actual quit event, before the OS process is gone.
    const marker = registry.runningFile(work.id);
    const observedOnQuit = path.join(root, 'quit-marker.json');
    const owner = fs.readFileSync(marker, 'utf8');
    await secondaryApp.evaluate(
      ({ app }, { marker, observedOnQuit }) => {
        app.once('quit', () => {
          const fs = process.getBuiltinModule('node:fs');
          fs.writeFileSync(
            observedOnQuit,
            fs.existsSync(marker) ? fs.readFileSync(marker) : 'missing'
          );
        });
      },
      { marker, observedOnQuit }
    );
    // The same argv delivery used during updater coordination reaches only the target profile.
    const secondaryProcess = secondaryApp.process();
    const switches =
      process.platform === 'linux' && process.env.MINDROOM_E2E_NO_SANDBOX === '1'
        ? ['--no-sandbox']
        : [];
    await promisify(execFile)(
      secondaryProcess.spawnfile,
      [path.resolve('.'), ...switches, `--profile=${work.id}`, '--mindroom-profile-quit'],
      {
        env: { ...process.env, MINDROOM_DESKTOP_USER_DATA: root, MINDROOM_DESKTOP_TEST: '1' },
        timeout: 15_000,
      }
    );
    await expect.poll(() => secondaryProcess.exitCode).toBe(0);
    secondary = undefined;
    expect(await badgeCount(primaryApp)).toBe(7);
    if (process.platform === 'linux') expect(fs.existsSync(linuxWorkEntry)).toBe(false);
    expect(fs.readFileSync(observedOnQuit, 'utf8')).toBe(owner);
    expect(fs.readFileSync(marker, 'utf8')).toBe(owner);
    expect(registry.runningProfilePid(work.id)).toBeUndefined();
    await confirmDelete(primaryDialog, 'Restored Work');
    await expect(primaryDialog.getByText('Restored Work', { exact: true })).toBeHidden();
    await expect(primaryDialog.getByRole('alert')).toBeHidden();
    expect(fs.existsSync(path.join(root, 'profiles', work.id))).toBe(false);
    await expect.poll(() => title(primaryApp)).not.toMatch(/ — Personal$/);
  } finally {
    try {
      if (secondary) await secondary.close();
    } finally {
      try {
        if (primary) await primary.close();
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  }
});

const JADE = '@jade:localhost';
const OPAL = '@opal:localhost';

async function dismissWelcomeOverlays(page: Page) {
  const recovery = page.getByRole('dialog').filter({ hasText: 'Set up your recovery password' });
  await page.addLocatorHandler(recovery, () =>
    recovery.getByRole('button', { name: 'Not now' }).click()
  );
  const tourDismiss = page.locator('[data-tour-offer-action="dismiss"]');
  await page.addLocatorHandler(tourDismiss, () => tourDismiss.click());
}

for (const existing of [false, true]) {
  test(
    existing
      ? 'opens a separate app before it has reported and reuses it after sign-in'
      : 'opens an account in another app without removing its original login or data',
    async () => {
      test.setTimeout(90_000);
      let originalLoggedOut = false;
      let sharpPortrait = false;
      let loginAs = 'opal';
      const mock = await startMockMatrixServer([], {
        userId: JADE,
        otherUserId: OPAL,
        otherDisplayName: 'Opal',
        handleRequest(req, res, url, cors) {
          const json = (body: object) =>
            res
              .writeHead(200, { ...cors, 'Content-Type': 'application/json' })
              .end(JSON.stringify(body));
          if (url.pathname.endsWith('/.well-known/matrix/client')) {
            res.writeHead(404, cors).end();
          } else if (url.pathname.endsWith('/versions')) {
            json({ versions: ['v1.11'] });
          } else if (url.pathname.endsWith('/login') && req.method === 'GET') {
            json({ flows: [{ type: 'm.login.password' }] });
          } else if (url.pathname.endsWith('/login')) {
            json({
              user_id: `@${loginAs}:localhost`,
              device_id: 'NEW',
              access_token: `${loginAs}-new`,
            });
          } else if (url.pathname.endsWith('/logout')) {
            originalLoggedOut ||= req.headers.authorization === 'Bearer opal-original';
            json({});
          } else if (
            url.pathname.endsWith('/media/thumbnail/localhost/opal') &&
            req.headers.authorization === 'Bearer opal-original'
          ) {
            sharpPortrait =
              url.searchParams.get('width') === '512' && url.searchParams.get('height') === '512';
            res.writeHead(200, { ...cors, 'Content-Type': 'image/png' });
            fs.createReadStream(
              'ios/App/App/Assets.xcassets/AppIcon.appiconset/Icon-Mac-512x512@2x.png'
            ).pipe(res);
          } else return false;
          return true;
        },
      });
      const primary = await launchDesktop();
      const child = await inspectLaunchedApp(primary.app);
      const { page, app } = primary;
      const registry = createProfileRegistry(primary.userData);
      let browser: Browser | undefined;
      try {
        await dismissWelcomeOverlays(page);
        const baseUrl = `${mock.baseUrl}/matrix-api`;
        const sessions = [JADE, OPAL].map((userId, i): StoredSession => ({
          userId,
          deviceId: i ? 'OPAL_OLD' : 'E2EDEVICE',
          lastKnownDisplayName: i ? 'Opal' : 'Jade',
          lastKnownAvatarUrl: i ? 'mxc://localhost/opal' : undefined,
          accessToken: i ? 'opal-original' : 'jade-original',
          sessionId: createSessionId(baseUrl, userId),
          baseUrl,
          lastUsedAt: 2 - i,
        }));
        const opal = sessions[1]!;
        const dbNames = [
          getSessionIndexedDbStoreName(opal).sync,
          ...getSessionRustCryptoStoreNames(opal),
        ];
        await page.evaluate(
          ({ sessions, dbNames }) => {
            localStorage.setItem(
              'mindroom_multi_account_store',
              JSON.stringify({ version: 1, sessions, activeSessionId: sessions[0]?.sessionId })
            );
            dbNames.forEach((name) => {
              const request = indexedDB.open(name);
              request.onsuccess = () => request.result.close();
            });
          },
          { sessions, dbNames }
        );
        const databases = () =>
          page.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name));
        await expect.poll(databases).toEqual(expect.arrayContaining(dbNames));
        await page.reload();
        await waitForLoggedInShell(page);
        const accountButton = activeAccountButton(page);
        const switchToOpal = /^Switch to account .*\(@opal:localhost\)$/;
        const switchToJade = /^Switch to account .*\(@jade:localhost\)$/;
        if (existing) {
          await page.evaluate(() =>
            window.mindroomDesktop?.profiles?.save({ name: 'Workshop', openOnLaunch: false })
          );
          await chooseFromAccountMenu(page, 'Workshop');
        } else {
          await accountButton.focus();
          await page.keyboard.press('Enter');
          await page.getByRole('menuitem', { name: switchToOpal }).focus();
          await page.keyboard.press('ArrowDown');
          await expect(
            page.getByRole('menuitem', { name: 'Open Opal as a separate app' })
          ).toBeFocused();
          await page.keyboard.press('Enter');
          await expect(accountButton).toBeFocused();
        }
        await expect.poll(child.endpoint).toMatch(/^ws:\/\//);
        browser = await chromium.connectOverCDP((await child.endpoint())!, { noDefaults: true });
        const secondary = browser.contexts()[0]!.pages()[0]!;
        await primary.watchPage(secondary);
        await dismissWelcomeOverlays(secondary);
        const logoutAndReload = (target: Page) =>
          Promise.all([target.waitForEvent('domcontentloaded'), logoutActiveAccount(target)]);
        const signIn = async (target: Page, username?: string) => {
          if (username) await target.locator('input[name="usernameInput"]').fill(username);
          await target.locator('input[name="passwordInput"]').fill('invented-password');
          await target.locator('input[name="passwordInput"]').press('Enter');
          await waitForLoggedInShell(target);
        };
        const separate = () => registry.read().profiles.find(({ id }) => id !== 'default');
        if (!existing) {
          await expect(secondary.locator('input[name="serverInput"]')).toHaveValue(baseUrl);
          await expect(secondary.locator('input[name="usernameInput"]')).toHaveValue('opal');
          expect(sharpPortrait).toBe(true);
          expect(separate()?.icon.kind).toBe('custom');
          loginAs = 'amber';
          await signIn(secondary, 'amber');
          await expect.poll(() => separate()?.account?.userId).toBe('@amber:localhost');
          await chooseFromAccountMenu(page, switchToOpal);
          await expectActiveStoredUsername(page, 'opal');
          await chooseFromAccountMenu(page, switchToJade);
          await logoutAndReload(secondary);
          await expect(secondary.locator('input[name="serverInput"]')).toBeVisible();
          loginAs = 'opal';
        }
        const serverInput = secondary.locator('input[name="serverInput"]');
        await serverInput.fill(baseUrl);
        await serverInput.press('Enter');
        await signIn(secondary, 'opal');
        await expect.poll(() => separate()?.account).toEqual({ userId: OPAL, baseUrl });
        await secondary.evaluate(() => {
          window.mindroomDesktop?.onShellEvent((event) => {
            if (event.type === 'window-focus')
              document.documentElement.dataset.testRefocused = event.focused ? 'yes' : 'no';
          });
        });
        const secondaryRoot = secondary.locator('html');
        const backgroundSeparateApp = async () => {
          await secondary.evaluate(() => delete document.documentElement.dataset.testRefocused);
          await child.backgroundWindow();
          // Xvfb has no window manager to minimize a window, but hiding it works there.
          await expect
            .poll(child.windowState)
            .toMatchObject(
              process.platform === 'darwin' ? { minimized: true } : { visible: false }
            );
          await expect(secondaryRoot).toHaveAttribute('data-test-refocused', 'no');
        };
        const expectSeparateAppRestored = async () => {
          await expect
            .poll(child.windowState, { message: 'separate app window restored and focused' })
            .toEqual({ visible: true, minimized: false, focused: true });
          await expect(secondaryRoot).toHaveAttribute('data-test-refocused', 'yes');
        };
        await backgroundSeparateApp();
        await chooseFromAccountMenu(page, switchToOpal);
        await expectSeparateAppRestored();
        await expectActiveStoredUsername(page, 'jade');
        expect(registry.read().profiles).toHaveLength(2);
        if (existing) return;
        const copy = () =>
          readSessionStore(page).then(({ sessions }) =>
            sessions.find(({ userId }) => userId === OPAL)
          );
        expect(await copy()).toMatchObject({ deviceId: 'OPAL_OLD' });
        expect(await databases()).toEqual(expect.arrayContaining(dbNames));
        expect(originalLoggedOut).toBe(false);

        await chooseFromAccountMenu(page, 'Manage accounts');
        const accounts = page
          .getByRole('dialog')
          .filter({ hasText: 'Switch accounts, add another account' });
        await expect(
          accounts.getByText(/check its encrypted messages before removing this copy/)
        ).toBeVisible();
        const separateApps = accounts.getByRole('button', { name: 'Separate apps…' });
        await separateApps.press('Enter');
        const editor = page.getByRole('dialog', { name: 'Separate apps' });
        await expect(editor).toBeVisible();
        await editor.getByRole('button', { name: 'Close' }).click();
        await expect(separateApps).toBeFocused();
        await accounts.getByRole('button', { name: 'Switch', exact: true }).click();
        await expectActiveStoredUsername(page, 'opal');
        await chooseFromAccountMenu(page, switchToJade);

        await logoutAndReload(page);
        await expect(page.locator('input[name="serverInput"]')).toBeVisible();
        expect((await readSessionStore(page)).activeSessionId).toBeUndefined();
        expect(await copy()).toMatchObject({ deviceId: 'OPAL_OLD' });
        await backgroundSeparateApp();
        await page.getByRole('button', { name: switchToOpal }).click();
        await expectSeparateAppRestored();
        await expect(page.locator('input[name="serverInput"]')).toBeVisible();
        expect((await readSessionStore(page)).activeSessionId).toBeUndefined();
        await logoutAndReload(secondary);
        await expect.poll(() => separate()?.account).toBeUndefined();
        // Recovery can leave the sign-in page in Add account mode even with no active session.
        await page.goto(
          new URL(`/login/${encodeURIComponent(baseUrl)}?addAccount=1`, page.url()).href
        );
        await page.getByRole('button', { name: switchToOpal }).click();
        await waitForLoggedInShell(page);
        await expectActiveStoredUsername(page, 'opal');
        expect(await copy()).toMatchObject({ deviceId: 'OPAL_OLD' });
        expect(originalLoggedOut).toBe(false);
      } finally {
        await browser?.close();
        await child.stop();
        await primary.close();
        await mock.close();
      }
    }
  );
}
