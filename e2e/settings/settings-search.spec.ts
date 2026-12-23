import { expect, test, type Locator, type Page } from '@playwright/test';
import { chooseFromAccountMenu, loginWithPassword } from '../helpers/auth';
import { matrixFetch } from '../helpers/matrix';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';

// The Settings dialog built from the settings registry: its menu under group headings, the
// search field over it, the Advanced fold a search opens, `/settings/<page>` with an earlier
// page id, and the phone layout. Set SETTINGS_SHOTS=<directory> to also save it in dark and light
// themes, at a phone's width, and with search results.
const PASSWORD = 'settings-search-spec-password';
const SHOTS = process.env.SETTINGS_SHOTS;

const GROUPS = ['You', 'App', 'MindRoom', 'System'];
const PAGES = [
  'Account',
  'Notifications',
  'Privacy & security',
  'Appearance',
  'Chats',
  'Archived Rooms',
  'Sidebar',
  'Language & region',
  'Agents & servers',
  'Storage & offline',
  'Developer Tools',
  'About',
];

/** A fresh account, signed in on `page`. */
const signIn = async (page: Page, prefix: string) => {
  const username = `${prefix}_${Date.now().toString(36)}`;
  await matrixFetch(HOMESERVER, '/register', {
    method: 'POST',
    body: JSON.stringify({ username, password: PASSWORD, auth: { type: 'm.login.dummy' } }),
  });
  await loginWithPassword(page, { homeserver: HOMESERVER, username, password: PASSWORD });
};

const dialogOf = (page: Page) => page.getByRole('dialog', { name: 'Settings' });
const searchField = (dialog: Locator) =>
  dialog.getByRole('combobox', { name: 'Search settings', exact: true });
const menuButton = (dialog: Locator, name: string) =>
  dialog.getByRole('navigation', { name: 'Settings' }).getByRole('button', { name, exact: true });
const setting = (dialog: Locator, id: string) => dialog.locator(`[data-setting-id="${id}"]`);

const openSettings = async (page: Page) => {
  await chooseFromAccountMenu(page, 'Settings');
  const dialog = dialogOf(page);
  await expect(dialog).toBeVisible();
  return dialog;
};

test.beforeEach(async () => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
});

test('Settings opens on Appearance with its pages under group headings', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, 'settings_menu');
  const dialog = await openSettings(page);

  for (const group of GROUPS) {
    await expect(dialog.getByRole('heading', { name: group, exact: true })).toBeVisible();
  }
  const nav = dialog.getByRole('navigation', { name: 'Settings' });
  await expect(nav.getByRole('group')).toHaveCount(GROUPS.length);
  for (const name of PAGES) await expect(menuButton(dialog, name)).toBeVisible();
  // General is gone; Appearance opens first and says where its settings apply.
  await expect(menuButton(dialog, 'General')).toHaveCount(0);
  await expect(menuButton(dialog, 'Appearance')).toHaveAttribute('aria-pressed', 'true');
  const appearance = dialog.getByRole('group', { name: 'Appearance', exact: true });
  await expect(dialog.getByRole('heading', { level: 1 })).toHaveText('Appearance');
  await expect(appearance).toHaveAccessibleDescription('This device');
  const scope = appearance.locator('[data-setting-scope="device"]');
  await expect(scope).toHaveCount(1);
  await expect(scope).toBeVisible();

  const systemTheme = setting(dialog, 'systemTheme').getByRole('switch');
  if (await systemTheme.isChecked()) await systemTheme.click();
  const theme = setting(dialog, 'theme').getByRole('button');
  await theme.click();
  await page.getByRole('menuitemradio', { name: 'Catppuccin Mocha', exact: true }).click();
  const themeLabel = theme.getByText('Catppuccin Mocha', { exact: true });
  await expect(themeLabel).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  expect(
    await themeLabel.evaluate((label) => label.scrollWidth - label.clientWidth)
  ).toBeLessThanOrEqual(1);
  // Compare layout within the two rows, without the glass button's hover scaling.
  const pickerLayout = (id: string) =>
    setting(dialog, id).getByRole('button').evaluate((button: HTMLElement) => ({
      width: button.offsetWidth,
      left: button.offsetLeft,
    }));
  const zoom = await pickerLayout('pageZoom');
  expect(zoom.width).toBeGreaterThanOrEqual(160);
  expect(await pickerLayout('messageLayout')).toEqual(zoom);
  await systemTheme.click();
  await expect(setting(dialog, 'lightTheme').getByRole('button')).toBeVisible();
  await expect(setting(dialog, 'darkTheme').getByRole('button')).toBeVisible();
  await dialog.getByRole('button', { name: 'Advanced', exact: true }).click();
  await expect(setting(dialog, 'messageSpacing').getByRole('button')).toBeVisible();
  await expect(scope).toHaveCount(1);
  await expect(appearance.locator('[data-setting-id] [data-setting-scope]')).toHaveCount(0);

  await menuButton(dialog, 'Sidebar').click();
  await expect(setting(dialog, 'sidebarThreads')).toContainText('Your account (all devices)');
});

