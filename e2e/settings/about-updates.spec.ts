import { expect, test } from '@playwright/test';
import { chooseFromAccountMenu, loginWithPassword } from '../helpers/auth';
import {
  registerDisposableUser,
  disposableHomeserverIsUp,
  DISPOSABLE_HOMESERVER as HOMESERVER,
} from '../helpers/disposableAccounts';

const FIRST = '2026.11.20';
const REPLACEMENT = '2026.11.21';
const PASSWORD = 'about-updates-spec-password';

test('About offers a replacement update after the previous install fails', async ({
  page,
}, testInfo) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  await page.setViewportSize({ width: 1280, height: 850 });
  await page.addInitScript((initialVersion) => {
    let version = initialVersion;
    let rejectInstall: ((error: Error) => void) | undefined;
    const listeners = new Set<(event: { type: 'update-status' }) => void>();
    Object.defineProperty(window, 'mindroomDesktop', {
      value: {
        onShellEvent: (listener: (event: { type: 'update-status' }) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        setBadge: () => undefined,
        isWindowFocused: () => true,
        update: {
          status: () => Promise.resolve({ version }),
          install: () =>
            new Promise<void>((_resolve, reject) => {
              rejectInstall = reject;
            }),
        },
      },
    });
    window.addEventListener('test-update-stage', (event) => {
      version = (event as CustomEvent<string>).detail;
      listeners.forEach((listener) => listener({ type: 'update-status' }));
    });
    window.addEventListener('test-update-fail', () => {
      rejectInstall?.(new Error('could not install'));
      rejectInstall = undefined;
    });
  }, FIRST);

  const user = await registerDisposableUser(`about_update_${Date.now().toString(36)}`, PASSWORD);
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: user.username,
    password: PASSWORD,
  });
  await chooseFromAccountMenu(page, 'Settings');
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await dialog
    .getByRole('navigation', { name: 'Settings' })
    .getByRole('button', { name: 'About', exact: true })
    .click();
  const row = dialog.locator('[data-setting-id="appUpdates"]');
  const status = row.getByRole('status');
  const restart = row.getByRole('button', { name: 'Restart to update' });
  const updating = row.getByRole('button', { name: 'Updating…' });
  const fail = () => page.evaluate(() => window.dispatchEvent(new Event('test-update-fail')));

  await expect(status).toHaveText(`Version ${FIRST} is ready to install.`);
  await restart.click();
  await expect(updating).toBeDisabled();

  await page.evaluate((version) => {
    window.dispatchEvent(new CustomEvent('test-update-stage', { detail: version }));
  }, REPLACEMENT);
  await expect(status).toHaveText(`Version ${REPLACEMENT} is ready to install.`);
  await expect(updating).toBeDisabled();
  await fail();

  await expect(restart).toBeEnabled();
  await expect(status).toHaveText(`Version ${REPLACEMENT} is ready to install.`);
  if (process.env.ABOUT_UPDATE_SCREENSHOT === '1') {
    await row.screenshot({ path: testInfo.outputPath('about-replacement-ready.png') });
  }
  await restart.click();
  await expect(updating).toBeDisabled();
  await fail();
  await expect(status).toHaveText("Couldn't restart to install the update. Try again.");
});
