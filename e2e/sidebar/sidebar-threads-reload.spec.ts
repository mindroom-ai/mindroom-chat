import { expect, test, type Page } from '@playwright/test';
import { activeAccountButtonNamePattern } from '../helpers/auth';
import { buildLoginPath } from '../env';
import {
  createPrivateRoom,
  sendRoomMessage,
  sendStateEvent,
  sendThreadInRoom,
} from '../helpers/matrix';
import { openPaletteHistory, paletteHistoryThread } from '../helpers/paletteShortcut';
import { openThreadsCategory } from '../helpers/threadsCategory';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

// The Live dock lists active threads after sign-in and after a reload without
// the room being opened, even when newer room messages pushed every thread event out of the sync
// window. The client then knows those threads only from the room's thread list, which it fetches
// for every joined room once the first sync has caught up.

const PASSWORD = 'sidebar-threads-password';
/** More room messages than one /sync brings per room (STARTUP_SYNC_TIMELINE_LIMIT is 20). */
const NEWER_ROOM_MESSAGES = 25;

const inThread = (rootId: string, body: string) => ({
  msgtype: 'm.text',
  body,
  'm.relates_to': {
    rel_type: 'm.thread',
    event_id: rootId,
    is_falling_back: true,
    'm.in_reply_to': { event_id: rootId },
  },
});

const signIn = async (page: Page, username: string) => {
  await page.goto(buildLoginPath(HOMESERVER));
  await expect(page.locator('input[name="serverInput"]')).toHaveValue(HOMESERVER, {
    timeout: 60_000,
  });
  await page.locator('input[name="usernameInput"]').fill(username);
  await page.locator('input[name="passwordInput"]').fill(PASSWORD);
  await page.getByRole('button', { name: 'Login' }).click();
  await expect(page.getByRole('button', { name: activeAccountButtonNamePattern })).toBeVisible({
    timeout: 120_000,
  });
};

test('a palette thread jump reveals its room without disturbing the list for dock opens', async ({
  page,
}) => {
  test.setTimeout(180_000);
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
  const username = `sidebar_palette_${Date.now().toString(36)}`;
  const { accessToken } = await registerDisposableUser(username, PASSWORD);
  const roomName = 'Palette destination';
  const rootBody = 'A thread far down the Rooms list';
  const roomId = await createPrivateRoom(HOMESERVER, accessToken, { name: roomName });
  // Enough preceding rows that overscan cannot render the destination at the top.
  const precedingRooms = await Promise.all(
    Array.from({ length: 42 }, (_, i) =>
      createPrivateRoom(HOMESERVER, accessToken, { name: `Fixture ${String(i).padStart(2, '0')}` })
    )
  );
  const { rootId } = await sendThreadInRoom(HOMESERVER, accessToken, roomId, {
    rootBody,
    replyBody: 'Make the thread appear in the Live dock.',
  });
  const nearbyTitle = 'A nearby thread';
  const nearby = await sendThreadInRoom(HOMESERVER, accessToken, precedingRooms[5]!, {
    rootBody: nearbyTitle,
    replyBody: 'Keep the room list at the top while opening another conversation.',
  });
  await page.setViewportSize({ width: 1200, height: 680 });
  await signIn(page, username);
  await openThreadsCategory(page);
  const home = page.getByRole('navigation', { name: 'Home', exact: true });
  const scroll = home.locator('[data-y-scrollbar-width]').first();
  const destination = home.getByRole('link', { name: roomName, exact: true });
  const dockThread = (title: string) =>
    home.getByTestId('live-threads-dock').getByRole('button', { name: `Open thread: ${title}` });
  await expect(dockThread(rootBody)).toBeVisible({ timeout: 60_000 });
  await scroll.evaluate((el) => {
    el.scrollTop = 36;
  });
  const offset = await scroll.evaluate((el) => el.scrollTop);
  expect(offset).toBeGreaterThan(0);
  await expect(destination).toHaveCount(0);
  await dockThread(rootBody).click();
  const threadSelected = () => new URL(page.url()).searchParams.get('threadId');
  await expect.poll(threadSelected).toBe(rootId);
  await expect(destination).toHaveCount(0);
  expect(await scroll.evaluate((el) => el.scrollTop)).toBe(offset);

  await dockThread(nearbyTitle).click();
  await expect.poll(threadSelected).toBe(nearby.rootId);
  await expect(destination).toHaveCount(0);
  await openPaletteHistory(page);
  await paletteHistoryThread(page, roomId, rootId).click();
  await expect.poll(threadSelected).toBe(rootId);
  await expect(destination).toHaveAttribute('aria-current', 'page');
  await expect(destination).toBeInViewport();
  expect(
    await destination.evaluate((link) => {
      const viewport = link.closest('[data-y-scrollbar-width]')!;
      return (
        link.getBoundingClientRect().top >=
        viewport.getBoundingClientRect().top +
          parseFloat(getComputedStyle(viewport).scrollPaddingTop)
      );
    })
  ).toBe(true);
});

