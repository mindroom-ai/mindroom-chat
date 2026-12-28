import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { COMPACT_VIEW, expectCompactCardCount } from '../helpers/compactCards';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  contrastRatio,
  pixelDifference,
  sampleScreenshot,
  type Rgba,
} from '../helpers/glassVisual';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { mockEmptyRoomTriggers } from '../helpers/emptyRoomTriggers';
import {
  boxedTouchPoint,
  expectNoCompetingHits,
  measureHitAreas,
  tapBoxedTarget,
} from '../helpers/hitAreas';
import {
  joinRoom,
  matrixFetch,
  registerAgentAccount,
  sendRoomMessage,
  sendStateEvent,
} from '../helpers/matrix';
import { setRoomCompact } from '../helpers/roomViewSwitch';
import {
  closeFilterPopover,
  openFilterFacet,
  openFilters,
  saveCurrentThreadFilter,
  selectThreadLayout,
} from '../helpers/threadOverview';

const SHOTS = process.env.UNIFIED_TOOLBAR_SHOTS;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const CARD = 'button[data-thread-root-id]';

// Tuwunel reserves the send endpoint's `ts` parameter for appservices. Keep real Matrix events
// and receipts, but age the fixture's message timestamps on their way to the browser, including
// copies in thread bundles. A fixed UTC noon makes Today independent of when the suite runs.
const setFixtureTime = async (page: Page, now: Date, timestamps: Map<string, number>) => {
  const ageMessages = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    const event = value as Record<string, unknown>;
    const ts = typeof event.event_id === 'string' ? timestamps.get(event.event_id) : undefined;
    if (ts !== undefined && typeof event.origin_server_ts === 'number') event.origin_server_ts = ts;
    Object.values(event).forEach(ageMessages);
  };
  await page.clock.setFixedTime(now);
  await page.route('**/_matrix/client/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (
      url.origin !== HOMESERVER ||
      request.method() !== 'GET' ||
      !/\/(sync|messages|threads|event|context|relations)(\/|$)/.test(url.pathname)
    ) {
      await route.continue();
      return;
    }
    const response = await route.fetch({ timeout: 60_000 }).catch(() => undefined);
    if (!response) {
      await route.abort().catch(() => {});
      return;
    }
    if (!response.ok()) {
      await route.fulfill({ response });
      return;
    }
    const json: unknown = await response.json();
    ageMessages(json);
    await route.fulfill({ response, json });
  });
};

const openRoom = async (
  page: Page,
  { cleanupEligible = false, withAgent = true, extraThreads = 0 } = {}
) => {
  const reader = await registerDisposableUser(
    `toolbar_${randomUUID().slice(0, 8)}`,
    'toolbar-spec-password'
  );
  const participant = withAgent
    ? await registerAgentAccount(HOMESERVER, 'garden')
    : await registerDisposableUser(`gardener_${randomUUID().slice(0, 8)}`, 'toolbar-spec-password');
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Community garden',
    invite: [participant.userId],
  });
  await joinRoom(HOMESERVER, participant.accessToken, roomId);
  await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(participant.userId)}/displayname`, {
    method: 'PUT',
    accessToken: participant.accessToken,
    body: JSON.stringify({ displayname: 'Garden Helper' }),
  });
  const now = new Date(Date.now() - 12 * HOUR_MS);
  now.setUTCHours(12, 0, 0, 0);
  const timestamps = new Map<string, number>();
  const seed = async (
    title: string,
    reply: string,
    age: number,
    tag: string,
    state?: 'read' | 'done'
  ) => {
    const root = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
      msgtype: 'm.text',
      body: title,
    });
    const replyId = await sendRoomMessage(HOMESERVER, participant.accessToken, roomId, {
      msgtype: 'm.text',
      body: reply,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: root,
        'm.in_reply_to': { event_id: root },
        is_falling_back: true,
      },
    });
    const ts = now.getTime() - age;
    timestamps.set(root, ts - 1000);
    timestamps.set(replyId, ts);
    const tagThread = (name: string) =>
      sendStateEvent(
        HOMESERVER,
        reader.accessToken,
        roomId,
        'com.mindroom.thread.tags',
        JSON.stringify([root, name]),
        {
          set_by: reader.userId,
          set_at: new Date(ts).toISOString(),
        }
      );
    await tagThread(tag);
    if (state === 'done') await tagThread('resolved');
    if (state === 'read') {
      await matrixFetch(
        HOMESERVER,
        `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(replyId)}`,
        {
          method: 'POST',
          accessToken: reader.accessToken,
          body: JSON.stringify({ thread_id: root }),
        }
      );
    }
    return root;
  };
  const older = await seed(
    'Draft a planting guide',
    'The seed list is ready to check.',
    (cleanupEligible ? 35 : 8) * DAY_MS,
    'planning',
    cleanupEligible ? 'read' : undefined
  );
  const done = await seed(
    'Order new garden labels',
    'The labels have arrived.',
    3 * HOUR_MS,
    'supplies',
    'done'
  );
  const read = await seed(
    'Price a new watering can',
    'There are two options at the shop.',
    2 * HOUR_MS,
    'supplies',
    'read'
  );
  const today = await seed(
    'Plan the potting bench',
    'The sketches are ready for review.',
    HOUR_MS,
    'supplies'
  );
  await Promise.all(
    Array.from({ length: extraThreads }, (_, index) =>
      seed(`Garden project ${index + 1}`, 'Ready to review.', (9 + index) * DAY_MS, 'planning')
    )
  );
  await setFixtureTime(page, now, timestamps);
  if (cleanupEligible) await mockEmptyRoomTriggers(page, reader.userId, now);
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  if (!withAgent) await setRoomCompact(page, true);
  const overview = page.locator('[data-room-thread-overview]');
  const toolbar = overview.getByRole('toolbar');
  const compact = page.locator(COMPACT_VIEW);
  await expectCompactCardCount(compact, 3 + extraThreads, { timeout: 60_000 });
  await expect(toolbar.locator('[data-layout-option="list"][aria-pressed="true"]')).toHaveCount(
    withAgent ? 1 : 0
  );
  const storedFilters = () =>
    page.evaluate(
      (key) => localStorage.getItem(key),
      `mindroom.roomThreadFilter:${encodeURIComponent(reader.userId)}:${encodeURIComponent(roomId)}`
    );
  return { overview, toolbar, compact, older, today, done, read, storedFilters, roomId, reader };
};

const expectCardOrder = (scope: Locator, ...ids: string[]) =>
  expect
    .poll(() =>
      scope
        .locator(CARD)
        .evaluateAll((cards) => cards.map((card) => card.getAttribute('data-thread-root-id')))
    )
    .toEqual(ids);

const expectTimeBands = async (scope: Locator, ...rows: string[]) => {
  await expect(scope.locator('[data-time-band]')).toHaveText(['Today', 'Older']);
  await expect
    .poll(() =>
      scope
        .locator(`[data-compact-section], [data-time-band], ${CARD}`)
        .evaluateAll((items) =>
          items.map(
            (item) =>
              item.getAttribute('data-compact-section') ??
              item.getAttribute('data-time-band') ??
              item.getAttribute('data-thread-root-id')
          )
        )
    )
    .toEqual(rows);
};

const tabAcrossOlderDivider = async (
  page: Page,
  scope: Locator,
  older: string,
  previous: string
) => {
  const olderCard = scope.locator(`[data-thread-root-id="${older}"]`);
  await olderCard.focus();
  await page.keyboard.press('Shift+Tab');
  // The previous card can have its own actions. The divider is not a separate Tab stop.
  await expect(scope.locator(`[data-scroll-anchor="${previous}"] :focus`)).toHaveCount(1);
  await page.keyboard.press('Tab');
  await expect(olderCard).toBeFocused();
};

const shot = async (page: Page, name: string, panelOpen = false) => {
  if (!SHOTS) return;
  await page.mouse.move(0, 0);
  // Blurring a non-modal panel would dismiss it.
  if (!panelOpen) await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(page.getByTestId('client-sync-status')).toBeHidden();
  await page.screenshot({ path: `${SHOTS}/after-${name}.png`, animations: 'disabled' });
};

// Compare the real resolved card's blurred transition with its edge through tint alone.
const expectFrostedCard = async (page: Page, panel: Locator, card: Locator) => {
  const panelBox = (await panel.boundingBox())!;
  const cardBox = (await card.boundingBox())!;
  const x = panelBox.x + panelBox.width / 2;
  const bottom = Math.floor(cardBox.y + cardBox.height);
  const points = [
    { x, y: cardBox.y + cardBox.height / 2 },
    { x, y: panelBox.y + panelBox.height - 24 },
    ...Array.from({ length: 17 }, (_, i) => ({ x, y: bottom - 8 + i })),
  ];
  // Keep the focused control in the focus tree so the popover stays open.
  const style = await page.addStyleTag({
    content: '[data-filters-popover] > * { opacity: 0 !important; }',
  });
  try {
    await expect(panel).not.toHaveCSS('backdrop-filter', 'none');
    const [overCard, overPage, ...frostedEdge] = await sampleScreenshot(page, points);
    const green = ([r, g, b]: Rgba) => g - (r + b) / 2;
    expect(green(overCard!), 'the card contributes green to the glass').toBeGreaterThan(
      green(overPage!)
    );
    await style.evaluate((element) => {
      element.textContent += '[data-filters-popover] { backdrop-filter: none !important; }';
    });
    await expect(panel).toHaveCSS('backdrop-filter', 'none');
    const strongestEdge = (edge: Rgba[]) =>
      Math.max(...edge.slice(1).map((pixel, i) => pixelDifference(edge[i]!, pixel)));
    await expect
      .poll(async () => strongestEdge((await sampleScreenshot(page, points)).slice(2)), {
        message: 'glass softens the card edge',
      })
      .toBeGreaterThan(strongestEdge(frostedEdge));
  } finally {
    await style.evaluate((element) => element.parentNode?.removeChild(element));
  }
};

const expectLayoutPill = async (layouts: Locator, controlHeight: number) => {
  await expect
    .poll(async () => {
      const { aligned, fullHeight, colors } = await layouts.evaluate((track, expectedHeight) => {
        const pill = track.querySelector(':scope > [aria-hidden=true]')!;
        const pressed = track.querySelector('[aria-pressed=true]')!;
        const { x, y, width, height } = pill.getBoundingClientRect();
        const button = pressed.getBoundingClientRect();
        const rail = track.getBoundingClientRect();
        const pillStyle = getComputedStyle(pill);
        // Normalize computed rgb() and color(srgb ...) without sampling the page's contents.
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d')!;
        const rgba = (css: string): Rgba => {
          ctx.clearRect(0, 0, 1, 1);
          ctx.fillStyle = css;
          ctx.fillRect(0, 0, 1, 1);
          const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
          return [r!, g!, b!, a! / 255];
        };
        return {
          aligned: Math.abs(x - button.x) < 1 && Math.abs(width - button.width) < 1,
          fullHeight: y === rail.y && height === expectedHeight && height === rail.height,
          colors: {
            rim: rgba(pillStyle.borderInlineStartColor),
            fill: rgba(pillStyle.backgroundColor),
            track: rgba(getComputedStyle(track).backgroundColor),
            ink: rgba(getComputedStyle(pressed).color),
          },
        };
      }, controlHeight);
      return {
        aligned,
        fullHeight,
        rimContrast: contrastRatio(colors.rim, colors.track) >= 3,
        textContrast: contrastRatio(colors.ink, colors.fill) >= 4.5,
      };
    })
    .toEqual({ aligned: true, fullHeight: true, rimContrast: true, textContrast: true });
};

const expectCoarseTouchHeight = (button: Locator, name = 'control') =>
  expect
    .poll(
      () =>
        button.evaluate((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          // Probe just inside both ends of a centered 44 px hit target, not its visual border.
          return [-21.5, 21.5].map((offset) =>
            el.contains(document.elementFromPoint(x + width / 2, y + height / 2 + offset))
          );
        }),
      { message: `${name} has 44 px of touch height` }
    )
    .toEqual([true, true]);

test.use({ locale: 'en-US', timezoneId: 'UTC', serviceWorkers: 'block', reducedMotion: 'reduce' });
test.describe.configure({ timeout: 180_000 });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${HOMESERVER}`);
});

