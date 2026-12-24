import { expect, type Page, test } from '@playwright/test';
import {
  DEFAULT_RECENTLY_OPENED_PANEL_HEIGHT,
  getRecentlyOpenedPanelHeightStoreKey,
  MIN_RECENTLY_OPENED_PANEL_HEIGHT,
  RECENTLY_OPENED_PANEL_RESERVED_HEIGHT,
} from '../../src/app/preferences/recentlyOpenedPanelHeight';
import { getRoomThreadFilterStorageKey } from '../../src/app/threads/overview/roomThreadFilterState';
import {
  DISPOSABLE_HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { expectCompactCardCount } from '../helpers/compactCards';
import { bounds, measureHitAreas } from '../helpers/hitAreas';
import { raisedTouchConflicts } from '../helpers/raisedTouchLayers';
import { openPaletteHistory, paletteHistoryThread } from '../helpers/paletteShortcut';
import { openThreadsCategory } from '../helpers/threadsCategory';
import { loginWithPassword, waitForLoggedInShell } from '../helpers/auth';
import {
  attachBrowserDiagnostics,
  expectNoUnexpectedBrowserDiagnostics,
} from '../helpers/browserDiagnostics';
import {
  addRoomToSpace,
  createDefaultThreadFilterState,
  createPrivateSpace,
  createThreadFixture,
  seedRoomOverviewState,
  sendStateEvent,
  setAccountData,
  type ThreadFixture,
} from '../helpers/matrix';

const RUN = Date.now().toString(36);
const PASSWORD = 'live-threads-spec';
const SPACE_NAME = 'Planning Board';

const textFits = (node: Element) => node.scrollWidth <= node.clientWidth;

type ViewportFixture = {
  height: number;
  label: string;
  width: number;
};

const VIEWPORTS: ViewportFixture[] = [
  { label: 'desktop', width: 1440, height: 900 },
  { label: 'desktop-short', width: 1024, height: 480 },
  { label: 'tablet', width: 768, height: 1024 },
  { label: 'mobile-wide', width: 480, height: 800 },
  { label: 'mobile-narrow', width: 360, height: 640 },
];

const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const getThreadButton = (page: Page, rootBody: string) =>
  page.getByTestId('thread-nav-list').getByRole('button', {
    name: new RegExp(`Open thread: ${escapeRegex(rootBody)}`, 'i'),
  });

const getRecentlyOpenedThreadButton = (page: Page, rootBody: string) =>
  page.getByTestId('recently-opened-nav-list').getByRole('button', {
    name: new RegExp(`Open thread: ${escapeRegex(rootBody)}`, 'i'),
  });

const getRoomsCategoryButton = (page: Page) => page.locator('button[data-category-id="home|room"]');

const getThreadsCategoryButton = (page: Page) =>
  page.locator('button[data-category-id="mindroom|threads"]');

const getRecentlyOpenedCategoryButton = (page: Page) =>
  page.locator('button[data-category-id="mindroom|recently-opened"]');

const liveResizeHandle = (page: Page) => page.getByTestId('live-threads-resize-handle');
const dock = (page: Page) => page.getByTestId('live-threads-dock');

const seedRecentThreadsState = async ({
  page,
  userId,
  fixtures,
  openedAtBase = Date.now(),
}: {
  page: Page;
  userId: string;
  fixtures: ThreadFixture[];
  openedAtBase?: number;
}) => {
  const entries = fixtures.map((fixture, index) => ({
    roomId: fixture.roomId,
    threadId: fixture.rootId,
    openedAt: openedAtBase - index,
    summaryText: fixture.rootBody,
  }));

  await page.evaluate(
    ({ nextUserId, nextEntries }) => {
      localStorage.setItem(
        `recentThreads:${nextUserId}`,
        JSON.stringify({ v: 1, entries: nextEntries })
      );
    },
    { nextUserId: userId, nextEntries: entries }
  );
};

const seedExistingNavState = async (page: Page, userId: string) => {
  await page.evaluate((nextUserId) => {
    localStorage.setItem(
      `closedNavCategories${nextUserId}`,
      JSON.stringify(['test|unrelated-category'])
    );
  }, userId);
};

const waitForThreadEntries = async (page: Page, fixtures: ThreadFixture[]) => {
  await Promise.all(
    fixtures.map((fixture) =>
      expect(getThreadButton(page, fixture.rootBody)).toBeVisible({ timeout: 30_000 })
    )
  );
};

const waitForRecentlyOpenedEntries = async (page: Page, fixtures: ThreadFixture[]) => {
  await Promise.all(
    fixtures.map((fixture) =>
      expect(getRecentlyOpenedThreadButton(page, fixture.rootBody)).toBeVisible({
        timeout: 30_000,
      })
    )
  );
};

type RecentlyOpenedRowMetrics = {
  dividerContent: string;
  dividerHeight: string;
  dividerLeft: string;
  dividerRight: string;
  dividerTop: string;
  height: number;
  marginTop: string;
  top: number;
};

const readRecentlyOpenedRowMetrics = async (page: Page): Promise<RecentlyOpenedRowMetrics[]> =>
  page
    .getByTestId('recently-opened-nav-list')
    .getByRole('button', { name: /^Open thread:/i })
    .evaluateAll((buttons) =>
      buttons.map((button) => {
        const row = button.parentElement;
        if (!row) throw new Error('Recently Opened row is unavailable');

        const bounds = row.getBoundingClientRect();
        const rowStyle = getComputedStyle(row);
        const dividerStyle = getComputedStyle(row, '::before');
        return {
          dividerContent: dividerStyle.content,
          dividerHeight: dividerStyle.height,
          dividerLeft: dividerStyle.left,
          dividerRight: dividerStyle.right,
          dividerTop: dividerStyle.top,
          height: bounds.height,
          marginTop: rowStyle.marginTop,
          top: bounds.top,
        };
      })
    );

const expectRecentlyOpenedRowGrouping = async (page: Page, expectedRowCount: number) => {
  await expect
    .poll(async () => (await readRecentlyOpenedRowMetrics(page)).length)
    .toBe(expectedRowCount);

  const rows = await readRecentlyOpenedRowMetrics(page);
  expect.soft(rows[0]!.marginTop).toBe('0px');
  expect.soft(rows[0]!.dividerContent).toBe('none');
  expect.soft(rows[0]!.height).toBe(38);

  for (let index = 1; index < rows.length; index += 1) {
    const previousRow = rows[index - 1]!;
    const row = rows[index]!;
    expect.soft(row.top - previousRow.top).toBe(42);
    expect.soft(row.top - (previousRow.top + previousRow.height)).toBe(4);
    expect.soft(row.height).toBe(38);
    expect.soft(row.marginTop).toBe('4px');
    expect.soft(row.dividerContent).toBe('""');
    expect.soft(row.dividerHeight).toBe('1px');
    expect.soft(row.dividerTop).toBe('-2px');
    expect.soft(row.dividerLeft).toBe('8px');
    expect.soft(row.dividerRight).toBe('12px');
  }

  expect(rows.filter((row) => row.dividerContent === '""')).toHaveLength(
    Math.max(0, rows.length - 1)
  );
};

const expectDockAtViewportBottom = async (page: Page, viewportHeight: number) => {
  await expect
    .poll(async () => {
      const bounds = await dock(page).boundingBox();
      if (!bounds) return Number.POSITIVE_INFINITY;
      return Math.abs(bounds.y + bounds.height - viewportHeight);
    })
    .toBeLessThanOrEqual(1);
};

const expectExpandedDockSize = async (
  page: Page,
  viewportHeight: number,
  expectedHeight?: number
) => {
  if (expectedHeight !== undefined) {
    await expect
      .poll(async () => {
        const bounds = await dock(page).boundingBox();
        if (!bounds) return Number.POSITIVE_INFINITY;
        return Math.abs(bounds.height - expectedHeight);
      })
      .toBeLessThanOrEqual(1);
  }
  await expect
    .poll(async () => {
      const bounds = await dock(page).boundingBox();
      if (!bounds) return Number.POSITIVE_INFINITY;
      return bounds.height;
    })
    .toBeLessThanOrEqual(viewportHeight - RECENTLY_OPENED_PANEL_RESERVED_HEIGHT + 1);
};

const dragDock = async (page: Page, deltaY: number, viewportHeight: number) => {
  const panelBounds = await dock(page).boundingBox();
  const handleBounds = await liveResizeHandle(page).boundingBox();
  if (!panelBounds || !handleBounds) {
    throw new Error('Live threads resize target is unavailable');
  }

  await page.mouse.move(
    handleBounds.x + handleBounds.width / 2,
    handleBounds.y + handleBounds.height / 2
  );
  await page.mouse.down();
  await page.mouse.move(
    handleBounds.x + handleBounds.width / 2,
    handleBounds.y + handleBounds.height / 2 + deltaY,
    { steps: 4 }
  );
  await page.mouse.up();

  await expect
    .poll(async () => {
      const resizedBounds = await dock(page).boundingBox();
      if (!resizedBounds) return 0;
      return deltaY < 0
        ? resizedBounds.height - panelBounds.height
        : panelBounds.height - resizedBounds.height;
    })
    .toBeGreaterThan(0);
  await expectExpandedDockSize(page, viewportHeight);
  return (await dock(page).boundingBox())!.height;
};

const expectCollapsedDockVisible = async (page: Page, viewportHeight: number) => {
  await expect
    .poll(async () => {
      const bounds = await getThreadsCategoryButton(page).boundingBox();
      if (!bounds) return Number.POSITIVE_INFINITY;
      return Math.max(0, bounds.y + bounds.height - viewportHeight);
    })
    .toBeLessThanOrEqual(1);
};

const prepareThreadFixtures = async (threadCount: number, label: string) => {
  const homeserver = DISPOSABLE_HOMESERVER;
  const session = await registerDisposableUser(
    `live_threads_${label.replaceAll('-', '_')}_${RUN}`,
    PASSWORD
  );
  const { username, password } = session;
  await setAccountData(
    homeserver,
    session.accessToken,
    session.userId,
    'io.mindroom.client.sidebar_folds',
    { version: 1, folds: {} }
  );
  const stamp = Date.now();
  const fixtures: ThreadFixture[] = [];

  for (let index = 0; index < threadCount; index += 1) {
    const roomName = `ISSUE-073 ${index} ${stamp}`;
    fixtures.push(
      await createThreadFixture(homeserver, session.accessToken, {
        name: roomName,
        topic: 'Regression fixture for persistent thread navigation coverage.',
        rootBody: `ISSUE-073 thread nav root ${index} ${stamp}`,
        replyBody: `ISSUE-073 thread nav reply ${index} ${stamp}`,
        txnPrefix: 'issue-073',
      })
    );
  }

  const spaceId = await createPrivateSpace(homeserver, session.accessToken, {
    name: SPACE_NAME,
    topic: 'Regression fixture for persistent Recently Opened placement.',
  });
  const subspace = await createPrivateSpace(homeserver, session.accessToken, {
    name: 'Project team',
  });
  await addRoomToSpace(homeserver, session.accessToken, spaceId, subspace);
  await addRoomToSpace(homeserver, session.accessToken, subspace, fixtures[0]!.roomId);

  return { fixtures, homeserver, password, session, spaceId, username };
};

test.describe('persistent thread navigation', () => {
  test.beforeEach(async () => {
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${DISPOSABLE_HOMESERVER}`);
  });

  test('keeps the localized outside count visible in a 200px panel', async ({ page }) => {
    const { homeserver, password, spaceId, username } = await prepareThreadFixtures(2, 'count');
    await loginWithPassword(page, { homeserver, username, password });
    await page.evaluate(() => localStorage.setItem('i18nextLng', 'pt'));
    await page.goto(`/${encodeURIComponent(spaceId)}/`);
    const panel = page.getByTestId('resizable-page-nav');
    await panel.locator('[role="separator"][aria-orientation="vertical"]').press('Home');
    await expect(panel).toHaveCSS('width', '200px');
    const outsideTitle = 'Abertos em outros lugares';
    const outside = dock(page).getByRole('link', {
      name: `${outsideTitle} 1`,
      exact: true,
    });
    const title = outside.getByText(outsideTitle, { exact: true });
    await expect
      .poll(() => title.evaluate(textFits), 'the localized title exceeds its available width')
      .toBe(false);
    const digitIsHittable = await outside.getByText(/1$/).evaluate((label) => {
      const text = label.lastChild!;
      const end = text.textContent!.length;
      const range = document.createRange();
      range.setStart(text, end - 1);
      range.setEnd(text, end);
      const { right, top, height, width } = range.getBoundingClientRect();
      return width > 0 && label.contains(document.elementFromPoint(right - 1, top + height / 2));
    });
    expect(digitIsHittable, 'the rendered digit is not clipped').toBe(true);
  });

  test('keeps two-line rows grouped at a 42px pitch with dividers only between entries', async ({
    page,
  }) => {
    test.slow();

    const diagnostics = attachBrowserDiagnostics(page);
    const { fixtures, homeserver, password, session, username } = await prepareThreadFixtures(
      2,
      'geometry'
    );
    await setAccountData(
      homeserver,
      session.accessToken,
      session.userId,
      'io.mindroom.settings',
      {}
    );

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await seedExistingNavState(page, session.userId);
    await loginWithPassword(page, { homeserver, username, password });

    for (const fixture of fixtures) {
      await seedRoomOverviewState({ page, roomId: fixture.roomId, userId: session.userId });
    }
    const now = Date.now();
    await page.clock.setFixedTime(now);
    await seedRecentThreadsState({
      page,
      userId: session.userId,
      fixtures,
      openedAtBase: now - 35_000,
    });

    await page.goto('/direct/');
    await waitForLoggedInShell(page);
    await getRecentlyOpenedCategoryButton(page).click();
    await waitForRecentlyOpenedEntries(page, fixtures);
    await expectRecentlyOpenedRowGrouping(page, 2);

    await seedRecentThreadsState({
      page,
      userId: session.userId,
      fixtures: fixtures.slice(0, 1),
      openedAtBase: now - 35_000,
    });
    await page.reload();
    await waitForLoggedInShell(page);
    await waitForRecentlyOpenedEntries(page, fixtures.slice(0, 1));
    await expectRecentlyOpenedRowGrouping(page, 1);

    await expectNoUnexpectedBrowserDiagnostics(
      diagnostics,
      'issue133-recently-opened-row-grouping'
    );
  });

  test.describe('short landscape Space', () => {
    test.use({ viewport: { width: 667, height: 320 }, hasTouch: true, isMobile: true });

    test('keeps Live threads, outside work and rooms reachable', async ({ page }) => {
      test.slow();
      const { fixtures, homeserver, password, session, spaceId, username } =
        await prepareThreadFixtures(3, 'landscape');
      await addRoomToSpace(homeserver, session.accessToken, spaceId, fixtures[1]!.roomId);
      await loginWithPassword(page, { homeserver, username, password });
      const nav = page.getByRole('navigation', { name: SPACE_NAME, exact: true });
      const live = getThreadButton(page, fixtures[0]!.rootBody);
      const room = nav.getByRole('link', { name: /^ISSUE-073 1 / });
      const outside = dock(page).getByRole('link', { name: 'Open elsewhere 1', exact: true });
      const key = getRecentlyOpenedPanelHeightStoreKey(session.userId);
      const sizes = [
        { height: DEFAULT_RECENTLY_OPENED_PANEL_HEIGHT, zoom: 100 },
        { height: MIN_RECENTLY_OPENED_PANEL_HEIGHT, zoom: 100 },
        { height: MIN_RECENTLY_OPENED_PANEL_HEIGHT, zoom: 50 },
        { height: MIN_RECENTLY_OPENED_PANEL_HEIGHT, zoom: 150 },
      ];
      for (const size of sizes) {
        // eslint-disable-next-line no-await-in-loop
        await test.step(`${size.height}px dock preference at ${size.zoom}% zoom`, async () => {
          await page.evaluate(
            ({ height, zoom, storageKey }) => {
              localStorage.setItem(storageKey, String(height));
              const settings = JSON.parse(localStorage.getItem('settings') ?? '{}') as object;
              localStorage.setItem('settings', JSON.stringify({ ...settings, pageZoom: zoom }));
            },
            { ...size, storageKey: key }
          );
          await page.goto(`/${encodeURIComponent(spaceId)}/`);
          if (size.zoom === 50) {
            await expect
              .poll(() => page.evaluate(() => document.documentElement.style.fontSize))
              .toBe('50%');
          } else {
            await expect(page.locator('html')).toHaveCSS(
              'font-size',
              `${(16 * size.zoom) / 100}px`
            );
          }
          await expect(live).toBeAttached({ timeout: 30_000 });
          await live.scrollIntoViewIfNeeded();
          await live.tap({ trial: true });
          const liveBox = await bounds(live);
          const scaledRow = (36 * size.zoom) / 100;
          expect.soft(liveBox.height, 'Live thread row').toBeCloseTo(Math.max(24, scaledRow), 0);
          expect.soft(liveBox.width).toBeGreaterThanOrEqual(44);
          await expect
            .poll(() =>
              live.evaluate((row) => {
                const { left, width, top, bottom } = row.getBoundingClientRect();
                // Probe the title side, away from the intentionally overlaid row actions.
                const x = left + width / 4;
                const owns = (y: number) => row.contains(document.elementFromPoint(x, y));
                return [top - 3, top + 3, bottom - 3, bottom + 3].map(owns);
              })
            )
            .toEqual([false, true, true, false]);
          await outside.tap({ trial: true });
          expect
            .soft((await bounds(outside)).height, 'Open elsewhere link')
            .toBeCloseTo(Math.max(44, scaledRow), 0);
          await room.tap({ trial: true });
        });
      }

      await test.step('rooms remain reachable after the last scoped Live thread is resolved', async () => {
        await page.evaluate(() => localStorage.setItem('i18nextLng', 'de'));
        await page.reload();
        await expect(liveResizeHandle(page)).toBeAttached();
        await Promise.all(
          fixtures
            .slice(0, 2)
            .map(({ roomId, rootId }) =>
              sendStateEvent(
                homeserver,
                session.accessToken,
                roomId,
                'com.mindroom.thread.tags',
                JSON.stringify([rootId, 'resolved']),
                { set_by: session.userId, set_at: new Date().toISOString() }
              )
            )
        );
        await expect(page.getByTestId('thread-nav-list')).toHaveText(
          'Hier gibt es keine aktiven Threads für dich.'
        );
        await expect(liveResizeHandle(page)).toHaveCount(0);
        await dock(page).getByRole('link', { name: 'Anderswo offen 1', exact: true }).click({
          trial: true,
          timeout: 8_000,
        });
        await room.click({ trial: true, timeout: 8_000 });
        await expect(room).toBeInViewport({ ratio: 0.9 });
        await page.evaluate(() => localStorage.setItem('i18nextLng', 'en'));
      });

      await test.step('compact folds do not take taps from their neighbours', async () => {
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto('/home/');
        expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
        await dock(page).getByRole('button', { name: 'Group', exact: true }).click();
        const liveGroup = dock(page).getByRole('button', { name: /^Open · / });
        const spaces = page.locator('button[data-category-id="home|spaces"]');
        const folds = [
          ['Outside spaces', getRoomsCategoryButton(page)],
          ['Spaces', spaces],
          ['Open', liveGroup],
        ] as const;
        for (const [name, button] of folds) {
          // eslint-disable-next-line no-await-in-loop
          await test.step(`the ${name} fold keeps taps inside its bounds`, async () => {
            if ((await button.getAttribute('aria-expanded')) === 'true') await button.click();
            await expect(button).toHaveAttribute('aria-expanded', 'false');
            await expect
              .poll(() =>
                button.evaluate((element, flush) => {
                  const { left, width, top, bottom } = element.getBoundingClientRect();
                  const hits = (y: number) =>
                    element.contains(document.elementFromPoint(left + width / 2, y));
                  // Check each Home fold's own edges, not a point within its gap to the next fold.
                  return (
                    hits(top + 1) &&
                    hits(bottom - 1) &&
                    (!flush || (!hits(top - 2) && !hits(bottom + 2)))
                  );
                }, button === liveGroup)
              )
              .toBe(true);
          });
        }
      });

      await test.step('Home header buttons reach the middle of their gaps folded and expanded', async () => {
        // At default zoom, the 32px action buttons need the extra hit area across the gap.
        await page.evaluate(() => {
          const settings = JSON.parse(localStorage.getItem('settings') ?? '{}') as object;
          localStorage.setItem('settings', JSON.stringify({ ...settings, pageZoom: 100 }));
        });
        await page.reload();
        const home = page.getByRole('navigation', { name: 'Home', exact: true });
        const names = ['Outside spaces', 'Add rooms', 'Spaces', 'New Space'];
        const controls = new Set(names.map((name) => `button "${name}"`));
        const expectHeaderHitAreas = async () => {
          await Promise.all(
            names.map((name) =>
              expect(home.getByRole('button', { name, exact: true })).toBeInViewport()
            )
          );
          const { misses } = await measureHitAreas(page);
          expect(misses.filter(({ control }) => controls.has(control))).toEqual([]);
          expect(await raisedTouchConflicts(page)).toEqual([]);
        };
        const outsideSpaces = getRoomsCategoryButton(page);
        const spaces = page.locator('button[data-category-id="home|spaces"]');
        await expect(outsideSpaces).toHaveAttribute('aria-expanded', 'false');
        await expect(spaces).toHaveAttribute('aria-expanded', 'false');
        await expectHeaderHitAreas();
        await outsideSpaces.tap();
        await spaces.tap();
        await expect(outsideSpaces).toHaveAttribute('aria-expanded', 'true');
        await expect(spaces).toHaveAttribute('aria-expanded', 'true');
        await expectHeaderHitAreas();

        const options = page.getByRole('button', { name: `${SPACE_NAME} options`, exact: true });
        const spaceHeader = home.getByRole('heading').filter({ has: options });
        await expect(options).toBeInViewport();
        const [headerBox, optionsBox] = await Promise.all([
          spaceHeader.boundingBox(),
          options.boundingBox(),
        ]);
        expect(optionsBox!.y).toBeCloseTo(headerBox!.y, 1);
        expect(optionsBox!.height).toBeCloseTo(headerBox!.height, 1);

        await page.setViewportSize({ width: 390, height: 340 });
        const agents = home.getByRole('tab', { name: /^Agents/ });
        await expect
          .poll(() =>
            agents.evaluate((tab) => {
              const scroller = tab.closest('[data-page-scroll-header]')!.parentElement!;
              const action = scroller.querySelector('[data-home-room-action="new-space"]')!;
              const centerY = (element: Element) => {
                const { top, height } = element.getBoundingClientRect();
                return top + height / 2;
              };
              scroller.scrollTop += centerY(action) - centerY(tab);
              const { left, width, top, bottom } = action.getBoundingClientRect();
              const x = left + width / 2;
              const y = centerY(tab);
              const tabBox = tab.getBoundingClientRect();
              return {
                overlaps: y >= top && y < bottom && x >= tabBox.left && x < tabBox.right,
                tabOwnsTap: tab.contains(document.elementFromPoint(x, y)),
              };
            })
          )
          .toEqual({ overlaps: true, tabOwnsTap: true });
      });
    });
  });

  for (const viewport of VIEWPORTS) {
    test(`keeps the Live dock and history reachable at ${viewport.width}x${viewport.height}`, async ({
      page,
    }) => {
      test.setTimeout(120_000);
      const diagnostics = attachBrowserDiagnostics(page);
      const threadCount =
        viewport.label === 'desktop'
          ? 14
          : viewport.label === 'mobile-narrow' || viewport.label === 'desktop-short'
            ? 12
            : 2;
      const { fixtures, homeserver, password, session, spaceId, username } =
        await prepareThreadFixtures(threadCount, viewport.label);
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      await page.goto('/');
      await seedExistingNavState(page, session.userId);
      await loginWithPassword(page, { homeserver, username, password });
      await seedRecentThreadsState({ page, userId: session.userId, fixtures });
      await page.goto('/home/');
      await waitForLoggedInShell(page);

      const roomsCategory = page.getByTestId('room-nav-category');
      const liveToggle = getThreadsCategoryButton(page);
      const liveList = page.getByTestId('thread-nav-list');
      const expectHistory = async () => {
        await openPaletteHistory(page);
        for (const fixture of fixtures) {
          await expect(paletteHistoryThread(page, fixture.roomId, fixture.rootId)).toContainText(
            fixture.rootBody
          );
        }
        await page.keyboard.press('Escape');
      };
      await expect(roomsCategory).toBeVisible();
      await expect(liveToggle).toHaveText('Live threads');
      await expect(liveToggle).toHaveAttribute('aria-expanded', 'true');
      if (viewport.label === 'desktop') {
        const title = liveToggle.getByText('Live threads', { exact: true });
        await expect.poll(() => title.evaluate(textFits), 'Live title is not clipped').toBe(true);
        await Promise.all(
          ['Group', 'For me'].map(async (name) => {
            const toggle = dock(page).getByRole('button', { name, exact: true });
            const label = toggle.getByText(name, { exact: true });
            await expect(label).toBeVisible();
            await expect.poll(() => label.evaluate(textFits)).toBe(true);
            const [headingBox, toggleBox] = await Promise.all([
              liveToggle.boundingBox(),
              toggle.boundingBox(),
            ]);
            expect(
              Math.abs(
                headingBox!.y + headingBox!.height / 2 - (toggleBox!.y + toggleBox!.height / 2)
              ),
              `${name} is on the Live threads title row`
            ).toBeLessThanOrEqual(1);
          })
        );
      } else if (viewport.label.startsWith('mobile')) {
        const drawer = page.locator('#phone-nav-drawer');
        const label = dock(page).getByText('For me', { exact: true });
        const tabs = drawer.getByRole('tablist', { name: 'Home lists' });
        await expect(label).toBeVisible();
        const [drawerBox, tabsBox, labelBox] = await Promise.all([
          drawer.boundingBox(),
          tabs.boundingBox(),
          label.boundingBox(),
        ]);
        const tabInset = drawerBox!.x + drawerBox!.width - tabsBox!.x - tabsBox!.width;
        const labelInset = drawerBox!.x + drawerBox!.width - labelBox!.x - labelBox!.width;
        expect
          .soft(labelInset, 'For me respects the tab strip end inset')
          .toBeGreaterThanOrEqual(tabInset - 1);
      }
      await waitForThreadEntries(page, fixtures);
      expect(
        await roomsCategory.evaluate((rooms) => {
          const nav = rooms.closest('nav');
          const live = nav?.querySelector('[data-testid="live-threads-dock"]');
          const scroll = rooms.closest('[data-y-scrollbar-width]');
          return (
            !!live &&
            !!scroll &&
            !scroll.contains(live) &&
            !!(rooms.compareDocumentPosition(live) & Node.DOCUMENT_POSITION_FOLLOWING)
          );
        })
      ).toBe(true);
      await expectHistory();
      await expectDockAtViewportBottom(page, viewport.height);
      await expectExpandedDockSize(
        page,
        viewport.height,
        viewport.label === 'desktop' || viewport.label === 'mobile-narrow'
          ? DEFAULT_RECENTLY_OPENED_PANEL_HEIGHT
          : undefined
      );
      let expectedExpandedHeight = (await dock(page).boundingBox())!.height;
      await expect(liveResizeHandle(page)).toHaveAccessibleName('Resize Live threads');
      if (viewport.label === 'desktop') {
        await dragDock(page, 80, viewport.height);
        expectedExpandedHeight = await dragDock(page, -40, viewport.height);
        await liveResizeHandle(page).focus();
        await page.keyboard.press('ArrowUp');
        await expect
          .poll(async () => (await dock(page).boundingBox())!.height)
          .toBeGreaterThan(expectedExpandedHeight);
        await page.keyboard.press('ArrowDown');
        await expectExpandedDockSize(page, viewport.height, expectedExpandedHeight);
        await page.reload();
        await waitForLoggedInShell(page);
        await expect(liveToggle).toHaveAttribute('aria-expanded', 'true');
        await waitForThreadEntries(page, fixtures);
        await expectExpandedDockSize(page, viewport.height, expectedExpandedHeight);
      }
      if (viewport.label === 'desktop-short') {
        const before = await liveResizeHandle(page).getAttribute('aria-valuenow');
        await page.getByRole('tab', { name: 'DMs' }).click();
        await liveResizeHandle(page).press('End');
        const peopleList = page
          .getByRole('tabpanel')
          .locator('xpath=ancestor::*[@data-y-scrollbar-width][1]');
        await expect
          .poll(() =>
            peopleList.evaluate(
              (node) => node.clientHeight - parseFloat(getComputedStyle(node).scrollPaddingTop)
            )
          )
          .toBeGreaterThanOrEqual(64);
        await liveResizeHandle(page).press('Enter');
        await page.getByRole('tab', { name: 'Rooms' }).click();
        expect(
          Number(await liveResizeHandle(page).getAttribute('aria-valuenow'))
        ).toBeLessThanOrEqual(Number(before));
        expectedExpandedHeight = (await dock(page).boundingBox())!.height;
      }
      if (viewport.label === 'mobile-narrow') {
        const oldest = getThreadButton(page, fixtures.at(0)!.rootBody);
        await expect(oldest).not.toBeInViewport();
        await oldest.scrollIntoViewIfNeeded();
        await expect(oldest).toBeInViewport();
        await expect.poll(() => liveList.evaluate((list) => list.scrollTop)).toBeGreaterThan(0);
        const handle = (await liveResizeHandle(page).boundingBox())!;
        const cdp = await page.context().newCDPSession(page);
        const touch = { x: handle.x + handle.width / 2, y: handle.y + handle.height / 2 };
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [touch],
        });
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ ...touch, y: touch.y + 64 }],
        });
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await expect
          .poll(async () => (await dock(page).boundingBox())!.height)
          .toBeLessThan(expectedExpandedHeight);
        expectedExpandedHeight = (await dock(page).boundingBox())!.height;
        await cdp.detach();
      }
      const preferredHeight = await liveResizeHandle(page).getAttribute('aria-valuenow');
      await getRoomsCategoryButton(page).click();
      await expect(getRoomsCategoryButton(page)).toHaveAttribute('aria-expanded', 'false');
      await expect(roomsCategory.getByText(`ISSUE-073 1`, { exact: false })).toHaveCount(0);
      await waitForThreadEntries(page, fixtures);
      await page.screenshot({
        path: test.info().outputPath(`issue073-thread-nav-${viewport.width}.png`),
      });

      if (viewport.label === 'desktop') {
        const oldest = getThreadButton(page, fixtures[0]!.rootBody);
        await oldest.scrollIntoViewIfNeeded();
        const scrollTop = () => liveList.evaluate((list) => list.scrollTop);
        const beforeFold = await scrollTop();
        expect(beforeFold).toBeGreaterThan(0);
        await liveToggle.click();
        await expect(liveList).toHaveCount(0);
        await liveToggle.click();
        await expect.poll(scrollTop).toBeCloseTo(beforeFold, 0);
        await expect(oldest).toBeInViewport();
      }
      await liveToggle.click();
      await expect(liveToggle).toHaveAttribute('aria-expanded', 'false');
      await expect(liveList).toHaveCount(0);
      await expect(liveResizeHandle(page)).toHaveCount(0);
      await expectDockAtViewportBottom(page, viewport.height);
      await expectCollapsedDockVisible(page, viewport.height);
      await expectHistory();
      await page.reload();
      await waitForLoggedInShell(page);
      await expect(getRoomsCategoryButton(page)).toHaveAttribute('aria-expanded', 'false');
      await expect(liveToggle).toHaveAttribute('aria-expanded', 'false');
      await expect(liveList).toHaveCount(0);
      await expect(liveResizeHandle(page)).toHaveCount(0);
      await expectCollapsedDockVisible(page, viewport.height);

      await page.goto(`/${encodeURIComponent(spaceId)}/`);
      await waitForLoggedInShell(page);
      if (viewport.label === 'desktop') {
        const title = page
          .getByRole('navigation', { name: SPACE_NAME, exact: true })
          .getByTitle(SPACE_NAME, { exact: true });
        await expect.poll(() => title.evaluate(textFits), 'Space title is not clipped').toBe(true);
      }
      await expect(liveToggle).toHaveAttribute('aria-expanded', 'false');
      const outsideLink = dock(page).getByRole('link', {
        name: `Open elsewhere ${threadCount - 1}`,
        exact: true,
      });
      await expect(outsideLink).toBeInViewport();
      await expectHistory();
      await liveToggle.click();
      await waitForThreadEntries(page, fixtures.slice(0, 1));
      await expect(liveList.getByRole('button', { name: /^Open thread:/ })).toHaveCount(1);
      await expectDockAtViewportBottom(page, viewport.height);
      await expectExpandedDockSize(page, viewport.height);
      if (viewport.label !== 'desktop-short') {
        // Preferred height is shared even if one scoped row doesn't fill it.
        await expect(liveResizeHandle(page)).toHaveAttribute('aria-valuenow', preferredHeight!);
      }
      if (viewport.label === 'desktop') {
        const storedFilters = [
          [
            getRoomThreadFilterStorageKey(session.userId, 'all-threads'),
            { ...createDefaultThreadFilterState(), freeText: 'unrelated saved query' },
          ],
          [
            getRoomThreadFilterStorageKey(session.userId, spaceId),
            { ...createDefaultThreadFilterState(), sortDirection: 'asc' },
          ],
        ] as const;
        await page.evaluate((filters) => {
          for (const [key, value] of filters) localStorage.setItem(key, JSON.stringify(value));
        }, storedFilters);
        const group = dock(page).getByRole('button', { name: 'Group', exact: true });
        await group.click();
        await expect(group).toHaveAttribute('aria-pressed', 'true');
        const section = liveList.getByRole('region', { name: 'Open', exact: true });
        await expect(section.getByRole('button', { name: 'Open · 1' })).toBeVisible();
        const forMe = dock(page).getByRole('button', { name: 'For me', exact: true });
        await expect(forMe).toHaveAttribute('aria-pressed', 'true');
        await forMe.click();
        await expect(forMe).toHaveAttribute('aria-pressed', 'false');
        const thread = getThreadButton(page, fixtures[0]!.rootBody);
        const spaceUrl = page.url();
        await thread.hover();
        await section.getByRole('button', { name: 'Not for me', exact: true }).click();
        await expect(thread).toHaveCount(0);
        await expect(page).toHaveURL(spaceUrl);
        const notice = page.locator('[data-thread-ignore-undo="true"]');
        await notice.getByRole('button', { name: 'Undo', exact: true }).click();
        await expect(section.getByRole('button', { name: 'Open · 1' })).toBeVisible();
        await expect(thread).toBeVisible();
        await liveToggle.click();
        await expect(liveList).toHaveCount(0);
        await expect(outsideLink).toBeInViewport();
        await outsideLink.click();
        await expect(page).toHaveURL(/\/threads\/?\?needsYouOutside=1/);
        const outsideUrl = page.url();
        const main = page.getByRole('main');
        await expect(main.getByRole('heading', { name: 'Open elsewhere' })).toBeVisible();
        for (const fixture of fixtures.slice(1)) {
          await expect(main.locator(`[data-thread-root-id="${fixture.rootId}"]`)).toBeAttached();
        }
        await expect(main.locator(`[data-thread-root-id="${fixtures[0]!.rootId}"]`)).toHaveCount(0);
        expect(
          await page.evaluate(
            (keys) => keys.map((key) => localStorage.getItem(key)),
            storedFilters.map(([key]) => key)
          )
        ).toEqual(storedFilters.map(([, value]) => JSON.stringify(value)));
        const allThreads = main.getByRole('button', {
          name: `All threads in ${SPACE_NAME}`,
          exact: true,
        });
        await allThreads.click();
        await expect(page).not.toHaveURL(/needsYouOutside/);
        await expect(main.locator(`[data-thread-root-id="${fixtures[0]!.rootId}"]`)).toBeAttached();
        await expect(main.locator(`[data-thread-root-id="${fixtures[1]!.rootId}"]`)).toHaveCount(0);

        // Reuse the same rooms with a long inside List and just one outside thread.
        await Promise.all(
          fixtures
            .slice(1, -1)
            .map(({ roomId }) => addRoomToSpace(homeserver, session.accessToken, spaceId, roomId))
        );
        const list = main.locator('[data-space-threads-list]');
        const insideCount = threadCount - 1;
        const position = () =>
          list.evaluate((el) => ({
            scrollTop: el.scrollTop,
            bottomGap: el.scrollHeight - el.clientHeight - Math.round(el.scrollTop),
            moving: el
              .getAnimations({ subtree: true })
              .some((play) => play.playState === 'running'),
          }));
        const atBottom = { bottomGap: 0, moving: false };
        await expectCompactCardCount(list, insideCount);
        await list.press('End');
        await expect.poll(position).toMatchObject(atBottom);
        const { scrollTop } = await position();
        expect(scrollTop, 'Space List overflows before leaving').toBeGreaterThan(0);

        await dock(page).getByRole('link', { name: 'Open elsewhere 1', exact: true }).click();
        await expect(page).toHaveURL(outsideUrl);
        await expectCompactCardCount(list, 1);
        await allThreads.click();
        await expectCompactCardCount(list, insideCount);
        await expect
          .poll(position, { message: `Space List restores the settled bottom (${scrollTop}px)` })
          .toMatchObject(atBottom);
        await liveToggle.click();
      }

      await page.goto('/direct/');
      await waitForLoggedInShell(page);
      await expect(getRecentlyOpenedCategoryButton(page)).toHaveAttribute('aria-expanded', 'false');
      await getRecentlyOpenedCategoryButton(page).click();
      const directHistory = fixtures.slice(0, 10);
      await waitForRecentlyOpenedEntries(page, directHistory);
      await expect(
        page.getByTestId('recently-opened-nav-list').getByRole('button', { name: /^Open thread:/ })
      ).toHaveCount(directHistory.length);
      if (viewport.label === 'desktop' || viewport.label === 'mobile-narrow') {
        await expect(page.getByTestId('recently-opened-resize-handle')).toHaveAttribute(
          'aria-valuenow',
          preferredHeight!
        );
        await expect
          .poll(
            async () => (await page.getByTestId('recently-opened-nav-panel').boundingBox())!.height
          )
          .toBeCloseTo(expectedExpandedHeight, 0);
      }
      if (viewport.label === 'desktop') {
        await test.step('zooming out does not advertise a height below the saved minimum', async () => {
          await page.evaluate(() => {
            const settings = JSON.parse(localStorage.getItem('settings') ?? '{}') as object;
            localStorage.setItem('settings', JSON.stringify({ ...settings, pageZoom: 75 }));
          });
          await page.goto('/home/');
          await expect
            .poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize))
            .toBe('12px');
          await openThreadsCategory(page);
          const handle = liveResizeHandle(page);
          const minimum = String(MIN_RECENTLY_OPENED_PANEL_HEIGHT);
          await expect(handle).toHaveAttribute('aria-valuemin', minimum);
          await handle.press('Home');
          await expect(handle).toHaveAttribute('aria-valuenow', minimum);
          const key = getRecentlyOpenedPanelHeightStoreKey(session.userId);
          await expect
            .poll(() => page.evaluate((id) => localStorage.getItem(id), key))
            .toBe(minimum);
        });
      }
      await expectNoUnexpectedBrowserDiagnostics(
        diagnostics,
        `issue073-persistent-thread-navigation-${viewport.label}`
      );
    });
  }
});
