import { execFile, type ChildProcess, type SpawnOptions } from 'node:child_process';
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
import { createSessionId, type StoredSession } from '../../src/app/matrix/session/sessions';
import type { IDownloadKeyResult } from 'matrix-js-sdk';
import { logoutActiveAccount, readSessionStore } from '../helpers/accounts';
import { activeAccountButton, waitForLoggedInShell } from '../helpers/auth';
import {
  seedMoveDestination,
  seedMoveSource,
  serveProfileMoveCrypto,
} from '../helpers/profileMoveCrypto';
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
        const result = await profiles?.save({ name: `Profile ${i}`, openOnLaunch: false });
        if (!result?.ok) throw new Error(`Could not seed profile ${i}`);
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
    // Run the signed-out startup report explicitly so this assertion cannot beat the lazy watcher.
    expect(
      await primaryPage.evaluate(() => window.mindroomDesktop?.profiles?.reportAccount(null))
    ).toEqual({ ok: true, value: undefined });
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

// The real launcher owns the child. Give it an ephemeral debugger so Playwright can drive it.
async function inspectLaunchedApp(app: ElectronApplication) {
  await app.evaluate(() => {
    process.env.MINDROOM_DESKTOP_LAUNCH_PROFILES = '1';
    const cp = process.getBuiltinModule('node:child_process');
    const spawn = cp.spawn.bind(cp);
    Object.defineProperty(cp, 'spawn', {
      value: (command: string, args: string[] | SpawnOptions, options?: SpawnOptions) => {
        if (!Array.isArray(args)) return spawn(command, args);
        if (!args.some((arg) => arg.startsWith('--profile=')))
          return spawn(command, args, options ?? {});
        const noSandbox =
          process.platform === 'linux' && process.env.MINDROOM_E2E_NO_SANDBOX === '1';
        if ((globalThis as { testProfileChild?: ChildProcess }).testProfileChild)
          return spawn(command, [...(noSandbox ? ['--no-sandbox'] : []), ...args], options ?? {});
        const child = spawn(
          command,
          ['--remote-debugging-port=0', ...(noSandbox ? ['--no-sandbox'] : []), ...args],
          {
            ...options,
            stdio: ['ignore', 'ignore', 'pipe'],
          }
        );
        Object.assign(globalThis, { testProfileChild: child });
        child.stderr.on('data', (bytes: Buffer) => {
          const ws = /DevTools listening on (ws:\/\/[^\s]+)/.exec(bytes.toString())?.[1];
          if (ws) Object.assign(globalThis, { testProfileDebugger: ws });
        });
        return child;
      },
    });
  });
  return {
    endpoint: () =>
      app.evaluate(() => (globalThis as { testProfileDebugger?: string }).testProfileDebugger),
    stop: () =>
      app.evaluate(async () => {
        const child = (globalThis as { testProfileChild?: ChildProcess }).testProfileChild;
        if (!child || child.exitCode !== null || child.signalCode !== null) return;
        await new Promise<void>((resolve) => {
          child.once('exit', () => resolve());
          child.kill();
        });
      }),
  };
}

async function dismissWelcomeOverlays(page: Page) {
  const recovery = page.getByRole('dialog').filter({ hasText: 'Set up your recovery password' });
  await page.addLocatorHandler(recovery, () =>
    recovery.getByRole('button', { name: 'Not now' }).click()
  );
  const tourDismiss = page.locator('[data-tour-offer-action="dismiss"]');
  await page.addLocatorHandler(tourDismiss, () => tourDismiss.click());
}

