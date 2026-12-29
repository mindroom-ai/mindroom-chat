import { expect, test, type Page, type Route } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import { localDateTimeOnPage } from '../helpers/localDateTime';
import { openThreadsCategory } from '../helpers/threadsCategory';
import {
  createPrivateRoom,
  getStateEvent,
  joinRoom,
  loginToMatrix,
  matrixFetch,
  registerAgentAccount,
  sendRoomMessage,
  sendStateEvent,
  type MatrixSession,
} from '../helpers/matrix';

// Snoozing a thread: a snoozed thread leaves Compact and comes back when its time passes, by the
// page's clock and without a reload; the thread menu snoozes until tomorrow 09:00, which writes the
// `snoozed` tag with that `until`; the banner's Unsnooze clears the tag; and on a phone the picker
// is a bottom sheet that accepts a typed custom time.
const DESKTOP = { width: 1280, height: 800 };
const PHONE = { viewport: { width: 360, height: 600 }, hasTouch: true, isMobile: true };
const TAGS_EVENT = 'com.mindroom.thread.tags';

test.use({ viewport: DESKTOP, serviceWorkers: 'block' });

const threadRelation = (rootId: string) => ({
  rel_type: 'm.thread',
  event_id: rootId,
  is_falling_back: true,
  'm.in_reply_to': { event_id: rootId },
});

const snoozeKey = (rootId: string) => JSON.stringify([rootId, 'snoozed']);

/** A room with an agent (snoozing is for agent rooms) and one thread per topic, roots in order. */
const seedRoom = async (
  homeserver: string,
  me: MatrixSession,
  name: string,
  topics: string[]
): Promise<{ roomId: string; roots: string[] }> => {
  const roomId = await createPrivateRoom(homeserver, me.accessToken, {
    name,
    topic: 'Threads to snooze',
  });
  const agent = await registerAgentAccount(homeserver, 'helper');
  await matrixFetch(homeserver, `/rooms/${encodeURIComponent(roomId)}/invite`, {
    method: 'POST',
    accessToken: me.accessToken,
    body: JSON.stringify({ user_id: agent.userId }),
  });
  await joinRoom(homeserver, agent.accessToken, roomId);
  const roots: string[] = [];
  for (const topic of topics) {
    // eslint-disable-next-line no-await-in-loop
    const rootId = await sendRoomMessage(homeserver, me.accessToken, roomId, {
      msgtype: 'm.text',
      body: topic,
    });
    // eslint-disable-next-line no-await-in-loop
    await sendRoomMessage(homeserver, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: `Looking into it: ${topic.toLowerCase()}.`,
      'm.relates_to': threadRelation(rootId),
    });
    roots.push(rootId);
  }
  return { roomId, roots };
};

const cardOf = (page: Page, rootId: string) =>
  page.locator(`[data-compact-room-view] [data-thread-root-id="${rootId}"]`);

/** The `until` of the thread's snooze as the homeserver has it, or undefined without one. */
const snoozedUntil = async (
  homeserver: string,
  me: MatrixSession,
  roomId: string,
  rootId: string
): Promise<string | undefined> => {
  const content = await getStateEvent(
    homeserver,
    me.accessToken,
    roomId,
    TAGS_EVENT,
    snoozeKey(rootId)
  );
  const until = (content?.data as { until?: unknown } | undefined)?.until;
  return typeof until === 'string' ? until : undefined;
};

