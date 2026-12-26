import { randomUUID } from 'node:crypto';
import { devices, expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { createThreadFixture, joinRoom, sendRoomMessage, threadRelation } from '../helpers/matrix';
import { leaveCompactView } from '../helpers/roomViewSwitch';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';

const settingsHref = 'mindroom://ui/settings/appearance?setting=messageSpacing';
const usageHref = 'mindroom://ui/page/usage';
const missingHref = 'mindroom://ui/room/panel/plugin/missing-example/inspector';

test.use({ video: 'off', permissions: ['clipboard-read', 'clipboard-write'] });

test('sidebar Jump to Time restores focus to the room options button without navigating', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const password = randomUUID();
  const viewer = await registerDisposableUser(`dest_row_${randomUUID().slice(0, 8)}`, password);
  const roomId = await createRoom(HOMESERVER, viewer.accessToken, { name: 'Sidebar jump source' });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username: viewer.username, password });
  await page.goto('/home/');
  const sourceUrl = page.url();
  const row = page.getByTestId('room-nav-category').locator(`[data-room-id="${roomId}"]`);
  const options = row.getByRole('button', { name: 'More Options', exact: true });
  await row.getByRole('link', { name: 'Sidebar jump source' }).focus();
  await page.keyboard.press('Tab');
  await expect(options).toBeFocused();
  await page.keyboard.press('Enter');
  const entry = page.getByRole('menuitem', { name: 'Jump to Time', exact: true });
  await entry.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Jump to Time' });
  await expect(dialog).toBeFocused();
  await expect(entry).toHaveCount(0);
  await expect(options).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(options).toBeFocused();
  await expect(options).toBeVisible();
  await expect(page).toHaveURL(sourceUrl);
});

test('ordinary agent and human destination links open only on activation and preserve drafts', async ({
  page,
  context,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const suffix = randomUUID().slice(0, 12).replaceAll('-', '');
  const password = randomUUID();
  const [viewer, agent] = await Promise.all([
    registerDisposableUser(`dest_viewer_${suffix}`, password),
    registerDisposableUser(`mindroom_dest_agent_${suffix}`, password),
  ]);
  const roomId = await createRoom(HOMESERVER, viewer.accessToken, {
    name: 'Destination link test',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  const links = [
    ['Open Message spacing', settingsHref],
    ['Open unavailable inspector', missingHref],
    [usageHref, 'https://untrusted.invalid/ui/page/usage'],
  ];
  const eventId = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
    msgtype: 'm.text',
    body: links.map(([label, href]) => `[${label}](${href})`).join('\n'),
    format: 'org.matrix.custom.html',
    formatted_body: links.map(([label, href]) => `<p><a href="${href}">${label}</a></p>`).join(''),
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username: viewer.username, password });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  const roomPath = page.url();
  await leaveCompactView(page);
  const composer = page.locator('[data-editable-name="RoomInput"]');
  const message = page.locator(`[data-message-id="${eventId}"]`);
  const settings = page.getByRole('dialog', { name: 'Settings' });
  const settingsLink = message.getByRole('link', { name: 'Open Message spacing' });
  await expect(settingsLink).toBeVisible();
  await expect(settings).toHaveCount(0);
  await composer.fill(`[Read Usage](${usageHref})`);
  await page.keyboard.press('Enter');
  const humanLink = page.getByRole('link', { name: 'Read Usage', exact: true });
  await expect(humanLink).toHaveAttribute('href', usageHref);
  await page.reload();
  await expect(humanLink).toBeVisible();
  await composer.fill('Keep my unsent draft');

  await settingsLink.click({ button: 'right' });
  await page.getByRole('button', { name: 'Copy Link', exact: false }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(settingsHref);
  await settingsLink.click();
  const setting = settings.locator('[data-setting-id="messageSpacing"][data-settings-highlight]');
  await expect(setting).toBeVisible();
  await expect(setting.getByRole('button')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(composer).toContainText('Keep my unsent draft');
  await expect(page).toHaveURL(roomPath);

  await message.getByRole('link', { name: 'Open unavailable inspector' }).click();
  await expect(
    page.getByText('This destination is not offered by an enabled plugin.')
  ).toBeVisible();
  await expect(page).toHaveURL(roomPath);
  await message.getByRole('link', { name: usageHref, exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: 'Open this link?' });
  await expect(confirmation).toContainText('untrusted.invalid');
  await expect(confirmation).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirmation).toHaveCount(0);
  await expect(page).toHaveURL(roomPath);

  await page.setViewportSize({ width: 390, height: 844 });
  await humanLink.click();
  await expect(page).toHaveURL(/\/usage\/$/);
  await page
    .locator('[data-phone-top-bar]')
    .getByRole('button', { name: 'Back', exact: true })
    .click();
  await expect(page).toHaveURL(roomPath);
  await expect(composer).toContainText('Keep my unsent draft');
  expect(context.pages()).toHaveLength(1);
});

const swipeBack = async (page: Page) => {
  await page.locator('[data-phone-page]').evaluate((target) => {
    const dispatch = (type: string, x: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const point = [{ identifier: 1, clientX: x, clientY: 420 }];
      Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : point });
      Object.defineProperty(event, 'changedTouches', { value: point });
      target.dispatchEvent(event);
    };
    dispatch('touchstart', 6);
    dispatch('touchmove', 280);
    dispatch('touchend', 280);
  });
};