for (const state of [
  'verified',
  'unsigned',
  'invalid signature',
  'unsigned source',
  'no cross-signing',
  'no backup',
  'incomplete backup',
] as const) {
  test(`opens another account as an app: ${state}`, async () => {
    test.setTimeout(90_000);
    let checkAfterVerification = false;
    let loginAsWrongAccount = state === 'verified';
    let deviceKeys: IDownloadKeyResult | undefined;
    let backup: Awaited<ReturnType<typeof seedMoveSource>>['backup'];
    let queries = 0;
    let logouts = 0;
    const oldToken = 'opal-original';
    const portrait = fs.readFileSync(
      path.resolve('ios/App/App/Assets.xcassets/AppIcon.appiconset/Icon-Mac-512x512@2x.png')
    );
    let sharpPortrait = false;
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
          res.writeHead(url.pathname.startsWith('/matrix-api/') ? 503 : 404, cors).end();
          return true;
        }
        if (url.pathname.endsWith('/login') && req.method === 'GET') {
          json({ flows: [{ type: 'm.login.password' }] });
          return true;
        }
        if (url.pathname.endsWith('/login') && req.method === 'POST') {
          json(
            loginAsWrongAccount
              ? { user_id: JADE, device_id: 'JADE_OTHER', access_token: 'jade-separate' }
              : { user_id: OPAL, device_id: 'OPAL_NEW', access_token: 'opal-separate' }
          );
          return true;
        }
        if (url.pathname.endsWith('/room_keys/version') && backup) {
          json(backup);
          return true;
        }
        if (req.headers.authorization !== `Bearer ${oldToken}`) return false;
        if (url.pathname.endsWith('/media/thumbnail/localhost/opal')) {
          sharpPortrait =
            url.searchParams.get('width') === '512' && url.searchParams.get('height') === '512';
          res.writeHead(200, { ...cors, 'Content-Type': 'image/png' }).end(portrait);
          return true;
        }
        if (url.pathname.endsWith('/keys/query')) {
          queries += 1;
          const keys = structuredClone(deviceKeys);
          if (!keys) throw new Error('Expected fixture keys');
          const selfKey = Object.keys(keys.self_signing_keys?.[OPAL]?.keys ?? {})[0]!;
          const fixtureDevices = keys.device_keys[OPAL]!;
          const destinationSignatures = fixtureDevices.OPAL_NEW?.signatures?.[OPAL];
          if (!checkAfterVerification || state === 'unsigned')
            delete destinationSignatures?.[selfKey];
          if (state === 'unsigned source')
            delete fixtureDevices.OPAL_OLD?.signatures?.[OPAL]?.[selfKey];
          if (checkAfterVerification && state === 'invalid signature' && destinationSignatures) {
            const signature = destinationSignatures[selfKey]!;
            destinationSignatures[selfKey] =
              `${signature.startsWith('A') ? 'B' : 'A'}${signature.slice(1)}`;
          }
          if (state === 'no cross-signing') delete keys.self_signing_keys;
          json(keys);
          return true;
        }
        if (url.pathname.endsWith('/logout')) {
          logouts += 1;
          json({});
          return true;
        }
        return false;
      },
    });
    const cryptoFixture = serveProfileMoveCrypto();
    const primary = await launchDesktop();
    const child = await inspectLaunchedApp(primary.app);
    let browser: Browser | undefined;
    const { page, app } = primary;
    const registry = createProfileRegistry(primary.userData);
    try {
      await dismissWelcomeOverlays(page);
      await expect(page.locator('input[name="serverInput"]')).toBeVisible();
      const baseUrl = `${mock.baseUrl}/matrix-api`;
      const storeSessions = [
        {
          userId: JADE,
          deviceId: 'E2EDEVICE',
          accessToken: 'jade-primary',
          lastKnownDisplayName: 'Jade',
        },
        {
          userId: OPAL,
          deviceId: 'OPAL_OLD',
          accessToken: oldToken,
          lastKnownDisplayName: 'Opal',
          lastKnownAvatarUrl: 'mxc://localhost/opal',
        },
      ].map((session, index): StoredSession => ({
        ...session,
        baseUrl,
        sessionId: createSessionId(baseUrl, session.userId),
        lastUsedAt: 2 - index,
      }));
      const source = await seedMoveSource(page, cryptoFixture.url, storeSessions[1]!, {
        hasRoomKey: state === 'no backup' || state === 'incomplete backup',
        incompleteBackup: state === 'incomplete backup',
      });
      deviceKeys = source.keys;
      backup = source.backup;
      await page.evaluate((sessions) => {
        localStorage.setItem(
          'mindroom_multi_account_store',
          JSON.stringify({ version: 1, sessions, activeSessionId: sessions[0]?.sessionId })
        );
      }, storeSessions);
      await page.reload();
      await waitForLoggedInShell(page);
      const accountButton = activeAccountButton(page);
      await accountButton.focus();
      await page.keyboard.press('Enter');
      const menu = page.getByRole('menu');
      const switchToOpal = menu.getByRole('menuitem', { name: `Switch to account Opal (${OPAL})` });
      await expect(switchToOpal).toBeVisible();
      // Status may be the first menu item, but the second action always follows the switch row.
      await switchToOpal.focus();
      await page.keyboard.press('ArrowDown');
      const separate = menu.getByRole('menuitem', { name: 'Open Opal as a separate app' });
      await expect(separate).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(menu).toBeHidden();
      await expect(accountButton).toBeFocused();
      await expect.poll(child.endpoint).toMatch(/^ws:\/\//);
      browser = await chromium.connectOverCDP((await child.endpoint())!);
      const secondary = browser.contexts()[0]!.pages()[0]!;
      await primary.watchPage(secondary);
      await dismissWelcomeOverlays(secondary);
      await expect(secondary.locator('input[name="serverInput"]')).toHaveValue(baseUrl);
      await expect(secondary.locator('input[name="usernameInput"]')).toHaveValue(OPAL);
      const movingApp = () => registry.read().profiles.find(({ name }) => name === 'Opal');
      if (loginAsWrongAccount) {
        await secondary.locator('input[name="passwordInput"]').fill('invented-password');
        await secondary.locator('input[name="passwordInput"]').press('Enter');
        await waitForLoggedInShell(secondary);
        await expect.poll(() => movingApp()?.account?.userId).toBe(JADE);
        expect(logouts).toBe(0);
        await logoutActiveAccount(secondary);
        await expect(secondary.locator('input[name="serverInput"]')).not.toHaveValue(baseUrl);
        await expect.poll(() => movingApp()?.account).toBeUndefined();
        const signedOutUrl = secondary.url();
        await page.evaluate((id) => window.mindroomDesktop?.profiles?.open(id), movingApp()!.id);
        await expect(secondary).toHaveURL(signedOutUrl);
        loginAsWrongAccount = false;
        await accountButton.click();
        await separate.click();
        await expect(secondary.locator('input[name="usernameInput"]')).toHaveValue(OPAL);
        await expect(secondary.locator('input[name="serverInput"]')).toHaveValue(baseUrl);
        await secondary.locator('input[name="passwordInput"]').fill('keep-my-input');
        await accountButton.click();
        await separate.click();
        await expect(secondary.locator('input[name="passwordInput"]')).toHaveValue('keep-my-input');
      }
      deviceKeys.device_keys[OPAL]!.OPAL_NEW = await seedMoveDestination(
        secondary,
        cryptoFixture.url,
        {
          sessionId: storeSessions[1]!.sessionId,
          userId: OPAL,
          deviceId: 'OPAL_NEW',
        },
        source
      );
      await secondary.locator('input[name="passwordInput"]').fill('invented-password');
      await secondary.locator('input[name="passwordInput"]').press('Enter');
      await waitForLoggedInShell(secondary);
      expect(sharpPortrait).toBe(true);
      expect(movingApp()?.icon.kind).toBe('custom');
      await expect
        .poll(() => movingApp()?.account)
        .toEqual({ userId: OPAL, baseUrl, deviceId: 'OPAL_NEW' });
      await expect.poll(() => queries).toBeGreaterThan(0);
      expect((await readSessionStore(page)).sessions.map(({ userId }) => userId)).toContain(OPAL);
      expect(logouts).toBe(0);
      expect(movingApp()?.moving?.from).toBe('default');

      await accountButton.click();
      await menu.getByRole('menuitem', { name: 'Manage accounts' }).click();
      const manageAccounts = page.getByRole('dialog', { name: 'Accounts' });
      await expect(
        manageAccounts.getByRole('button', { name: 'Open as separate app' })
      ).toBeVisible();
      await expect(
        manageAccounts.getByText(
          'If local message keys or unsent work keep it here, check your message history and drafts',
          { exact: false }
        )
      ).toBeVisible();
      const edit = manageAccounts
        .getByRole('listitem')
        .filter({ hasText: 'Opal' })
        .getByRole('button', { name: 'Edit' });
      await edit.press('Enter');
      const editor = page.getByRole('dialog', { name: 'Separate apps' });
      const name = editor.getByRole('textbox', { name: 'App name' });
      await expect(name).toHaveValue('Opal');
      await expect(name).toBeFocused();
      await editor.getByRole('button', { name: 'Cancel' }).click();
      await expect(edit).toBeFocused();
      await manageAccounts.getByRole('button', { name: 'Close' }).click();

      const initialQueries = queries;
      checkAfterVerification = true;
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.focus());
      await expect.poll(() => queries).toBeGreaterThan(initialQueries);
      if (state === 'verified') {
        await expect.poll(() => logouts).toBe(1);
        await expect.poll(() => movingApp()?.moving).toBeUndefined();
        expect((await readSessionStore(page)).sessions.map(({ userId }) => userId)).toEqual([JADE]);
        await accountButton.click();
        await expect(menu.getByRole('menuitem', { name: `Opal ${OPAL}` })).toBeVisible();
        await expect(switchToOpal).toBeHidden();
      } else {
        // A subsequent query can only begin after the in-flight removal decision is done.
        const checked = queries;
        await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0]?.webContents.send('desktop:shell-event', {
            type: 'window-focus',
            focused: true,
          })
        );
        await expect.poll(() => queries).toBeGreaterThan(checked);
        expect(movingApp()?.moving?.from).toBe('default');
        expect(logouts).toBe(0);
        expect((await readSessionStore(page)).sessions.map(({ userId }) => userId)).toContain(OPAL);
      }
    } finally {
      await browser?.close();
      await child.stop();
      await primary.close();
      await mock.close();
      cryptoFixture.close();
    }
  });
}