test.afterEach(async ({ page }) => {
  // A long-poll sync can still be in flight when Playwright disposes its response.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('pressing the edge of Last Reply still activates it after the press transition', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const { toolbar } = await openRoom(page);
  const sort = toolbar.locator('button[data-sort-by="lastReply"]');
  await expect(sort).toHaveAttribute('data-sort-direction', 'desc');
  const box = (await sort.boundingBox())!;
  await page.mouse.move(box.x + 1, box.y + box.height / 2);
  await page.mouse.down();
  await sort.evaluate(async (button) => {
    await Promise.all(
      button
        .getAnimations({ subtree: true })
        .filter((a) => a instanceof CSSTransition && a.transitionProperty === 'transform')
        .map((a) => a.finished)
    );
  });
  await page.mouse.up();
  await expect(sort).toHaveAttribute('data-sort-direction', 'asc');
});

// Pause at a keyframe so assertions can reliably read the SVG mid-gesture.
const pauseIconGesture = (part: Locator) =>
  part.evaluate((element) => {
    element.addEventListener(
      'animationstart',
      () => {
        const [animation] = element.getAnimations();
        if (!animation?.effect) return;
        animation.pause();
        animation.currentTime = Number(animation.effect.getTiming().duration) * 0.4;
      },
      { once: true }
    );
  });

const finishIconGesture = (part: Locator) =>
  part.evaluate((element) => element.getAnimations().forEach((animation) => animation.finish()));

test('thread count updates leave the count and adjacent layout control in place', async ({
  page,
}) => {
  const { toolbar } = await openRoom(page);
  const { numeric, samples } = await toolbar.evaluate(async (bar) => {
    await document.fonts.ready;
    const trigger = bar.querySelector('[data-thread-count]')!;
    const value = trigger.querySelector<HTMLElement>('[data-reserve]')!;
    const layout = bar.querySelector('[role="group"][aria-label="Thread layout"]')!;
    const text = value.firstChild!;
    const initialText = text.nodeValue;
    const initialReserve = value.dataset.reserve!;
    const numeric = getComputedStyle(value).fontVariantNumeric;
    // Exercise the live toolbar's sizing without seeding thousands of Matrix threads.
    const samples = ['1111', '1402', '1587', '1657', '1717', '1787', '8888', '108'].map((shown) => {
      text.nodeValue = shown;
      value.dataset.reserve = shown === '108' ? '8888' : shown;
      return {
        shown,
        width: trigger.getBoundingClientRect().width,
        x: layout.getBoundingClientRect().x,
      };
    });
    text.nodeValue = initialText;
    value.dataset.reserve = initialReserve;
    return { numeric, samples };
  });
  const [initial, ...updates] = samples;
  for (const { shown, ...box } of updates) {
    expect.soft(box, `showing ${shown}`).toEqual({ width: initial!.width, x: initial!.x });
  }
  expect(numeric).toBe('tabular-nums');
});

