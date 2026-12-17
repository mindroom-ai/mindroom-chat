import {
  expect,
  test,
  type Browser,
  type BrowserContextOptions,
  type Page,
} from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import { sendRoomMessage } from '../helpers/matrix';
import { launchWebKit, WEBKIT_EXECUTABLE } from '../helpers/webkit';

// While a ResizeObserver row-report commit holds virtualInnerRef's height to avoid ResizeObserver
// loop errors on contentRef's observers, exposing net growth outside contentRef keeps scrollHeight
// accurate before paint on Path A (overscan row grows) and Path B (in-view row grows under the
// opening pin), while leaving post-gesture expansion unfolding in place.
const PASSWORD = 'thread-held-growth-flicker-password';
const RUN = Date.now().toString(36);
const REPLY_COUNT = 24;
const LOOP_ERROR = /ResizeObserver loop/;
const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};
const DESKTOP: BrowserContextOptions = { viewport: { width: 1280, height: 800 } };

test.use({ launchOptions: CHROMIUM_WITH_SCROLLBARS });

type World = { reader: DisposableUser; roomId: string; rootId: string; shortRootId: string };
type VerticalRect = { top: number; bottom: number };
type StickyRects = Record<'header' | 'banner', VerticalRect | null>;
type Sample = {
  postCommit: boolean;
  held: boolean;
  sticky: StickyRects;
  contentHeight: number;
  scrollRange: number;
  newestBottom: number;
  scrollTop: number;
  gapAfterTarget: number | null;
};
type GrowthResult = {
  viewportHeight: number;
  headerInset: number;
  baselineSticky: StickyRects;
  baselineNewestBottom: number;
  baselineContentHeight: number;
  baselineScrollTop: number;
  baselineScrollHeight: number;
  targetGrowthPx: number;
  finalScrollTop: number;
  finalScrollHeight: number;
  finalBottomGap: number;
  finalNewestBottom: number;
  finalGapAfterTarget: number | null;
  sawCommit: boolean;
  samples: Sample[];
};

const seed = async (): Promise<World> => {
  const reader = await registerDisposableUser(`thgf_reader_${RUN}`, PASSWORD);
  const roomId = await createRoom(HOMESERVER, reader.accessToken, { name: 'Harbor Log' });
  const rootId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Harbor log thread root\nRoutine tide and berth notes for the evening watch.',
  });
  let lastId = rootId;
  for (let index = 1; index <= REPLY_COUNT; index += 1) {
    lastId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
      msgtype: 'm.text',
      body: `Harbor log entry ${index}\nBerth ${index} reported calm water and steady lines.`,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: lastId },
      },
    });
  }
  const shortRootId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Short harbor thread',
  });
  await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'All clear at the berth',
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: shortRootId,
      is_falling_back: true,
      'm.in_reply_to': { event_id: shortRootId },
    },
  });
  return { reader, roomId, rootId, shortRootId };
};

const readLoopErrors = async (page: Page, pageErrors: string[]): Promise<string[]> => {
  const windowLoops = await page.evaluate(
    () => (window as unknown as { resizeLoops?: string[] }).resizeLoops ?? []
  );
  return [...windowLoops, ...pageErrors.filter((message) => LOOP_ERROR.test(message))];
};

