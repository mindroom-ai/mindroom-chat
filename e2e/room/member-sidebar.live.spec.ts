import { devices, expect, test, type Locator, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import { createPrivateRoom, createPrivateSpace, loginToMatrix } from '../helpers/matrix';
import { roomHeader } from '../helpers/roomMenu';

test.skip(!hasPrimaryCredentials(), 'Requires a local Matrix test account.');

test.beforeEach(async ({ page }) => {
  // The local Matrix fixture has no provisioning service.
  await page.route('**/v1/local-mindroom/connections', (route) =>
    route.fulfill({ json: { connections: [] } })
  );
});

const openRoom = async (page: Page) => {
  const homeserver = getHomeserver();
  const credentials = getPrimaryCredentials();
  const session = await loginToMatrix(homeserver, credentials.username, credentials.password);
  const roomId = await createPrivateRoom(homeserver, session.accessToken, {
    name: `Member sidebar ${Date.now()}`,
  });
  await loginWithPassword(page, { homeserver, ...credentials });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  return { roomId, userId: session.userId };
};

/** Opens the lobby of a new private space; resolves its address. */
const openSpaceLobby = async (page: Page) => {
  const homeserver = getHomeserver();
  const credentials = getPrimaryCredentials();
  const session = await loginToMatrix(homeserver, credentials.username, credentials.password);
  const spaceId = await createPrivateSpace(homeserver, session.accessToken, {
    name: `Member sidebar space ${Date.now()}`,
  });
  await loginWithPassword(page, { homeserver, ...credentials });
  await page.goto(`/${encodeURIComponent(spaceId)}/lobby/`);
  return page.url();
};

/**
 * A phone's members sheet is out (a frame after it mounts) and holds the focus; only then does it
 * take Escape and taps on the dimmed page. It stays mounted while it slides away.
 */
const expectSheetOut = async (sheet: Locator) => {
  await expect(sheet).toHaveAttribute('data-open', 'true');
  await expect
    .poll(() => sheet.evaluate((element) => element.contains(document.activeElement)))
    .toBe(true);
};

const widthOf = async (panel: Locator) => Math.round((await panel.boundingBox())?.width ?? 0);

const expectMembersStartClosed = async (page: Page, panel: Locator) => {
  // Measure the layout row, not the viewport: members fit beside it but start closed.
  const width = await page.locator('[data-panel-row]').evaluate((row) => row.clientWidth);
  expect(width).toBeGreaterThanOrEqual(626);
  expect(width).toBeLessThan(1034);
  await expect(panel).toHaveCount(0);
};

const startDrag = async (page: Page, handle: Locator) => {
  const bounds = await handle.boundingBox();
  if (!bounds) throw new Error('Missing member resize handle');
  const x = bounds.x + bounds.width / 2;
  const y = bounds.y + Math.min(240, bounds.height / 2);
  await page.mouse.move(x, y);
  await page.mouse.down();
  return { x, y };
};

test('members stay beside a wide enough room and resize, collapse, and reopen', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1000, height: 850 });
  const { userId } = await openRoom(page);
  const roomUrl = page.url();
  const panel = page.getByTestId('resizable-members-panel');
  const handle = page.getByRole('separator', { name: 'Resize member panel' });
  const show = page.getByRole('button', { name: 'Show Members', exact: true });
  await expect(show).toBeVisible();
  await expectMembersStartClosed(page, panel);
  await show.click();
  await expect(page.getByRole('button', { name: 'Hide Members', exact: true })).toBeVisible();
  await expect(panel).toBeVisible();
  await expect.poll(() => widthOf(panel)).toBe(266);

  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  const start = await startDrag(page, handle);
  await page.mouse.move(start.x - 60, start.y, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => widthOf(panel)).toBe(326);
  await expect
    .poll(() => page.evaluate((id) => localStorage.getItem(`mindroom.members.width:${id}`), userId))
    .toBe('326');

  for (const width of [751, 800, 1124, 1280]) {
    await page.setViewportSize({ width, height: 850 });
    if (width < 950) {
      // Too narrow for the members beside the conversation: they open over it when asked.
      await expect(panel).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Show Members', exact: true })).toBeVisible();
    } else {
      // Back beside the room, the panel opens in motion.
      await expect(handle).toBeVisible();
      await expect.poll(() => widthOf(panel)).toBeGreaterThanOrEqual(200);
    }
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', width);
    await expect(page).toHaveURL(roomUrl);
  }

  await expect.poll(() => widthOf(panel)).toBe(326);
  await handle.focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => widthOf(panel)).toBe(346);

  const collapse = await startDrag(page, handle);
  await page.mouse.move(collapse.x + 196, collapse.y, { steps: 8 });
  await expect(panel).toHaveAttribute('data-collapse-preview', 'true');
  await page.mouse.move(collapse.x, collapse.y, { steps: 8 });
  await expect.poll(() => widthOf(panel)).toBe(346);
  await page.mouse.move(collapse.x + 196, collapse.y, { steps: 8 });
  await page.mouse.up();
  await expect(panel).toHaveCount(0);
  await expect(page).toHaveURL(roomUrl);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Show Members', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Show Members', exact: true }).click();
  await expect.poll(() => widthOf(panel)).toBe(346);

  await page.evaluate(() => document.documentElement.setAttribute('dir', 'rtl'));
  const rtl = await startDrag(page, handle);
  await page.mouse.move(rtl.x + 40, rtl.y, { steps: 8 });
  await page.mouse.up();
  await expect.poll(() => widthOf(panel)).toBe(386);
  await expect(page.locator('body')).toHaveJSProperty('scrollWidth', 1280);
  await page.screenshot({ path: test.info().outputPath('members-tablet-rtl.png') });
  expect(errors).toEqual([]);
});

