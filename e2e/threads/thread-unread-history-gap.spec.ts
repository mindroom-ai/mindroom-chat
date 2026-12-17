import { setTimeout as wait } from 'node:timers/promises';
import { expect, test, type Page, type Request } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as homeserver,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, postReadReceipt, sendRoomMessage } from '../helpers/matrix';
import {
  deferred,
  filterWithheldEvents,
  settlePaint,
  threadPath,
  threadRelations,
  withheldEventPaths,
  withholdEvents,
} from '../helpers/threadHistory';

test.use({
  viewport: { width: 1200, height: 760 },
  launchOptions: CHROMIUM_WITH_SCROLLBARS,
  serviceWorkers: 'block',
});

const seed = async (page: Page, receipt: 'recent' | 'older' | 'latest' | 'delayed') => {
  const tag = `${receipt}_${Date.now().toString(36)}`;
  const password = 'thread-gap-fixture-password';
  const reader = await registerDisposableUser(`gap_reader_${tag}`, password);
  const writer = await registerDisposableUser(`gap_writer_${tag}`, password);
  const name = `Release notes ${tag}`;
  const room = await createRoom(homeserver, reader.accessToken, { name, invite: [writer.userId] });
  await joinRoom(homeserver, writer.accessToken, room);
  const root = await sendRoomMessage(homeserver, reader.accessToken, room, {
    msgtype: 'm.text',
    body: 'Notes for the release',
  });
  const send = (body: string) =>
    sendRoomMessage(homeserver, writer.accessToken, room, {
      msgtype: 'm.text',
      body,
      'm.relates_to': { rel_type: 'm.thread', event_id: root },
    });
  const replies: string[] = [];
  for (let i = 0; i < 242; i += 1) {
    // Keep the boundary replies in send order even on a fast local homeserver.
    // eslint-disable-next-line no-await-in-loop
    await wait(4);
    // eslint-disable-next-line no-await-in-loop
    replies.push(await send(`Release note ${i + 1}`));
  }
  const read = replies.at({ latest: -1, recent: -3, delayed: -110, older: 1 }[receipt])!;
  await postReadReceipt(homeserver, reader.accessToken, room, read, root);
  // Older history must come from the thread's relations pagination, not a room context fetch.
  await page.route(withheldEventPaths, withholdEvents(new Set(replies.slice(0, -30))));
  const { promise: olderPages, resolve: releaseOlder } = deferred<void>();
  const { promise: boundaryPage, resolve: releaseBoundary } = deferred<void>();
  let boundaryRequested = false;
  let olderRequested = false;
  await page.route(threadRelations(root), async (route) => {
    const url = new URL(route.request().url());
    const backward = url.searchParams.get('dir') !== 'f';
    const continuation = backward && url.searchParams.has('from');
    if (receipt === 'delayed' && backward) {
      const response = await route.fetch();
      const json = (await response.json()) as { chunk?: { event_id?: string }[] };
      if (json.chunk?.some((event) => event.event_id === read)) {
        // Bootstrap may reach the boundary on a continuation rather than an unanchored page.
        if (continuation || url.searchParams.get('limit') === '200') {
          boundaryRequested = true;
          await boundaryPage;
        } else {
          json.chunk = filterWithheldEvents(json.chunk, new Set([read]));
        }
      } else if (continuation) {
        olderRequested = true;
        await olderPages;
      }
      await route.fulfill({ response, json });
      return;
    }
    if (continuation) {
      olderRequested = true;
      await olderPages;
    }
    await route.continue();
  });
  const receiptTarget = (request: Request) => {
    const id = /\/receipt\/[^/]+\/([^/?]+)/.exec(request.url())?.[1];
    if (
      id &&
      request.method() === 'POST' &&
      (request.postDataJSON() as { thread_id: string }).thread_id === root
    )
      return decodeURIComponent(id);
    return undefined;
  };
  const dispatched: string[] = [];
  const acknowledged: string[] = [];
  page.on('request', (request) => {
    const id = receiptTarget(request);
    if (id) dispatched.push(id);
  });
  page.on('response', (response) => {
    const id = receiptTarget(response.request());
    if (id && response.ok()) acknowledged.push(id);
  });
  if (receipt === 'recent' || receipt === 'latest') {
    await page.addInitScript(
      ([first, last]) => {
        const sample = () => {
          const rows = document.querySelector('[data-thread-count]');
          const scroller = rows?.closest<HTMLElement>('[data-thread-header-scroller]');
          if (
            !scroller ||
            !rows?.querySelector('[data-message-id]') ||
            getComputedStyle(rows).visibility === 'hidden'
          ) {
            requestAnimationFrame(sample);
            return;
          }
          const band = scroller.getBoundingClientRect();
          const style = getComputedStyle(scroller);
          const top = band.top + (Number.parseFloat(style.scrollPaddingTop) || 0);
          const bottom = band.bottom - (Number.parseFloat(style.scrollPaddingBottom) || 0);
          const bounds = (selector: string) =>
            rows.querySelector(selector)?.getBoundingClientRect();
          const firstRow = bounds(`[data-message-id=${JSON.stringify(first)}]`);
          const lastRow = bounds(`[data-message-id=${JSON.stringify(last)}]`);
          const divider = bounds('[role="separator"][aria-label="New Messages"]');
          const startsInView = (row: DOMRect | undefined) =>
            !!row && row.top >= top - 2 && row.top < bottom;
          Object.assign(window, {
            firstUnreadFrame: {
              atEdge: scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 4,
              divider: startsInView(divider),
              first: startsInView(firstRow),
              last: !!lastRow && startsInView(lastRow) && lastRow.bottom <= bottom + 2,
              firstBounds: firstRow?.toJSON() as unknown,
              top,
              bottom,
            },
          });
        };
        requestAnimationFrame(sample);
      },
      [replies.at(-2)!, replies.at(-1)!]
    );
  }
  const rows = page.locator('[data-thread-count]');
  const row = (id: string) => rows.locator(`[data-message-id=${JSON.stringify(id)}]`);
  return {
    async open(target?: string) {
      await loginWithPassword(page, { homeserver, ...reader });
      await expect(page.getByRole('link', { name }).first()).toBeVisible({ timeout: 30_000 });
      await page.goto(threadPath(room, root, target));
      if (!target) {
        await expect
          .poll(() => (receipt === 'delayed' ? boundaryRequested : olderRequested))
          .toBe(true);
      }
    },
    send,
    permalinkTarget: replies.at(-25)!,
    root,
    releaseBoundary,
    releaseOlder,
    acknowledged,
    dispatched,
    rows,
    row,
    first: row(replies.at(-2)!),
    newest: replies.at(-1)!,
    loadOlder: rows.getByRole('button', { name: 'Load Older Messages', exact: true }),
    warning: page.getByText('There may be earlier unread messages', { exact: true }),
  };
};

