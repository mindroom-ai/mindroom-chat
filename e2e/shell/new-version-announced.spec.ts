import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { previewBuildDir, serveBuild } from '../helpers/staticBuildServer';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';
import { putPhoneDrawerAway } from '../helpers/phoneDrawer';
import { MOBILE_MAX_WIDTH } from '../../src/app/lib/screenBreakpoints';

// A deployment while the app is open (L7-F018). A page that already loaded every part it uses has
// nothing fail to load, and said nothing until the person reloaded on their own. The page must
// offer the new version once it is shown again (or comes back online, or after its five-minute
// check). Served from the production build of scripts/e2e-slot.sh --preview by a static server
// whose version.json the test changes, as a deployment does. Runs in Chromium and, when
// PLAYWRIGHT_WEBKIT_EXECUTABLE names Playwright's WebKit, in WebKit, against the disposable
// homeserver.
const PASSWORD = 'new-version-announced-password';
const RUN = Date.now().toString(36);
const isPhone = (page: Page) => (page.viewportSize()?.width ?? 0) <= MOBILE_MAX_WIDTH;

test.use({ viewport: { width: 1280, height: 800 }, launchOptions: CHROMIUM_WITH_SCROLLBARS });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.skip(!previewBuildDir(), 'Needs the production build of scripts/e2e-slot.sh --preview');
});

const deployment = { version: undefined as string | undefined };

type Box = { x: number; y: number; width: number; height: number };

/** Saves a screenshot as `<name>.png` when CONNECTION_STATE_SHOTS names a directory. */
const shot = async (page: Page, name: string) => {
  const directory = process.env.CONNECTION_STATE_SHOTS;
  if (directory) await page.screenshot({ path: `${directory}/${name}.png` });
};

/** What the notice is placed against: the room list on a desktop, the top bar on a phone. */
const anchorOf = (page: Page) =>
  isPhone(page) ? page.locator('[data-phone-top-bar]') : page.getByTestId('resizable-page-nav');

/**
 * The notice is a card floating over the page, which stays where it was: inside the room list at
 * its foot on a desktop, right below the top bar on a phone, with nothing painted over it.
 */
const floatsInItsPlace = async (page: Page, anchorBefore: Box) => {
  const phone = isPhone(page);
  const card = page.locator('[data-new-version-card]');
  await expect(card).toHaveAttribute('data-new-version-card', phone ? 'page' : 'list');
  // Measured once it has come in.
  await card.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished))
  );
  const anchor = await anchorOf(page).boundingBox();
  const box = await card.boundingBox();
  if (!anchor || !box) throw new Error('the notice card or what it is placed against has no size');
  expect(anchor).toEqual(anchorBefore);
  if (phone) {
    expect(box.y).toBeGreaterThanOrEqual(anchor.y + anchor.height);
    expect(box.y).toBeLessThan(anchor.y + anchor.height + 24);
  } else {
    expect(box.x).toBeGreaterThanOrEqual(anchor.x);
    expect(box.x + box.width).toBeLessThanOrEqual(anchor.x + anchor.width);
    expect(box.y + box.height).toBeLessThanOrEqual(anchor.y + anchor.height);
    expect(anchor.y + anchor.height - (box.y + box.height)).toBeLessThan(32);
  }
  // Once a phone's drawer has slid away, nothing covers it.
  await expect
    .poll(() =>
      card.evaluate((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        const hit = document.elementFromPoint(x + width / 2, y + height / 2);
        return hit !== null && element.contains(hit);
      })
    )
    .toBe(true);
};

/**
 * In the page's notice place (a phone's), a sync status comes under the card: the card stays where
 * it is while the pill shows and after it has gone, and the two never overlap.
 */
const staysPutUnderTheSyncPill = async (page: Page) => {
  const card = page.locator('[data-new-version-card]');
  const pill = page.getByTestId('client-sync-status');
  const before = await card.boundingBox();
  const unreachable = `${HOMESERVER}/**`;
  await page.context().route(unreachable, (route) => route.abort('internetdisconnected'));
  await expect(pill).toContainText('Connection Lost!', { timeout: 60_000 });
  await pill.evaluate((element) =>
    Promise.all(element.getAnimations().map((animation) => animation.finished))
  );
  const during = await card.boundingBox();
  const under = await pill.boundingBox();
  if (!before || !during || !under) throw new Error('the card or the pill has no size');
  expect(during).toEqual(before);
  expect(under.y).toBeGreaterThanOrEqual(during.y + during.height);
  await page.context().unroute(unreachable);
  await expect(pill).toHaveCount(0, { timeout: 60_000 });
  expect(await card.boundingBox()).toEqual(before);
};

const announcesTheNewVersion = async (page: Page, browserName: string) => {
  const user = await registerDisposableUser(`newver_${browserName}_${RUN}`, PASSWORD);
  await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
  const notice = page.getByText('A new version of MindRoom is available.');
  // The page's own build: nothing to announce, also when it is shown again.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForTimeout(2_000);
  await expect(notice).toHaveCount(0);

  const anchorBefore = await anchorOf(page).boundingBox();
  if (!anchorBefore) throw new Error('no room list or top bar to place the notice against');

  deployment.version = `deployment-${browserName}-${RUN}`;
  const published = page.waitForResponse(
    (response) => new URL(response.url()).pathname === '/version.json'
  );
  // The person comes back to the tab.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await published;
  if (isPhone(page)) {
    // A phone's drawer, out on a section's own page, covers the page: the notice found meanwhile
    // waits, and comes in once the drawer has gone.
    await page.waitForTimeout(1_000);
    await expect(page.locator('[data-new-version-card]')).toHaveCount(0);
    await putPhoneDrawerAway(page);
  }
  await expect(notice).toBeVisible({ timeout: 15_000 });
  const reload = page.getByRole('button', { name: 'Reload' });
  await expect(reload).toBeVisible();
  await floatsInItsPlace(page, anchorBefore);
  if (isPhone(page)) {
    const copy = (await notice.boundingBox())!;
    const action = (await reload.boundingBox())!;
    expect(copy.y + copy.height / 2).toBeCloseTo(action.y + action.height / 2, 0);
    expect((await page.locator('[data-new-version-card]').boundingBox())!.height).toBeLessThan(96);
  }
  await shot(page, `new-version-${browserName}`);
  if (isPhone(page)) await staysPutUnderTheSyncPill(page);
};

const withDeployment = async (run: (origin: string) => Promise<void>) => {
  deployment.version = undefined;
  const server = await serveBuild(previewBuildDir()!, {
    publishedVersion: () => deployment.version,
  });
  try {
    await run(server.origin);
  } finally {
    await server.close();
  }
};

test('a deployment is announced when the page is shown again (Chromium)', async ({
  browser,
  browserName,
}) => {
  test.setTimeout(180_000);
  await withDeployment(async (origin) => {
    const context = await browser.newContext({ baseURL: origin });
    try {
      await announcesTheNewVersion(await context.newPage(), browserName);
    } finally {
      await context.close();
    }
  });
});

test('a deployment is announced when the page is shown again (Chromium phone)', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  await withDeployment(async (origin) => {
    const context = await browser.newContext({
      baseURL: origin,
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    try {
      await announcesTheNewVersion(await context.newPage(), 'chromiumphone');
    } finally {
      await context.close();
    }
  });
});

test('a deployment is announced when the page is shown again (WebKit)', async () => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  test.setTimeout(180_000);
  await withDeployment((origin) =>
    onWebKitPage(
      { viewport: { width: 390, height: 844 }, hasTouch: true, baseURL: origin },
      (page) => announcesTheNewVersion(page, 'webkit')
    )
  );
});