test('searching "24-hour" lands on Language & region with the setting highlighted', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, 'settings_hour');
  const dialog = await openSettings(page);
  const field = searchField(dialog);

  await field.fill('24-hour');
  const results = dialog.getByRole('listbox', { name: 'Search results' });
  const first = results.getByRole('option').first();
  await expect(first).toContainText('24-Hour Time Format');
  await expect(first).toContainText('Language & region › Date & Time');
  await expect(first).toHaveAttribute('aria-selected', 'true');
  await expect(field).toHaveAttribute('aria-activedescendant', (await first.getAttribute('id'))!);
  // The menu gives way to the results while the field holds text.
  await expect(menuButton(dialog, 'Account')).toHaveCount(0);

  await field.press('Enter');
  await expect(dialog.locator('header').filter({ hasText: 'Language & region' })).toBeVisible();
  const clock = setting(dialog, 'hour24Clock');
  await expect(clock).toHaveAttribute('data-settings-highlight', '');
  await expect(clock).toBeInViewport();
  await expect(clock.getByRole('switch')).toBeFocused();
  await expect(clock).toContainText('Your account (all devices)');
  await expect(clock).not.toHaveAttribute('data-settings-highlight', '', { timeout: 5_000 });

  // Escape empties the field and brings the menu back; a second one closes the dialog.
  await field.focus();
  await field.press('Escape');
  await expect(field).toHaveValue('');
  await expect(menuButton(dialog, 'Account')).toBeVisible();
  await field.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('at 150% Page Zoom search results fit and can be cleared by clicking', async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 800 });
  await signIn(page, 'settings_zoom_search');
  const dialog = await openSettings(page);
  const zoom = setting(dialog, 'pageZoom').getByRole('button');
  await zoom.click();
  await page.getByRole('menuitemradio', { name: '150%', exact: true }).click();
  await expect(page.locator('html')).toHaveCSS('font-size', '24px');
  await page.evaluate(() => document.fonts.ready.then(() => undefined));

  const field = searchField(dialog);
  const checkResultText = async (name: string) => {
    const text = dialog.getByRole('option').getByText(name, { exact: true });
    await expect(text).toBeVisible();
    expect(
      await text.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const row = element.closest('[role="option"]')!.getBoundingClientRect();
        return [...range.getClientRects()].every(
          ({ left, right, top, bottom }) =>
            left >= row.left - 1 &&
            right <= row.right + 1 &&
            top >= row.top - 1 &&
            bottom <= row.bottom + 1
        );
      }),
      name
    ).toBe(true);
  };
  await field.fill('compress large files');
  await checkResultText('Compress large files (.zip)');
  await field.fill('message spacing');
  await checkResultText('Appearance › Display › Advanced');

  const clear = dialog.getByRole('button', { name: 'Clear search', exact: true });
  await clear.click();
  await expect(field).toHaveValue('');
  await expect(field).toBeFocused();
  await expect(dialog.getByRole('listbox')).toHaveCount(0);
  await expect(menuButton(dialog, 'Account')).toBeVisible();
  await expect(clear).toHaveCount(0);

  // Partial pinning keeps the focused search field visible as the results scroll.
  await page.setViewportSize({ width: 800, height: 320 });
  await field.fill('appearance');
  for (let step = 0; step < 4; step += 1) await page.keyboard.press('ArrowDown');
  await expect(dialog.getByRole('option').nth(4)).toHaveAttribute('aria-selected', 'true');
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport({ ratio: 1 });
  await clear.click();

  await page.setViewportSize({ width: 800, height: 180 });
  if (SHOTS) await page.screenshot({ path: test.info().outputPath('short-settings.png') });
  // Wheel over the sidebar before Playwright auto-scrolls any controls into view.
  const nav = (await dialog.getByRole('navigation', { name: 'Settings' }).boundingBox())!;
  await page.mouse.move(nav.x + nav.width / 2, nav.y + nav.height / 2);
  await page.mouse.wheel(0, nav.height / 2);
  await expect(field).toBeInViewport({ ratio: 1 });
  if (SHOTS) await page.screenshot({ path: test.info().outputPath('short-settings-scrolled.png') });
  await menuButton(dialog, 'Chats').click();
  await expect(dialog.getByRole('heading', { name: 'Chats', exact: true })).toBeVisible();
  await field.click();
  await field.fill('message spacing');
  await dialog.getByRole('option').filter({ hasText: 'Message Spacing' }).click();
  await expect(dialog.getByRole('heading', { name: 'Appearance', exact: true })).toBeVisible();

  // The sticky breadcrumb must leave space to reach Page Zoom and undo the zoom.
  await zoom.evaluate((button) => button.scrollIntoView({ block: 'start' }));
  await zoom.click({ timeout: 5_000 });
  await page.getByRole('menuitemradio', { name: '100%', exact: true }).click();
  await expect(page.locator('html')).toHaveCSS('font-size', '16px');
});