test('startup finds Live and resolved threads without opening their room', async ({ page }) => {
  test.setTimeout(360_000);
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );

  const username = `sidebar_threads_${Date.now().toString(36)}`;
  const { accessToken: token, userId } = await registerDisposableUser(username, PASSWORD);
  const roomId = await createPrivateRoom(HOMESERVER, token, {
    name: 'Quiet Threads',
    topic: 'Threads older than the sync window',
  });
  const send = (content: Record<string, unknown>) =>
    sendRoomMessage(HOMESERVER, token, roomId, content, 'sidebar-threads');
  const activeTitle = 'Vendor contract renewal';
  const resolvedTitle = 'Office move checklist';
  for (const title of [activeTitle, resolvedTitle]) {
    // eslint-disable-next-line no-await-in-loop
    const rootId = await send({ msgtype: 'm.text', body: title });
    // eslint-disable-next-line no-await-in-loop
    await send(inThread(rootId, `First reply to ${title}`));
    if (title === resolvedTitle) {
      // eslint-disable-next-line no-await-in-loop
      await sendStateEvent(
        HOMESERVER,
        token,
        roomId,
        'com.mindroom.thread.tags',
        JSON.stringify([rootId, 'resolved']),
        { set_by: userId, set_at: new Date().toISOString() }
      );
    }
  }
  for (let index = 0; index < NEWER_ROOM_MESSAGES; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await send({ msgtype: 'm.notice', body: `Room activity ${index}` });
  }

  const threadsSection = page.getByTestId('thread-nav-category');
  const expectListed = async () => {
    await expect(threadsSection.getByText(activeTitle, { exact: true })).toBeVisible({
      timeout: 90_000,
    });
    await expect(threadsSection.getByText(resolvedTitle, { exact: true })).toHaveCount(0);
  };

  await signIn(page, username);
  await page.goto('/home/');
  await openThreadsCategory(page);
  await expectListed();

  await page.reload();
  await expect(page.getByRole('button', { name: activeAccountButtonNamePattern })).toBeVisible({
    timeout: 120_000,
  });
  await expectListed();
  // The room itself was never opened.
  expect(new URL(page.url()).pathname).toBe('/home/');
  const allThreads = page
    .getByRole('navigation', { name: 'Home', exact: true })
    .getByRole('link', { name: 'All threads', exact: true });
  const card = (title: string) =>
    page.getByRole('main').getByRole('button', { name: `Open thread: ${title}` });
  await allThreads.click();
  await expect(card(activeTitle)).toBeVisible();
  await expect(card(resolvedTitle)).toBeVisible();
  // A personal sidebar pin remains editable in All threads after the row leaves Live.
  await card(activeTitle).click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'Thread options' });
  await menu.getByRole('menuitem', { name: 'Pin to my sidebar', exact: true }).click();
  await page.goBack();
  await expectListed();

  const row = threadsSection.locator('[data-scroll-anchor]').filter({ hasText: activeTitle });
  const open = row.getByRole('button', { name: /^Open thread:/ });
  const ignore = row.getByRole('button', { name: 'Not for me', exact: true });
  const resolve = row.getByRole('button', { name: 'Resolve', exact: true });
  const homeUrl = page.url();
  await open.press('Tab');
  await expect(ignore).toBeFocused();
  await expect(row.getByRole('button', { name: /^(Pin thread|Unpin thread)$/ })).toHaveCount(0);
  await page.keyboard.press('Tab');
  await expect(resolve).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(ignore).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(row).toHaveCount(0);
  await expect(page).toHaveURL(homeUrl);
  await expect(
    threadsSection.getByRole('button', { name: 'Live threads', exact: true })
  ).toBeFocused();

  const notice = page.locator('[data-thread-ignore-undo="true"]');
  await expect(notice).toContainText('Thread ignored — wakes on @mention or reply');
  await notice.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(open).toBeVisible();
  await row.hover();
  await resolve.click();
  await expect(row).toHaveCount(0);

  await allThreads.click();
  await expect(card(activeTitle)).toHaveAccessibleName(/\bresolved\b/i);
  await card(activeTitle).click({ button: 'right' });
  const roomPin = menu.getByRole('menuitem', { name: 'Pin in room', exact: true });
  const sidebarUnpin = menu.getByRole('menuitem', { name: 'Unpin from my sidebar', exact: true });
  await expect(roomPin).toBeVisible();
  await expect(sidebarUnpin).toBeVisible();
  await sidebarUnpin.click();
  await expect(sidebarUnpin).toHaveCount(0);
  await expect(menu.getByRole('menuitem', { name: 'Pin to my sidebar', exact: true })).toHaveCount(
    0
  );
  await expect(roomPin).toBeVisible();
});

