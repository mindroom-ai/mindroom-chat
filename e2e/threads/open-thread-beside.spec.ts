import { expect, test, type Locator, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { expectLoggedInShellStable, loginWithPassword } from '../helpers/auth';
import {
  createDefaultThreadFilterState,
  createPrivateRoom,
  loginToMatrix,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';
import { openThreadCardMenu as openCardMenu, threadCard as card } from '../helpers/threadCardMenu';

// Full remains Full with a second thread; a deliberately chosen Beside can use three columns.
const column = (page: Page): Locator => page.getByTestId('thread-column');
const second = (page: Page): Locator => page.getByTestId('second-thread-panel');
const composerIn = (scope: Locator): Locator => scope.locator('[data-editable-name="RoomInput"]');
const outline = (surface: Locator) =>
  surface.evaluate((element) => {
    const { top, right, bottom, width } = element.getBoundingClientRect();
    return {
      top,
      end: window.innerWidth - right,
      bottom: window.innerHeight - bottom,
      width,
      radius: getComputedStyle(element).borderRadius,
    };
  });

test('Open in second column shows a second thread in its own column at each width', async ({
  page,
}) => {
  test.skip(!hasPrimaryCredentials(), 'Local Matrix accounts required');
  test.slow();
  const homeserver = getHomeserver();
  const credentials = getPrimaryCredentials();
  const owner = await loginToMatrix(homeserver, credentials.username, credentials.password);
  const roomId = await createPrivateRoom(homeserver, owner.accessToken, {
    name: `Open beside ${Date.now()}`,
    topic: 'Example room for two threads at once',
  });
  const thread = async (body: string) => {
    const rootId = await sendRoomMessage(homeserver, owner.accessToken, roomId, {
      msgtype: 'm.text',
      body,
    });
    await sendRoomMessage(homeserver, owner.accessToken, roomId, {
      msgtype: 'm.text',
      body: `${body} reply`,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: rootId },
      },
    });
    return rootId;
  };
  const alpha = await thread('Example thread alpha');
  const beta = await thread('Example thread beta');
  const gamma = await thread('Example thread gamma');

  await page.setViewportSize({ width: 1920, height: 1080 });
  await loginWithPassword(page, { homeserver, ...credentials });
  await expectLoggedInShellStable(page);
  await seedRoomOverviewState({
    page,
    roomId,
    userId: owner.userId,
    viewMode: 'compact',
    filterState: createDefaultThreadFilterState(),
  });
  // The stored layout stays the default, full, so a thread alone fills the page.
  await page.goto(`/home/${encodeURIComponent(roomId)}`);
  await expect(card(page, beta)).toBeVisible({ timeout: 30_000 });
  await expect(
    page.locator('[data-compact-room-view]'),
    'The Compact list forms its own stacking context so WebKit does not composite every card'
  ).toHaveCSS('isolation', 'isolate');

  // Wide: messages | B.
  await (
    await openCardMenu(page, beta)
  )
    .getByRole('menuitem', { name: 'Open in second column' })
    .click();
  await expect(second(page).getByText('Example thread beta reply')).toBeVisible({
    timeout: 30_000,
  });
  await expect(composerIn(second(page))).toBeFocused();

  // Typing in B goes to B.
  await page.keyboard.type('Example message beta');
  await page.keyboard.press('Enter');
  await expect(second(page).getByText('Example message beta', { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(column(page).getByText('Example message beta', { exact: true })).toHaveCount(0);

  // Opening A leaves the stored Full layout alone: A | B.
  await card(page, alpha).click();
  await expect(column(page).getByText('Example thread alpha reply')).toBeVisible({
    timeout: 30_000,
  });
  await expect(column(page)).toHaveAttribute('data-filled', 'true');
  await expect(card(page, alpha)).toHaveCount(0);
  await expect(second(page)).toBeVisible();

  // B survives a reload.
  await page.reload();
  await expect(second(page).getByText('Example thread beta reply')).toBeVisible({
    timeout: 30_000,
  });
  await expect(column(page).getByText('Example thread alpha reply')).toBeVisible();

  // Narrower: A fills the page beside B.
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(column(page)).toHaveAttribute('data-filled', 'true');
  await expect(column(page)).toBeVisible();
  await expect(second(page)).toBeVisible();
  const [a, b] = await Promise.all([column(page).boundingBox(), second(page).boundingBox()]);
  expect(a && b && a.x + a.width <= b.x + 1).toBe(true);

  // Close takes the focus to A's composer.
  await composerIn(second(page)).click();
  await second(page).getByRole('button', { name: 'Close thread' }).click();
  await expect(second(page)).toHaveCount(0);
  await expect(composerIn(column(page))).toBeFocused();
  // B gone, the stored layout (full) holds again, also on a wide page.
  await page.setViewportSize({ width: 1920, height: 1080 });
  await expect(column(page)).toHaveAttribute('data-filled', 'true');
  expect(
    await page.evaluate(() => window.localStorage.getItem('mindroom.threadColumn.layout'))
  ).not.toBe('"beside"');

  // A card dragged with the mouse to the room's end edge opens there in the second column, and
  // replaces the one it shows. Playwright's dragTo finds its target before the drag starts, and
  // the drop zone shows only during one, so the mouse drags step by step.
  await page.goto(`/home/${encodeURIComponent(roomId)}`);
  await expect(card(page, gamma)).toBeVisible({ timeout: 30_000 });
  await expect(second(page)).toHaveCount(0);
  const dropZone = page.getByTestId('second-thread-drop-zone');
  const panelSurface = second(page).locator('> :first-child');
  const dragCard = async (rootId: string) => {
    const from = await card(page, rootId).boundingBox();
    if (!from) throw new Error('the card has no box');
    const x = from.x + from.width / 4;
    const y = from.y + from.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 24, y + 8, { steps: 4 });
    await expect(dropZone).toBeVisible();
    const to = await dropZone.boundingBox();
    if (!to) throw new Error('the drop zone has no box');
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
    await expect(dropZone).toHaveAttribute('data-over', 'true');
    const preview = await outline(dropZone.locator('> :first-child'));
    await page.mouse.up();
    await expect(dropZone).toHaveCount(0);
    await expect.poll(() => outline(panelSurface)).toEqual(preview);
  };
  await dragCard(gamma);
  await expect(second(page).getByText('Example thread gamma reply')).toBeVisible({
    timeout: 30_000,
  });
  await dragCard(alpha);
  await expect(second(page).getByText('Example thread alpha reply')).toBeVisible({
    timeout: 30_000,
  });
  await expect(second(page).getByText('Example thread gamma reply')).toHaveCount(0);

  // With beside stored, A open first, then B from a card: messages | A | B.
  await page.evaluate(() =>
    window.localStorage.setItem('mindroom.threadColumn.layout', '"beside"')
  );
  await page.goto(`/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(beta)}`);
  await expect(column(page).getByText('Example thread beta reply')).toBeVisible({
    timeout: 30_000,
  });
  // The B remembered from the drags goes first, so the card opens a B rather than replacing one.
  await expect(second(page).getByText('Example thread alpha reply')).toBeVisible({
    timeout: 30_000,
  });
  await second(page).getByRole('button', { name: 'Close thread' }).click();
  await expect(second(page)).toHaveCount(0);
  await (
    await openCardMenu(page, gamma)
  )
    .getByRole('menuitem', { name: 'Open in second column' })
    .click();
  await expect(second(page).getByText('Example thread gamma reply')).toBeVisible({
    timeout: 30_000,
  });
  await expect(column(page)).not.toHaveAttribute('data-filled', 'true');

  // The narrow strip's Close returns focus to the addressed conversation too.
  const openOutline = await outline(panelSurface);
  await page.setViewportSize({ width: 790, height: 840 });
  const recovery = page.getByTestId('second-thread-recovery');
  expect(await outline(recovery)).toEqual({ ...openOutline, width: 40 });
  await recovery.getByRole('button', { name: 'Open side thread: Example thread gamma' }).focus();
  await page.keyboard.press('Tab');
  await expect(recovery.getByRole('button', { name: 'Close thread' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(recovery).toHaveCount(0);
  await expect(composerIn(column(page))).toBeFocused();
  await page.setViewportSize({ width: 1920, height: 1080 });

  // From a direct room route the Keep command returns to that room, not an overview.
  await column(page).getByRole('button', { name: 'Thread options' }).press('Shift+F10');
  await page.getByRole('menuitem', { name: 'Keep on the side', exact: true }).click();
  const roomPath = `/home/${encodeURIComponent(roomId)}`;
  await expect(page).toHaveURL(
    (url) =>
      (url.pathname === roomPath || url.pathname.startsWith(`${roomPath}/`)) &&
      !url.searchParams.has('threadId')
  );
  await expect(second(page).getByText('Example thread beta reply')).toBeVisible();
  await expect(column(page)).toHaveCount(0);

  // A phone does not offer it.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/home/${encodeURIComponent(roomId)}`);
  const menu = await openCardMenu(page, beta);
  await expect(menu.getByRole('menuitem', { name: 'Open thread' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Open in second column' })).toHaveCount(0);
});