test('a search result in an Advanced fold opens the fold; arrow keys move through results', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, 'settings_fold');
  const dialog = await openSettings(page);
  const field = searchField(dialog);
  await menuButton(dialog, 'Appearance').click();
  const fold = dialog.getByRole('button', { name: 'Advanced', exact: true });
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await expect(setting(dialog, 'messageSpacing')).toHaveCount(0);

  await field.fill('spacing');
  const results = dialog.getByRole('listbox', { name: 'Search results' }).getByRole('option');
  await expect(results.first()).toContainText('Message Spacing');
  await expect(results.first()).toContainText('Appearance › Display › Advanced');

  await field.fill('theme');
  await expect(results.nth(1)).toBeVisible();
  await field.press('ArrowDown');
  await expect(results.nth(1)).toHaveAttribute('aria-selected', 'true');
  await field.press('ArrowUp');
  await expect(results.first()).toHaveAttribute('aria-selected', 'true');

  await field.fill('message spacing');
  await field.press('Enter');
  await expect(fold).toHaveAttribute('aria-expanded', 'true');
  const spacing = setting(dialog, 'messageSpacing');
  await expect(spacing).toBeInViewport();
  await expect(spacing).toHaveAttribute('data-settings-highlight', '');
});

test('a deep link with an earlier page id opens the page that took it over', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page, 'settings_link');

  await page.goto('/settings/devices');
  const dialog = dialogOf(page);
  await expect(menuButton(dialog, 'Privacy & security')).toHaveAttribute('aria-pressed', 'true');
  await expect(page).toHaveURL(/\/home\/?$/);
  await expect(setting(dialog, 'hideActivity')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  await page.goto('/settings/general');
  await expect(menuButton(dialog, 'Appearance')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  await page.goto('/settings/computers');
  await expect(menuButton(dialog, 'Agents & servers')).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  await page.goto('/settings/connections');
  await expect(menuButton(dialog, 'Agents & servers')).toHaveAttribute('aria-pressed', 'true');
});

