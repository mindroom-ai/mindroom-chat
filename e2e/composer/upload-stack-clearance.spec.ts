import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { attachFiles } from '../helpers/attachFiles';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HS,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createThreadFixture,
  seedRoomOverviewState,
  sendRoomMessage,
  threadRelation,
} from '../helpers/matrix';
import { openThreadCardMenu } from '../helpers/threadCardMenu';

declare global {
  interface Window {
    uploadResizeObserverErrors?: string[];
  }
}

test.use({ serviceWorkers: 'block', viewport: { width: 1680, height: 900 } });

test('Jump to Latest and the last reply clear the expanded and collapsed upload stack', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HS}`);
  const user = await registerDisposableUser(`upload_clearance_${randomUUID()}`, randomUUID());
  const { roomId, rootId } = await createThreadFixture(HS, user.accessToken, {
    name: 'Model railway club',
    rootBody: 'Station plans',
    replyBody: 'We can start with the platform.',
  });
  const send = (body: string) =>
    sendRoomMessage(HS, user.accessToken, roomId, {
      msgtype: 'm.text',
      body,
      ...threadRelation(rootId),
    });
  for (let i = 1; i <= 20; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await send(`Station note ${i}\n${'The platform needs a painted bench and lights. '.repeat(7)}`);
  }
  const latest = await send('The new platform drawing is ready to review.');
  await loginWithPassword(page, { homeserver: HS, ...user });
  await seedRoomOverviewState({ page, roomId, userId: user.userId, viewMode: 'compact' });
  await page.goto(`/home/${encodeURIComponent(roomId)}`);
  await (
    await openThreadCardMenu(page, rootId)
  )
    .getByRole('menuitem', { name: 'Open in second column', exact: true })
    .click();

  const panel = page.getByTestId('second-thread-panel');
  const scroll = panel.locator('[data-thread-header-scroller]');
  const last = scroll.locator(`[data-message-id="${latest}"]`);
  const jump = panel.getByRole('button', { name: 'Jump to Latest', exact: true });
  const composer = panel.locator('[data-footer-of="thread"]');
  const editor = composer.locator('[data-editable-name="RoomInput"]');
  const toggle = composer.getByRole('button', { name: '1 File', exact: true });
  const board = toggle.locator('xpath=../../..'); // Button, header contents, header, then board.
  const file = 'platform-drawing.txt';
  const draft = 'The plan includes dimensions for the platform.';
  const atEnd = async () => {
    await expect
      .poll(() => scroll.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
      .toBeLessThan(2);
    await expect(last).toBeInViewport({ ratio: 1 });
  };
  const scrollBack = async () => {
    const { x, y, width, height } = (await scroll.boundingBox())!;
    await page.mouse.move(x + width / 2, y + height * 0.42);
    await page.mouse.wheel(0, -700);
    await expect(jump).toBeVisible();
  };
  const expectClearLastReply = async () => {
    await atEnd();
    await expect
      .poll(async () => {
        const [row, files] = await Promise.all([last.boundingBox(), board.boundingBox()]);
        return row && files ? row.y + row.height - files.y : Infinity;
      })
      .toBeLessThanOrEqual(0);
    await last.hover();
    await expect(last.getByRole('button', { name: 'Reply', exact: true })).toBeVisible();
  };

  const jumpAndCheck = async (expanded: boolean) => {
    await jump.click({ timeout: 5_000 });
    await expectClearLastReply();
    await expect(toggle).toHaveAttribute('aria-expanded', String(expanded));
    await expect(editor).toHaveText(draft);
  };

  await atEnd();
  await scrollBack();
  await editor.fill(draft);
  await page.evaluate(() => {
    window.uploadResizeObserverErrors = [];
    window.addEventListener('error', ({ message }) => {
      if (/ResizeObserver loop/.test(message)) window.uploadResizeObserverErrors?.push(message);
    });
  });
  await attachFiles(page, composer, file);
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await jumpAndCheck(true);
  await expect(composer.getByText(file, { exact: true })).toBeVisible();

  await toggle.click();
  await expect(composer.getByText(file, { exact: true })).toHaveCount(0);
  await scrollBack();
  await jumpAndCheck(false);
  await toggle.click();
  await expect(composer.getByText(file, { exact: true })).toBeVisible();
  await expectClearLastReply();
  await composer.getByRole('button', { name: 'Remove All', exact: true }).click();
  await expect(toggle).toHaveCount(0);
  await expect(editor).toHaveText(draft);
  await atEnd();
  // Let the last stack resize deliver its observer notifications.
  await page.evaluate(
    () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
  );
  expect(await page.evaluate(() => window.uploadResizeObserverErrors)).toEqual([]);
});
