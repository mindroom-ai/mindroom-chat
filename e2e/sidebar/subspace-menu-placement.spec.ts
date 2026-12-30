import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test, type Locator } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { addRoomToSpace, setAccountData } from '../helpers/matrix';
import { createRoom } from '../helpers/createRoom';
import { touch } from '../helpers/touch';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

// On a phone with top/bottom safe-area insets (Dynamic Island / status bar + home indicator), a
// tall sub-space options menu that falls back beside its trigger stays clear of both safe areas.
// Set SUBSPACE_MENU_SHOTS=<directory> to save a screenshot and layout metrics before assertions.
const PASSWORD = 'subspace-menu-placement-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.SUBSPACE_MENU_SHOTS;

const rectOf = (locator: Locator) =>
  locator.evaluate((el) => {
    const { top, bottom, left, right, height } = el.getBoundingClientRect();
    return { top, bottom, left, right, height };
  });

const expectInSafeArea = async (menu: Locator, width: number, height: number, sideInset = 0) => {
  const box = await rectOf(menu);
  expect(box.top).toBeGreaterThanOrEqual(59 + 7);
  expect(box.bottom).toBeLessThanOrEqual(height - 34 - 7);
  expect(box.left).toBeGreaterThanOrEqual(sideInset + 7);
  expect(box.right).toBeLessThanOrEqual(width - sideInset - 7);
};

const expectFullLine = async (menu: Locator, text: string) => {
  const label = menu.getByText(text, { exact: true });
  await expect(label).toBeInViewport({ ratio: 1 });
  const lines = await label.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const { left, right } = element.getBoundingClientRect();
    const rects = [...range.getClientRects()];
    return {
      count: rects.length,
      clipped: rects.some((rect) => rect.left < left - 1 || rect.right > right + 1),
    };
  });
  expect.soft(lines, `The full label “${text}” fits on one line`).toEqual({
    count: 1,
    clipped: false,
  });
};

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