test('Live and Recent edit full summaries and restore More focus', async ({ page }) => {
  test.setTimeout(180_000);
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const username = `sidebar_summary_${Date.now().toString(36)}`;
  const { accessToken, userId } = await registerDisposableUser(username, PASSWORD);
  const roomId = await createPrivateRoom(HOMESERVER, accessToken, { name: 'Summary editing' });
  const summary = 'Review the maintenance plan. '.repeat(7).trim();
  const { rootId } = await sendThreadInRoom(HOMESERVER, accessToken, roomId, {
    rootBody: 'Maintenance',
    replyBody: 'The plan is ready.',
  });
  const publishSummary = (text: string) =>
    sendRoomMessage(HOMESERVER, accessToken, roomId, {
      msgtype: 'm.notice',
      body: text,
      'io.mindroom.thread_summary': {
        version: 1,
        summary: text,
        model: 'manual',
        pinned: true,
        generated_at: new Date().toISOString(),
      },
      'm.relates_to': inThread(rootId, text)['m.relates_to'],
    });
  await publishSummary(summary);
  await signIn(page, username);
  await page.goto('/home/');
  await openThreadsCategory(page);
  // Reduced motion makes a lost :focus-within reveal fail without a fixed sleep.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.mouse.move(900, 10);
  const live = page.getByTestId('live-threads-dock');
  const recent = page.getByTestId('recently-opened-nav-category');
  const row = (category: typeof live) => category.locator(`[data-scroll-anchor$="${rootId}"]`);
  const menu = page.getByRole('menu', { name: 'Thread options' });
  const edit = page.getByRole('dialog', { name: 'Edit summary' });
  const editSummary = async (entry: typeof live, current: string, next: string) => {
    const open = entry.getByRole('button', { name: /^Open thread:/ });
    const more = entry.getByRole('button', {
      name: 'Thread options',
      exact: true,
      includeHidden: true,
    });
    await open.focus();
    await expect(open).toBeFocused();
    await expect(more).toBeVisible();
    // Live can have quick actions between Open and More; Recent has none.
    for (let step = 0; step < 3; step += 1) {
      // eslint-disable-next-line no-await-in-loop
      await page.keyboard.press('Tab');
      // eslint-disable-next-line no-await-in-loop
      if (await more.evaluate((button) => button === document.activeElement)) break;
    }
    await expect(more).toBeFocused();
    await page.keyboard.press('Enter');
    const firstItem = menu.getByRole('menuitem', { name: 'Open thread', exact: true });
    await expect(firstItem).toBeVisible();
    await firstItem.focus();
    await expect(firstItem).toBeFocused();
    await expect(more.locator('..')).toHaveCSS('opacity', '1');
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(more).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(menu).toBeVisible();
    // A second Matrix client changes the title while this menu stays open.
    await publishSummary(current);
    await expect(open).toHaveAccessibleName(new RegExp(`^Open thread: ${current.split(':')[0]}:`));
    await menu.getByRole('menuitem', { name: 'Edit summary' }).click();
    const text = edit.getByRole('textbox', { name: 'Summary', exact: true });
    await expect(text).toHaveValue(current);
    await text.fill(next);
    const save = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' &&
        response.url().includes('/send/m.room.message/') &&
        response.request().postDataJSON()?.['io.mindroom.thread_summary']?.summary === next &&
        response.ok()
    );
    await edit.getByRole('button', { name: 'Save summary', exact: true }).click();
    await save;
    await expect(edit).toBeHidden();
  };
  const liveRow = row(live);
  await expect(liveRow).toBeVisible({ timeout: 60_000 });
  const revised = `${summary} Revised from Live.`;
  await editSummary(liveRow, `Updated in Live: ${summary}`, revised);
  await liveRow.getByRole('button', { name: /^Open thread:/ }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get('threadId')).toBe(rootId);
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('button', { name: 'Direct Messages', exact: true })
    .click();
  const category = page.locator('button[data-category-id="mindroom|recently-opened"]');
  if (!(await page.getByTestId('recently-opened-nav-list').isVisible())) await category.click();
  const recentRow = row(recent);
  await editSummary(recentRow, `Updated in Recent: ${revised}`, `${revised} Revised from Recent.`);
  const recentMore = recentRow.getByRole('button', {
    name: 'Thread options',
    exact: true,
    includeHidden: true,
  });
  await recentMore.press('Enter');
  const ignore = menu.getByRole('menuitem', { name: 'Not for me', exact: true });
  await ignore.focus();
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  await expect(recentMore).toBeFocused();
  await recentMore.press('Enter');
  await expect(menu.getByRole('menuitem', { name: 'Stop ignoring', exact: true })).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Edit summary', exact: true }).click();
  await expect(edit).toBeVisible();
  // Simulate another tab updating recents while this tab still owns the open dialog.
  await page.evaluate((key) => {
    localStorage.removeItem(key);
    dispatchEvent(new StorageEvent('storage', { key }));
  }, `recentThreads:${userId}`);
  await expect(recentRow).toHaveCount(0);
  await expect(edit).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(edit).toBeHidden();
  await expect(category).toBeFocused();
});