test('returns from SSO to a separate app on a delegated endpoint with no client discovery', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-move-sso-'));
  const registry = createProfileRegistry(root);
  const ssoProvider = { id: 'opal-sso', name: 'Opal SSO' };
  const issuedToken = 'invented-sso-return';
  let discoveryRequests = 0;
  const exchanges: unknown[] = [];
  const mock = await startMockMatrixServer([], {
    userId: OPAL,
    otherUserId: JADE,
    handleRequest(req, res, url, cors) {
      if (url.pathname.endsWith('/.well-known/matrix/client')) {
        if (url.pathname.startsWith('/delegated/')) discoveryRequests += 1;
        res.writeHead(503, cors).end();
        return true;
      }
      if (url.pathname !== '/delegated/_matrix/client/v3/login') return false;
      const json = (body: object) =>
        res
          .writeHead(200, { ...cors, 'Content-Type': 'application/json' })
          .end(JSON.stringify(body));
      if (req.method === 'GET') {
        json({
          flows: [
            { type: 'm.login.sso', identity_providers: [ssoProvider] },
            { type: 'm.login.token' },
          ],
        });
      } else {
        req.setEncoding('utf8');
        let body = '';
        req.on('data', (chunk: string) => {
          body += chunk;
        });
        req.on('end', () => {
          exchanges.push(JSON.parse(body) as unknown);
          json({ user_id: OPAL, device_id: 'OPAL_SSO', access_token: 'invented-opal-session' });
        });
      }
      return true;
    },
  });
  let secondary: DesktopSession | undefined;
  try {
    const baseUrl = `${mock.baseUrl}/delegated`;
    registry.locked(() => {
      const before = registry.read();
      registry.write({
        ...before,
        profiles: [
          ...before.profiles,
          {
            id: 'opal',
            name: 'Opal',
            icon: { kind: 'preset', preset: 'cobalt' },
            moving: { userId: OPAL, baseUrl, from: 'default' },
          },
        ],
      });
    });
    secondary = await launchDesktop({ userData: root, profile: 'opal' });
    const { page, app } = secondary;
    await dismissWelcomeOverlays(page);
    await page.getByRole('button', { name: /Opal SSO/i }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Continue' }).click();
    const externalOpen = () =>
      app.evaluate(
        () =>
          (globalThis as { __mindroomTestTelemetry?: { externalOpens: string[] } })
            .__mindroomTestTelemetry?.externalOpens[0]
      );
    await expect
      .poll(externalOpen)
      .toContain('/delegated/_matrix/client/v3/login/sso/redirect/opal-sso');
    const callback = new URL(new URL((await externalOpen())!).searchParams.get('redirectUrl')!);
    expect(callback.searchParams.get('account')).toBe(OPAL);
    callback.searchParams.set('loginToken', issuedToken);
    expect((await fetch(callback)).status).toBe(200);
    await waitForLoggedInShell(page);
    expect(exchanges).toEqual([
      expect.objectContaining({ type: 'm.login.token', token: issuedToken }),
    ]);
    expect(discoveryRequests).toBe(0);
    await expect
      .poll(() => registry.read().profiles.find(({ id }) => id === 'opal')?.account)
      .toEqual({ userId: OPAL, baseUrl, deviceId: 'OPAL_SSO' });
  } finally {
    try {
      await secondary?.close();
    } finally {
      await mock.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});
