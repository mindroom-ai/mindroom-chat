import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createDefaultThreadFilterState,
  createPrivateRoom,
  joinRoom,
  registerAgentAccount,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';
import { selectThreadLayout, threadOverview } from '../helpers/threadOverview';

test('a bare hook alert shows one row without obscuring its time or losing its button', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto('/e2e/fixtures/compact-thread-cards.html?alerts=1');
  const alert = page.getByRole('button', { name: /Open thread: Check finished/ });
  const linked = page.getByRole('button', { name: /Open thread: Check with a link/ });
  const title = alert.getByTitle('Check finished');
  const avatar = alert.getByTitle('Mara');
  const time = alert.getByText(/^\d+\s?m(in)?$/);
  const menu = alert.locator('..').getByRole('button', { name: 'More options' });

  await expect(alert).toHaveAccessibleName(/Check finished.*Last activity/);
  await expect(alert.getByText(/No replies yet/)).toBeHidden();
  await expect(linked.getByText(/No replies yet/)).toBeVisible();
  await expect(linked.getByText(/#42/)).toBeVisible();
  await expect(avatar).toHaveCount(1);
  expect((await alert.boundingBox())!.height).toBeLessThan((await linked.boundingBox())!.height);

  for (const dir of ['ltr', 'rtl']) {
    await page.evaluate((direction) => {
      document.documentElement.dir = direction;
    }, dir);
    const [titleBox, avatarBox, timeBox, menuBox] = await Promise.all(
      [title, avatar, time, menu].map((item) => item.boundingBox())
    );
    expect(Math.abs(avatarBox!.y - titleBox!.y)).toBeLessThan(5);
    if (dir === 'ltr') {
      expect(avatarBox!.x + avatarBox!.width).toBeLessThan(titleBox!.x);
      expect(timeBox!.x + timeBox!.width).toBeLessThan(menuBox!.x);
    } else {
      expect(avatarBox!.x).toBeGreaterThan(titleBox!.x + titleBox!.width);
      expect(timeBox!.x).toBeGreaterThan(menuBox!.x + menuBox!.width);
    }
  }
  await alert.focus();
  await alert.press('Enter');
  await expect(page.locator('body')).toHaveAttribute('data-opened-thread', '$thread-0');
});

test('desktop actions stay clear of an alert title and time on hover and focus', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  await page.setViewportSize({ width: 1280, height: 800 });
  const reader = await registerDisposableUser(
    `alert_reader_${Date.now().toString(36)}`,
    'disposable-alert-layout-password'
  );
  const agent = await registerAgentAccount(HOMESERVER, 'monitor');
  const roomId = await createPrivateRoom(HOMESERVER, reader.accessToken, {
    name: 'Service checks',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  const alertTitle = 'Nightly service check completed';
  const alertId = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
    msgtype: 'm.text',
    body: alertTitle,
    'com.mindroom.source_kind': 'hook',
    'com.mindroom.hook_source': 'monitor',
  });
  const ordinaryId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Please review the maintenance notes',
  });
  await page.clock.setFixedTime(Date.now() + 5 * 60_000);
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await seedRoomOverviewState({
    page,
    roomId,
    userId: reader.userId,
    viewMode: 'compact',
    filterState: createDefaultThreadFilterState(),
  });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  const alert = page.locator(`[data-compact-room-view] [data-thread-root-id="${alertId}"]`);
  const ordinary = page.locator(`[data-compact-room-view] [data-thread-root-id="${ordinaryId}"]`);
  await expect(ordinary.getByText('No replies yet', { exact: true })).toBeVisible();
  await expect(alert.getByText('No replies yet', { exact: true })).toBeHidden();
  const title = alert.getByTitle(alertTitle);
  const time = alert.getByText(/^\d+\s?m(in)?$/);
  const resolve = alert.locator('..').locator('[data-compact-thread-resolve]');
  const strip = resolve.locator('..');
  await expect(strip.getByRole('button')).toHaveCount(4);
  await expect(strip).toHaveCSS('opacity', '0');
  const resting = await Promise.all([title.boundingBox(), time.boundingBox()]);
  await alert.hover();
  await expect(strip).toHaveCSS('opacity', '1');
  const actions = (await strip.boundingBox())!;
  expect(resting[0]!.x + resting[0]!.width).toBeLessThan(actions.x);
  expect(resting[1]!.x).toBeGreaterThan(actions.x + actions.width);
  expect(await Promise.all([title.boundingBox(), time.boundingBox()])).toEqual(resting);

  await page.mouse.move(0, 0);
  await alert.focus();
  await page.keyboard.press('Tab');
  await expect(resolve).toBeFocused();
  await expect(strip).toHaveCSS('opacity', '1');
  expect(await Promise.all([title.boundingBox(), time.boundingBox()])).toEqual(resting);

  const toolbar = threadOverview(page);
  await selectThreadLayout(toolbar, 'columns');
  // An expanded workflow column can shrink to 280px. Exercise that width in the real board.
  await alert.locator('xpath=ancestor::*[@data-compact-column]').evaluate((column: HTMLElement) => {
    column.style.flex = '0 0 280px';
  });
  await alert.hover();
  await expect(resolve).toBeHidden();
  await expect(strip.locator('[data-compact-thread-more]')).toBeVisible();
  expect(await title.evaluate((node) => node.scrollHeight)).toBeLessThanOrEqual(
    await title.evaluate((node) => node.clientHeight)
  );

  await selectThreadLayout(toolbar, 'group');
  await alert.hover();
  await strip.locator('[data-compact-thread-pin]').click();
  await expect(alert.getByText('No replies yet', { exact: true })).toBeVisible();
});
