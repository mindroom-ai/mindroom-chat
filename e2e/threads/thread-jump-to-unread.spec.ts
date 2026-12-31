import { setTimeout as wait } from 'node:timers/promises';
import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as homeserver,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  joinRoom,
  postReadReceipt,
  seedRoomOverviewState,
  sendRoomMessage,
  threadRelation,
} from '../helpers/matrix';
import {
  distanceFromReadableTop,
  gapToLatest,
  scrollBox,
  settlePaint,
  threadRelations,
  trackReads,
  withheldEventPaths,
  withholdEvents,
} from '../helpers/threadHistory';

const theme = process.env.THREAD_READ_RELOAD_THEME ?? 'light-theme';
const pill = (page: Page) => page.getByRole('button', { name: 'Jump to Unread', exact: true });
const row = (page: Page, id: string) => scrollBox(page).locator(`[data-message-id="${id}"]`);
const divider = (page: Page) => scrollBox(page).getByRole('separator', { name: 'New Messages' });
const expectDividerAt = async (page: Page, id: string) => {
  await expect(divider(page)).toHaveCount(1);
  await expect(
    divider(page).locator('xpath=ancestor::*[@data-index][1]').locator(`[data-message-id="${id}"]`)
  ).toHaveCount(1);
};
const landedPx = 4;
const stagedPageSize = 20;
const findQuery = 'Lighthouse telemetry';

test.use({ viewport: { width: 1200, height: 760 } });
test.afterEach(async ({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }));

const openThread = async (
  page: Page,
  {
    count,
    read = false,
    staged = false,
    threadedReceipt = !staged,
    roomReceiptAfter,
    pageSize = stagedPageSize,
    findMatches = false,
  }: {
    count: number;
    read?: boolean;
    staged?: boolean;
    threadedReceipt?: boolean;
    roomReceiptAfter?: number;
    pageSize?: number;
    findMatches?: boolean;
  }
) => {
  const stamp = Date.now();
  const reader = await registerDisposableUser(`jtu_reader_${stamp}`, 'unread-fixture-password');
  const writer = await registerDisposableUser(`jtu_writer_${stamp}`, 'unread-fixture-password');
  const roomId = await createRoom(homeserver, reader.accessToken, {
    name: 'Garden notes',
    invite: [writer.userId],
  });
  await joinRoom(homeserver, writer.accessToken, roomId);
  const root = await sendRoomMessage(homeserver, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'How are the seedlings?',
  });
  const ids: string[] = [];
  const receiptAfter = roomReceiptAfter ?? 0;
  /* eslint-disable no-await-in-loop */
  for (let i = 0; i <= count; i += 1) {
    // Timestamp ties are ordered by event ID, not by send order.
    await wait(5);
    // Keep the first unread above the Latest viewport, with the reply page spanning the receipt.
    const notes =
      findMatches ||
      (roomReceiptAfter !== undefined && (i > receiptAfter || pageSize > stagedPageSize))
        ? '\nLeave space between pots.\nWater again tomorrow.'
        : '';
    const match = findMatches && (i === 1 || i === count) ? ` ${findQuery}.` : '';
    ids.push(
      await sendRoomMessage(homeserver, writer.accessToken, roomId, {
        msgtype: 'm.text',
        body: `Seedling ${i + 1} is ready.${notes}${match}`,
        ...threadRelation(root, ids.at(-1)),
      })
    );
    if (i === receiptAfter && !read) {
      let target = ids[i]!;
      if (roomReceiptAfter !== undefined) {
        await wait(5);
        target = await sendRoomMessage(homeserver, writer.accessToken, roomId, {
          msgtype: 'm.text',
          body: 'The garden shed is open.',
        });
      }
      // An unthreaded receipt retains its timestamp even before the target has hydrated.
      await postReadReceipt(
        homeserver,
        reader.accessToken,
        roomId,
        target,
        threadedReceipt && roomReceiptAfter === undefined ? root : undefined
      );
    }
  }
  /* eslint-enable no-await-in-loop */
  const newest = ids.at(-1)!;
  if (read) await postReadReceipt(homeserver, reader.accessToken, roomId, newest, root);
  const served = new Set<string>();
  let olderAvailable = false;
  let olderCursor = false;
  let olderRequests = 0;
  if (staged) {
    await page.route(withheldEventPaths, withholdEvents(new Set(ids.slice(0, -pageSize))));
    await page.route(threadRelations(root), async (route) => {
      const url = new URL(route.request().url());
      const older = url.searchParams.has('from');
      if (older) olderRequests += 1;
      if (older && !olderAvailable) {
        await route.fulfill({
          status: 503,
          json: { errcode: 'M_UNKNOWN', error: 'History pending' },
        });
        return;
      }
      url.searchParams.set('limit', String(pageSize));
      const response = await route.fetch({ url: url.href });
      const { chunk, next_batch: next } = (await response.json()) as {
        chunk: { event_id: string }[];
        next_batch?: string;
      };
      chunk?.forEach(({ event_id }) => served.add(event_id));
      olderCursor ||= !older && !!next;
      await route.fulfill({ response });
    });
  }
  await page.addInitScript((themeId) => {
    localStorage.setItem('settings', JSON.stringify({ useSystemTheme: false, themeId }));
  }, theme);
  await loginWithPassword(page, { homeserver, ...reader });
  await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'compact' });
  await page.bringToFront();
  await page.goto(`/home/${encodeURIComponent(roomId)}`);
  const card = page.locator(`[data-thread-root-id="${root}"]`);
  if (read) await expect(card).not.toHaveAttribute('data-thread-unread', 'true');
  else await expect(card).toHaveAttribute('data-thread-unread', 'true');
  const receipts = trackReads(page)(root);
  await card.click();
  await expect(row(page, newest)).toBeInViewport({ ratio: 1, timeout: 30_000 });
  await expect.poll(() => gapToLatest(scrollBox(page))).toBeLessThanOrEqual(landedPx);
  if (!read) await expect.poll(() => receipts.acknowledged).toContain(newest);
  return {
    first: ids[receiptAfter + 1]!,
    newest,
    firstLoaded: ids.at(-pageSize)!,
    lastRead: ids[receiptAfter]!,
    olderCursor,
    olderRequests: () => olderRequests,
    served,
    card,
    sendLiveReply: () =>
      sendRoomMessage(homeserver, writer.accessToken, roomId, {
        msgtype: 'm.text',
        body: 'A new leaf appeared.',
        ...threadRelation(root, newest),
      }),
    readReply: (id: string) => postReadReceipt(homeserver, reader.accessToken, roomId, id, root),
    releaseOlder: () => {
      olderAvailable = true;
    },
  };
};

