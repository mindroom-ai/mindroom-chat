import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

const SHOTS = process.env.WELCOME_LOCAL_MINDROOM_SHOTS;
const CONNECTIONS = '**/v1/local-mindroom/connections';
const DISMISS = 'Dismiss Local MindRoom setup';
const setup = (page: Page) => page.getByRole('region', { name: 'Connect a local MindRoom' });
const welcome = (page: Page) => page.getByRole('heading', { name: 'Welcome to MindRoom' });

const routeDeployment = async (page: Page, status = 200) => {
  await page.route('**/config.json', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as { sidebar?: Record<string, unknown> };
    await route.fulfill({
      response,
      json: {
        ...config,
        sidebar: { ...config.sidebar, showMindRoom: true, mindRoomProvisioningUrl: HOMESERVER },
      },
    });
  });
  await page.route(CONNECTIONS, (route) =>
    route.fulfill({ status, json: status === 200 ? { connections: [] } : { error: 'Not found' } })
  );
};

const signInEmpty = async (page: Page) => {
  const user = await registerDisposableUser(`welcome_${randomUUID().slice(0, 8)}`, randomUUID());
  await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
  await expect(page).toHaveURL(/\/home\/$/);
  // On a phone the navigation drawer initially covers the welcome page.
  const drawer = page.getByRole('button', { name: 'Navigation', exact: true, expanded: true });
  if (await drawer.isVisible()) await drawer.click();
  await expect(welcome(page)).toBeVisible();
  return user.userId;
};

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

test('a fresh account can enter a pairing code or dismiss setup for future visits', async ({
  page,
}) => {
  await routeDeployment(page);
  await page.route('**/v1/local-mindroom/pair/device/inspect', (route) =>
    route.fulfill({
      json: {
        client_name: 'Studio laptop',
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
        status: 'pending',
      },
    })
  );
  const userId = await signInEmpty(page);
  const card = setup(page);
  await expect(card.getByText('uvx mindroom run')).toBeVisible();
  await card.getByRole('textbox', { name: '2. Enter pairing code' }).fill('ABCD-EFGH');
  await card.getByRole('button', { name: 'Continue' }).click();
  await expect(page).toHaveURL(/\/connect\?code=ABCD-EFGH$/);

  await page.goBack();
  await expect(page).toHaveURL(/\/home\/$/);
  await card.getByRole('button', { name: DISMISS }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Create a room' })).toHaveCount(0);
  expect(
    await page.evaluate(
      (id) => localStorage.getItem(`mindroom.welcome.localMindroomDismissed:${id}`),
      userId
    )
  ).toBe('1');

  await page.reload();
  await expect(welcome(page)).toBeVisible();
  await expect(card).toHaveCount(0);
});

test('a plain Matrix deployment does not show the setup card', async ({ page }) => {
  await routeDeployment(page, 404);
  const [response] = await Promise.all([
    page.waitForResponse(
      (res) =>
        res.url().endsWith('/v1/local-mindroom/connections') && res.request().method() === 'GET'
    ),
    signInEmpty(page),
  ]);
  expect(response.status()).toBe(404);
  await response.finished();
  await expect(setup(page)).toHaveCount(0);
});

const screenshotLayouts = [
  { name: 'desktop-light', colorScheme: 'light', viewport: { width: 1280, height: 800 } },
  { name: 'desktop-dark', colorScheme: 'dark', viewport: { width: 1280, height: 800 } },
  {
    name: 'phone-light',
    colorScheme: 'light',
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  },
] as const;

for (const { name, colorScheme, ...layout } of screenshotLayouts) {
  test.describe(name, () => {
    test.use({ ...layout, colorScheme, reducedMotion: 'reduce' });

    test('captures the fresh welcome page', async ({ page }) => {
      test.skip(!SHOTS, 'Set WELCOME_LOCAL_MINDROOM_SHOTS to a directory');
      await routeDeployment(page);
      await signInEmpty(page);
      await expect(page.locator('html')).toHaveAttribute('data-theme-kind', colorScheme);
      await expect(setup(page)).toBeVisible();
      await page.screenshot({ path: `${SHOTS}/after-${name}.png`, animations: 'disabled' });
    });
  });
}
