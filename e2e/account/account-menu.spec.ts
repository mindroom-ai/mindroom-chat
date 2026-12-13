import { expect, test, type Page } from '@playwright/test';
import { readSessionStore } from '../helpers/accounts';
import {
  activeAccountButtonNamePattern,
  chooseFromAccountMenu,
  openAccountMenu,
  waitForLoggedInShell,
} from '../helpers/auth';
import { matrixFetch, setAccountData } from '../helpers/matrix';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';

// The rail's single account button and its menu, and the Settings switches that hide rail
// buttons, against the disposable homeserver of `just hs-up` (open registration).
const PASSWORD = 'account-menu-spec-password';

/**
 * A fresh account with a display name, so the menu has a name to show, and the sidebar switches
 * it stored, if any.
 */
const registerUser = async (
  username: string,
  displayName: string,
  sidebarSettings?: Record<string, boolean>
): Promise<string> => {
  const { access_token: accessToken, user_id: userId } = await matrixFetch<{
    access_token: string;
    user_id: string;
  }>(HOMESERVER, '/register', {
    method: 'POST',
    body: JSON.stringify({ username, password: PASSWORD, auth: { type: 'm.login.dummy' } }),
  });
  await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(userId)}/displayname`, {
    method: 'PUT',
    accessToken,
    body: JSON.stringify({ displayname: displayName }),
  });
  if (sidebarSettings) {
    await setAccountData(HOMESERVER, accessToken, userId, 'io.mindroom.settings', sidebarSettings);
  }
  return userId;
};

/** The signed-in shell; a first sync on a busy machine can outlast the shared helper's wait. */
const waitForShell = async (page: Page) => {
  await expect(page.getByRole('button', { name: activeAccountButtonNamePattern })).toBeVisible({
    timeout: 120_000,
  });
  await waitForLoggedInShell(page);
};

const signIn = async (page: Page, username: string) => {
  await expect(page.locator('input[name="serverInput"]')).toHaveValue(HOMESERVER, {
    timeout: 90_000,
  });
  await page.locator('input[name="usernameInput"]').fill(username);
  await page.locator('input[name="passwordInput"]').fill(PASSWORD);
  await page.getByRole('button', { name: 'Login' }).click();
  await waitForShell(page);
};

const activeUserId = async (page: Page) => {
  const store = await readSessionStore(page);
  return store.sessions.find((session) => session.sessionId === store.activeSessionId)?.userId;
};

const rail = (page: Page) => page.getByRole('navigation', { name: 'Main', exact: true });

test.beforeEach(async () => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
});

test('switches accounts through the account menu, and hidden rail buttons stay hidden after a reload', async ({
  page,
}) => {
  test.slow();
  const stamp = Date.now().toString(36);
  const first = `menu_a_profile_for_secondary_id_wrapping_${stamp}`;
  const second = `menu_b_${stamp}`;
  // The rail buttons this spec hides and looks for start on, as for an account that turned them on.
  const firstId = await registerUser(first, 'Avery Menu', {
    showThreadsInSidebar: true,
    showSearchInSidebar: true,
    showExploreInSidebar: true,
  });
  const secondId = await registerUser(second, 'Blake Menu');

  await page.goto(`/login/${encodeURIComponent(HOMESERVER)}`);
  await signIn(page, first);

  // One account: the menu names it and offers Settings, Add account and Log out.
  await openAccountMenu(page);
  const menu = page.getByRole('menu');
  await expect(menu).toHaveAccessibleName(`Avery Menu ${firstId}`);
  await expect(menu.getByRole('menuitem')).toHaveText(['Settings', 'Add account', 'Log out']);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  // Only the active account's button is on the rail.
  await expect(
    rail(page).getByRole('button', { name: /Switch to account|Add account/ })
  ).toHaveCount(0);

  await chooseFromAccountMenu(page, 'Add account');
  await expect(page).toHaveURL(/addAccount=1/);
  await signIn(page, second);
  await expect.poll(() => activeUserId(page)).toBe(secondId);

  // Two accounts: Manage and the other account appear in the Other accounts section.
  await openAccountMenu(page);
  await expect(menu).toHaveAccessibleName(`Blake Menu ${secondId}`);
  await expect(menu.getByRole('menuitem')).toHaveText([
    'Settings',
    'Manage',
    new RegExp(`Avery Menu.*${firstId}`),
    'Add account',
    'Log out',
  ]);
  // Manage is named by its visible word, and the section's heading says what it manages.
  await expect(
    menu.getByRole('menuitem', { name: 'Manage', exact: true })
  ).toHaveAccessibleDescription('Other accounts');
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  // Keyboard flow: open the menu via keyboard, arrow to Log out, cancel the confirmation, and
  // verify focus returns to the rail avatar button.
  const avatarButton = page.getByRole('button', { name: 'Open account menu for Blake Menu' });
  await avatarButton.focus();
  await page.keyboard.press('Enter');
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Settings', exact: true })).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(menu.getByRole('menuitem', { name: 'Log out', exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  const logoutDialog = page.getByRole('dialog', { name: 'Logout' });
  await expect(logoutDialog).toBeVisible();
  await expect(logoutDialog.locator(':focus')).toBeVisible();
  await logoutDialog.getByRole('button', { name: 'Cancel', exact: true }).last().click();
  await expect(logoutDialog).toHaveCount(0);
  await expect(avatarButton).toBeFocused();

  // Short landscape viewport: the menu caps to available height and keeps the footer reachable.
  const originalViewport = page.viewportSize();
  await page.setViewportSize({ width: 640, height: 320 });
  await openAccountMenu(page);
  const logoutItem = menu.getByRole('menuitem', { name: 'Log out', exact: true });
  const addItem = menu.getByRole('menuitem', { name: 'Add account', exact: true });
  await expect(logoutItem).toBeVisible();
  await expect(addItem).toBeVisible();
  const logoutBox = (await logoutItem.boundingBox())!;
  const addBox = (await addItem.boundingBox())!;
  expect(logoutBox.y + logoutBox.height).toBeLessThanOrEqual(320);
  expect(addBox.y + addBox.height).toBeLessThanOrEqual(320);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  // A window that shrinks under the open menu: the menu stays below the top bar's avatar and
  // inside the window, with the footer in reach.
  await page.setViewportSize({ width: 640, height: 700 });
  await openAccountMenu(page);
  // A phone-width page has the account button twice, the top bar's and the rail's; the top
  // bar's comes first and is the one that opened the menu.
  const topBarAvatar = avatarButton.first();
  await expect(topBarAvatar).toHaveAttribute('aria-expanded', 'true');
  const menuStaysBelowAvatar = async (viewportHeight: number) => {
    const avatarBox = (await topBarAvatar.boundingBox())!;
    const menuBox = (await menu.boundingBox())!;
    const footerBox = (await logoutItem.boundingBox())!;
    return (
      menuBox.y >= avatarBox.y + avatarBox.height &&
      menuBox.y + menuBox.height <= viewportHeight &&
      footerBox.y + footerBox.height <= viewportHeight
    );
  };
  await expect.poll(() => menuStaysBelowAvatar(700)).toBe(true);
  await page.setViewportSize({ width: 640, height: 280 });
  await expect.poll(() => menuStaysBelowAvatar(280)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  // A very short window (a short one zoomed in): the item the keyboard focuses is scrolled into
  // view inside the menu's scrolling body, so its focus ring shows.
  await page.setViewportSize({ width: 427, height: 213 });
  /** Whether the focused menu item lies inside its scrolling ancestor's box, or the menu's. */
  const focusedItemShown = () =>
    menu.evaluate((menuElement) => {
      const item = document.activeElement;
      if (!item || item.getAttribute('role') !== 'menuitem' || !menuElement.contains(item)) {
        return false;
      }
      let frame: Element = menuElement;
      for (let parent = item.parentElement; parent; parent = parent.parentElement) {
        if (parent === menuElement) break;
        if (getComputedStyle(parent).overflowY === 'auto') {
          frame = parent;
          break;
        }
      }
      const itemBox = item.getBoundingClientRect();
      const frameBox = frame.getBoundingClientRect();
      return itemBox.top >= frameBox.top && itemBox.bottom <= frameBox.bottom;
    });
  await topBarAvatar.focus();
  await page.keyboard.press('Enter');
  await expect(menu.getByRole('menuitem', { name: 'Settings', exact: true })).toBeFocused();
  await expect.poll(focusedItemShown).toBe(true);
  // The arrow keys keep each item they reach in view too: Manage, the account, the footer.
  for (const name of ['Manage', new RegExp(`^Switch to account Avery Menu`), 'Add account']) {
    await page.keyboard.press('ArrowDown');
    await expect(
      menu.getByRole('menuitem', { name, exact: typeof name === 'string' })
    ).toBeFocused();
    await expect.poll(focusedItemShown).toBe(true);
  }
  await page.keyboard.press('Home');
  await expect(menu.getByRole('menuitem', { name: 'Settings', exact: true })).toBeFocused();
  await expect.poll(focusedItemShown).toBe(true);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  if (originalViewport) await page.setViewportSize(originalViewport);

  await openAccountMenu(page);
  const firstAccount = menu.getByRole('menuitem', {
    name: `Switch to account Avery Menu (${firstId})`,
  });
  const firstAccountId = firstAccount.getByText(firstId, { exact: true });
  await expect(firstAccountId).toBeVisible();
  await expect
    .poll(() => firstAccountId.evaluate((id) => id.scrollWidth <= id.clientWidth))
    .toBe(true);
  await firstAccount.click();
  await waitForShell(page);
  await expect.poll(() => activeUserId(page)).toBe(firstId);
  await expect(
    page.getByRole('button', { name: 'Open account menu for Avery Menu' })
  ).toBeVisible();

  // Settings > App > Sidebar: hide Threads and Search.
  await chooseFromAccountMenu(page, 'Settings');
  await page.getByRole('button', { name: 'Sidebar', exact: true }).click();
  const threadsSwitch = page.getByRole('switch', { name: 'Show Threads in the sidebar' });
  const searchSwitch = page.getByRole('switch', { name: 'Show Search in the sidebar' });
  await expect(threadsSwitch).toHaveAttribute('aria-checked', 'true');
  await threadsSwitch.click();
  await searchSwitch.click();
  await expect(threadsSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(searchSwitch).toHaveAttribute('aria-checked', 'false');
  await page.keyboard.press('Escape');

  const hidden = async () => {
    await expect(rail(page).getByRole('button', { name: 'Threads', exact: true })).toHaveCount(0);
    await expect(rail(page).getByRole('button', { name: 'Open command palette' })).toHaveCount(0);
    await expect(rail(page).getByRole('button', { name: 'Explore Community' })).toBeVisible();
  };
  await hidden();

  await page.reload();
  await waitForShell(page);
  await hidden();
  // Threads stays one menu away, under Home's options.
  await page.goto('/home/');
  await waitForShell(page);
  await page.getByRole('button', { name: 'Home Options', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Mark as Read' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Threads', exact: true }).click();
  await expect(page).toHaveURL(/\/threads\/?$/);

  await chooseFromAccountMenu(page, 'Settings');
  await page.getByRole('button', { name: 'Sidebar', exact: true }).click();
  await expect(page.getByRole('switch', { name: 'Show Threads in the sidebar' })).toHaveAttribute(
    'aria-checked',
    'false'
  );
  await expect(page.getByRole('switch', { name: 'Show Search in the sidebar' })).toHaveAttribute(
    'aria-checked',
    'false'
  );
});