const scrollBox = (page: Page) =>
  page
    .locator('[data-thread-header-scroller]')
    .filter({ has: page.locator('[data-thread-count]') });
const pointAtScroller = async (page: Page) => {
  const box = await scrollBox(page).boundingBox();
  if (!box) throw new Error('Missing thread scroller');
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
};
const gapBelow = (page: Page) =>
  scrollBox(page).evaluate((node) => node.scrollHeight - node.clientHeight - node.scrollTop);

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${homeserver}`);
});

test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('a receipt in the live page lands two unread replies at the edge before older history arrives', async ({
  page,
}) => {
  const thread = await seed(page, 'recent');
  try {
    await thread.open();
    await expect(thread.rows.getByRole('separator', { name: 'New Messages' })).toBeInViewport();
    await expect(thread.first).toBeInViewport({ ratio: 1 });
    await expect(thread.row(thread.newest)).toBeInViewport({ ratio: 1 });
    await expect.poll(() => gapBelow(page)).toBeLessThanOrEqual(4);
    expect(await scrollBox(page).evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    await expect(thread.warning).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, 'firstUnreadFrame') as unknown))
      .toMatchObject({ atEdge: true, divider: true, first: true, last: true });
    // The cursor remains and the actual server accepts the receipt without our barrier released.
    await expect(thread.loadOlder).toBeVisible();
    await expect.poll(() => thread.acknowledged).toEqual([thread.newest]);
  } finally {
    thread.releaseOlder();
  }
});

test('Load Older retires the gap warning and manual reading restores acknowledgements and following', async ({
  page,
}) => {
  const thread = await seed(page, 'older');
  try {
    await thread.open();
    await expect(thread.warning).toBeInViewport({ ratio: 1 });
    await expect.poll(() => gapBelow(page)).toBeLessThanOrEqual(2);
    await expect(thread.first).toBeInViewport({ ratio: 1 });
    await expect(thread.row(thread.newest)).toBeInViewport({ ratio: 1 });
    await expect
      .poll(
        async () => {
          const stack = await page.locator('[data-timeline-overlay="latest"]').boundingBox();
          const penultimate = await thread.first.boundingBox();
          return stack && penultimate ? penultimate.y - (stack.y + stack.height) : -Infinity;
        },
        { message: 'The fallback warning and Jump to Latest must clear the last two replies' }
      )
      .toBeGreaterThanOrEqual(0);
    await expect(thread.rows.getByRole('separator', { name: 'New Messages' })).toHaveCount(0);
    await settlePaint(page);
    expect(thread.acknowledged).toEqual([]);
    await thread.loadOlder.click();
    thread.releaseOlder();
    await expect(thread.loadOlder).toHaveCount(0);
    await expect(thread.warning).toHaveCount(0);
    await expect(thread.rows.getByRole('separator', { name: 'New Messages' })).toHaveCount(0);
    expect(thread.acknowledged).toEqual([]);
    expect(await gapBelow(page)).toBeGreaterThan(4);
    await pointAtScroller(page);
    await page.mouse.wheel(0, 10_000);
    await expect.poll(() => gapBelow(page)).toBeLessThanOrEqual(4);
    await expect.poll(() => thread.acknowledged).toEqual([thread.newest]);
    const next = await thread.send('One more note after catching up');
    await expect(thread.row(next)).toBeInViewport({ ratio: 1 });
    await expect.poll(() => thread.acknowledged).toEqual([thread.newest, next]);
  } finally {
    thread.releaseOlder();
  }
});

test('recovering history at the fallback edge does not read it for the reader', async ({
  page,
}) => {
  const thread = await seed(page, 'older');
  try {
    await thread.open();
    await expect(thread.warning).toBeVisible();
    await expect.poll(() => gapBelow(page)).toBeLessThanOrEqual(2);
    expect(thread.dispatched).toEqual([]);

    // No Load Older click or scroller input: only the original refresh resumes.
    thread.releaseOlder();
    await expect(thread.loadOlder).toHaveCount(0);
    await expect(thread.warning).toHaveCount(0);
    await expect.poll(() => gapBelow(page)).toBeLessThanOrEqual(2);
    // Give even an incorrectly unlocked end receipt time to settle and dispatch.
    await wait(600);
    expect(thread.dispatched).toEqual([]);

    await pointAtScroller(page);
    await page.mouse.wheel(0, -450);
    await expect.poll(() => gapBelow(page)).toBeGreaterThan(200);
    expect(thread.dispatched).toEqual([]);
    await page.mouse.wheel(0, 10_000);
    await expect.poll(() => thread.acknowledged).toEqual([thread.newest]);
  } finally {
    thread.releaseOlder();
  }
});

for (const away of [false, true]) {
  test(`Escape after passive recovery follows only an existing edge (away: ${away})`, async ({
    page,
  }) => {
    const thread = await seed(page, 'older');
    try {
      await thread.open();
      await expect(thread.warning).toBeVisible();
      thread.releaseOlder();
      await expect(thread.warning).toHaveCount(0);
      await expect.poll(() => gapBelow(page)).toBeLessThanOrEqual(2);
      if (away) {
        await pointAtScroller(page);
        await page.mouse.wheel(0, -450);
        await expect.poll(() => gapBelow(page)).toBeGreaterThan(200);
      }
      await page.keyboard.press('Escape');
      await expect.poll(() => thread.acknowledged).toContain(thread.newest);
      const next = await thread.send('Another release note');
      await expect(thread.row(next)).toBeAttached();
      if (away) {
        await settlePaint(page);
        expect(await gapBelow(page)).toBeGreaterThan(200);
        expect(thread.dispatched).not.toContain(next);
      } else {
        await expect.poll(() => gapBelow(page)).toBeLessThanOrEqual(2);
        await expect.poll(() => thread.acknowledged).toContain(next);
      }
    } finally {
      thread.releaseOlder();
    }
  });
}

test('a caught-up thread paints its newest reply without waiting for older history', async ({
  page,
}) => {
  const thread = await seed(page, 'latest');
  try {
    await thread.open();
    await expect(thread.row(thread.newest)).toBeInViewport();
    await expect(thread.loadOlder).toBeVisible();
    await expect(thread.warning).toHaveCount(0);
    await expect
      .poll(() => page.evaluate(() => Reflect.get(window, 'firstUnreadFrame') as unknown))
      .toMatchObject({ atEdge: true, divider: false, last: true });
    expect(thread.dispatched).toEqual([]);
  } finally {
    thread.releaseOlder();
  }
});

test('Jump to Latest replaces a reply permalink without returning to unread', async ({ page }) => {
  const thread = await seed(page, 'older');
  try {
    await thread.open(thread.permalinkTarget);
    await expect(thread.row(thread.permalinkTarget)).toBeInViewport();
    await expect(thread.row(thread.newest)).not.toBeInViewport();
    expect(thread.dispatched).toEqual([]);

    await page.getByRole('button', { name: 'Jump to Latest', exact: true }).click();
    await expect(page).toHaveURL(
      (url) =>
        url.searchParams.get('threadId') === thread.root &&
        !decodeURIComponent(url.pathname).includes(thread.permalinkTarget)
    );
    await expect(thread.row(thread.newest)).toBeInViewport();
    thread.releaseOlder();
    await expect.poll(() => thread.acknowledged).toContain(thread.newest);
    await expect(thread.row(thread.newest)).toBeInViewport();
    await expect.poll(() => gapBelow(page)).toBeLessThanOrEqual(2);
    await expect(thread.warning).toHaveCount(0);
    await expect(thread.rows.getByRole('separator', { name: 'New Messages' })).toHaveCount(0);
    expect(new Set(thread.dispatched)).toEqual(new Set([thread.newest]));
  } finally {
    thread.releaseOlder();
  }
});

const keepReadingPlaceOnSide = async (page: Page) => {
  const samplePlace = () =>
    scrollBox(page).evaluate((node) => {
      const view = node.getBoundingClientRect();
      const top = view.top + (Number.parseFloat(getComputedStyle(node).scrollPaddingTop) || 0);
      for (const row of node.querySelectorAll<HTMLElement>('[data-message-id]')) {
        const box = row.getBoundingClientRect();
        if (box.bottom > top && box.top < view.bottom)
          return { id: row.dataset.messageId, offset: Math.round(box.top - top) };
      }
      return undefined;
    });
  const place = await samplePlace();
  if (!place) throw new Error('Missing visible reading place');
  await page.getByRole('button', { name: 'Thread options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Keep on the side', exact: true }).click();
  const side = page.getByTestId('second-thread-panel');
  const restored = side.locator(`[data-message-id=${JSON.stringify(place.id)}]`);
  await expect(restored).toBeInViewport();
  await expect
    .poll(() =>
      restored.evaluate((row, savedOffset) => {
        const scroll = row.closest<HTMLElement>('[data-thread-header-scroller]');
        if (!scroll) throw new Error('Missing thread scroller');
        const top =
          scroll.getBoundingClientRect().top +
          (Number.parseFloat(getComputedStyle(scroll).scrollPaddingTop) || 0);
        const offset = row.getBoundingClientRect().top - top;
        const unclamped = scroll.scrollTop + offset - savedOffset;
        const target = Math.min(unclamped, scroll.scrollHeight - scroll.clientHeight);
        return Math.abs(scroll.scrollTop - target);
      }, place.offset)
    )
    .toBeLessThanOrEqual(2);
  return side;
};

for (const arrival of ['before the edge', 'at the edge', 'in the same pane'] as const) {
  test(`taking over while receipt proof is pending preserves protection ${arrival}`, async ({
    page,
  }) => {
    const samePane = arrival === 'in the same pane';
    if (!samePane) await page.setViewportSize({ width: 1920, height: 760 });
    const thread = await seed(page, 'delayed');
    await page.addInitScript((root) => {
      if (new URLSearchParams(location.search).get('threadId') !== root) return;
      // This exercises takeover before the 1,500 ms reveal deadline, not the gap fallback.
      // Keep browser input, animation frames and every other timer running normally.
      const schedule = (window as Window).setTimeout.bind(window);
      (window as Window).setTimeout = (callback, delay, ...args: unknown[]) =>
        schedule(delay === 1_500 ? () => {} : callback, delay, ...args);
      window.addEventListener(
        'thread-takeover-complete',
        () => {
          (window as Window).setTimeout = schedule;
        },
        { once: true }
      );
    }, thread.root);
    const reachEdge = async () => {
      await expect.poll(() => gapBelow(page)).toBeGreaterThan(4);
      await pointAtScroller(page);
      await page.mouse.wheel(0, 10_000);
    };
    try {
      await thread.open();
      await expect(thread.rows).toHaveCSS('visibility', 'hidden');
      const top = () => scrollBox(page).evaluate((node) => node.scrollTop);
      const previous = await top();
      await pointAtScroller(page);
      await page.mouse.wheel(0, 210);
      await expect.poll(top).toBeGreaterThan(previous);
      // Take over from the opening, even if the first wheel only landed the preview.
      await page.mouse.wheel(0, -90);
      await expect.poll(() => gapBelow(page)).toBeGreaterThan(4);
      if (arrival === 'at the edge') {
        await page.mouse.wheel(0, 10_000);
        await expect.poll(() => gapBelow(page)).toBeLessThanOrEqual(2);
      }
      await expect(thread.rows).toBeVisible();
      await expect(thread.warning).toHaveCount(0);
      expect(thread.dispatched).toEqual([]);
      await page.evaluate(() => window.dispatchEvent(new Event('thread-takeover-complete')));

      const pane = samePane ? thread.rows : await keepReadingPlaceOnSide(page);
      if (!samePane) {
        if (arrival === 'before the edge') await reachEdge();
        await expect.poll(() => gapBelow(page)).toBeLessThanOrEqual(2);
        await wait(600);
      }
      expect(thread.dispatched).toEqual([]);
      // The receipt target may now arrive; any older pages remain held.
      thread.releaseBoundary();
      await expect(pane.getByRole('button', { name: 'Load Older Messages' })).toBeVisible();
      await expect(pane.getByRole('separator', { name: 'New Messages' })).toHaveCount(0);
      if (samePane) {
        expect(thread.dispatched).toEqual([]);
        await reachEdge();
        await expect.poll(() => gapBelow(page)).toBeLessThanOrEqual(2);
      }
      await expect.poll(() => thread.acknowledged).toEqual([thread.newest]);
    } finally {
      thread.releaseBoundary();
      thread.releaseOlder();
    }
  });
}

test('moving a passively recovered thread keeps its protected live-edge position', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const thread = await seed(page, 'older');
  try {
    await thread.open();
    await expect(thread.warning).toBeVisible();
    await expect.poll(() => gapBelow(page)).toBeLessThanOrEqual(2);
    thread.releaseOlder();
    await expect(thread.loadOlder).toHaveCount(0);
    await expect(thread.warning).toHaveCount(0);
    await expect.poll(() => gapBelow(page)).toBeLessThanOrEqual(2);

    const side = await keepReadingPlaceOnSide(page);
    await expect(side.getByRole('separator', { name: 'New Messages' })).toHaveCount(0);
    await wait(600);
    expect(thread.dispatched).toEqual([]);
  } finally {
    thread.releaseOlder();
  }
});

test('moving a fallback thread resumes history without placing or reading it again', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const thread = await seed(page, 'older');
  try {
    await thread.open();
    await expect(thread.warning).toBeVisible();
    await expect.poll(() => gapBelow(page)).toBeLessThanOrEqual(2);
    const side = await keepReadingPlaceOnSide(page);
    await expect(side.getByText('There may be earlier unread messages')).toBeVisible();

    thread.releaseOlder();
    await expect(thread.warning).toHaveCount(0);
    await expect(thread.loadOlder).toHaveCount(0);
    await expect(side.getByRole('separator', { name: 'New Messages' })).toHaveCount(0);
    await expect.poll(() => gapBelow(page)).toBeLessThanOrEqual(2);
    await wait(600);
    expect(thread.dispatched).toEqual([]);
  } finally {
    thread.releaseOlder();
  }
});