test('iOS WebKit returns from a destination to the exact thread and keeps the drawer closed', async ({
  baseURL,
}) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const password = randomUUID();
  const viewer = await registerDisposableUser(`dest_ios_${randomUUID().slice(0, 8)}`, password);
  const thread = await createThreadFixture(HOMESERVER, viewer.accessToken, {
    name: 'Destination return on iOS',
    rootBody: 'Read at another page',
    replyBody: 'Keep a draft in this thread',
  });
  const links = [
    ['Read Activity', 'mindroom://ui/page/activity'],
    ['Open Create room', 'mindroom://ui/page/create-room'],
  ];
  const eventId = await sendRoomMessage(HOMESERVER, viewer.accessToken, thread.roomId, {
    msgtype: 'm.text',
    body: links.map(([label, href]) => `[${label}](${href})`).join('\n'),
    format: 'org.matrix.custom.html',
    formatted_body: links.map(([label, href]) => `<p><a href="${href}">${label}</a></p>`).join(''),
    ...threadRelation(thread.rootId),
  });
  await onWebKitPage(
    { ...devices['iPhone 13'], baseURL, permissions: [], reducedMotion: 'reduce' },
    async (page) => {
      await loginWithPassword(page, { homeserver: HOMESERVER, username: viewer.username, password });
      // Exercise Capacitor's iOS navigation path inside WebKit, not just a narrow web viewport.
      await page.addInitScript(() => {
        const win = window as unknown as Record<string, unknown>;
        win.CapacitorCustomPlatform = { name: 'ios', plugins: {} };
        win.Capacitor = {
          PluginHeaders: [],
          nativeCallback: () => '1',
          nativePromise: () => Promise.resolve({}),
        };
      });
      await page.goto(
        `/home/${encodeURIComponent(thread.roomId)}?threadId=${encodeURIComponent(thread.rootId)}`
      );
      expect(
        await page.evaluate(
          () => (window as { Capacitor?: { getPlatform?: () => string } }).Capacitor?.getPlatform?.()
        )
      ).toBe('ios');
      const message = page.locator(`[data-message-id="${eventId}"]`);
      await expect(message).toBeVisible();
      const threadUrl = page.url();
      const draft = 'Unsent in the original thread';
      const composer = page.getByTestId('thread-column').locator('[data-editable-name="RoomInput"]');
      await composer.fill(draft);
      const back = page.getByRole('button', { name: 'Back', exact: true });
      const drawer = page.locator('#phone-nav-drawer');
      const expectSource = async () => {
        await expect(page).toHaveURL(threadUrl);
        await expect(drawer).not.toHaveAttribute('data-open');
        await expect(composer).toContainText(draft);
      };

      await message.getByRole('link', { name: 'Open Create room' }).tap();
      await expect(page).toHaveURL(/\/home\/create\/$/);
      await expect(back).toHaveCount(1);
      await back.tap();
      await expectSource();

      await message.getByRole('link', { name: 'Read Activity' }).tap();
      await expect(page).toHaveURL(/\/activity\/$/);
      await expect(drawer).not.toHaveAttribute('data-open');
      const saved = page.getByRole('tab', { name: 'Saved', exact: true });
      await expect(saved).toBeVisible();
      await saved.tap();
      await expect(page).toHaveURL(/\/activity\/\?tab=saved$/);
      await expect(saved).toHaveAttribute('aria-selected', 'true');
      await expect(drawer).not.toHaveAttribute('data-open');
      await swipeBack(page);
      await expectSource();

      await page.goForward();
      await expect(page).toHaveURL(/\/activity\/\?tab=saved$/);
      await expect(saved).toHaveAttribute('aria-selected', 'true');
      await expect(drawer).not.toHaveAttribute('data-open');
      await expect(back).toHaveCount(1);
      await back.tap();
      await expectSource();
    }
  );
});