const jumpFromLatest = async (page: Page) => {
  const { first, served, releaseOlder } = await openThread(page, { count: 32, staged: true });
  expect(served.has(first), 'first unread not fetched on open').toBe(false);
  await expect(row(page, first)).toHaveCount(0);
  await expect(pill(page)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Mark as Read', exact: true })).toHaveCount(0);
  if (page.viewportSize()?.width === 390)
    await test
      .info()
      .attach('phone-unread-pill', { body: await page.screenshot(), contentType: 'image/png' });
  const url = page.url();
  releaseOlder();
  await pill(page).click();
  await expect.poll(() => distanceFromReadableTop(row(page, first))).toBeLessThanOrEqual(landedPx);
  expect(served.has(first), 'click back-paginates').toBe(true);
  await expectDividerAt(page, first);
  await expect(pill(page)).toHaveCount(0);
  await expect(page).toHaveURL(url);
};

test('jumps from Latest to the first unread across history pages', async ({ page }) => {
  await jumpFromLatest(page);
});

test.describe('at phone width', () => {
  test.use({ viewport: { width: 390, height: 740 }, hasTouch: true });
  test('jumps from Latest to the first unread across history pages', async ({ page }) => {
    await jumpFromLatest(page);
  });
});

for (const [name, options] of [
  ['only one unread reply', { count: 1 }],
  ['all unread replies fit', { count: 3 }],
  ['the thread was read', { count: 24, read: true }],
] as const) {
  test(`does not offer a jump when ${name}`, async ({ page }) => {
    const { card, first, sendLiveReply, readReply } = await openThread(page, options);
    if (options.count === 3) await expect(row(page, first)).toBeInViewport({ ratio: 1 });
    await settlePaint(page);
    await expect(pill(page)).toHaveCount(0);
    if (options.count !== 3) return;
    await expectDividerAt(page, first);
    const live = await sendLiveReply();
    await expect(row(page, live)).toBeVisible();
    await expectDividerAt(page, first);
    await readReply(live);
    await page.goBack();
    await expect(card).not.toHaveAttribute('data-thread-unread', 'true');
    await card.click();
    await expect(row(page, live)).toBeInViewport({ ratio: 1 });
    await expect(divider(page)).toHaveCount(0);
  });
}

test('keeps the pill after the opening receipt until scrolling reaches the first unread', async ({
  page,
}) => {
  // Use multiline replies so the first unread is clearly above the Latest viewport.
  const { first } = await openThread(page, { count: 18, findMatches: true });
  await expect(pill(page)).toBeVisible();
  const box = scrollBox(page);
  await box.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
    element.scrollTop = 0;
  });
  await expect(row(page, first)).toBeInViewport({ ratio: 1 });
  await expect(pill(page)).toHaveCount(0);
  await expectDividerAt(page, first);

  await box.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: 1 }));
    element.scrollTop = element.scrollHeight;
  });
  await expect.poll(() => gapToLatest(box)).toBeLessThanOrEqual(landedPx);
  await settlePaint(page);
  await expect(pill(page)).toHaveCount(0);
});

