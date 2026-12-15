import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { attachFiles } from '../helpers/attachFiles';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HS,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { standInVisualViewport } from '../helpers/keyboardViewport';
import {
  createThreadFixture,
  joinRoom,
  registerAgentAccount,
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

test.describe('short phone Threads view', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('Jump and the last message fit between the thread filters and uploads', async ({
    page,
    context,
  }) => {
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HS}`);
    await standInVisualViewport(context);
    await seedSettings(page, { hideThreadFilterBar: false });
    const user = await registerDisposableUser(`room_clearance_${randomUUID()}`, randomUUID());
    const agent = await registerAgentAccount(HS, 'library_helper');
    const roomId = await createRoom(HS, user.accessToken, {
      name: 'Library volunteers',
      invite: [agent.userId],
    });
    await joinRoom(HS, agent.accessToken, roomId);
    const send = (body: string) =>
      sendRoomMessage(HS, user.accessToken, roomId, { msgtype: 'm.text', body });
    for (let i = 1; i <= 20; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await send(`Shelf ${i}: ${'Check that the shelf labels match the catalogue. '.repeat(4)}`);
    }
    const latest = await send(
      'The catalogue is ready.\nThe labels are printed.\nThe spare folders are on the desk.\nWe can start sorting tomorrow.'
    );
    await loginWithPassword(page, { homeserver: HS, ...user });
    await seedRoomOverviewState({ page, roomId, userId: user.userId, viewMode: 'threaded' });
    await page.goto(`/home/${encodeURIComponent(roomId)}`);
    const filters = page.getByRole('toolbar', { name: 'Thread filters', exact: true });
    const scroll = page.getByTestId('room-virtual-inner').locator('xpath=../..');
    const last = scroll.locator(`[data-message-id="${latest}"]`);
    const composer = page.locator('[data-footer-of="room"]');
    const editor = composer.locator('[data-editable-name="RoomInput"]');
    const stack = composer.locator('[data-room-upload-stack]');
    const jump = page.getByRole('button', { name: 'Jump to Latest', exact: true });
    const keyboardHeight = () =>
      page.locator('#root').evaluate((root) => root.getBoundingClientRect().height);
    // Short enough to cap the uploads, with room for a multiline row and one file-control strip.
    const shortKeyboardHeight = 460;

    const distanceFromEnd = () =>
      scroll.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    await expect(filters).toBeVisible();
    await expect(last).toBeInViewport({ ratio: 1 });
    await expect.poll(distanceFromEnd).toBeLessThan(2);
    await scroll.hover();
    await page.mouse.wheel(0, -500);
    await expect.poll(distanceFromEnd).toBeGreaterThan(2);
    await expect(jump).toBeVisible();
    await editor.fill('Here are the shelf labels.');
    const names = Array.from({ length: 12 }, (_, i) => `shelf-${i + 1}.txt`);
    await attachFiles(page, composer, 'index.txt', ...names);
    await editor.focus();
    await page.evaluate(
      (height) => window.__setKeyboardViewport?.(height, 0, 'resize'),
      shortKeyboardHeight
    );
    await expect.poll(keyboardHeight).toBe(shortKeyboardHeight);
    await jump.click({ timeout: 5_000 });

    // Jump can blur the editor; measure the final row with the keyboard taking space again.
    await editor.focus();
    await expect.poll(keyboardHeight).toBe(shortKeyboardHeight);
    await expect.poll(distanceFromEnd).toBeLessThan(2);
    await expect(last).toBeInViewport({ ratio: 1 });
    await expect
      .poll(async () => {
        const [bar, row, uploads] = await Promise.all([
          filters.boundingBox(),
          last.boundingBox(),
          stack.boundingBox(),
        ]);
        return bar && row && uploads
          ? Math.max(bar.y + bar.height - row.y, row.y + row.height - uploads.y)
          : Infinity;
      })
      .toBeLessThanOrEqual(0);
    expect(
      await last.evaluate((el) => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      })
    ).toBe(true);
    await expect(composer.getByRole('button', { name: '13 Files', exact: true })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    await expect(editor).toHaveText('Here are the shelf labels.');
    await stack.getByRole('button', { name: 'Cancel Upload', exact: true }).last().click();
    await expect(stack.getByRole('button', { name: '12 Files', exact: true })).toBeVisible();
  });
});