test('on a phone the menu comes first, a page covers it, and Back returns to it', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, 'settings_phone');
  const dialog = await openSettings(page);
  await expect(dialog.getByRole('heading', { level: 1 })).toHaveText('Settings');
  await expect(menuButton(dialog, 'Chats')).toBeVisible();
  await expect(setting(dialog, 'systemTheme')).toHaveCount(0);

  await menuButton(dialog, 'Chats').click();
  await expect(setting(dialog, 'enterForNewline')).toBeVisible();
  await expect(dialog.getByRole('heading', { level: 1 })).toHaveText('Chats');
  await expect(dialog.getByRole('navigation', { name: 'Settings' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(menuButton(dialog, 'Chats')).toBeVisible();

  // A search result opens its page the same way, and Back finds the results again.
  await searchField(dialog).fill('24-hour');
  await dialog.getByRole('option').first().click();
  await expect(setting(dialog, 'hour24Clock')).toBeInViewport();
  await dialog.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(searchField(dialog)).toHaveValue('24-hour');
  await expect(dialog.getByRole('option').first()).toContainText('24-Hour Time Format');
});

/** Measure actual text fragments, not just their enclosing boxes, against the controls. */
const textLayout = (text: Locator) =>
  text.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const bounds = range.getBoundingClientRect();
    const column = element.parentElement!.getBoundingClientRect();
    const owner = element.closest('[data-setting-id], [role="group"]')!;
    const controls = [...owner.querySelectorAll('button, input, [role="switch"]')].map((control) =>
      control.getBoundingClientRect()
    );
    const lines = [...range.getClientRects()];
    return {
      spill: Math.max(
        ...lines.map((rect) => Math.max(column.left - rect.left, rect.right - column.right))
      ),
      overlaps: lines.some((rect) =>
        controls.some(
          (control) =>
            rect.right > control.left &&
            rect.left < control.right &&
            rect.bottom > control.top &&
            rect.top < control.bottom
        )
      ),
      top: bounds.top,
      bottom: bounds.bottom,
      start: getComputedStyle(element).direction === 'rtl' ? bounds.right : bounds.left,
      controlTop: controls[0]?.top,
      controlBottom: controls[0]?.bottom,
    };
  });

const tileTitle = (tile: Locator) => tile.locator('[id$="-title"]');
const accountScope = 'Your account (all devices)';
const phone = { isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } };

test('a desktop notification heading and its scope share one line', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, 'settings_scope_desktop');
  const dialog = await openSettings(page);
  await menuButton(dialog, 'Notifications').click();
  const group = dialog.getByRole('group', { name: 'All Messages', exact: true });
  const scope = group.locator('[data-setting-scope="account"]');
  await expect(scope).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const heading = group.getByText('All Messages', { exact: true });
  // Read both ranges in one browser task so a common shift cannot skew the comparison.
  const delta = await heading.evaluate(
    (title, label) => {
      if (!title.isConnected || !label.isConnected) {
        throw new Error('Detached notification heading or scope');
      }
      const edgeSum = (element: Element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const { top, bottom } = range.getBoundingClientRect();
        return top + bottom;
      };
      return Math.abs(edgeSum(title) - edgeSum(label));
    },
    await scope.elementHandle()
  );
  expect(delta).toBeLessThanOrEqual(3);
});

