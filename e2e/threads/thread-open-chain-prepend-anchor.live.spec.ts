import { expect, test, type Locator, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import {
  attachBrowserDiagnostics,
  expectNoUnexpectedBrowserDiagnostics,
} from '../helpers/browserDiagnostics';
import { createPrivateRoom, loginToMatrix, sendRoomMessage } from '../helpers/matrix';
import { blockWebKitServiceWorkers } from '../helpers/webkit';

test.use(blockWebKitServiceWorkers);

/**
 * Opening a thread at its latest reply keeps paging older history in above
 * the reader. Once the opening pin lets go (a Load Older activation or a real
 * scroll gesture), each page that lands, and the Load Older chip that goes
 * with the last one, must leave the reader's rows in place. Continuation
 * pages are held until the interaction has settled, then land one by one.
 */

const hasCredentials = !!process.env.E2E_USERNAME;
const REPLY_COUNT = 250;
const OPENING_REPLY_COUNT = 31;
const PAGE_SPACING_MS = 400;

// Tall replies keep the opening window's first rows far above the reader. A
// gesture may also start scroll-driven back-pagination; its page is held with
// the opening chain's and must keep the reader in place too.
const replyHtml = (index: number): string =>
  `<p>Open chain reply <strong>${index}</strong></p>` +
  `<pre><code>function step${index}() {\n  return ${index};\n}</code></pre>` +
  `<ul><li>first point ${index}</li><li>second point ${index}</li></ul>`;

type Viewport = { bottomGap: number; scrollTop: number; threadCount: number; height: number };

const readViewport = (page: Page, rootOffset?: number): Promise<Viewport> =>
  page.evaluate((move) => {
    const inner = document.querySelector<HTMLElement>('[data-thread-count]');
    let scroller = inner?.parentElement ?? null;
    while (scroller && !/^(auto|scroll)$/.test(window.getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    if (move !== undefined && scroller) {
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
      scroller.scrollTop = move;
    }
    return {
      bottomGap: scroller
        ? scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop
        : Number.NaN,
      scrollTop: scroller?.scrollTop ?? Number.NaN,
      height: scroller?.clientHeight ?? Number.NaN,
      threadCount: Number(inner?.dataset.threadCount ?? -1),
    };
  }, rootOffset);

const openThreadWithHeldHistory = async (page: Page, tallRoot = false) => {
  const homeserver = getHomeserver();
  const { username, password } = getPrimaryCredentials();
  const session = await loginToMatrix(homeserver, username, password);
  const roomId = await createPrivateRoom(homeserver, session.accessToken, {
    name: `Open chain anchor ${Date.now()}`,
  });
  const rootId = await sendRoomMessage(homeserver, session.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Open chain anchor root',
    ...(tallRoot
      ? {
          format: 'org.matrix.custom.html',
          formatted_body:
            '<p>Open chain anchor root</p>' + '<p>Placeholder root paragraph</p>'.repeat(25),
        }
      : {}),
  });
  const replyIds: string[] = [];
  for (let index = 1; index <= REPLY_COUNT; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    const replyId = await sendRoomMessage(homeserver, session.accessToken, roomId, {
      msgtype: 'm.text',
      body: `Open chain reply ${index}`,
      format: 'org.matrix.custom.html',
      formatted_body: replyHtml(index),
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: rootId },
      },
    });
    replyIds.push(replyId);
  }

  // Keep the opening window independent of whether room sync or prewarm wins the race.
  // Withhold only these synthetic replies on side paths; real relations pages deliver them.
  const olderReplies = new Set(replyIds.slice(0, -OPENING_REPLY_COUNT));
  await page.route(
    /\/_matrix\/client\/.*\/(sync|messages|context|threads)([/?]|$)/,
    async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/sync')) url.searchParams.set('timeout', '500');
      const response = await route.fetch({ url: url.href });
      const json = JSON.parse(
        JSON.stringify(await response.json(), (_, value) =>
          Array.isArray(value)
            ? value.filter((event) => !olderReplies.has(event?.event_id as string))
            : value
        )
      ) as unknown;
      await route.fulfill({ response, json });
    }
  );

  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    (url) => decodeURIComponent(url.pathname).endsWith(`/relations/${rootId}`),
    async (route) => {
      const url = new URL(route.request().url());
      if (!url.searchParams.has('from')) {
        // The SDK and prewarm request different sizes. Give both the same opening page and
        // use the server's real cursor for every continuation.
        url.searchParams.set('limit', String(OPENING_REPLY_COUNT));
        await route.continue({ url: url.href });
        return;
      }
      await released;
      await new Promise((resolve) => {
        setTimeout(resolve, PAGE_SPACING_MS);
      });
      await route.continue().catch(() => undefined);
    }
  );
  const whileHeld = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } finally {
      release();
    }
  };
  try {
    await loginWithPassword(page, { homeserver, username, password });
    await page.goto(`/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(rootId)}`);
    const row = (eventId: string) =>
      page.locator(`[data-thread-count] [data-message-id="${eventId}"]`);
    const latestReply = row(replyIds.at(-1)!);
    await expect(latestReply).toBeInViewport({ ratio: 1, timeout: 60_000 });
    await expect
      .poll(async () => (await readViewport(page)).threadCount)
      .toBe(OPENING_REPLY_COUNT + 1);
    return {
      latestReply,
      firstReply: row(replyIds.at(-OPENING_REPLY_COUNT)!),
      secondReply: row(replyIds.at(1 - OPENING_REPLY_COUNT)!),
      whileHeld,
      rootId,
    };
  } catch (error) {
    release();
    throw error;
  }
};

