import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { openFilterFacet, toolbarPopovers } from '../helpers/threadOverview';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { joinRoom, registerAgentAccount, sendRoomMessage } from '../helpers/matrix';
import { launchWebKit, WEBKIT_EXECUTABLE } from '../helpers/webkit';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  CHROMIUM_WITH_SCROLLBARS,
} from '../helpers/disposableAccounts';

// The thread toolbar's popovers stay within the bar on phones and desktops, in English and
// Arabic, in Chromium and, when
// PLAYWRIGHT_WEBKIT_EXECUTABLE names Playwright's WebKit, in WebKit.
const PASSWORD = 'thread-filter-popovers-spec-password';
const RUN = Date.now().toString(36);

test.use({
  launchOptions: CHROMIUM_WITH_SCROLLBARS,
});
test.describe.configure({ timeout: 180_000 });

const seed = async (engine: string) => {
  const reader = await registerDisposableUser(`tfp_reader_${engine}_${RUN}`, PASSWORD);
  const agent = await registerAgentAccount(HOMESERVER, `triage_${engine}`);
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Support triage',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  for (const body of ['Refund request from the Berlin office', 'Login loop on the iPad app']) {
    // eslint-disable-next-line no-await-in-loop
    const rootId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
      msgtype: 'm.text',
      body,
    });
    // eslint-disable-next-line no-await-in-loop
    await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: 'Looking into it now.',
      'io.mindroom.stream_status': 'completed',
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: rootId },
      },
    });
  }
  return { reader, roomId };
};

/** How far a panel reaches past the filter bar's sides, in pixels; 0 when it fits. */
const overhang = async (bar: Locator, panel: Locator) => {
  await expect(panel).toBeVisible();
  const outer = (await bar.boundingBox())!;
  const inner = (await panel.boundingBox())!;
  return {
    start: Math.max(0, Math.round(outer.x - inner.x)),
    end: Math.max(0, Math.round(inner.x + inner.width - (outer.x + outer.width))),
  };
};

const pressFieldEdge = async (
  page: Page,
  field: Locator,
  phone: boolean,
  leading: boolean,
  nativeInput: boolean
) => {
  const point = await field.evaluate((input, leading) => {
    const { left, right, top, height } = input.parentElement!.getBoundingClientRect();
    const x = leading ? left + 4 : right - 4;
    const y = top + height / 2;
    return { x, y, hitsInput: document.elementFromPoint(x, y) === input };
  }, leading);
  expect(point.hitsInput).toBe(nativeInput);
  if (phone) await page.touchscreen.tap(point.x, point.y);
  else await page.mouse.click(point.x, point.y);
};

const checkFieldInsets = async (page: Page, bar: Locator, phone: boolean) => {
  const filters = await openFilterFacet(bar, 'Tags');
  const search = filters.getByRole('searchbox');
  await search.fill('draft');
  await pressFieldEdge(page, search, phone, true, true);
  await expect(filters).toBeVisible();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('draft');
  // On desktop this point is outside Clear. On phone its enlarged touch target covers it.
  if (!phone) {
    await pressFieldEdge(page, search, phone, false, false);
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('draft');
  }
  const clear = filters.getByRole('button', { name: 'Clear search' });
  if (phone) await clear.tap();
  else await clear.click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue('');
  await pressFieldEdge(page, search, phone, false, true);
  await expect(search).toBeFocused();
  await search.press('Escape');

  await bar.locator('[data-time-filter-button]').click();
  const time = page.locator('[data-time-filter-popover]');
  const days = time.getByRole('spinbutton', { name: 'Custom days' });
  await days.fill('48');
  await pressFieldEdge(page, days, phone, true, true);
  await expect(time).toBeVisible();
  await expect(days).toBeFocused();
  await expect(days).toHaveValue('48');
  await days.press('Escape');
};

const check = async (browser: Browser, engine: string, phone: boolean, baseURL?: string) => {
  const world = await seed(`${engine}_${phone ? 'p' : 'd'}`);
  const context = await browser.newContext({
    ...(phone
      ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
      : { viewport: { width: 1280, height: 800 } }),
    baseURL,
  });
  await context.route('**/v1/local-mindroom/connections', (route) =>
    route.fulfill({ json: { connections: [] } })
  );
  const page: Page = await context.newPage();
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: world.reader.username,
    password: PASSWORD,
  });
  const bar = page.getByRole('toolbar').filter({ has: page.locator('[data-thread-count]') });
  for (const language of ['en', 'ar']) {
    // eslint-disable-next-line no-await-in-loop
    await page.evaluate((code) => localStorage.setItem('i18nextLng', code), language);
    // eslint-disable-next-line no-await-in-loop
    await page.goto(`/home/${encodeURIComponent(world.roomId)}`);
    // eslint-disable-next-line no-await-in-loop
    await expect(bar).toBeVisible({ timeout: 30_000 });
    for (const [trigger, panel] of toolbarPopovers) {
      // eslint-disable-next-line no-await-in-loop
      await bar.locator(trigger).click();
      // eslint-disable-next-line no-await-in-loop
      expect(await overhang(bar, page.locator(panel)), `${panel} in ${language}`).toEqual({
        start: 0,
        end: 0,
      });
      // eslint-disable-next-line no-await-in-loop
      await bar.locator(trigger).click();
      // eslint-disable-next-line no-await-in-loop
      await expect(page.locator(panel)).toHaveCount(0);
    }
    // eslint-disable-next-line no-await-in-loop
    if (language === 'en') await checkFieldInsets(page, bar, phone);
  }

  // Do the search last; it changes room filter state used by the layout checks above.
  await bar.locator('[data-search-toggle]').click();
  const threadSearch = bar.locator('[data-search-input]');
  await threadSearch.fill('Login');
  await pressFieldEdge(page, threadSearch, phone, true, true);
  await expect(threadSearch).toBeFocused();
  await pressFieldEdge(page, threadSearch, phone, false, true);
  await expect(threadSearch).toBeFocused();
  await expect(threadSearch).toHaveValue('Login');
  await page.keyboard.insertText('!');
  await expect(threadSearch).toHaveValue(/!/);
  await context.close();
};

for (const phone of [true, false]) {
  const device = phone ? 'phone' : 'desktop';
  test(`filter bar panels stay inside the bar, Chromium ${device}`, async ({
    browser,
    baseURL,
  }) => {
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
    await check(browser, 'chromium', phone, baseURL);
  });

  test(`filter bar panels stay inside the bar, WebKit ${device}`, async ({ baseURL }) => {
    test.skip(!WEBKIT_EXECUTABLE, 'PLAYWRIGHT_WEBKIT_EXECUTABLE not set');
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
    const browser = await launchWebKit();
    try {
      await check(browser, 'webkit', phone, baseURL);
    } finally {
      await browser.close();
    }
  });
}