test.describe('Appearance on a narrow touch phone', () => {
  test.use({ ...phone, viewport: { width: 320, height: 720 } });

  test('can change Page Zoom and still reach the Advanced controls', async ({ page }) => {
    await signIn(page, 'settings_zoom_phone');
    const dialog = await openSettings(page);
    const nav = dialog.getByRole('navigation');
    const about = menuButton(dialog, 'About');
    await about.scrollIntoViewIfNeeded();
    await expect(about).toBeInViewport({ ratio: 1 });
    const logout = nav.getByRole('button', { name: 'Logout', exact: true });
    const row = (await about.boundingBox())!;
    expect(row.y + row.height).toBeLessThan((await logout.boundingBox())!.y);
    expect(row.height).toBeGreaterThanOrEqual(44);
    await menuButton(dialog, 'Appearance').click();

    const zoom = setting(dialog, 'pageZoom');
    await zoom.getByRole('button').click();
    await page.getByRole('menuitemradio', { name: '125%' }).click();
    await expect(zoom.getByRole('button')).toHaveText('125%');
    const group = dialog.getByRole('group', { name: 'Appearance', exact: true });
    await expect(group).toHaveAccessibleDescription('This device');
    await dialog.getByRole('button', { name: 'Advanced', exact: true }).click();
    const spacing = setting(dialog, 'messageSpacing');
    const picker = spacing.getByRole('button');
    await picker.scrollIntoViewIfNeeded();
    await expect(picker).toBeInViewport({ ratio: 1 });
    expect((await textLayout(tileTitle(spacing))).overlaps).toBe(false);
    expect((await textLayout(tileTitle(spacing))).spill).toBeLessThanOrEqual(1);
    await dialog.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(dialog.getByRole('heading', { level: 1 })).toHaveText('Settings');
    const field = searchField(dialog);
    await field.fill('message spacing');
    const clear = dialog.getByRole('button', { name: 'Clear search', exact: true });
    await clear.tap();
    await expect(field).toHaveValue('');
    await expect(field).toBeFocused();
    await expect(menuButton(dialog, 'Appearance')).toBeVisible();
  });
});

const checkPhoneNotifications = async (page: Page, prefix: string, german = false) => {
  await signIn(page, `${prefix}_long_unbroken_account_name_for_notification_layout`);
  if (german) {
    await page.evaluate(() => localStorage.setItem('i18nextLng', 'de'));
    await page.goto('/settings/notifications');
  } else {
    await menuButton(await openSettings(page), 'Notifications').click();
  }
  const dialog = page.getByRole('dialog');
  const label = german ? 'Dein Konto (alle Geräte)' : accountScope;
  const names = german
    ? ['Alle Nachrichten', 'Besondere Nachrichten', 'Nachrichten mit Schlüsselwörtern']
    : ['All Messages', 'Special Messages', 'Keyword Messages'];
  const groups = names.map((name) => dialog.getByRole('group', { name, exact: true }));
  await page.evaluate(() => document.fonts.ready.then(() => undefined));

  /* eslint-disable no-await-in-loop -- measure before changing widths again. */
  for (const width of german ? [360] : [390, 375, 360]) {
    await page.setViewportSize({ width, height: 844 });
    for (const [index, group] of groups.entries()) {
      const scope = group.locator('[data-setting-scope="account"]');
      await expect(scope).toHaveCount(1);
      await expect(scope).toHaveText(label);
      await expect(group).toHaveAccessibleDescription(label);
      const card = group.locator('[data-settings-heading] + [data-sequence-card]');
      const heading = await textLayout(group.getByText(names[index]!, { exact: true }));
      const layout = await textLayout(scope);
      expect(layout.top).toBeGreaterThanOrEqual(heading.bottom - 1);
      expect(Math.abs(layout.start - heading.start)).toBeLessThanOrEqual(1);
      expect(
        Math.abs(layout.start - (await textLayout(tileTitle(card).first())).start)
      ).toBeLessThanOrEqual(1);
      expect(Number.isFinite(layout.spill)).toBe(true);
      expect(layout.spill, `scope spills out of its column at ${width}px`).toBeLessThanOrEqual(1);
      expect(layout.overlaps, `scope covers a control at ${width}px`).toBe(false);
    }
    for (const id of ['desktopNotifications', 'notificationSound', 'emailNotifications']) {
      const tile = setting(dialog, id);
      const scope = tile.locator('[data-setting-scope]');
      const layout = await textLayout(scope);
      const help = await textLayout(scope.locator('xpath=preceding-sibling::*[1]'));
      expect(layout.top, id).toBeGreaterThanOrEqual(help.bottom - 1);
      expect(
        Math.abs(layout.start - (await textLayout(tileTitle(tile))).start),
        id
      ).toBeLessThanOrEqual(1);
      expect(layout.spill, id).toBeLessThanOrEqual(1);
      expect(layout.overlaps, id).toBe(false);
    }
    for (const id of [
      'notifyDirect',
      'notifyDirectEncrypted',
      'notifyRooms',
      'notifyUserMention',
    ]) {
      const tile = setting(dialog, id);
      await expect(tile.getByRole('button')).toBeVisible();
      const title = await textLayout(tileTitle(tile));
      expect(title.spill, `${id} spills at ${width}px`).toBeLessThanOrEqual(1);
      expect(title.overlaps, `${id} covers its picker at ${width}px`).toBe(false);
      if (id === 'notifyUserMention') {
        expect(title.controlTop).toBeGreaterThanOrEqual(title.bottom - 1);
      } else if (!german && id !== 'notifyDirectEncrypted') {
        expect(
          Math.abs(title.top + title.bottom - (title.controlTop! + title.controlBottom!))
        ).toBeLessThanOrEqual(4);
      }
    }
    const scroller = dialog.locator('[data-y-scrollbar-width]:has([data-settings-page])');
    expect(
      await scroller.evaluate((element) => element.scrollWidth - element.clientWidth),
      `page spills horizontally at ${width}px`
    ).toBeLessThanOrEqual(1);
  }
  /* eslint-enable no-await-in-loop */
};