test.describe('thread snooze', () => {
  test.skip(!hasPrimaryCredentials(), 'Requires a Matrix test account');

  test('a snoozed thread leaves Compact and returns when its time passes, without a reload', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const homeserver = getHomeserver();
    const credentials = getPrimaryCredentials();
    const me = await loginToMatrix(homeserver, credentials.username, credentials.password);
    const { roomId, roots } = await seedRoom(homeserver, me, 'Snooze by the clock', [
      'Check the backups after the migration',
      'Draft the quarterly report',
    ]);
    const [snoozedRoot = '', listedRoot = ''] = roots;
    await page.clock.install();
    await loginWithPassword(page, { homeserver, ...credentials });
    // A minute ahead of now, set just before the room opens, so a slow sign-in cannot use it up.
    await sendStateEvent(homeserver, me.accessToken, roomId, TAGS_EVENT, snoozeKey(snoozedRoot), {
      set_by: me.userId,
      set_at: new Date().toISOString(),
      data: { until: new Date(Date.now() + 60_000).toISOString() },
    });
    await page.goto(`/home/${encodeURIComponent(roomId)}`);
    await expect(cardOf(page, listedRoot)).toBeVisible({ timeout: 120_000 });
    await expect(cardOf(page, snoozedRoot)).toHaveCount(0);

    await page.clock.fastForward('02:00');
    await expect(cardOf(page, snoozedRoot)).toBeVisible();
    await expect(cardOf(page, listedRoot)).toBeVisible();
  });

  test('the thread menu snoozes until tomorrow 09:00 and the banner unsnoozes', async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const homeserver = getHomeserver();
    const credentials = getPrimaryCredentials();
    const me = await loginToMatrix(homeserver, credentials.username, credentials.password);
    const { roomId, roots } = await seedRoom(homeserver, me, 'Snooze from the menu', [
      'Renew the TLS certificates',
      'Plan the offsite agenda',
    ]);
    const [snoozedRoot = '', listedRoot = ''] = roots;
    await loginWithPassword(page, { homeserver, ...credentials });
    await page.goto(`/home/${encodeURIComponent(roomId)}`);
    const card = cardOf(page, snoozedRoot);
    await expect(card).toBeVisible({ timeout: 120_000 });

    await card.click({ button: 'right' });
    await expect(page.getByRole('menu', { name: 'Thread options' })).toBeVisible();
    await page.getByRole('menuitem', { name: 'Snooze', exact: true }).click();
    const picker = page.getByRole('menu', { name: 'Snooze until' });
    await picker.getByRole('menuitemradio', { name: 'Pick date and time' }).click();
    const custom = page.getByRole('dialog', { name: 'Snooze until' });
    const trigger = custom.getByRole('button', { name: 'Pick date and time' });
    await trigger.click();
    const dateTime = custom.getByRole('dialog', { name: 'Pick date and time' });
    await dateTime.getByRole('textbox', { name: 'Time' }).press('Escape');
    await expect(dateTime).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(custom).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(custom).toBeHidden();
    await card.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Snooze', exact: true }).click();
    const tomorrow = await localDateTimeOnPage(page, 1, 9, 0);
    await picker.getByRole('menuitemradio', { name: /^Tomorrow 09:00/ }).click();
    await expect(picker).toHaveCount(0);

    await expect
      .poll(() => snoozedUntil(homeserver, me, roomId, snoozedRoot), { timeout: 30_000 })
      .toBe(tomorrow.iso);
    await expect(card).toHaveCount(0);
    await expect(cardOf(page, listedRoot)).toBeVisible();

    // The thread's banner says until when, and its Unsnooze clears the tag.
    await page.goto(
      `/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(snoozedRoot)}`
    );
    const banner = page.locator('[data-thread-context-banner]');
    await expect(banner.locator('[data-thread-snoozed]')).toContainText('Snoozed until', {
      timeout: 90_000,
    });
    await banner.getByRole('button', { name: 'Unsnooze', exact: true }).click();
    await expect
      .poll(
        () => getStateEvent(homeserver, me.accessToken, roomId, TAGS_EVENT, snoozeKey(snoozedRoot)),
        { timeout: 30_000 }
      )
      .toEqual({});
    await expect(banner.locator('[data-thread-snoozed]')).toHaveCount(0);
    await banner.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(card).toBeVisible({ timeout: 30_000 });
  });

  test('a failed snooze from Live keeps the picker open for retry after the row is removed', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const homeserver = getHomeserver();
    const credentials = getPrimaryCredentials();
    const me = await loginToMatrix(homeserver, credentials.username, credentials.password);
    const title = 'Check the greenhouse thermostat';
    const {
      roomId,
      roots: [rootId = ''],
    } = await seedRoom(homeserver, me, 'Snooze from Live', [title]);
    await loginWithPassword(page, { homeserver, ...credentials });
    await page.goto(`/home/${encodeURIComponent(roomId)}`);
    await openThreadsCategory(page);
    const dock = page.getByTestId('live-threads-dock');
    const row = dock.getByRole('button', { name: `Open thread: ${title}` });
    await expect(row).toBeVisible({ timeout: 60_000 });
    await row.press('Shift+F10');
    const menu = page.getByRole('menu', { name: 'Thread options' });
    await menu.getByRole('menuitem', { name: 'Snooze', exact: true }).click();
    const picker = page.getByRole('menu', { name: 'Snooze until' });
    const preset = picker.getByRole('menuitemradio', { name: /^In 1 hour/ });
    let pending: Route | undefined;
    await page.route(`**/state/${TAGS_EVENT}/*`, async (route) => {
      const stateKey = decodeURIComponent(
        new URL(route.request().url()).pathname.split('/').at(-1) ?? ''
      );
      if (route.request().method() === 'PUT' && stateKey === snoozeKey(rootId) && !pending) {
        pending = route;
      } else {
        await route.continue();
      }
    });
    await preset.click();
    await expect.poll(() => pending !== undefined).toBe(true);
    try {
      await expect(row).toHaveCount(0);
      await expect(picker).toBeVisible();
    } finally {
      await pending?.fulfill({
        status: 403,
        json: { errcode: 'M_FORBIDDEN', error: 'Test write refused' },
      });
    }
    await expect(picker.getByRole('alert')).toContainText('Could not complete this action');
    await expect(row).toBeVisible();
    await preset.click();
    await expect(picker).toHaveCount(0);
    await expect(row).toHaveCount(0);
    await expect(dock.getByRole('button', { name: 'Live threads', exact: true })).toBeFocused();
    await expect.poll(() => snoozedUntil(homeserver, me, roomId, rootId)).toBeTruthy();
  });

  test('on a phone the picker is a bottom sheet and a custom time snoozes', async ({
    browser,
    baseURL,
  }) => {
    test.setTimeout(240_000);
    const homeserver = getHomeserver();
    const credentials = getPrimaryCredentials();
    const me = await loginToMatrix(homeserver, credentials.username, credentials.password);
    const { roomId, roots } = await seedRoom(homeserver, me, 'Snooze on a phone', [
      'Order the new laptops',
      'Book the venue',
    ]);
    const [snoozedRoot = '', listedRoot = ''] = roots;
    const context = await browser.newContext({ ...PHONE, baseURL });
    try {
      const page = await context.newPage();
      await loginWithPassword(page, { homeserver, ...credentials });
      await page.goto(`/home/${encodeURIComponent(roomId)}`);
      const card = cardOf(page, snoozedRoot);
      await expect(card).toBeVisible({ timeout: 120_000 });
      await card.locator('..').getByRole('button', { name: 'Thread options', exact: true }).tap();
      const options = page.getByRole('menu', { name: 'Thread options' });
      const tools = options.getByRole('menuitemcheckbox', { name: 'Show Tool Calls' });
      await tools.scrollIntoViewIfNeeded();
      await expect(tools).toBeInViewport({ ratio: 1 });
      expect((await tools.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await options.getByRole('menuitem', { name: 'Snooze', exact: true }).tap();

      // A floating sheet with room for the backdrop on three sides, not the desktop menu.
      const sheet = page.getByRole('dialog', { name: 'Snooze until' });
      await expect(sheet).toBeVisible();
      await expect(page.getByRole('menu', { name: 'Snooze until' })).toHaveCount(0);
      const box = (await sheet.boundingBox())!;
      const inset = 10;
      expect(box.x).toBeGreaterThanOrEqual(inset);
      expect(box.x + box.width).toBeLessThanOrEqual(PHONE.viewport.width - inset);
      expect(box.y + box.height).toBeLessThanOrEqual(PHONE.viewport.height - inset);

      const trigger = sheet.getByRole('button', { name: 'Pick date and time' });
      const dateTime = sheet.getByRole('dialog', { name: 'Pick date and time' });
      await trigger.tap();
      await expect(dateTime).toBeVisible();
      await page.touchscreen.tap(4, 4);
      await expect(dateTime).toBeHidden();
      await expect(sheet).toBeVisible();

      const tomorrow = await localDateTimeOnPage(page, 1, 9, 15);
      await trigger.tap();
      await dateTime.getByRole('button', { name: tomorrow.label }).tap();
      await dateTime.getByRole('textbox', { name: 'Time' }).fill('0915');
      await dateTime.getByRole('button', { name: 'Apply' }).tap();
      await expect(sheet).toBeVisible();
      expect(await snoozedUntil(homeserver, me, roomId, snoozedRoot)).toBeUndefined();
      await sheet.getByRole('button', { name: 'Snooze', exact: true }).tap();
      await expect(sheet).toHaveCount(0);
      await expect
        .poll(() => snoozedUntil(homeserver, me, roomId, snoozedRoot), { timeout: 30_000 })
        .toBe(tomorrow.iso);
      await expect(card).toHaveCount(0);
      await expect(cardOf(page, listedRoot)).toBeVisible();
    } finally {
      await context.close();
    }
  });
});
