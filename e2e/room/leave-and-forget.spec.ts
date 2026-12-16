import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { roomMoreOptions } from '../helpers/roomMenu';

test.use({ viewport: { width: 390, height: 844 }, locale: 'en-US', serviceWorkers: 'block' });

test('a failed Forget can be retried from the phone drawer after leaving', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Requires a disposable Tuwunel homeserver');
  const name = 'Launch planning';
  const user = await registerDisposableUser(`room_exit_${randomUUID()}`, randomUUID());
  const roomId = await createRoom(HOMESERVER, user.accessToken, { name });
  await loginWithPassword(page, { ...user, homeserver: HOMESERVER });

  const drawer = page.locator('#phone-nav-drawer');
  await drawer.getByRole('link', { name, exact: true }).click();
  await roomMoreOptions(page).click();
  await page.getByRole('menuitem', { name: 'Leave Room', exact: true }).click();

  // Leave reaches Tuwunel; reject only the first Forget request.
  const forgetUrl = `${HOMESERVER}/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/forget`;
  await page.route(
    forgetUrl,
    (route) =>
      route.fulfill({ status: 403, json: { errcode: 'M_FORBIDDEN', error: 'Forget denied' } }),
    { times: 1 }
  );
  const prompt = page.getByRole('alertdialog', { name: 'Leave Room' });
  await prompt.getByRole('switch', { name: 'Forget this room' }).click();
  await prompt.getByRole('button', { name: 'Leave and forget', exact: true }).click();

  await expect(page).toHaveURL(/\/home\/$/);
  await expect(drawer).toHaveAttribute('data-open', 'true');
  const notice = drawer.getByText('You left the room, but it was not forgotten.');
  await expect(notice).toBeVisible();
  const [retried] = await Promise.all([
    page.waitForResponse(forgetUrl),
    drawer.getByRole('button', { name: 'Retry forget' }).click(),
  ]);
  expect(retried.ok()).toBe(true);
  await expect(notice).toHaveCount(0);
});
