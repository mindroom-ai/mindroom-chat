import { expect, test, type Locator } from '@playwright/test';
import {
  DISPOSABLE_HOMESERVER as homeserver,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { activeAccountButtonNamePattern, loginWithPassword } from '../helpers/auth';
import { createPrivateSpace, setAccountData } from '../helpers/matrix';

test('section icons reopen navigation; All Threads and account actions leave it collapsed', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${homeserver}`);
  const session = await registerDisposableUser(
    `nav_expand_${Date.now().toString(36)}`,
    'sidebar-expand-spec'
  );
  const spaceId = await createPrivateSpace(homeserver, session.accessToken, {
    name: `Sidebar selection ${Date.now()}`,
    topic: 'Navigation expansion regression',
  });

  await page.route('**/config.json', async (route) => {
    const response = await route.fetch();
    const config = await response.json();
    await route.fulfill({
      response,
      json: {
        ...config,
        sidebar: { ...config.sidebar, showThreads: true, showExploreCommunity: true },
      },
    });
  });
  // The rail's Threads and Explore Community buttons, which this spec selects, are off until
  // the account turns them on.
  await setAccountData(
    homeserver,
    session.accessToken,
    session.userId,
    'io.mindroom.settings',
    {
      showThreadsInSidebar: true,
      showExploreInSidebar: true,
      showCreateSpaceInSidebar: true,
    }
  );
  await setAccountData(homeserver, session.accessToken, session.userId, 'io.mindroom.spaces', {
    sidebar: [spaceId],
  });
  await loginWithPassword(page, { homeserver, ...session });
  const collapse = page.getByRole('button', { name: 'Collapse navigation panel', exact: true });
  const expand = page.getByRole('button', { name: 'Expand navigation panel', exact: true });
  const spaceButton = page.locator('button[data-id="' + spaceId + '"]');
  const rail = page.getByRole('navigation', { name: 'Main', exact: true });
  const activeAccount = rail.getByRole('button', { name: activeAccountButtonNamePattern });
  const activity = rail.getByRole('button', { name: /^Activity(?:,|$)/ });
  const storageKey = `mindroom.pageNav.desktopCollapsed:${session.userId}`;
  const savedCollapse = () => page.evaluate((key) => localStorage.getItem(key), storageKey);
  const selectTab = async (button: Locator, label: string, keyboard = false) => {
    await button.hover();
    await expect(page.getByRole('tooltip')).toHaveText(label);
    if (keyboard) {
      await button.focus();
      await button.press('Enter');
    } else {
      await button.click();
    }
  };

  for (const width of [1280, 800]) {
    await page.setViewportSize({ width, height: 800 });
    for (const label of ['Home', 'Direct Messages']) {
      const button = rail.getByRole('button', { name: label, exact: true });
      await collapse.click();
      await expect(expand).toBeVisible();
      await selectTab(button, label, width === 800);
      await expect(collapse).toBeVisible();
      await expect.poll(savedCollapse).toBe('false');

      // Reselecting the active section must work even when its URL is unchanged.
      const activeUrl = page.url();
      await collapse.click();
      await selectTab(button, label);
      await expect(collapse).toBeVisible();
      await expect(page).toHaveURL(activeUrl);
    }

    await collapse.click();
    await selectTab(
      rail.getByRole('button', { name: /^Threads(?:,|$)/ }),
      'Threads',
      width === 800
    );
    await expect(page).toHaveURL(/\/threads\/$/);
    await expect(page.getByRole('main').locator('[data-space-threads-list]')).toBeVisible();
    await expect(page.getByTestId('resizable-page-nav')).toHaveCount(0);
    await expect(expand).toBeVisible();
    await expect.poll(savedCollapse).toBe('true');

    const beforeSuppressedClick = page.url();
    await spaceButton.evaluate((button) => {
      button.addEventListener('click', (event) => event.preventDefault(), {
        capture: true,
        once: true,
      });
    });
    await spaceButton.click();
    await expect(expand).toBeVisible();
    await expect(page).toHaveURL(beforeSuppressedClick);
    await spaceButton.click();
    await expect(collapse).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/${encodeURIComponent(spaceId)}/lobby/?$`));

    await collapse.click();
    await selectTab(
      rail.getByRole('button', { name: 'Explore Community', exact: true }),
      'Explore Community'
    );
    await expect(collapse).toBeVisible();
    await expect(page.getByRole('link', { name: 'Featured', exact: true })).toBeVisible();

    await collapse.click();
    await expect(page.getByRole('link', { name: 'Featured', exact: true })).toHaveCount(0);
    await activeAccount.click();
    await expect.poll(savedCollapse).toBe('true');
    await page.keyboard.press('Escape');
    await expect(expand).toBeVisible();

    // The bell leaves navigation collapsed until its popover opens the Activity page.
    await selectTab(activity, 'Activity');
    const popover = page.getByRole('dialog', { name: 'Activity' });
    await expect(popover).toBeVisible();
    await expect.poll(savedCollapse).toBe('true');
    await popover.getByRole('button', { name: 'Open as page', exact: true }).click();
    await expect(page).toHaveURL(/\/activity\/$/);
    await expect(collapse).toBeVisible();
    await expect.poll(savedCollapse).toBe('false');
  }
});