test(
  'both complete thread count bubbles move apart on hover',
  { tag: '@webkit' },
  async ({ page }) => {
    const { toolbar } = await openRoom(page);
    const count = toolbar.locator('[data-thread-count]');
    const bubbles = count.locator('svg[data-icon-motion="messages"] > g > path');
    await expect(bubbles).toHaveCount(2);
    const paths = await bubbles.all();
    for (const path of paths) await expect(path).toHaveAttribute('d', /[zZ]$/);
    const gap = () =>
      bubbles.evaluateAll(
        ([top, bottom]) => bottom!.getBoundingClientRect().top - top!.getBoundingClientRect().bottom
      );
    const restingGap = await gap();
    expect(restingGap).toBeGreaterThan(0);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    for (const path of paths) await pauseIconGesture(path);
    await count.hover();
    for (const path of paths) await expect(path).not.toHaveCSS('transform', 'none');
    // An animation can first report an identity matrix before the bubbles move.
    await expect.poll(gap).toBeGreaterThan(restingGap);
    for (const path of paths) await finishIconGesture(path);
    await expect(count).not.toHaveAttribute('data-icon-gesture');
  }
);

test('Natural sort animates on desktop hover and keyboard activation', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { toolbar } = await openRoom(page);
  const sort = toolbar.locator('button[data-sort-by]');
  await sort.press('Enter');
  await sort.press('Enter');
  await expect(sort.getByText('Natural', { exact: true })).toBeVisible();
  const bar = sort.locator('svg[data-icon-motion="list"] > path').first();

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await pauseIconGesture(bar);
  await sort.hover();
  await expect(bar).not.toHaveCSS('transform', 'none');
  await page.mouse.move(0, 0);
  await expect(bar).not.toHaveCSS('transform', 'none');
  await finishIconGesture(bar);
  await expect(sort).not.toHaveAttribute('data-icon-gesture');

  await pauseIconGesture(bar);
  await sort.press('Space');
  await expect(sort).toHaveAttribute('data-sort-by', 'lastReply');
  await expect(bar).not.toHaveCSS('transform', 'none');
  await finishIconGesture(bar);
  await expect(sort.locator('svg[data-icon-motion="sort"]')).toBeVisible();
});

test('changing Last Reply sort direction lets the hovering arrow finish its original motion', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const { toolbar } = await openRoom(page);
  const sort = toolbar.locator('button[data-sort-by="lastReply"]');
  await expect(sort).toHaveAttribute('data-sort-direction', 'desc');
  const head = sort.locator('svg > path:nth-child(4)');
  await pauseIconGesture(head);
  const arrowTipY = () =>
    head.evaluate((element) => {
      const path = element as SVGPathElement;
      const tip = path.getPointAtLength(path.getTotalLength() / 2);
      return new DOMMatrix(getComputedStyle(path).transform).transformPoint(tip).y;
    });
  await sort.hover();
  await expect.poll(arrowTipY).toBeCloseTo(20.2);
  await sort.click();
  await expect(sort).toHaveAttribute('data-sort-direction', 'asc');
  expect(await arrowTipY()).toBeCloseTo(20.2);
  await finishIconGesture(head);
  await expect.poll(arrowTipY).toBeCloseTo(6);
});