test('keeps the jump retryable when older pages are withheld', async ({ page }) => {
  const { first, firstLoaded, served, releaseOlder } = await openThread(page, {
    count: 32,
    staged: true,
  });
  await pill(page).click();
  await expect
    .poll(() => distanceFromReadableTop(row(page, firstLoaded)))
    .toBeLessThanOrEqual(landedPx);
  expect(served.has(first)).toBe(false);
  await expect(pill(page)).toBeVisible();
  await expect(divider(page)).toHaveCount(0);

  releaseOlder();
  await pill(page).click();
  await expect.poll(() => distanceFromReadableTop(row(page, first))).toBeLessThanOrEqual(landedPx);
  expect(served.has(first)).toBe(true);
  await expect(pill(page)).toHaveCount(0);
  await expectDividerAt(page, first);
});

test('resolves the opening threaded receipt when its history page arrives', async ({ page }) => {
  const { first, lastRead, served, releaseOlder } = await openThread(page, {
    count: 32,
    staged: true,
    threadedReceipt: true,
  });
  expect(served.has(lastRead)).toBe(false);
  expect(served.has(first)).toBe(false);
  await expect(divider(page)).toHaveCount(0);
  await expect(pill(page)).toHaveCount(0);

  const box = scrollBox(page);
  releaseOlder();
  await box.evaluate((el) => {
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
    el.scrollTop = 0;
  });
  await expect.poll(() => served.has(lastRead)).toBe(true);
  await box.evaluate((el) => (el.scrollTop = 0));
  await expectDividerAt(page, first);
  await expect(pill(page)).toHaveCount(0);
});

test('keeps the pill when manually scrolling to the oldest loaded unread reply', async ({
  page,
}) => {
  const { first, firstLoaded, served } = await openThread(page, { count: 32, staged: true });
  await expect(pill(page)).toBeVisible();
  await scrollBox(page).evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
    element.scrollTop = 0;
  });
  await expect(row(page, firstLoaded)).toBeInViewport({ ratio: 1 });
  await settlePaint(page);
  expect(served.has(first)).toBe(false);
  await expect(pill(page)).toBeVisible();
});

for (const action of ['scroll', 'click'] as const) {
  test(`dismisses on ${action} when loaded replies span an unrelated room receipt`, async ({
    page,
  }) => {
    const { first, lastRead, olderCursor, olderRequests, served } = await openThread(page, {
      staged: true,
      // Leave two virtualizer lookbehind viewports plus headroom before the click landing.
      ...(action === 'click'
        ? { count: 75, roomReceiptAfter: 60, pageSize: 64 }
        : { count: 32, roomReceiptAfter: 17 }),
    });
    expect(olderCursor, 'the staged reply page still has an older cursor').toBe(true);
    expect(served.has(lastRead), 'the loaded page spans the receipt').toBe(true);
    expect(served.has(first), 'first unread already loaded').toBe(true);
    await expect(pill(page)).toBeVisible();

    if (action === 'scroll') {
      await scrollBox(page).evaluate((element) => {
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
        element.scrollTop = 0;
      });
      await expect(row(page, first)).toBeInViewport({ ratio: 1 });
    } else {
      const requestsBeforeClick = olderRequests();
      await pill(page).click();
      await expect
        .poll(() => distanceFromReadableTop(row(page, first)))
        .toBeLessThanOrEqual(landedPx);
      expect(olderRequests(), 'jump does not request older pages').toBe(requestsBeforeClick);
    }
    await expect(pill(page)).toHaveCount(0);
  });
}

test('hides the jump while Find is open and restores it when Find closes', async ({ page }) => {
  const { first, newest } = await openThread(page, { count: 18, findMatches: true });
  await expect(pill(page)).toBeVisible();
  await page.keyboard.press('ControlOrMeta+f');
  const find = page.getByRole('searchbox', { name: 'Find in conversation' });
  await expect(find).toBeFocused();
  await expect(pill(page)).toHaveCount(0);
  await find.fill(findQuery);
  await expect(page.getByText('2 of 2', { exact: true })).toBeVisible();
  await find.press('Shift+Enter');
  await expect(page.getByText('1 of 2', { exact: true })).toBeVisible();
  await expect(row(page, first)).toBeInViewport({ ratio: 1 });
  await find.press('Enter');
  await expect(page.getByText('2 of 2', { exact: true })).toBeVisible();
  await expect(row(page, newest)).toBeInViewport({ ratio: 1 });
  await expect(row(page, first)).not.toBeInViewport();
  await find.press('Escape');
  await expect(find).toHaveCount(0);
  await expect(pill(page)).toBeVisible();
});
