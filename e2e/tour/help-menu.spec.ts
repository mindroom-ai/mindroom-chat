import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

test('Help & guides fits a short desktop and follows the phone trigger on rotation', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.slow();
  const username = `help_menu_${Date.now().toString(36)}`;
  const password = 'help-menu-spec-password';
  await registerDisposableUser(username, password);
  await loginWithPassword(page, { homeserver: HOMESERVER, username, password });

  const trigger = page.getByRole('button', { name: 'Help & guides', exact: true }).first();
  const menu = page.getByRole('menu', { name: 'Help & guides', exact: true });
  const footer = menu.getByRole('menuitem', { name: 'Shortcuts' });
  const expectMenuToFit = async (below: boolean) => {
    await expect
      .poll(async () => {
        const anchor = await trigger.boundingBox();
        const popover = await menu.boundingBox();
        if (!anchor || !popover) return false;
        return below
          ? popover.y >= anchor.y + anchor.height &&
              Math.abs(popover.x + popover.width - (anchor.x + anchor.width)) <= 1
          : popover.x >= anchor.x + anchor.width;
      })
      .toBe(true);
    await expect(menu).toBeInViewport({ ratio: 1 });
    await expect(footer).toBeInViewport({ ratio: 1 });
  };

  await page.setViewportSize({ width: 1200, height: 270 });
  await trigger.click();
  await expectMenuToFit(false);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  await page.setViewportSize({ width: 360, height: 640 });
  await trigger.click();
  await expectMenuToFit(true);
  await page.setViewportSize({ width: 640, height: 360 });
  await expectMenuToFit(true);
  await page.setViewportSize({ width: 640, height: 250 });
  await expectMenuToFit(true);
  await footer.click({ timeout: 10_000 });
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeVisible();
});