test('fits full space menu labels and keeps phone menus clear of safe areas', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const account = await registerDisposableUser(`smp_${RUN}`, PASSWORD);
  await setAccountData(HOMESERVER, account.accessToken, account.userId, 'io.mindroom.settings', {
    tourOffered: true,
  });
  const grove = await createRoom(HOMESERVER, account.accessToken, { name: 'Grove', space: true });
  await setAccountData(HOMESERVER, account.accessToken, account.userId, 'io.mindroom.spaces', {
    sidebar: [grove],
  });
  const canopy = await createRoom(HOMESERVER, account.accessToken, { name: 'Canopy', space: true });
  await addRoomToSpace(HOMESERVER, account.accessToken, grove, canopy);
  const addRooms = async (spaceId: string, names: string[]) => {
    for (const name of names) {
      const roomId = await createRoom(HOMESERVER, account.accessToken, { name });
      await addRoomToSpace(HOMESERVER, account.accessToken, spaceId, roomId);
    }
  };
  await addRooms(grove, ['Alder', 'Birch', 'Cedar', 'Dahlia', 'Elm', 'Fern', 'Gorse', 'Hazel']);
  await addRooms(canopy, ['Juniper', 'Larch']);

  const context = await browser.newContext({
    viewport: { width: 440, height: 956 },
    hasTouch: true,
    isMobile: true,
    locale: 'en-US',
  });
  try {
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34 } });

    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: account.username,
      password: PASSWORD,
    });
    const menuButton = page.locator('#phone-nav-menu-button');
    await expect(menuButton).toBeVisible({ timeout: 30_000 });
    const drawer = page.locator('#phone-nav-drawer');
    if ((await menuButton.getAttribute('aria-expanded')) !== 'true') await menuButton.tap();
    await expect(drawer).toBeVisible();
    await expect.poll(() => drawer.evaluate((panel) => panel.getAnimations().length)).toBe(0);

    const groveButton = drawer.locator(`button[data-id="${grove}"]`);
    await expect(groveButton).toBeVisible({ timeout: 30_000 });
    await groveButton.tap();
    const groveRows = page
      .getByRole('navigation', { name: 'Grove', exact: true })
      .locator('[data-room-id]');
    await expect.poll(() => groveRows.count(), { timeout: 30_000 }).toBe(10);

    const treeOptions = (name: string | RegExp) =>
      drawer.getByRole('button', { name, exact: true });
    const treeMenu = (name: string | RegExp) => page.getByRole('menu', { name, exact: true });
    await treeOptions('Canopy options').tap();

    const menu = treeMenu('Canopy options');
    const leaveSpace = menu.getByRole('menuitem', { name: 'Leave Space', exact: true });
    await expect(menu).toBeVisible();
    await expect(leaveSpace).toBeVisible();

    const [menuBox, sortHeadingBox, leaveSpaceBox] = await Promise.all([
      rectOf(menu),
      rectOf(menu.getByText(/^sort rooms$/i)),
      rectOf(leaveSpace),
    ]);

    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: `${SHOTS}/subspace-menu-phone.png` });
      const metrics = {
        ...menuBox,
        sortHeadingTop: sortHeadingBox.top,
        leaveSpaceBottom: leaveSpaceBox.bottom,
      };
      writeFileSync(
        `${SHOTS}/subspace-menu-phone-metrics.json`,
        `${JSON.stringify(metrics, null, 2)}\n`
      );
    }

    await expectInSafeArea(menu, 440, 956);
    for (const box of [sortHeadingBox, leaveSpaceBox]) {
      expect(box.top).toBeGreaterThanOrEqual(Math.max(menuBox.top, 59 + 7));
      expect(box.bottom).toBeLessThanOrEqual(menuBox.bottom);
    }

    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    const checkEnglishLabels = async (spaceMenu: Locator) => {
      await expectFullLine(spaceMenu, 'Show activity times');
      await expectFullLine(spaceMenu, 'Open space to');
      await expectFullLine(spaceMenu, 'Last view');
      await spaceMenu.getByRole('menuitem', { name: 'Add to space', exact: true }).tap();
      await expectFullLine(spaceMenu, 'Add Existing Sub-space');
      await expectInSafeArea(spaceMenu, 440, 956);
      await page.keyboard.press('Escape');
      await expect(spaceMenu).toBeHidden();
    };
    await test.step('tree options: English labels fit', () => checkEnglishLabels(menu));
    await test.step('focused header: English labels fit', async () => {
      await drawer.getByRole('button', { name: 'Space Options', exact: true }).tap();
      await checkEnglishLabels(page.getByRole('menu', { name: 'Space Options', exact: true }));
    });
    await test.step('rail: English labels fit', async () => {
      await touch(groveButton, [{ type: 'start' }, { type: 'wait', ms: 700 }, { type: 'end' }]);
      await checkEnglishLabels(page.getByRole('menu').filter({ hasText: 'Space Settings' }));
    });

    await page.setViewportSize({ width: 320, height: 640 });
    await cdp.send('Emulation.setSafeAreaInsetsOverride', {
      insets: { top: 59, right: 12, bottom: 34, left: 12 },
    });
    for (const [language, options, value] of [
      ['de', 'Optionen für Canopy', 'Letzte Ansicht'],
      ['ru', 'Параметры Canopy', 'Последний экран'],
      ['ar', /^خيارات \u2068?Canopy\u2069?$/, 'آخر عرض'],
    ] as const) {
      await test.step(`${language}: the opening page value fits and the leading icon follows direction`, async () => {
        await page.evaluate((locale) => localStorage.setItem('i18nextLng', locale), language);
        await page.reload();
        const rtl = language === 'ar';
        await expect(page.locator('html')).toHaveAttribute('dir', rtl ? 'rtl' : 'ltr');
        await expect(menuButton).toBeVisible();
        if ((await menuButton.getAttribute('aria-expanded')) !== 'true') await menuButton.tap();
        await expect(drawer).toBeVisible();
        await treeOptions(options).tap();
        const localizedMenu = treeMenu(options);
        await expectInSafeArea(localizedMenu, 320, 640, 12);
        const opening = localizedMenu.getByRole('menuitem', { name: new RegExp(value) });
        await expect(opening).toBeVisible();
        const summary = opening.getByText(value, { exact: true });
        const metrics = await summary.evaluate((element) => {
          const row = element.closest('[role="menuitem"]')!;
          const icon = row.querySelector('[data-directional]')!;
          const range = document.createRange();
          range.selectNodeContents(element);
          const rects = [...range.getClientRects()];
          const { left, right } = row.getBoundingClientRect();
          return {
            lines: rects.length,
            clipped: rects.some((rect) => rect.left < left - 1 || rect.right > right + 1),
            transform: getComputedStyle(icon).transform,
            leading: icon.getBoundingClientRect().x > element.getBoundingClientRect().x,
          };
        });
        expect(metrics.clipped).toBe(false);
        expect(metrics.leading).toBe(rtl);
        expect(metrics.transform).toBe(rtl ? 'matrix(-1, 0, 0, 1, 0, 0)' : 'none');
        // At 320px the 40%-wide value column fits the German label, but Russian still wraps.
        if (language === 'de') expect(metrics.lines).toBe(1);
        if (language === 'ru') expect(metrics.lines).toBeGreaterThan(1);
      });
    }
  } finally {
    await context.close();
  }
});