test.describe('Live threads with a coarse pointer', () => {
  test.use({ hasTouch: true });

  test('More does not overlap its quick action neighbour', async ({ page }) => {
    test.setTimeout(120_000);
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
    const username = `sidebar_touch_${Date.now().toString(36)}`;
    const { accessToken } = await registerDisposableUser(username, PASSWORD);
    const roomId = await createPrivateRoom(HOMESERVER, accessToken, { name: 'Touch targets' });
    const { rootId } = await sendThreadInRoom(HOMESERVER, accessToken, roomId, {
      rootBody: 'Review touch targets',
      replyBody: 'Make the thread appear in Live.',
    });
    await signIn(page, username);
    await page.goto('/home/');
    await openThreadsCategory(page);
    const row = page.getByTestId('live-threads-dock').locator(`[data-scroll-anchor$="${rootId}"]`);
    await expect(row).toBeVisible({ timeout: 60_000 });
    const more = row.getByRole('button', {
      name: 'Thread options',
      exact: true,
      includeHidden: true,
    });
    await row.getByRole('button', { name: /^Open thread:/ }).focus();
    await expect(more).toBeVisible();
    expect(
      await more.evaluate((button) => {
        const neighbour = button.previousElementSibling!;
        const { right } = neighbour.getBoundingClientRect();
        const { left } = button.getBoundingClientRect();
        const reach = parseFloat(getComputedStyle(button, '::after').insetInlineStart);
        return matchMedia('(pointer: coarse)').matches && reach >= -(left - right) / 2;
      })
    ).toBe(true);
  });
});

test('resolving from the Live menu prevents new pins but allows unpinning', async ({ page }) => {
  test.setTimeout(180_000);
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
  const username = `sidebar_pin_${Date.now().toString(36)}`;
  const { accessToken } = await registerDisposableUser(username, PASSWORD);
  const roomId = await createPrivateRoom(HOMESERVER, accessToken, { name: 'Live pin eligibility' });
  const title = 'Review the maintenance plan';
  await sendThreadInRoom(HOMESERVER, accessToken, roomId, {
    rootBody: title,
    replyBody: 'Make the thread appear in Live.',
  });
  await signIn(page, username);
  await page.goto('/home/');
  await openThreadsCategory(page);

  const row = page.getByTestId('live-threads-dock').getByRole('button', {
    name: `Open thread: ${title}`,
  });
  await expect(row).toBeVisible({ timeout: 60_000 });
  await row.press('Shift+F10');
  const menu = page.getByRole('menu', { name: 'Thread options' });
  const pin = menu.getByRole('menuitem', { name: 'Pin to my sidebar', exact: true });
  const unpin = menu.getByRole('menuitem', { name: 'Unpin from my sidebar', exact: true });
  const resolve = menu.getByRole('menuitem', { name: 'Resolve', exact: true });
  const reopen = menu.getByRole('menuitem', { name: 'Reopen thread', exact: true });
  await expect(pin).toBeVisible();
  await resolve.click();
  await expect(row).toHaveCount(0);
  await expect(reopen).toBeVisible();
  await expect(pin).toHaveCount(0);

  await reopen.click();
  await expect(row).toBeVisible();
  await pin.click();
  await expect(unpin).toBeVisible();
  await resolve.click();
  await expect(row).toHaveCount(0);
  await unpin.click();
  await expect(unpin).toHaveCount(0);
  await expect(pin).toHaveCount(0);
  await expect(reopen).toBeVisible();
});