const waitFrames = (page: Page, count: number) =>
  page.evaluate(
    (frames) =>
      new Promise<void>((resolve) => {
        let remaining = frames;
        const tick = () => {
          remaining -= 1;
          if (remaining <= 0) resolve();
          else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    count
  );

const mutateAndSampleGrowth = (
  page: Page,
  options: { kind: 'above-viewport' | 'in-view' | 'short-thread'; deltaPx: number; frames: number }
): Promise<GrowthResult> =>
  page.evaluate(({ kind, deltaPx, frames }) => {
    const rows = document.querySelector<HTMLElement>('[data-thread-count]');
    const content = rows?.parentElement;
    const scroller = content?.parentElement;
    if (!rows || !content || !scroller) throw new Error('Thread scroller not found');
    const tiles = Array.from(rows.querySelectorAll<HTMLElement>(':scope > [data-index]'))
      .filter((tile) => tile.offsetHeight > 0)
      .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index));
    const newestTile = tiles[tiles.length - 1];
    if (!newestTile) throw new Error('Newest thread tile not found');
    const newestIndex = Number(newestTile.dataset.index);
    const scrollerRect = scroller.getBoundingClientRect();
    const newestTop = newestTile.getBoundingClientRect().top;

    const candidates = tiles.filter((tile) => {
      const index = Number(tile.dataset.index);
      if (index >= newestIndex || tile.querySelector('[data-e2e-growth]')) return false;
      if (kind === 'short-thread') return true;
      const rect = tile.getBoundingClientRect();
      const start = Number.parseFloat(tile.style.top);
      return kind === 'above-viewport'
        ? rect.bottom < scrollerRect.top - 20 && start + tile.offsetHeight <= scroller.scrollTop
        : start > scroller.scrollTop &&
            rect.top >= scrollerRect.top + 80 &&
            rect.bottom <= newestTop + 1;
    });
    const target =
      kind === 'above-viewport'
        ? candidates[candidates.length - 1]
        : candidates[Math.floor(candidates.length / 2)];
    if (!target) throw new Error(`No ${kind} target tile found`);
    const nextTile = rows.querySelector<HTMLElement>(
      `:scope > [data-index="${Number(target.dataset.index) + 1}"]`
    );

    const readRect = (selector: string): VerticalRect | null => {
      const element = scroller.querySelector<HTMLElement>(selector);
      if (!element || getComputedStyle(element).visibility !== 'visible') return null;
      const { top, bottom } = element.getBoundingClientRect();
      return { top, bottom };
    };
    const readSticky = (): StickyRects => ({
      header: readRect('[data-thread-header]'),
      banner: readRect('[data-thread-context-banner]'),
    });
    const header = scroller.querySelector<HTMLElement>('[data-thread-header]');
    if (!header) throw new Error('Thread sticky header not found');
    const headerInset = scrollerRect.top + Number.parseFloat(getComputedStyle(header).top);
    const viewportHeight = scroller.clientHeight;
    const baselineSticky = readSticky();
    const baselineNewestBottom = newestTile.getBoundingClientRect().bottom;
    const baselineContentHeight = content.getBoundingClientRect().height;
    const baselineScrollTop = scroller.scrollTop;
    const baselineScrollHeight = scroller.scrollHeight;
    const baselineTargetHeight = target.getBoundingClientRect().height;
    const samples: Sample[] = [];
    let sawCommit = false;

    const record = () => {
      samples.push({
        postCommit: sawCommit,
        held: !!scroller.querySelector(':scope > [data-held-end-spacer]'),
        sticky: readSticky(),
        contentHeight: content.getBoundingClientRect().height,
        scrollRange: scroller.scrollHeight - scroller.clientHeight,
        newestBottom: newestTile.getBoundingClientRect().bottom,
        scrollTop: scroller.scrollTop,
        gapAfterTarget: nextTile
          ? nextTile.getBoundingClientRect().top - target.getBoundingClientRect().bottom
          : null,
      });
    };
    const observer = new MutationObserver(() => {
      sawCommit = true;
      record();
    });
    observer.observe(rows, { attributes: true, attributeFilter: ['style'], subtree: true });
    observer.observe(scroller, { childList: true });

    return new Promise<GrowthResult>((resolve) => {
      requestAnimationFrame(() => {
        const growth = document.createElement('div');
        growth.dataset.e2eGrowth = 'true';
        growth.style.height = `${deltaPx}px`;
        growth.style.flexShrink = '0';
        target.appendChild(growth);

        let remaining = frames;
        const step = () => {
          record();
          remaining -= 1;
          if (remaining > 0) {
            requestAnimationFrame(step);
            return;
          }
          observer.disconnect();
          resolve({
            viewportHeight,
            headerInset,
            baselineSticky,
            baselineNewestBottom,
            baselineContentHeight,
            baselineScrollTop,
            baselineScrollHeight,
            targetGrowthPx: target.getBoundingClientRect().height - baselineTargetHeight,
            finalScrollTop: scroller.scrollTop,
            finalScrollHeight: scroller.scrollHeight,
            finalBottomGap: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
            finalNewestBottom: newestTile.getBoundingClientRect().bottom,
            finalGapAfterTarget: nextTile
              ? nextTile.getBoundingClientRect().top - target.getBoundingClientRect().bottom
              : null,
            sawCommit,
            samples,
          });
        };
        requestAnimationFrame(step);
      });
    });
  }, options);

const openThread = (page: Page, roomId: string, threadId: string) =>
  page.evaluate(
    (route) => {
      window.history.pushState(null, '', route);
      window.dispatchEvent(new PopStateEvent('popstate'));
    },
    `/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(threadId)}`
  );

const assertLargeGrowth = async (page: Page) => {
  const result = await mutateAndSampleGrowth(page, {
    kind: 'above-viewport',
    deltaPx: 1100,
    frames: 8,
  });
  expect(result.targetGrowthPx).toBeGreaterThan(result.viewportHeight);
  expect(result.samples.some((sample) => sample.held)).toBe(true);
  expect(result.samples.at(-1)?.held).toBe(false);
  expect(result.finalBottomGap).toBeLessThanOrEqual(2);
  expect(
    Math.max(
      ...result.samples.map((sample) => Math.abs(sample.newestBottom - result.baselineNewestBottom))
    ),
    'newest reply displacement (px)'
  ).toBeLessThanOrEqual(2);
  const maxDisplacement = (key: keyof StickyRects) => {
    const before = result.baselineSticky[key];
    const rects = result.samples.map((sample) => sample.sticky[key]);
    if (!before || rects.some((rect) => !rect || rect.bottom <= rect.top))
      throw new Error(`Sticky ${key} disappeared`);
    return {
      displacement: Math.max(
        ...rects.map((rect) =>
          Math.max(Math.abs(rect!.top - before.top), Math.abs(rect!.bottom - before.bottom))
        )
      ),
      minTop: Math.min(...rects.map((rect) => rect!.top)),
      minBottom: Math.min(...rects.map((rect) => rect!.bottom)),
      finalTop: rects.at(-1)?.top,
    };
  };
  const header = maxDisplacement('header');
  const banner = maxDisplacement('banner');
  expect(
    { header: header.displacement, banner: banner.displacement },
    `Sticky rects (inset ${result.headerInset}px): ${JSON.stringify({ header, banner })}`
  ).toEqual({ header: 0, banner: 0 });
  expect(header.minTop).toBeGreaterThanOrEqual(result.headerInset);
  expect(banner.minTop).toBeGreaterThanOrEqual(result.headerInset);
};

const assertShortGrowth = async (page: Page, pageErrors: string[]) => {
  const result = await mutateAndSampleGrowth(page, {
    kind: 'short-thread',
    deltaPx: 1100,
    frames: 8,
  });
  const held = result.samples.filter((sample) => sample.held);
  const finalRange = result.finalScrollHeight - result.viewportHeight;
  expect(result.baselineScrollHeight).toBe(result.viewportHeight);
  expect(result.targetGrowthPx).toBeGreaterThan(result.viewportHeight);
  expect(finalRange).toBeGreaterThan(0);
  expect(held.length).toBeGreaterThan(0);
  expect(result.samples.at(-1)?.held).toBe(false);

  const maxRangeError = Math.max(
    ...held.map((sample) => Math.abs(sample.scrollRange - finalRange))
  );
  expect
    .soft(maxRangeError, `held scroll range must match the settled ${finalRange}px`)
    .toBeLessThanOrEqual(1);
  expect
    .soft([...new Set(held.map((sample) => sample.contentHeight))], 'held content heights (px)')
    .toEqual([result.baselineContentHeight]);
  expect(await readLoopErrors(page, pageErrors)).toEqual([]);
};

const withOpenThread = async (
  browser: Browser,
  baseURL: string | undefined,
  world: World,
  viewport: BrowserContextOptions,
  check: (page: Page, pageErrors: string[], world: World) => Promise<void>
) => {
  const context = await browser.newContext({
    ...viewport,
    baseURL,
    locale: 'en-US',
  });
  try {
    await context.addInitScript(() => {
      const loops: string[] = [];
      Object.assign(window, { resizeLoops: loops });
      window.addEventListener('error', (event) => {
        if (/ResizeObserver loop/.test(event.message)) loops.push(event.message);
      });
    });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: world.reader.username,
      password: PASSWORD,
    });
    await openThread(page, world.roomId, world.rootId);
    await expect(page.locator('[data-thread-context-banner]')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText(`Harbor log entry ${REPLY_COUNT}`, { exact: false })).toBeVisible({
      timeout: 60_000,
    });
    await expect(page.locator('[data-thread-count]')).toHaveAttribute(
      'data-thread-count',
      String(REPLY_COUNT + 1),
      { timeout: 60_000 }
    );
    await expect(
      page.getByRole('button', { name: 'Load Older Messages', exact: true })
    ).toHaveCount(0);

    let previousTop = Number.NaN;
    await expect
      .poll(
        async () => {
          const state = await page.evaluate(() => {
            const rows = document.querySelector<HTMLElement>('[data-thread-count]');
            const scroller = rows?.parentElement?.parentElement;
            if (!scroller) return { scrollable: false, gap: Number.POSITIVE_INFINITY, top: -1 };
            return {
              scrollable: scroller.scrollHeight > scroller.clientHeight + 100,
              gap: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop,
              top: scroller.scrollTop,
            };
          });
          const still = state.top === previousTop;
          previousTop = state.top;
          return state.scrollable && state.gap <= 2 && still;
        },
        { timeout: 30_000 }
      )
      .toBe(true);

    await check(page, pageErrors, world);
  } finally {
    await context.close();
  }
};