test('unified Compact toolbar controls the list, workflow layouts and filter chips', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const { overview, toolbar, compact, older, today, done, read, storedFilters } =
    await openRoom(page);
  const filtersPanel = overview.locator('[data-filters-popover]');
  const chips = filtersPanel.locator('[data-active-filter-chips]');
  const chip = (label: string) =>
    chips.getByRole('button', { name: `Remove filter: ${label}`, exact: true });
  const stats = toolbar.locator('[data-thread-count]');
  const statsPanel = toolbar.locator('[data-info-popover]');
  const time = toolbar.locator('[data-time-filter-button]');
  const timePanel = toolbar.locator('[data-time-filter-popover]');
  const filters = toolbar.locator('[data-filters-button]');
  const sort = toolbar.locator('button[data-sort-by]');
  const freeze = toolbar.locator('[data-thread-sort-freeze="true"]');
  const doneCard = compact.locator(`[data-thread-root-id="${done}"]`);
  const todayRows = ['today', today, read, 'older', older];

  await test.step('List starts without chips; stats returns focus on Escape', async () => {
    await expect(chips).toHaveCount(0);
    await stats.click();
    await expect(statsPanel.getByText('Showing 3 of 4', { exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(statsPanel).toHaveCount(0);
    await expect(stats).toBeFocused();
    await expectTimeBands(compact, ...todayRows);
    await tabAcrossOlderDivider(page, compact, older, read);
    await shot(page, 'list');
  });

  await test.step('the neutral pill sits flush with every segment in either direction', async () => {
    const layouts = toolbar.getByRole('group', { name: 'Thread layout' });
    for (const direction of ['ltr', 'rtl']) {
      await layouts.evaluate((el, dir) => el.setAttribute('dir', dir), direction);
      for (const layout of ['list', 'group', 'columns'] as const) {
        await selectThreadLayout(toolbar, layout);
        await expectLayoutPill(layouts, 32);
      }
    }
    await layouts.evaluate((el) => el.removeAttribute('dir'));
    await selectThreadLayout(toolbar, 'list');
  });

  await test.step('Group and Columns show folded Done without changing List filters', async () => {
    await expect(sort).toHaveAttribute('data-sort-direction', 'desc');
    await sort.click();
    await expect(sort).toHaveAttribute('data-sort-direction', 'asc');
    await expectCardOrder(compact, older, read, today);
    await expect(freeze).toHaveAttribute('aria-pressed', 'false');
    await freeze.click();
    await expect(freeze).toHaveAttribute('aria-pressed', 'true');
    const saved = await storedFilters();
    expect(saved).not.toBeNull();

    await selectThreadLayout(toolbar, 'group');
    await expect(sort).toHaveCount(0);
    await expect(freeze).toHaveCount(0);
    await expect(compact.locator('[data-compact-section="done"] button')).toHaveAttribute(
      'aria-expanded',
      'false'
    );
    await expect(doneCard).toHaveCount(0);
    await expectTimeBands(compact, 'needsYou', ...todayRows, 'done');
    await tabAcrossOlderDivider(page, compact, older, read);
    await shot(page, 'group');
    expect(await storedFilters()).toBe(saved);

    await selectThreadLayout(toolbar, 'columns');
    await expect(sort).toHaveCount(0);
    await expect(freeze).toHaveCount(0);
    const needsYou = compact.locator('[data-compact-column="needsYou"]');
    const doneRail = compact.locator('[data-compact-column-rail="done"]');
    await expect(doneRail).toHaveAttribute('aria-expanded', 'false');
    await expect(doneCard).toHaveCount(0);
    await expectTimeBands(needsYou, ...todayRows);
    await tabAcrossOlderDivider(page, needsYou, older, read);
    await shot(page, 'columns');
    await doneRail.click();
    await expect(doneCard).toBeVisible();
    expect(await storedFilters()).toBe(saved);

    await selectThreadLayout(toolbar, 'list');
    await expect(sort).toHaveAttribute('data-sort-direction', 'asc');
    await expect(freeze).toBeVisible();
    await expectCardOrder(compact, older, read, today);
    await expect(chips).toHaveCount(0);
    expect(await storedFilters()).toBe(saved);
  });

  await test.step('Time presets and custom days filter by activity and are removable', async () => {
    await time.click();
    await expect(timePanel.getByRole('button', { name: 'Any time', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    await shot(page, 'time-popover', true);
    await timePanel.getByRole('button', { name: 'Today (24h)', exact: true }).click();
    await expect(time).toHaveText('24h');
    await expect(time).toHaveAccessibleName('Time: Today (24h)');
    await expect(filters).toHaveAccessibleName('Filters');
    await openFilters(toolbar);
    await expect(chip('Time: Today (24h)')).toBeVisible();
    await closeFilterPopover(toolbar);
    await expectCardOrder(compact, read, today);

    await time.click();
    await timePanel.getByRole('spinbutton', { name: 'Custom days' }).fill('9');
    await timePanel.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(time).toHaveText('9d');
    await expect(time).toHaveAccessibleName('Time: Last 9 days');
    await expectCardOrder(compact, older, read, today);
    await openFilters(toolbar);
    await chip('Time: Last 9 days').press('Enter');
    await expect(filtersPanel.getByRole('tab', { selected: true })).toBeFocused();
    await expect(time).toHaveAccessibleName('Time');
    await expect(chips).toHaveCount(0);
  });

  await test.step('Tag search and Visibility combine, with badges and a shared Clear', async () => {
    const tags = await openFilterFacet(toolbar, 'Tags');
    await expect(tags.getByRole('tablist')).toHaveAttribute('aria-orientation', 'vertical');
    await expect(tags.locator('[data-tag-option="planning"]')).toBeVisible();
    await tags.getByRole('searchbox', { name: 'Search tags' }).fill('supp');
    await expect(tags.locator('[data-tag-option="planning"]')).toHaveCount(0);
    await tags.locator('[data-tag-option="supplies"]').click();
    await expect(tags.getByRole('tab', { name: 'Tags 1', exact: true })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    await expect(filters).toHaveAccessibleName('Filters 1');
    await expectCardOrder(compact, read, today);

    const visibility = await openFilterFacet(toolbar, 'Visibility');
    await visibility
      .getByRole('group', { name: 'Status' })
      .getByRole('button', { name: 'All' })
      .click();
    await expect(doneCard).toBeVisible();
    await visibility.getByRole('button', { name: 'Unread', exact: true }).click();
    await expect(
      visibility.getByRole('tab', { name: 'Visibility 2', exact: true })
    ).toHaveAttribute('aria-selected', 'true');
    await expect(filters).toHaveAccessibleName('Filters 3');
    await expectCardOrder(compact, done, today);
    await expect(chip('Tag: supplies')).toBeVisible();
    await expect(chip('Include Done')).toBeVisible();
    await expect(chip('Unread only')).toBeVisible();
    await expectFrostedCard(page, filtersPanel, doneCard);
    if (SHOTS) {
      await shot(page, 'visibility-popover', true);
      await openFilterFacet(toolbar, 'Tags');
      await shot(page, 'filters-popover', true);
    }
    await expect(filtersPanel.getByRole('button', { name: 'Clear facet filters' })).toHaveCount(0);
    await chip('Tag: supplies').click();
    await expect(filters).toHaveAccessibleName('Filters 2');
    await expect(chip('Tag: supplies')).toHaveCount(0);
    await expectCardOrder(compact, older, done, today);
    await filtersPanel.getByRole('button', { name: 'Clear', exact: true }).click();
    await expect(filtersPanel.getByRole('tab', { selected: true })).toBeFocused();
    await expect(filters).toHaveAccessibleName('Filters');
    await expect(chips).toHaveCount(0);
    await expectCardOrder(compact, today, read, older);
  });
});

test('Filters stays glassy and the layout pill stays legible in dark mode', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await seedSettings(page, { useSystemTheme: false, themeId: 'dark-theme' });
  const { toolbar, compact, done } = await openRoom(page);
  await expect(page.locator('body')).toHaveClass(/\bdark-theme\b/);
  await expectLayoutPill(toolbar.getByRole('group', { name: 'Thread layout' }), 32);
  const filters = await openFilterFacet(toolbar, 'Visibility');
  await filters.locator('[data-visibility-option="resolved:any"]').click();
  await filters.locator('[data-visibility-option="unread:include"]').click();
  await expect(compact.locator(`[data-thread-root-id="${done}"]`)).toBeVisible();
  await expect(filters).not.toHaveCSS('backdrop-filter', 'none');
  await shot(page, 'dark-visibility-popover', true);
});

test('Compact toolbar fits one row with navigation and members beside the room', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await seedSettings(page, { isPeopleDrawer: true });
  const { toolbar } = await openRoom(page);
  await expect(page.getByTestId('resizable-page-nav')).toBeVisible();
  await expect(page.getByTestId('resizable-members-panel')).toBeVisible();
  await expect(toolbar.getByText('Agents only', { exact: true })).toBeVisible();

  const search = toolbar.getByRole('button', { name: 'Search threads', exact: true });
  const geometry = () =>
    toolbar.evaluate((bar) => {
      const { height, top } = bar.getBoundingClientRect();
      const searchBox = bar.querySelector('[data-search-toggle]')!.getBoundingClientRect();
      return {
        oneRow: height === searchBox.height && top === searchBox.top,
        searchWrapped: searchBox.top - top >= searchBox.height,
        overflows: bar.scrollWidth > bar.clientWidth,
      };
    });
  const collapsed = { oneRow: true, searchWrapped: false, overflows: false };
  await expect(search).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(geometry).toEqual(collapsed);

  const visibility = await openFilterFacet(toolbar, 'Visibility');
  await visibility.locator('[data-visibility-option="resolved:any"]').click();
  await visibility.locator('[data-visibility-option="unread:include"]').click();
  await closeFilterPopover(toolbar);
  await expect(toolbar.locator('[data-filters-button]')).toHaveAccessibleName('Filters 2');
  const clear = toolbar.getByRole('button', { name: 'Clear facet filters' });
  await expect(clear).toBeVisible();
  await expect.configure({ soft: true, timeout: 2_000 }).poll(geometry).toEqual(collapsed);
  await clear.click();
  await expect(toolbar.locator('[data-filters-button]')).toBeFocused();

  await search.click();
  const input = toolbar.getByRole('textbox', { name: 'Search threads', exact: true });
  await expect(input).toBeFocused();
  expect(await search.boundingBox()).toMatchObject({ height: 32 });
  expect(await input.locator('..').boundingBox()).toMatchObject({ height: 32 });
  await expect.poll(geometry).toEqual({ oneRow: false, searchWrapped: true, overflows: false });
  await input.press('Escape');
  await expect(search).toBeFocused();
  await expect.poll(geometry).toEqual(collapsed);
});

test('Compact List keeps collapsed Search on one row with counted and saved filters', async ({
  page,
}) => {
  await seedSettings(page, { isPeopleDrawer: false });
  await page.setViewportSize({ width: 550, height: 800 });
  const { overview, toolbar } = await openRoom(page);
  const trigger = toolbar.locator('[data-filters-button]');
  const search = toolbar.locator('[data-search-toggle]');
  const expectSearchOnRow = async (minWidth: number, maxWidth: number, controlHeight = 28) => {
    await expect(search).toBeVisible();
    await expect(search).toHaveAttribute('aria-expanded', 'false');
    await expect
      .poll(() =>
        toolbar.evaluate(
          (bar, [min, max]) => {
            const { width, height, y } = bar.getBoundingClientRect();
            const searchBox = bar.querySelector('[data-search-toggle]')?.getBoundingClientRect();
            return {
              height,
              searchOffset: (searchBox?.y ?? 0) - y,
              inWidthRange: width >= min && width <= max,
            };
          },
          [minWidth, maxWidth] as const
        )
      )
      .toEqual({ height: controlHeight, searchOffset: 0, inWidthRange: true });
  };
  await expectSearchOnRow(480, 550);

  const tags = await openFilterFacet(toolbar, 'Tags');
  await tags.locator('[data-tag-option="supplies"]').click();
  await closeFilterPopover(toolbar);
  await expect(trigger).toHaveAccessibleName('Filters 1');
  await expectSearchOnRow(480, 550);

  await test.step('the count badge opens Filters without hitting Clear on a tight toolbar', async () => {
    await page.setViewportSize({ width: 687, height: 800 });
    // A long duration makes this row more crowded while keeping a single facet active.
    const time = toolbar.locator('[data-time-filter-button]');
    const timePanel = toolbar.locator('[data-time-filter-popover]');
    await time.click();
    await timePanel.getByRole('spinbutton', { name: 'Custom days' }).fill('3650');
    await timePanel.getByRole('button', { name: 'Apply', exact: true }).click();
    await expect(time).toHaveText('3650d');
    const barWidth = (await toolbar.boundingBox())!.width;
    expect(barWidth).toBeGreaterThan(640);
    expect(barWidth).toBeLessThanOrEqual(650);

    const badge = trigger.getByText('1', { exact: true });
    const clear = toolbar.locator('[data-filters-clear]');
    const box = (await badge.boundingBox())!;
    expect(box.x + box.width).toBeLessThan((await clear.boundingBox())!.x);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(tags).toBeVisible();
    await expect(trigger).toHaveAccessibleName('Filters 1');
    await closeFilterPopover(toolbar);
    await time.click();
    await timePanel.getByRole('button', { name: 'Any time', exact: true }).click();
  });

  await page.setViewportSize({ width: 580, height: 800 });
  const view = 'Sample view with a long name';
  await saveCurrentThreadFilter(overview, view);
  await closeFilterPopover(toolbar);
  await expect(trigger).toHaveAccessibleName(`Filters ${view}`);
  await expectSearchOnRow(480, 550);

  // With room navigation visible, this viewport leaves about 726 px for the toolbar.
  await page.setViewportSize({ width: 1100, height: 800 });
  await expectSearchOnRow(716, 736, 32);
  const constrainedWidth = (await trigger.locator('..').boundingBox())!.width;

  await page.setViewportSize({ width: 1280, height: 800 });
  await expectSearchOnRow(850, 1280, 32);
  const { width, controlsWidth } = await trigger.evaluate((button) => {
    const pill = button.parentElement!;
    const clear = pill.querySelector('[data-filters-clear]')!;
    const { borderInlineStartWidth, borderInlineEndWidth } = getComputedStyle(pill);
    return {
      width: pill.getBoundingClientRect().width,
      controlsWidth:
        button.getBoundingClientRect().width +
        clear.getBoundingClientRect().width +
        parseFloat(borderInlineStartWidth) +
        parseFloat(borderInlineEndWidth),
    };
  });
  expect(width).toBeGreaterThan(constrainedWidth);
  expect(width).toBeCloseTo(controlsWidth, 1);
});

const expectInsideViewport = async (panel: Locator) => {
  await expect(panel).toBeVisible();
  await expect
    .poll(() =>
      panel.evaluate((el) => {
        const { left, right, top, bottom } = el.getBoundingClientRect();
        return left >= 0 && right <= window.innerWidth && top >= 0 && bottom <= window.innerHeight;
      })
    )
    .toBe(true);
};

const expectCollapsedSearchHitArea = async (page: Page, toolbar: Locator, size: number) => {
  const search = toolbar.locator('[data-search-toggle]');
  await expect(search).toHaveAttribute('aria-expanded', 'false');
  await expect(search).toHaveCSS('width', `${size}px`);
  await expect(search).toHaveCSS('height', `${size}px`);
  const layer = await search.evaluate((node) => {
    const { width, height } = getComputedStyle(node, '::after');
    return { width, height };
  });
  expect(layer).toEqual({ width: '44px', height: '44px' });
  expect(await measureHitAreas(page, search)).toEqual({ checked: 1, misses: [] });
  await expectNoCompetingHits(search);
  expect(await toolbar.evaluate((bar) => bar.scrollWidth - bar.clientWidth)).toBeLessThanOrEqual(0);
};

test.describe('375 px', () => {
  test.use({ viewport: { width: 375, height: 844 }, hasTouch: true, isMobile: true });

  test('unfiltered Compact List fits one phone row in English and German @webkit', async ({
    page,
  }) => {
    const { toolbar } = await openRoom(page, { extraThreads: 6 });
    for (const [language, filtersLabel] of [
      ['en', 'Filters'],
      ['de', 'Filter'],
    ] as const) {
      await page.evaluate((code) => localStorage.setItem('i18nextLng', code), language);
      await page.reload();
      await expect(toolbar.locator('[data-filters-button]')).toHaveAccessibleName(filtersLabel);
      await expect(toolbar.locator('[data-thread-count] [data-reserve]')).toHaveAttribute(
        'data-reserve',
        '10'
      );
      await expect(toolbar.locator('[data-layout-option="list"]')).toHaveAttribute(
        'aria-pressed',
        'true'
      );
      for (const width of [360, 375, 390, 430]) {
        await page.setViewportSize({ width, height: 844 });
        for (const selector of [
          '[data-thread-count]',
          '[data-layout-option="list"]',
          '[data-layout-option="group"]',
          '[data-sort-by]',
          '[data-time-filter-button]',
          '[data-filters-inactive]',
          '[data-search-toggle]',
        ]) {
          await expect(toolbar.locator(selector)).toBeVisible();
        }
        await expect
          .poll(
            () =>
              toolbar.evaluate((bar) => ({
                height: bar.getBoundingClientRect().height,
                overflow: Math.max(
                  0,
                  bar.scrollWidth - bar.clientWidth,
                  document.documentElement.scrollWidth - innerWidth
                ),
              })),
            { message: `${language}, ${width}px: one row without overflow` }
          )
          .toEqual({ height: width === 430 ? 28 : 32, overflow: 0 });
      }
    }
    await page.setViewportSize({ width: 360, height: 844 });
    await expectCollapsedSearchHitArea(page, toolbar, 32);
    const buttons = toolbar.getByRole('button');
    await expectNoCompetingHits(buttons);
    for (const button of await buttons.all()) await expectCoarseTouchHeight(button);
  });

  test('the phone count popover locks and unlocks Last Reply order @webkit', async ({ page }) => {
    const { overview, toolbar, compact, today, read, older, roomId, reader } = await openRoom(page);
    const count = toolbar.locator('[data-thread-count]');
    const info = toolbar.locator('[data-info-popover]');
    const lock = info.locator('[data-thread-sort-freeze="info-popover"]');
    const sort = toolbar.locator('[data-sort-by="lastReply"]');
    const paint = () => sort.evaluate((button) => getComputedStyle(button).backgroundColor);
    const unlockedPaint = await paint();
    await expect(toolbar.locator('[data-thread-sort-freeze="true"]')).toBeHidden();
    for (const locked of [false, true]) {
      await count.tap();
      await expect(lock).toHaveAccessibleName(locked ? /^Unlock sort order/ : /^Lock sort order/);
      await expect(lock).toHaveAttribute('aria-pressed', String(locked));
      expect((await lock.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await lock.tap();
      await expect(info).toBeHidden();
      await expect(count).toBeFocused();
      if (locked) {
        await expect.poll(paint).toBe(unlockedPaint);
        await expectCardOrder(compact, older, today, read);
      } else {
        await expect(overview.locator('[aria-live="polite"]')).toContainText(/sort locked/i);
        await expect.poll(paint).not.toBe(unlockedPaint);
        const body = 'The planting guide is ready.';
        await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
          msgtype: 'm.text',
          body,
          'm.relates_to': {
            rel_type: 'm.thread',
            event_id: older,
            'm.in_reply_to': { event_id: older },
          },
        });
        await expect(compact.locator(`[data-thread-root-id="${older}"]`)).toContainText(body);
        await expectCardOrder(compact, today, read, older);
      }
    }
    await count.tap();
    const visibleLock = toolbar.locator('[data-thread-sort-freeze]:visible');
    for (const [width, location] of [
      [458, 'info-popover'],
      [459, 'true'],
    ] as const) {
      await page.setViewportSize({ width, height: 844 });
      await expect(info).toBeVisible();
      await expect(visibleLock).toHaveCount(1);
      await expect(visibleLock).toHaveAttribute('data-thread-sort-freeze', location);
    }
    await page.setViewportSize({ width: 375, height: 844 });
    await count.tap();
    await selectThreadLayout(toolbar, 'group');
    await count.tap();
    await expect(info).toBeVisible();
    await expect(lock).toHaveCount(0);
  });

  test('the floating toolbar keeps concentric insets on a narrow phone @webkit', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    // Agent rooms add layout controls and can legitimately wrap at 320px.
    const { overview, toolbar } = await openRoom(page, { withAgent: false });
    const count = toolbar.locator('[data-thread-count]');
    const search = toolbar.locator('[data-search-toggle]');
    await expect(count).toHaveText('3');
    await expect(toolbar.locator('[data-filters-button]')).toHaveCSS('width', '32px');
    await expect(toolbar.locator('[data-thread-sort-freeze="true"]')).toBeHidden();
    await expect(search).toHaveAttribute('aria-expanded', 'false');
    await expect
      .poll(() =>
        toolbar.evaluate((bar) => {
          const row = bar.getBoundingClientRect();
          const searchBox = bar.querySelector('[data-search-toggle]')!.getBoundingClientRect();
          return { height: row.height, searchOffset: searchBox.top - row.top };
        })
      )
      .toEqual({ height: 32, searchOffset: 0 });
    await expectCollapsedSearchHitArea(page, toolbar, 32);
    const checkInsets = async (direction: 'ltr' | 'rtl', scale: number) => {
      const geometry = await count.evaluate((button) => {
        const bar = button.closest('[role="toolbar"]')!;
        const shell = button.closest('[data-room-thread-overview]')!;
        const outer = shell.getBoundingClientRect();
        const first = button.getBoundingClientRect();
        const shellStyle = getComputedStyle(shell);
        return {
          direction: shellStyle.direction,
          leading:
            shellStyle.direction === 'rtl' ? outer.right - first.right : first.left - outer.left,
          top: first.top - outer.top,
          bottom: outer.bottom - bar.getBoundingClientRect().bottom,
          overflow: bar.scrollWidth - bar.clientWidth,
          buttonRadius: getComputedStyle(button).borderStartStartRadius,
          outerRadius: shellStyle.borderStartStartRadius,
          rimRadius: getComputedStyle(shell, '::before').borderStartStartRadius,
        };
      });
      expect(geometry.direction).toBe(direction);
      expect(geometry.overflow).toBeLessThanOrEqual(0);
      expect(geometry.buttonRadius).toBe(`${8 * scale}px`);
      expect(geometry.outerRadius).toBe(`${16 * scale + 1}px`);
      expect(geometry.rimRadius).toBe(geometry.outerRadius);
      // The browser can snap the physical hairline to a device pixel at fractional zoom.
      for (const inset of [geometry.leading, geometry.top, geometry.bottom]) {
        expect(Math.abs(inset - (8 * scale + 1))).toBeLessThan(1);
      }
      await expectInsideViewport(overview);
    };
    await checkInsets('ltr', 1);
    await seedSettings(page, { pageZoom: 125 });
    await page.reload();
    await expect(page.locator('html')).toHaveCSS('font-size', '20px');
    await expect(count).toHaveText('3');
    await page.evaluate(() => {
      document.documentElement.dir = 'rtl';
    });
    await checkInsets('rtl', 1.25);
    const time = toolbar.locator('[data-time-filter-button]');
    await time.tap();
    await expectInsideViewport(toolbar.locator('[data-time-filter-popover]'));
    await page.keyboard.press('Escape');
    await expect(time).toBeFocused();
  });

  test('expanded search fills the phone toolbar and clears in place @webkit', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { toolbar } = await openRoom(page);
    const toggle = toolbar.locator('[data-search-toggle]');
    for (const width of [340, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expectCollapsedSearchHitArea(page, toolbar, 32);
      const filters = toolbar.getByRole('button', { name: 'Filters', exact: true });
      expect
        .soft((await toggle.boundingBox())!.y, `Search beside Filters at ${width}px`)
        .toBe((await filters.boundingBox())!.y);
    }
    await toggle.tap();
    const search = toolbar.locator('[data-search-input]');
    await expect(search).toBeFocused();
    expect(await toggle.boundingBox()).toMatchObject({ width: 36, height: 36 });
    expect(await search.locator('..').boundingBox()).toMatchObject({ height: 36 });
    await expectCoarseTouchHeight(toggle);
    const { barWidth, fieldWidth, rightGap, overflow } = await search.evaluate((input) => {
      const bar = input.closest('[role="toolbar"]')!;
      const field = input.parentElement!;
      return {
        barWidth: bar.clientWidth,
        fieldWidth: field.getBoundingClientRect().width,
        rightGap: bar.getBoundingClientRect().right - field.getBoundingClientRect().right,
        overflow: bar.scrollWidth - bar.clientWidth,
      };
    });
    expect(fieldWidth).toBeGreaterThan(barWidth - 48);
    expect(rightGap).toBeLessThan(2);
    expect(overflow).toBeLessThanOrEqual(0);
    await search.fill('planting');
    await toolbar.getByRole('button', { name: 'Clear search' }).tap();
    await expect(search).toHaveValue('');
    await expect(search).toBeFocused();
  });

  test('the Time clock and retiring Clear animate in the phone toolbar', async ({ page }) => {
    const { toolbar } = await openRoom(page);
    const time = toolbar.locator('[data-time-filter-button]');
    const timePanel = toolbar.locator('[data-time-filter-popover]');

    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const clock = time.locator('svg[data-icon-motion="clock"]');
    await expect(clock).toBeVisible();
    const hand = clock.locator('path:nth-child(2)');
    await pauseIconGesture(hand);
    await time.tap();
    await expect(timePanel).toBeVisible();
    await expect(hand).not.toHaveCSS('transform', 'none');
    await finishIconGesture(hand);
    await timePanel.getByRole('button', { name: 'Last 7 days', exact: true }).tap();
    await expect(timePanel).toHaveCount(0);
    await expect(time.getByText('7d', { exact: true })).toBeVisible();
    await expect(clock).toHaveCount(0);

    const filters = await openFilterFacet(toolbar, 'Tags');
    await filters.locator('[data-tag-option="supplies"]').tap();
    await closeFilterPopover(toolbar);
    await expect(time).toHaveCSS('height', '32px');

    await openFilters(toolbar);
    const trigger = toolbar.locator('[data-filters-button]');
    const clear = toolbar.getByRole('button', { name: 'Clear facet filters' });
    const clearGlyph = toolbar.locator('svg[data-icon-motion="clear"]');
    await pauseIconGesture(clearGlyph);
    await clear.tap();
    await expect(filters).toHaveCount(0);
    await expect(clear).toHaveCount(0);
    await expect(trigger).toHaveAccessibleName('Filters');
    await expect(trigger).toBeFocused();
    await expect(clearGlyph).not.toHaveCSS('transform', 'none');
    await expect(clearGlyph).toHaveCSS('transform-origin', '7px 7px');
    await expect(time).toHaveCSS('height', '32px');
    await finishIconGesture(clearGlyph);
    await expect(clearGlyph).toHaveCount(0);
    await expect(time.getByText('7d', { exact: true })).toBeVisible();
    await expect(time).toHaveCSS('height', '32px');
    await expectInsideViewport(toolbar);
  });

  test('Compact Reset all keeps its outline and returns focus to the list @webkit', async ({
    page,
  }) => {
    const { toolbar, compact } = await openRoom(page);
    await toolbar.getByRole('button', { name: 'For me', exact: true }).tap();
    await toolbar.getByRole('button', { name: 'Search threads', exact: true }).tap();
    await toolbar.locator('[data-search-input]').fill('no-matching-garden-thread');
    const empty = compact.locator('[data-compact-room-empty-state="filtered"]');
    const reset = empty.getByRole('button', { name: 'Reset all', exact: true });
    await boxedTouchPoint(reset);
    const line = await empty
      .locator('[data-empty-state-ring="neutral"]')
      .evaluate((ring) => getComputedStyle(ring).borderTopColor);
    const face = reset.locator(':scope > span');
    await expect(face).toHaveCSS('border-top-color', line);
    await expect(face).toHaveCSS('border-top-style', 'solid');
    await expect(face).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(reset).toHaveCSS('border-top-width', '0px');
    await expectNoCompetingHits(empty.getByRole('button'));
    await reset.press('Enter');
    await expect(empty).toHaveCount(0);
    await expectCompactCardCount(compact, 3);
    await expect(compact).toBeFocused();
  });

  test('phone controls stay inside the toolbar while chips wrap inside Filters @webkit', async ({
    page,
  }) => {
    await seedSettings(page, { useSystemTheme: false, themeId: 'light-theme' });
    const { overview, toolbar, compact } = await openRoom(page, { cleanupEligible: true });
    await expect(page.locator('body')).toHaveClass(/\blight-theme\b/);
    const cardBox = (await compact.locator(CARD).first().boundingBox())!;
    const barBox = (await overview.boundingBox())!;
    expect(Math.abs(cardBox.x - barBox.x), 'card left edge').toBeLessThanOrEqual(1);
    expect(Math.abs(cardBox.width - barBox.width), 'card width').toBeLessThanOrEqual(1);
    const expectPhoneGeometry = async (mayWrap = false) => {
      await expectInsideViewport(toolbar);
      const dimensions = await toolbar.evaluate((bar) => ({
        height: bar.getBoundingClientRect().height,
        overflow: bar.scrollWidth - bar.clientWidth,
        documentWidth: document.documentElement.scrollWidth,
      }));
      expect(dimensions.height).toBeGreaterThanOrEqual(32);
      if (mayWrap) expect(dimensions.height).toBeLessThanOrEqual(32 + 44 + 1);
      else expect(dimensions.height).toBe(32);
      expect(dimensions.overflow).toBeLessThanOrEqual(0);
      expect(dimensions.documentWidth).toBeLessThanOrEqual(375);
    };
    const robot = toolbar.getByRole('button', { name: 'Agents only' });
    await robot.tap();
    await expect(robot).toHaveAttribute('aria-pressed', 'true');
    const toolbarCleanup = toolbar.locator('[data-stale-cleanup-trigger="toolbar"]');
    await expect(toolbarCleanup).toHaveCount(1);
    await expect(toolbarCleanup).toBeHidden();
    await expectPhoneGeometry();
    const review = compact.locator('[data-stale-cleanup-trigger="divider"]');
    await tapBoxedTarget(review, 'inset-face');
    const cleanupDialog = page.getByRole('dialog', { name: 'Resolve inactive threads' });
    await expect(
      cleanupDialog.getByRole('checkbox', { name: 'Draft a planting guide' })
    ).toBeChecked();
    await cleanupDialog.getByRole('button', { name: 'Close' }).tap();
    await expect(cleanupDialog).toBeHidden();
    const sort = toolbar.locator('[data-sort-by]');
    await expect(sort).toHaveAttribute('data-sort-direction', 'desc');
    await sort.tap();
    await expect(sort).toHaveAttribute('data-sort-direction', 'asc');
    await expect(review).toHaveCount(0);
    await expectPhoneGeometry();
    const threadCount = toolbar.locator('[data-thread-count]');
    await threadCount.tap();
    const info = toolbar.locator('[data-info-popover]');
    await expectInsideViewport(info);
    await info.locator('[data-stale-cleanup-trigger="info-popover"]').tap();
    await expect(info).toHaveCount(0);
    await expect(
      cleanupDialog.getByRole('checkbox', { name: 'Draft a planting guide' })
    ).toBeChecked();
    await cleanupDialog.getByRole('button', { name: 'Close' }).tap();
    await expect(cleanupDialog).toBeHidden();
    await expect(threadCount).toBeFocused();
    await sort.tap();
    await expect(sort).toHaveAttribute('data-sort-direction', 'desc');
    await robot.tap();
    await expect(robot).toHaveAttribute('aria-pressed', 'false');
    await expectPhoneGeometry();
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    for (const name of ['For me', 'Agents only', 'Time', 'Search threads', 'List', 'Group']) {
      const button = toolbar.getByRole('button', { name, exact: true });
      const box = await button.boundingBox();
      expect(box, name).toMatchObject({ width: 32, height: 32 });
      await expect(button.locator('svg:visible')).toHaveCSS('width', '14px');
      await expectCoarseTouchHeight(button, name);
    }
    const inactiveFilters = toolbar.locator('[data-filters-button]');
    expect(await inactiveFilters.boundingBox()).toMatchObject({ width: 32, height: 32 });
    await expectCoarseTouchHeight(inactiveFilters, 'Filters');
    await expectCollapsedSearchHitArea(page, toolbar, 32);
    await expectNoCompetingHits(toolbar.getByRole('button'));
    const layouts = toolbar.getByRole('group', { name: 'Thread layout' });
    await expect(layouts.getByRole('button')).toHaveCount(2);
    await expect(layouts).toHaveCSS('width', '64px');
    await expectLayoutPill(layouts, 32);
    const group = layouts.getByRole('button', { name: 'Group' });
    await group.tap();
    await expect(group).toHaveAttribute('aria-pressed', 'true');
    await expectLayoutPill(layouts, 32);
    const quiet = compact.locator('[data-compact-section="quiet"]');
    const quietCleanup = quiet.locator('[data-stale-cleanup-trigger="quiet-header"]');
    const quietToggle = quiet.getByRole('button', { name: /^Quiet · / });
    await expect(quietToggle).toHaveAttribute('aria-expanded', /^(true|false)$/);
    const expanded = (await quietToggle.getAttribute('aria-expanded'))!;
    const quietEdge = await boxedTouchPoint(quietCleanup, 'inset-face');
    const quietFace = quietCleanup.locator(':scope > span');
    await expect(quietFace).toHaveCSS('min-block-size', '32px');
    expect(
      await quietFace.evaluate((face) => {
        const { paddingInlineStart, paddingInlineEnd } = getComputedStyle(face);
        return parseFloat(paddingInlineStart) < parseFloat(paddingInlineEnd);
      })
    ).toBe(true);
    await expectNoCompetingHits(quietToggle.or(quietCleanup));
    await page.touchscreen.tap(quietEdge.x, quietEdge.y);
    await expect(cleanupDialog).toBeVisible();
    await cleanupDialog.getByRole('button', { name: 'Close' }).tap();
    await expect(cleanupDialog).toBeHidden();
    await expect(quietCleanup).toBeFocused();
    await expect(quietToggle).toHaveAttribute('aria-expanded', expanded);
    await selectThreadLayout(toolbar, 'list');
    await toolbar.locator('[data-thread-count]').click();
    await expectInsideViewport(toolbar.locator('[data-info-popover]'));
    await page.keyboard.press('Escape');
    await expect(toolbar.locator('[data-info-popover]')).toHaveCount(0);
    const time = toolbar.locator('[data-time-filter-button]');
    const timePanel = toolbar.locator('[data-time-filter-popover]');
    await time.tap();
    await expectInsideViewport(timePanel);
    await timePanel.getByRole('button', { name: 'Last 7 days', exact: true }).tap();
    await expect(timePanel).toHaveCount(0);
    await expect(time.getByText('7d', { exact: true })).toBeVisible();
    await expectPhoneGeometry();
    const filters = await openFilterFacet(toolbar, 'Visibility');
    await expectInsideViewport(filters);
    await expect(filters.getByRole('tablist')).toHaveAttribute('aria-orientation', 'horizontal');
    await closeFilterPopover(toolbar);
    await shot(page, 'narrow');

    await openFilterFacet(toolbar, 'Visibility');
    await filters.locator('[data-visibility-option="resolved:any"]').tap();
    await filters.locator('[data-visibility-option="unread:include"]').tap();
    const tags = await openFilterFacet(toolbar, 'Tags');
    await tags.locator('[data-tag-option="planning"]').tap();
    await tags.locator('[data-tag-option="supplies"]').tap();
    const people = await openFilterFacet(toolbar, 'People');
    const personOptions = people.locator('[data-person-option]');
    await expect(personOptions).toHaveCount(2);
    await personOptions.first().tap();
    await personOptions.last().tap();
    await closeFilterPopover(toolbar);
    const trigger = toolbar.locator('[data-filters-button]');
    await expect(trigger).toHaveAccessibleName('Filters 6');
    await expect(overview.locator('[data-active-filter-chips]')).toHaveCount(0);
    await expectPhoneGeometry(true);
    await openFilters(toolbar);
    await expectInsideViewport(filters);
    const overviewBox = (await overview.boundingBox())!;
    expect((await filters.boundingBox())!.y).toBeGreaterThanOrEqual(
      overviewBox.y + overviewBox.height
    );

    const strip = filters.getByRole('group', { name: 'Active thread filters', exact: true });
    await expect(strip.getByRole('button', { name: 'Remove filter: Tags (2)' })).toBeVisible();
    await expect(strip.getByRole('button', { name: 'Remove filter: People (2)' })).toBeVisible();
    const chipBoxes = await strip
      .locator('[data-active-filter-chip]')
      .evaluateAll((chips) => chips.map((chip) => chip.getBoundingClientRect().height));
    for (const height of chipBoxes) expect(height).toBeLessThanOrEqual(32);
    await openFilterFacet(toolbar, 'Visibility');
    await shot(page, 'phone-filters-popover', true);

    await test.step('the chip header stays pinned while the facet body scrolls', async () => {
      const viewport = page.viewportSize()!;
      await page.setViewportSize({ ...viewport, height: 440 });
      await openFilterFacet(toolbar, 'Visibility');
      await expectInsideViewport(filters);
      const headerY = (await strip.boundingBox())!.y;
      const body = filters.getByRole('tablist').locator('..');
      await expect
        .poll(() =>
          body.evaluate((el) => {
            el.scrollTop = el.scrollHeight;
            return el.scrollTop;
          })
        )
        .toBeGreaterThan(0);
      await expect(strip).toBeVisible();
      expect((await strip.boundingBox())!.y).toBe(headerY);
      await page.setViewportSize(viewport);
    });

    await test.step('the whole popover scrolls when the viewport is short', async () => {
      const viewport = page.viewportSize()!;
      await page.setViewportSize({ ...viewport, height: 300 });
      const tabs = filters.getByRole('tablist');
      expect((await tabs.locator('..').boundingBox())!.height).toBeGreaterThan(0);
      await tabs.getByRole('tab', { name: 'Tags 2', exact: true }).tap();
      await tabs.getByRole('tab', { name: 'Visibility 2', exact: true }).tap();
      const panel = filters.getByRole('tabpanel', { name: 'Visibility 2' });
      expect((await panel.boundingBox())!.height).toBeGreaterThan(0);
      const hideIgnored = panel.locator('[data-visibility-option="ignored:exclude"]');
      await hideIgnored.tap();
      await expect(hideIgnored).toBeInViewport();
      expect(await filters.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      await page.setViewportSize(viewport);
    });

    await strip.getByRole('button', { name: 'Tags (2)', exact: true }).tap();
    await expect(
      tags.getByRole('tab', { name: 'Tags 2', exact: true, selected: true })
    ).toBeFocused();
    await strip.getByRole('button', { name: 'People (2)', exact: true }).tap();
    await expect(
      people.getByRole('tab', { name: 'People 2', exact: true, selected: true })
    ).toBeFocused();
    const chipRows = await strip
      .locator('[data-active-filter-chip]')
      .evaluateAll((chips) => new Set(chips.map((chip) => chip.getBoundingClientRect().top)).size);
    expect(chipRows).toBeGreaterThan(1);

    await strip.getByRole('button', { name: 'Remove filter: People (2)', exact: true }).tap();
    await expect(strip.getByRole('button', { name: 'People (2)', exact: true })).toHaveCount(0);
    await expect(trigger).toHaveAccessibleName('Filters 4');

    await filters.getByRole('button', { name: 'Save filter', exact: true }).tap();
    await expectInsideViewport(filters);
    await expect(filters.getByRole('tab', { name: 'Saved', exact: true })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    const name = filters.getByRole('textbox', { name: 'View name', exact: true });
    await expect(name).toBeFocused();
    await filters.getByRole('button', { name: 'Clear', exact: true }).tap();
    await expect(strip).toHaveCount(0);
    await expect(filters.getByRole('tab', { name: 'Saved', selected: true })).toBeFocused();
    await expect(time).toHaveAccessibleName('Time');
    await closeFilterPopover(toolbar);

    await time.tap();
    await timePanel.getByRole('button', { name: 'Last 7 days', exact: true }).tap();
    await openFilterFacet(toolbar, 'Tags');
    await filters.locator('[data-tag-option="supplies"]').tap();
    const clear = toolbar.locator('[data-filters-clear]');
    await expect(clear).toHaveAccessibleName('Clear facet filters');
    expect(await clear.boundingBox()).toMatchObject({ width: 30, height: 30 });
    await expectCoarseTouchHeight(clear);
    const { x, y, width } = (await clear.boundingBox())!;
    // The split controls extend their hit area above the painted button on touch.
    await page.touchscreen.tap(x + width / 2, y - 3);
    await expect(filters).toHaveCount(0);
    await expect(clear).toHaveCount(0);
    await expect(trigger).toHaveAccessibleName('Filters');
    await expect(trigger).toBeFocused();
    await expect(time.getByText('7d', { exact: true })).toBeVisible();
    await expectPhoneGeometry();

    await openFilterFacet(toolbar, 'Tags');
    await filters.locator('[data-tag-option="supplies"]').tap();
    const savedName = 'Sample view with a long name';
    await saveCurrentThreadFilter(overview, savedName);
    await closeFilterPopover(toolbar);
    await expect(trigger).toHaveAccessibleName(`Filters ${savedName}`);
    await expect(trigger.getByText(savedName, { exact: true })).toHaveAttribute('title', savedName);
    await expectPhoneGeometry(true);
    await expectCollapsedSearchHitArea(page, toolbar, 32);

    // Sample in the same resize delivery as the app, before a later render can catch up.
    const insetSamples = await overview.evaluateHandle((bar, viewSelector) => {
      const slot = bar.parentElement!;
      const view = slot.parentElement!.querySelector(viewSelector)!;
      const initialWidth = slot.offsetWidth;
      const samples: { slotBottom: number; paddedTop: number }[] = [];
      const observer = new ResizeObserver(() => {
        if (slot.offsetWidth === initialWidth) return;
        samples.push({
          slotBottom: slot.getBoundingClientRect().bottom,
          paddedTop:
            view.getBoundingClientRect().top + Number.parseFloat(getComputedStyle(view).paddingTop),
        });
      });
      observer.observe(slot);
      return { samples, observer };
    }, COMPACT_VIEW);
    await page.setViewportSize({ width: 435, height: 844 });
    await expectCollapsedSearchHitArea(page, toolbar, 28);
    await toolbar.evaluate((bar) => bar.setAttribute('dir', 'rtl'));
    await expectCollapsedSearchHitArea(page, toolbar, 28);
    const samples = await insetSamples.evaluate(({ samples, observer }) => {
      observer.disconnect();
      return samples;
    });
    expect(samples.length).toBeGreaterThan(0);
    for (const { slotBottom, paddedTop } of samples) {
      const gap = paddedTop - slotBottom;
      expect(Math.abs(gap), 'list starts below the resized slot').toBeLessThanOrEqual(1);
    }
  });
});