test.describe('notification scope on a touch phone', () => {
  test.use(phone);

  test('section scopes and System labels align and stay clear of controls', async ({ page }) => {
    await checkPhoneNotifications(page, 'settings_scope');
  });

  test('long localized notification titles and labels clear the controls', async ({ page }) => {
    await checkPhoneNotifications(page, 'settings_scope_de', true);
  });

  test('notification scopes align and clear the controls (WebKit)', async ({ baseURL }) => {
    test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
    await onWebKitPage({ ...phone, baseURL }, (page) =>
      checkPhoneNotifications(page, 'settings_scope_wk')
    );
  });
});

test('screenshots of the regrouped Settings', async ({ page }) => {
  test.skip(!SHOTS, 'Set SETTINGS_SHOTS=<directory> to save the screenshots');
  test.slow();
  await signIn(page, 'settings_shots');

  const shoot = async (
    themeId: string,
    width: number,
    height: number,
    file: string,
    show: (dialog: Locator) => Promise<void>
  ) => {
    await page.setViewportSize({ width, height });
    await page.evaluate((id) => {
      const settings = JSON.parse(localStorage.getItem('settings') ?? '{}') as object;
      localStorage.setItem(
        'settings',
        JSON.stringify({ ...settings, useSystemTheme: false, themeId: id })
      );
    }, themeId);
    await page.goto('/home/');
    await expect(page.getByTestId('client-sync-status')).toHaveCount(0, { timeout: 60_000 });
    const dialog = await openSettings(page);
    await show(dialog);
    // The sync pill can come back while the dialog opens; the picture waits for it to go.
    await expect(page.getByTestId('client-sync-status')).toHaveCount(0, { timeout: 60_000 });
    await page.mouse.move(0, 0);
    await page.screenshot({ path: `${SHOTS}/${file}` });
  };

  const privacy = async (dialog: Locator) => {
    await menuButton(dialog, 'Privacy & security').click();
    await expect(setting(dialog, 'blockedUsers')).toBeVisible();
  };
  await shoot('dark-theme', 1280, 800, 'L21-settings-dark.png', privacy);
  await shoot('light-theme', 1280, 800, 'L21-settings-light.png', async (dialog) => {
    await expect(setting(dialog, 'systemTheme')).toBeVisible();
  });
  await shoot('dark-theme', 390, 844, 'L21-settings-phone.png', async (dialog) => {
    await expect(menuButton(dialog, 'Appearance')).toBeVisible();
  });
  await shoot('dark-theme', 1280, 800, 'L21-settings-search.png', async (dialog) => {
    await searchField(dialog).fill('dark mode');
    await expect(dialog.getByRole('option').first()).toBeVisible();
  });
});