const assertBannerGrowth = async (page: Page, pageErrors: string[], world: World) => {
  await assertLargeGrowth(page);
  await test.step('a fitting thread exposes overflow during held growth without resizing content', async () => {
    await openThread(page, world.roomId, world.shortRootId);
    const rows = page.locator('[data-thread-count="2"]');
    await expect(rows.getByText('All clear at the berth')).toBeInViewport();
    await expect(page.locator('[data-thread-context-banner]')).toBeInViewport();
    await expect
      .poll(() => rows.locator('xpath=../..').evaluate((el) => el.scrollHeight - el.clientHeight))
      .toBe(0);
    await assertShortGrowth(page, pageErrors);
  });
};

const assertSmallGrowth = async (page: Page, pageErrors: string[]) => {
  const loopsBeforeGrowth = (await readLoopErrors(page, pageErrors)).length;

  // Case 1 (Path A): above-viewport overscan row grows while at bottom.
  const pathA = await mutateAndSampleGrowth(page, {
    kind: 'above-viewport',
    deltaPx: 80,
    frames: 8,
  });
  expect(pathA.sawCommit).toBe(true);
  expect(pathA.targetGrowthPx).toBeGreaterThanOrEqual(75);
  expect(pathA.finalScrollHeight - pathA.baselineScrollHeight).toBeGreaterThanOrEqual(75);
  expect(
    Math.max(0, ...pathA.samples.map((s) => s.newestBottom - pathA.baselineNewestBottom)),
    'Path A newest reply downward jump (px)'
  ).toBeLessThanOrEqual(2);
  expect(pathA.finalScrollTop - pathA.baselineScrollTop).toBeGreaterThanOrEqual(75);
  expect((await readLoopErrors(page, pageErrors)).slice(loopsBeforeGrowth)).toEqual([]);

  // Case 2 (Path B): in-view non-last row grows while opening pin still holds.
  const pathB = await mutateAndSampleGrowth(page, { kind: 'in-view', deltaPx: 60, frames: 8 });
  expect(pathB.sawCommit).toBe(true);
  expect(pathB.targetGrowthPx).toBeGreaterThanOrEqual(55);
  expect(pathB.finalScrollHeight - pathB.baselineScrollHeight).toBeGreaterThanOrEqual(55);
  expect(
    Math.max(0, ...pathB.samples.map((s) => s.newestBottom - pathB.baselineNewestBottom)),
    'Path B newest reply downward jump (px)'
  ).toBeLessThanOrEqual(2);
  expect(Math.abs(pathB.finalNewestBottom - pathB.baselineNewestBottom)).toBeLessThanOrEqual(2);
  const postCommitGaps = pathB.samples.flatMap((s) =>
    s.postCommit && s.gapAfterTarget !== null ? [s.gapAfterTarget] : []
  );
  expect(postCommitGaps.length).toBeGreaterThan(0);
  expect(Math.min(...postCommitGaps), 'gap after grown row (px)').toBeGreaterThanOrEqual(-1);
  expect(pathB.finalBottomGap).toBeLessThanOrEqual(2);
  expect((await readLoopErrors(page, pageErrors)).slice(loopsBeforeGrowth)).toEqual([]);

  // Case 3 (Path B after reader gesture): unfolds in place without yanking scrollTop.
  const scroller = page.locator('[data-thread-count]').locator('xpath=../..');
  await scroller.focus();
  const beforeScroll = await scroller.evaluate((el) => el.scrollTop);
  await page.keyboard.press('ArrowUp');
  let previousTop = Number.NaN;
  await expect
    .poll(
      async () => {
        const top = await scroller.evaluate((el) => el.scrollTop);
        const settledAwayFromLatest = top < beforeScroll - 2 && top === previousTop;
        previousTop = top;
        return settledAwayFromLatest;
      },
      { intervals: [200] }
    )
    .toBe(true);

  const postGesture = await mutateAndSampleGrowth(page, {
    kind: 'in-view',
    deltaPx: 60,
    frames: 8,
  });
  expect(postGesture.sawCommit).toBe(true);
  expect(postGesture.targetGrowthPx).toBeGreaterThanOrEqual(55);
  expect(postGesture.finalScrollHeight - postGesture.baselineScrollHeight).toBeGreaterThanOrEqual(
    55
  );
  const maxScrollDrift = Math.max(
    0,
    ...postGesture.samples.map((s) => Math.abs(s.scrollTop - postGesture.baselineScrollTop))
  );
  expect(maxScrollDrift, 'scrollTop drift after reader gesture (px)').toBeLessThanOrEqual(2);
  expect(postGesture.finalBottomGap).toBeGreaterThanOrEqual(55);
  expect(postGesture.finalGapAfterTarget).not.toBeNull();
  expect(postGesture.finalGapAfterTarget!).toBeGreaterThanOrEqual(-1);
  expect((await readLoopErrors(page, pageErrors)).slice(loopsBeforeGrowth)).toEqual([]);
};

