import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { chooseFromAccountMenu, loginWithPassword } from '../helpers/auth';
import { logoutActiveAccount } from '../helpers/accounts';
import { createRoom } from '../helpers/createRoom';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import { recordStartFailures } from '../helpers/startFailures';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';

// Hand off after account switches and logout, without a failed client startup.
const PASSWORD = 'two-tabs-account-change-password';
const RUN = Date.now().toString(36);
const ROUNDS = 3;

test.use({ viewport: { width: 1024, height: 768 }, launchOptions: CHROMIUM_WITH_SCROLLBARS });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

const accountButton = (page: Page, user: DisposableUser) =>
  page.getByRole('button', { name: new RegExp(`^Open account menu for .*${user.username}`) });

/** Waits until `page` shows `user`'s signed-in shell with its room in the list. */
const expectShellOf = async (page: Page, user: DisposableUser, roomName: string) => {
  await expect(accountButton(page, user)).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(roomName, { exact: true }).first()).toBeVisible({
    timeout: 60_000,
  });
};

const switchTo = async (page: Page, user: DisposableUser) => {
  await chooseFromAccountMenu(page, new RegExp(`Switch to account .*${user.username}`));
};

const handOffAcrossAccountChanges = async (context: BrowserContext, browserName: string) => {
  await context.addInitScript(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible' });
  });
  const failures = await recordStartFailures(context);
  const pageErrors: string[] = [];
  context.on('page', (page) => {
    page.on('pageerror', (error) => pageErrors.push(`${page.url()}: ${error.message}`));
  });
  const first = await registerDisposableUser(`ttac_a_${browserName}_${RUN}`, PASSWORD);
  const second = await registerDisposableUser(`ttac_b_${browserName}_${RUN}`, PASSWORD);
  const firstRoom = `First desk ${browserName} ${RUN}`;
  const secondRoom = `Second desk ${browserName} ${RUN}`;
  await createRoom(HOMESERVER, first.accessToken, { name: firstRoom });
  await createRoom(HOMESERVER, second.accessToken, { name: secondRoom });

  const one = await context.newPage();
  await loginWithPassword(one, { homeserver: HOMESERVER, ...first });
  await expectShellOf(one, first, firstRoom);
  await chooseFromAccountMenu(one, 'Add account');
  await loginWithPassword(one, { homeserver: HOMESERVER, ...second, addAccount: true });
  await expectShellOf(one, second, secondRoom);

  const two = await context.newPage();
  await two.goto('/home/');
  await expectShellOf(two, second, secondRoom);
  if (browserName === 'chromium') {
    for (const page of [one, two]) {
      // eslint-disable-next-line no-await-in-loop
      const cdp = await context.newCDPSession(page);
      // eslint-disable-next-line no-await-in-loop
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    }
  }

  const move = async (from: Page, to: Page, user: DisposableUser, roomName: string) => {
    await to.getByRole('button', { name: 'Use here', exact: true }).click();
    await expectShellOf(to, user, roomName);
    await expect(from.getByRole('heading', { name: 'Chat is paused in this tab' })).toBeVisible();
  };

  for (let round = 1; round <= ROUNDS; round += 1) {
    // eslint-disable-next-line no-await-in-loop
    await switchTo(two, first);
    // eslint-disable-next-line no-await-in-loop
    await expectShellOf(two, first, firstRoom);
    // eslint-disable-next-line no-await-in-loop
    await move(two, one, first, firstRoom);
    // eslint-disable-next-line no-await-in-loop
    await switchTo(one, second);
    // eslint-disable-next-line no-await-in-loop
    await expectShellOf(one, second, secondRoom);
    // eslint-disable-next-line no-await-in-loop
    await move(one, two, second, secondRoom);
  }

  await logoutActiveAccount(two);
  await expectShellOf(two, first, firstRoom);
  await move(two, one, first, firstRoom);
  // A failure that shows only after the shell came back would be missed without some time.
  await one.waitForTimeout(5_000);

  expect(failures).toEqual([]);
  // eslint-disable-next-line no-console
  if (pageErrors.length > 0) console.log(`[two-tabs:${browserName}] page errors`, pageErrors);
  // WebKit reports a request cut off by the logout's own reload as "Fetch API cannot load <url>
  // due to access control checks."; that tab is leaving, so it says nothing about a crash.
  expect(pageErrors.filter((message) => !/due to access control checks/.test(message))).toEqual([]);
};

test('a paused tab takes over after an account switch or logout (Chromium)', async ({
  browser,
  browserName,
}) => {
  test.setTimeout(420_000);
  const context = await browser.newContext();
  try {
    await handOffAcrossAccountChanges(context, browserName);
  } finally {
    await context.close();
  }
});

test('a paused tab takes over after an account switch or logout (WebKit)', async ({ baseURL }) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  test.setTimeout(420_000);
  await onWebKitPage({ viewport: { width: 1024, height: 768 }, baseURL }, (page) =>
    handOffAcrossAccountChanges(page.context(), 'webkit')
  );
});