const wheelAwayFromLatest = async (page: Page, latestReply: ReturnType<Page['locator']>) => {
  // Use a trusted scroll to cancel the opening pin.
  await latestReply.hover();
  await page.mouse.wheel(0, -1300);
  let lastScrollTop = Number.NaN;
  await expect
    .poll(async () => {
      const { bottomGap, scrollTop } = await readViewport(page);
      const settled = bottomGap > 100 && scrollTop === lastScrollTop;
      lastScrollTop = scrollTop;
      return settled;
    })
    .toBe(true);
};

const reachRoot = async (page: Page, latestReply: ReturnType<Page['locator']>, offset: number) => {
  await wheelAwayFromLatest(page, latestReply);
  // WebKit can cap the wheel movement. Once the gesture released the pin, place the
  // scroller at the intended root offset without depending on a platform's wheel distance.
  await readViewport(page, offset);
  await expect.poll(async () => (await readViewport(page)).scrollTop).toBe(offset);
};

const waitForWholeThread = async (page: Page) => {
  await expect
    .poll(async () => (await readViewport(page)).threadCount, { timeout: 60_000 })
    .toBe(REPLY_COUNT + 1);
  await expect(page.getByRole('button', { name: 'Load Older Messages', exact: true })).toHaveCount(
    0
  );
  // Let the ledger settle at rest.
  await page.waitForTimeout(1_000);
};

