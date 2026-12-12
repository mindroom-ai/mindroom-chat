import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { setAccountData } from '../helpers/matrix';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';

// Spaces joined on another device appear after the existing spaces in Home without inserting
// a rail shortcut. An explicit pin appends to the saved shortcuts, including on a fresh login.
// Set RAIL_ORDER_SHOTS=<directory> for screenshots.
const PASSWORD = 'rail-new-space-order-spec-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.RAIL_ORDER_SHOTS;
const SPACES = ['Sales', 'Finance', 'Platform', 'Research', 'Partners', 'Support'];

test.use({ viewport: { width: 1280, height: 800 }, launchOptions: CHROMIUM_WITH_SCROLLBARS });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

const homeNav = (page: Page) => page.getByRole('navigation', { name: 'Home', exact: true });

const homeSpaces = (page: Page) =>
  homeNav(page)
    .locator('button[data-category-id^="home|space|"]')
    .evaluateAll((items) =>
      items.map((item) => item.getAttribute('data-category-id')?.slice('home|space|'.length))
    );

/** The spaces in the rail, top to bottom. */
const railSpaces = (page: Page) =>
  page
    .getByRole('navigation', { name: 'Main', exact: true })
    .locator('button[data-id]')
    .evaluateAll((items) => items.map((item) => item.getAttribute('data-id') ?? ''));

const newSpaceStaysLast = async (page: Page, label: string, newPage: () => Promise<Page>) => {
  const person = await registerDisposableUser(`rnso_${label}_${RUN}`, PASSWORD);
  const spaceIds: string[] = [];
  for (const name of SPACES) {
    // eslint-disable-next-line no-await-in-loop
    spaceIds.push(await createRoom(HOMESERVER, person.accessToken, { name, space: true }));
  }
  await setAccountData(HOMESERVER, person.accessToken, person.userId, 'io.mindroom.spaces', {
    sidebar: spaceIds,
  });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...person });
  await expect.poll(() => homeSpaces(page), { timeout: 30_000 }).toEqual(spaceIds);
  await expect.poll(() => railSpaces(page)).toEqual(spaceIds);

  // The person creates a space on another device.
  const newSpaceId = await createRoom(HOMESERVER, person.accessToken, {
    name: 'Launch planning',
    space: true,
  });
  const joined = [...spaceIds, newSpaceId];
  await expect.poll(() => homeSpaces(page), { timeout: 30_000 }).toEqual(joined);
  expect(await railSpaces(page)).toEqual(spaceIds);
  const section = homeNav(page).getByRole('heading').filter({ hasText: 'Launch planning' });
  await section.hover();
  await section.getByRole('button', { name: 'Launch planning options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Pin to Sidebar', exact: true }).click();
  await expect.poll(() => railSpaces(page), { timeout: 30_000 }).toEqual(joined);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/rail-order-${label}-live.png` });

  await page.reload();
  await expect.poll(() => railSpaces(page), { timeout: 30_000 }).toHaveLength(joined.length);
  expect(await railSpaces(page), 'the rail after a reload').toEqual(joined);
  expect(await homeSpaces(page), 'Home after a reload').toEqual(joined);

  // A device that signs in now gets the rooms in the server's order, which is not the joins'.
  const fresh = await newPage();
  await loginWithPassword(fresh, { homeserver: HOMESERVER, ...person });
  await expect.poll(() => railSpaces(fresh), { timeout: 30_000 }).toHaveLength(joined.length);
  if (SHOTS) await fresh.screenshot({ path: `${SHOTS}/rail-order-${label}-new-device.png` });
  expect(await railSpaces(fresh), 'the rail on a new device').toEqual(joined);
  expect(await homeSpaces(fresh), 'Home on a new device').toEqual(joined);
};

test('a newly joined space stays last in Home and can be pinned at the end of the rail (Chromium)', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  await newSpaceStaysLast(page, 'chromium', async () =>
    (await browser.newContext({ viewport: { width: 1280, height: 800 }, baseURL })).newPage()
  );
});

test('a newly joined space stays last in Home and can be pinned at the end of the rail (WebKit)', async ({
  baseURL,
}) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  test.setTimeout(180_000);
  await onWebKitPage({ viewport: { width: 1280, height: 800 }, baseURL }, (page) =>
    newSpaceStaysLast(page, 'webkit', async () =>
      (
        await page
          .context()
          .browser()!
          .newContext({ viewport: { width: 1280, height: 800 }, baseURL })
      ).newPage()
    )
  );
});
