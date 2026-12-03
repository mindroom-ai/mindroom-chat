import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { png } from '../helpers/busyThreadRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createPrivateRoom,
  joinRoom,
  matrixFetch,
  seedRoomOverviewState,
  sendStateEvent,
  setDirectAccountData,
} from '../helpers/matrix';

const SHOTS = process.env.OWN_FIRST_THREAD_REPLY_SHOTS;
const IMAGE = 'moon-fair-gradient.png';
// The composer can convert the generated PNG to WebP before sending it.
const IMAGE_NAME = /^moon-fair-gradient\.(png|webp)$/;
const CAPTION = 'These are the colors for the moon fair kite.';

for (const encrypted of [false, true]) {
  const kind = encrypted ? 'encrypted' : 'unencrypted';
  test(`sending an image with a caption adds a first-reply chip in an ${kind} DM`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    test.skip(
      !(await disposableHomeserverIsUp()),
      `No homeserver at ${HOMESERVER}; run \`just hs-up\``
    );

    const stamp = randomUUID().slice(0, 8);
    const password = 'moon-fair-fixture-only';
    const [sender, peer] = await Promise.all([
      registerDisposableUser(`zella_${stamp}`, password),
      registerDisposableUser(`nivo_${stamp}`, password),
    ]);
    await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(sender.userId)}/displayname`, {
      method: 'PUT',
      accessToken: sender.accessToken,
      body: JSON.stringify({ displayname: 'Zella Cloudwing' }),
    });
    const roomId = await createPrivateRoom(HOMESERVER, sender.accessToken, {
      name: 'Moon Fair Kite Club',
      isDirect: true,
      invite: [peer.userId],
    });
    if (encrypted) {
      await sendStateEvent(HOMESERVER, sender.accessToken, roomId, 'm.room.encryption', '', {
        algorithm: 'm.megolm.v1.aes-sha2',
      });
    }
    await joinRoom(HOMESERVER, peer.accessToken, roomId);
    await setDirectAccountData(HOMESERVER, sender.accessToken, sender.userId, peer.userId, roomId);

    await page.setViewportSize({ width: 1280, height: 800 });
    await loginWithPassword(page, { homeserver: HOMESERVER, username: sender.username, password });
    await seedRoomOverviewState({ page, roomId, userId: sender.userId, viewMode: 'threaded' });
    const roomPath = `/home/${encodeURIComponent(roomId)}/`;
    await page.goto(roomPath);
    const composer = page.locator('[data-editable-name="RoomInput"]');
    await expect(composer).toBeVisible({ timeout: 60_000 });
    await expect(page.getByTestId('client-sync-status')).toHaveCount(0, { timeout: 60_000 });

    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach files', exact: true }).click();
    const fileChooser = await chooser;
    await fileChooser.setFiles({
      name: IMAGE,
      mimeType: 'image/png',
      buffer: png(320, 160, 105),
    });
    await expect(page.getByText(IMAGE_NAME)).toBeVisible();
    await composer.click();
    await page.keyboard.type(CAPTION);
    await page.keyboard.press('Enter');

    const rows = page.locator('[data-message-item]');
    const image = page.getByAltText(IMAGE_NAME);
    const imageRow = rows.filter({ has: image });
    await expect(imageRow).toBeVisible({ timeout: 30_000 });
    const chip = imageRow.locator('button[data-thread-root-id]');
    await expect(chip.getByText('1 reply', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(rows.filter({ hasText: CAPTION })).toHaveCount(0);
    await expect(page).toHaveURL((url) => url.pathname === roomPath && !url.search);

    if (SHOTS) {
      await expect(page.getByTestId('client-sync-status')).toHaveCount(0, { timeout: 60_000 });
      await expect
        .poll(() => image.evaluate((img) => (img as HTMLImageElement).naturalWidth))
        .toBeGreaterThan(0);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/own-first-thread-reply-${kind}.png` });
    }

    const rootId = await chip.getAttribute('data-thread-root-id');
    await chip.click();
    await expect.poll(() => new URL(page.url()).searchParams.get('threadId')).toBe(rootId);
    await expect(page.locator('[data-thread-context-banner]')).toBeVisible({ timeout: 30_000 });
    await expect(rows.getByText(CAPTION, { exact: true })).toBeVisible({ timeout: 30_000 });
  });
}
