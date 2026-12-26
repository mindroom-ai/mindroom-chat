import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, sendRoomMessage } from '../helpers/matrix';
import { leaveCompactView } from '../helpers/roomViewSwitch';

const settingsHref = 'mindroom://ui/settings/appearance?setting=messageSpacing';
const usageHref = 'mindroom://ui/page/usage';
const missingHref = 'mindroom://ui/room/panel/plugin/missing-example/inspector';

test.use({ video: 'off', permissions: ['clipboard-read', 'clipboard-write'] });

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
  await expect(page.getByRole('dialog')).toContainText('untrusted.invalid');
  await page.keyboard.press('Escape');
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