test.describe('phone member sheet', () => {
  const { defaultBrowserType: _browserType, ...phone } = devices['iPhone 13'];
  test.use(phone);

  test('opens over the conversation and closes without changing the room', async ({ page }) => {
    await openRoom(page);
    const roomUrl = page.url();
    const dialog = page.getByRole('dialog', { name: 'Members', exact: true });
    const sheet = page.getByTestId('phone-members-sheet');
    // This room has space for Members in the header; its button gets focus back.
    const show = roomHeader(page).getByRole('button', { name: 'Show Members', exact: true });
    const expectGone = async () => {
      await expect(sheet).toHaveCount(0);
      await expect(page).toHaveURL(roomUrl);
      await expect(show).toBeFocused();
    };
    const openWithKeyboard = async () => {
      await show.focus();
      await page.keyboard.press('Enter');
      await expectSheetOut(sheet);
    };
    const openWithTap = async () => {
      await show.tap();
      await expectSheetOut(sheet);
    };
    await expect(show).toBeVisible();
    await expect(sheet).toHaveCount(0);
    const editor = page.locator('[data-slate-editor="true"]').first();
    const editorWidth = await widthOf(editor);

    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));

    // A phone's members are a sheet over the page: nothing to resize, and the room keeps its width.
    await openWithKeyboard();
    await expect(dialog.getByRole('separator', { name: 'Resize member panel' })).toHaveCount(0);
    await expect.poll(() => widthOf(editor)).toBe(editorWidth);
    // Its slide ends at once for the picture.
    await page.screenshot({
      path: test.info().outputPath('members-phone-sheet.png'),
      animations: 'disabled',
    });
    await dialog.getByRole('button', { name: 'Close', exact: true }).tap();
    await expectGone();

    await openWithKeyboard();
    await page.keyboard.press('Escape');
    await expectGone();

    await openWithTap();
    await page.keyboard.press('Escape');
    await expectGone();
    await openWithTap();
    // The dimmed page beside the sheet puts it away.
    await page.touchscreen.tap(20, 350);
    await expectGone();
    await expect.poll(() => widthOf(editor)).toBe(editorWidth);
    await expect(page.locator('body')).toHaveJSProperty('scrollWidth', 390);
    expect(errors).toEqual([]);
  });
});

test('space members open as a sheet and close at 390px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 850 });
  const lobbyUrl = await openSpaceLobby(page);
  const dialog = page.getByRole('dialog', { name: 'Members', exact: true });
  const sheet = page.getByTestId('phone-members-sheet');
  const members = page.getByRole('button', { name: 'Members', exact: true });
  const openAndExpectOut = async () => {
    await members.click();
    await expectSheetOut(sheet);
  };
  await expect(members).toBeVisible();
  await expect(sheet).toHaveCount(0);
  await openAndExpectOut();
  await expect(page.getByTestId('resizable-members-panel')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(members).toBeFocused();
  await openAndExpectOut();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(members).toBeFocused();
  await expect(page).toHaveURL(lobbyUrl);
  await expect(page.locator('body')).toHaveJSProperty('scrollWidth', 390);
});

test('space members resize and reopen at 1000px', async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 850 });
  const lobbyUrl = await openSpaceLobby(page);
  const panel = page.getByTestId('resizable-members-panel');
  const members = page.getByRole('button', { name: 'Members', exact: true });
  await expect(members).toBeVisible();
  await expectMembersStartClosed(page, panel);
  await members.click();
  await expect(panel).toBeVisible();
  const handle = panel.getByRole('separator', { name: 'Resize member panel' });
  await handle.focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(() => widthOf(panel)).toBe(286);
  const collapse = await startDrag(page, handle);
  await page.mouse.move(collapse.x + 140, collapse.y, { steps: 8 });
  await page.mouse.up();
  await expect(panel).toHaveCount(0);
  await members.click();
  await expect.poll(() => widthOf(panel)).toBe(286);
  await panel.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(page).toHaveURL(lobbyUrl);
  await expect(page.locator('body')).toHaveJSProperty('scrollWidth', 1000);
});
