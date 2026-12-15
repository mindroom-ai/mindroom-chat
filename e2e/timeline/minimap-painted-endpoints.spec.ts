import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { createThreadFixture, sendRoomMessage, threadRelation } from '../helpers/matrix';
import { threadPath } from '../helpers/threadHistory';

test.use({ viewport: { width: 1200, height: 520 }, reducedMotion: 'reduce' });

test('clicking both painted minimap ends jumps away and back', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const viewer = await registerDisposableUser(`minimap_${randomUUID()}`, randomUUID());
  const { roomId, rootId, replyId } = await createThreadFixture(HOMESERVER, viewer.accessToken, {
    name: 'Minimap endpoints',
    rootBody: 'Plan the next route',
    replyBody: 'Start from the harbor',
  });
  let lastId = replyId;
  for (let index = 1; index <= 4; index += 1) {
    lastId = await sendRoomMessage(HOMESERVER, viewer.accessToken, roomId, {
      msgtype: 'm.text',
      body: `Route update ${index}\n\n${'Check the wind and tide before leaving the harbor. '.repeat(30)}`,
      ...threadRelation(rootId),
    });
  }
  await loginWithPassword(page, { homeserver: HOMESERVER, ...viewer });
  await page.goto(threadPath(roomId, rootId, rootId));

  const thread = page.getByTestId('thread-column');
  const rail = thread.getByTestId('timeline-minimap').getByRole('slider');
  const strips = rail.locator('[data-minimap-strip]');
  const root = thread.locator(`[data-message-id="${rootId}"]`);
  const last = thread.locator(`[data-message-id="${lastId}"]`);
  await expect(rail).toHaveAttribute('aria-valuemax', '5');
  await expect(root).toBeInViewport();
  await expect(last).not.toBeInViewport();

  for (const [index, shown, hidden] of [
    [5, last, root],
    [0, root, last],
  ] as const) {
    const box = (await strips.nth(index).boundingBox())!;
    const center = box.y + box.height / 2;
    // Use the outer painted pixel row, not a point inside the rail's rectangle.
    const y = index === 0 ? Math.ceil(center) - 1 : Math.floor(center) + 1;
    await page.mouse.move(box.x + 2, y);
    await page.mouse.down();
    try {
      await expect(rail).toHaveAttribute('aria-valuenow', String(index));
    } finally {
      await page.mouse.up();
    }
    await expect(rail).toHaveAttribute('aria-valuenow', String(index));
    await expect(shown).toBeInViewport();
    await expect(hidden).not.toBeInViewport();
  }
});