const visibleReply = async (page: Page, rootId?: string) => {
  const anchor = await page.evaluate((threadRootId) => {
    const inner = document.querySelector<HTMLElement>('[data-thread-count]');
    let scroller = inner?.parentElement ?? null;
    while (scroller && !/^(auto|scroll)$/.test(window.getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    if (!scroller) return undefined;
    const viewport = scroller.getBoundingClientRect();
    const row = Array.from(scroller.querySelectorAll<HTMLElement>('[data-message-id]')).find(
      (item) => {
        const rect = item.getBoundingClientRect();
        return (
          item.dataset.messageId !== threadRootId &&
          rect.top >= viewport.top &&
          rect.bottom <= viewport.bottom
        );
      }
    );
    const eventId = row?.dataset.messageId;
    return row && eventId ? { eventId, top: row.getBoundingClientRect().top } : undefined;
  }, rootId);
  if (!anchor) throw new Error('No fully visible reply after scrolling up');
  return anchor;
};

const readReply = (row: Locator) =>
  row.evaluate((element) => {
    const { top, height } = element.getBoundingClientRect();
    return { top, height, hasSenderLine: !!element.querySelector('[data-message-sender-line]') };
  });

const expectStillAt = async (page: Page, anchor: Awaited<ReturnType<typeof visibleReply>>) => {
  const row = page.locator(`[data-thread-count] [data-message-id="${anchor.eventId}"]`);
  await expect(row).toBeInViewport();
  expect(
    Math.abs((await row.evaluate((element) => element.getBoundingClientRect().top)) - anchor.top)
  ).toBeLessThanOrEqual(2);
};

test.describe('thread open chain keeps an unpinned reader in place', { tag: '@webkit' }, () => {
  test.skip(!hasCredentials, 'E2E_USERNAME / E2E_PASSWORD not set');
  test.setTimeout(240_000);
  test.afterEach(async ({ page }) => {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

  test('activating the inline Load Older boundary keeps the reader’s reply in place', async ({
    page,
    browserName,
  }) => {
    const diagnostics = attachBrowserDiagnostics(page);
    const { latestReply, firstReply, secondReply, whileHeld } =
      await openThreadWithHeldHistory(page);

    const [firstBefore, secondBefore] = await whileHeld(async () => {
      // Find suspends scroll-driven loading while we reach the now-inline control. Keep it
      // open for the geometry comparison so opening the search bar isn't part of the delta.
      // Desktop Safari advertises macOS even on a Linux runner.
      await page.keyboard.press(browserName === 'webkit' ? 'Meta+f' : 'ControlOrMeta+f');
      await expect(page.getByRole('search', { name: 'Find in conversation' })).toBeVisible();
      await reachRoot(page, latestReply, 0);
      const chip = page.getByRole('button', { name: 'Load Older Messages', exact: true });
      await expect(chip).toBeEnabled();
      await expect(firstReply).toBeInViewport({ ratio: 1 });
      const replies = await Promise.all([readReply(firstReply), readReply(secondReply)]);
      await chip.click();
      await expect(chip).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Loading...', exact: true })).toBeDisabled();
      return replies;
    });
    await waitForWholeThread(page);

    await expect(firstReply).toBeInViewport({ ratio: 1 });
    const [firstAfter, secondAfter] = await Promise.all([
      readReply(firstReply),
      readReply(secondReply),
    ]);
    // The first reply groups with the root before and with its newly loaded predecessor after.
    expect(firstBefore.hasSenderLine).toBe(false);
    expect(firstAfter.hasSenderLine).toBe(false);
    expect(firstAfter.height).toBe(firstBefore.height);
    expect(Math.abs(firstAfter.top - firstBefore.top)).toBeLessThanOrEqual(2);
    expect(Math.abs(secondAfter.top - secondBefore.top)).toBeLessThanOrEqual(2);
    await expectNoUnexpectedBrowserDiagnostics(diagnostics, 'thread-open-chain-load-older');
  });

  test('a reader who scrolled up keeps their rows while history lands above', async ({ page }) => {
    const diagnostics = attachBrowserDiagnostics(page);
    const { latestReply, whileHeld, rootId } = await openThreadWithHeldHistory(page);

    const anchor = await whileHeld(async () => {
      await wheelAwayFromLatest(page, latestReply);
      return visibleReply(page, rootId);
    });
    await waitForWholeThread(page);
    await expectStillAt(page, anchor);
    await expectNoUnexpectedBrowserDiagnostics(diagnostics, 'thread-open-chain-wheel');
  });

  test('a reader at the root keeps it in place while history lands below it', async ({ page }) => {
    const diagnostics = attachBrowserDiagnostics(page);
    const { latestReply, whileHeld, rootId } = await openThreadWithHeldHistory(page, true);

    const root = page.locator(`[data-thread-count] [data-message-id="${rootId}"]`);
    const rootTop = await whileHeld(async () => {
      // The collapsed preview is shorter than half the viewport, so it would intentionally
      // be skipped as an anchor. Expand it before placing the reader inside the root.
      await reachRoot(page, latestReply, 0);
      await expect(root).toBeInViewport();
      await root.getByRole('button', { name: 'Show full message' }).click();
      await expect
        .poll(async () => {
          const box = await root.boundingBox();
          return !!box && box.height > (await readViewport(page)).height / 2;
        })
        .toBe(true);
      await readViewport(page, 20);
      await expect.poll(async () => (await readViewport(page)).scrollTop).toBe(20);
      return root.evaluate((row) => row.getBoundingClientRect().top);
    });
    await waitForWholeThread(page);

    await expect(root).toBeInViewport();
    const top = await root.evaluate((row) => row.getBoundingClientRect().top);
    expect(Math.abs(top - rootTop)).toBeLessThanOrEqual(1);
    await expectNoUnexpectedBrowserDiagnostics(diagnostics, 'thread-open-chain-root');
  });
});