test.describe('thread-open held-list growth flicker', () => {
  test.setTimeout(180_000);
  let world: World | undefined;

  test.beforeAll(async () => {
    if (!(await disposableHomeserverIsUp())) return;
    world = await seed();
  });

  test('desktop minimap clears a stripe pushed out of view by row growth', async ({
    browser,
    baseURL,
  }) => {
    test.skip(!world, `No homeserver at ${HOMESERVER}`);
    await withOpenThread(browser, baseURL, world!, DESKTOP, async (page) => {
      const rows = page.locator('[data-thread-count]');
      const scroller = rows.locator('xpath=../..');
      await scroller.hover();
      await page.mouse.wheel(0, -10000);
      await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(0);

      const nextRow = rows.locator('[data-index="2"]');
      const stripes = page.getByTestId('timeline-minimap').locator('[data-minimap-strip]');
      await expect(stripes).toHaveCount(REPLY_COUNT + 1);
      const stripe = stripes.nth(2);
      await expect(nextRow).toBeInViewport();
      await expect(stripe).toHaveAttribute('data-in-view', 'true');

      await scroller.evaluate((el) => {
        el.addEventListener('scroll', () => (el.dataset.e2eScrolled = 'true'), { once: true });
      });
      await rows.locator('[data-index="1"]').evaluate((row) => {
        const growth = document.createElement('div');
        growth.style.height = '900px';
        growth.style.flexShrink = '0';
        row.appendChild(growth);
      });

      await expect(nextRow).not.toBeInViewport();
      await expect(stripe).toHaveAttribute('data-in-view', 'false');
      await expect(scroller).not.toHaveAttribute('data-e2e-scrolled', 'true');
    });
  });

  test('desktop minimap clears a stripe pushed out of view by banner growth', async ({
    browser,
    baseURL,
  }) => {
    test.skip(!world, `No homeserver at ${HOMESERVER}`);
    await withOpenThread(browser, baseURL, world!, DESKTOP, async (page) => {
      const rows = page.locator('[data-thread-count]');
      const scroller = rows.locator('xpath=../..');
      await scroller.hover();
      await page.mouse.wheel(0, -10000);
      await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(0);
      await waitFrames(page, 4);

      const displacedRow = rows.locator('[data-index="2"]');
      const stripes = page.getByTestId('timeline-minimap').locator('[data-minimap-strip]');
      await expect(stripes).toHaveCount(REPLY_COUNT + 1);
      const stripe = stripes.nth(2);
      await expect(displacedRow).toBeInViewport();
      await expect(stripe).toHaveAttribute('data-in-view', 'true');

      await scroller.evaluate((el) => {
        el.addEventListener('scroll', () => (el.dataset.e2eScrolled = 'true'), { once: true });
      });
      // Grow the banner without changing the timeline events or the rows' own sizes.
      await scroller.locator('[data-thread-context-banner]').evaluate((banner) => {
        banner.style.minHeight = `${banner.getBoundingClientRect().height + 900}px`;
      });

      await expect(displacedRow).not.toBeInViewport();
      await expect(stripe).toHaveAttribute('data-in-view', 'false');
      await expect(scroller).not.toHaveAttribute('data-e2e-scrolled', 'true');
      expect(await scroller.evaluate((el) => el.scrollTop)).toBe(0);
    });
  });

  test('Chromium phone: held row growth stays flicker-free', async ({ browser, baseURL }) => {
    test.skip(!world, `No homeserver at ${HOMESERVER}`);
    await withOpenThread(browser, baseURL, world!, PHONE, assertSmallGrowth);
  });

  test('WebKit phone: held row growth stays flicker-free', async ({ baseURL }) => {
    test.skip(!world, `No homeserver at ${HOMESERVER}`);
    test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
    const browser = await launchWebKit();
    try {
      await withOpenThread(browser, baseURL, world!, PHONE, assertSmallGrowth);
    } finally {
      await browser.close();
    }
  });

  for (const [device, viewport] of [
    ['desktop', DESKTOP],
    ['phone', PHONE],
  ] as const) {
    test(`Chromium ${device}: sticky banner stays put during large held growth`, async ({
      browser,
      baseURL,
    }) => {
      test.skip(!world, `No homeserver at ${HOMESERVER}`);
      await withOpenThread(browser, baseURL, world!, viewport, assertBannerGrowth);
    });

    test(`WebKit ${device}: sticky banner stays put during large held growth`, async ({
      baseURL,
    }) => {
      test.skip(!world, `No homeserver at ${HOMESERVER}`);
      test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
      const browser = await launchWebKit();
      try {
        await withOpenThread(browser, baseURL, world!, viewport, assertBannerGrowth);
      } finally {
        await browser.close();
      }
    });
  }
});
