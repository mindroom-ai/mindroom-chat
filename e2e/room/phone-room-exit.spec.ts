import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, matrixFetch, setDirectAccountData } from '../helpers/matrix';
import { roomMoreOptions } from '../helpers/roomMenu';

test.use({ viewport: { width: 390, height: 844 }, locale: 'en-US', serviceWorkers: 'block' });

for (const action of ['Leave', 'Forget'] as const) {
  test(`Direct Messages does not reopen a DM after ${action} on a phone`, async ({ page }) => {
    test.slow();
    test.skip(!(await disposableHomeserverIsUp()), 'Requires a disposable Tuwunel homeserver');
    const user = await registerDisposableUser(`dm_exit_${randomUUID()}`, randomUUID());
    const peer = await registerDisposableUser(`dm_peer_${randomUUID()}`, randomUUID());
    const roomId = await createRoom(HOMESERVER, user.accessToken, {
      name: 'Project notes',
      invite: [peer.userId],
    });
    await joinRoom(HOMESERVER, peer.accessToken, roomId);
    await setDirectAccountData(HOMESERVER, user.accessToken, user.userId, peer.userId, roomId);
    await loginWithPassword(page, { ...user, homeserver: HOMESERVER });

    const drawer = page.locator('#phone-nav-drawer');
    const direct = drawer.getByRole('button', { name: 'Direct Messages', exact: true });
    const row = drawer.locator(`a[href*="${encodeURIComponent(roomId)}"]`);
    await direct.click();
    await expect(page).toHaveURL(/\/direct\/$/);
    await row.click();
    await expect(roomMoreOptions(page)).toBeVisible();

    if (action === 'Leave') {
      await roomMoreOptions(page).click();
      await page.getByRole('menuitem', { name: 'Leave Room', exact: true }).click();
      await page
        .getByRole('alertdialog')
        .getByRole('button', { name: 'Leave', exact: true })
        .click();
    } else {
      // A leave from another client still shows a preview until the user explicitly forgets.
      await matrixFetch(HOMESERVER, `/rooms/${encodeURIComponent(roomId)}/leave`, {
        accessToken: user.accessToken,
        method: 'POST',
        body: '{}',
      });
      const forget = page.getByRole('button', { name: 'Forget Room', exact: true });
      await expect(forget).toBeVisible();
      await forget.click();
    }

    await expect(page).toHaveURL(/\/direct\/$/);
    await expect(drawer.getByText('No Direct Messages', { exact: true })).toBeVisible();
    await direct.click();
    await expect(page).toHaveURL(/\/direct\/$/);
    await expect(drawer).toHaveAttribute('data-open', 'true');
  });
}
