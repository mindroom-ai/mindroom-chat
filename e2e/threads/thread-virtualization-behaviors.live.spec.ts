import { expect, test, type Page, type Request, type Route } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import {
  createPrivateRoom,
  loginToMatrix,
  sendRoomMessage,
  setAccountData,
} from '../helpers/matrix';
import { loadAllOlderThreadMessages } from '../helpers/threadTimeline';
import { blockWebKitServiceWorkers } from '../helpers/webkit';

/**
 * Live behavior guards for the virtualized thread timeline (PR #44).
 * Each test exercises a behavior that only manifests with real scroll
 * geometry and a real /sync stream:
 *  - open-at-latest lands the viewport at the newest reply
 *  - streaming edits must NOT yank a user who scrolled up back to the bottom
 *  - clicking a reply quote targeting a loaded-but-unmounted row scrolls to it
 *  - a thread has no expand-all toggle, and the room's does not unfold its replies
 *  - a manually expanded row stays expanded after a virtualized remount
 */

const hasCredentials = !!process.env.E2E_USERNAME;
const REPLY_COUNT = 200;

type Seeded = { roomId: string; rootId: string; replyIds: string[] };

const seedThread = async (
  homeserver: string,
  accessToken: string,
  opts: {
    longBodies?: boolean;
    longBodyLines?: number;
    quoteTargetIndex?: number;
    replyCount?: number;
  } = {}
): Promise<Seeded> => {
  const roomId = await createPrivateRoom(homeserver, accessToken, {
    name: `Virtualization behaviors ${Date.now()}`,
    topic: 'Synthetic thread virtualization regression',
  });
  const rootId = await sendRoomMessage(homeserver, accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Virtualization behaviors root',
  });
  const replyIds: string[] = [];
  const replyCount = opts.replyCount ?? REPLY_COUNT;
  for (let i = 1; i <= replyCount; i += 1) {
    const longSuffix = opts.longBodies
      ? `\n${Array.from(
          { length: opts.longBodyLines ?? 12 },
          (_v, l) => `long collapsible line ${l} of reply ${i}`
        ).join('\n')}`
      : '';
    const relatesTo: Record<string, unknown> = {
      rel_type: 'm.thread',
      event_id: rootId,
      is_falling_back: true,
      'm.in_reply_to': { event_id: rootId },
    };
    const quoteTarget =
      opts.quoteTargetIndex !== undefined ? replyIds[opts.quoteTargetIndex] : undefined;
    if (quoteTarget && i === replyCount) {
      relatesTo.is_falling_back = false;
      relatesTo['m.in_reply_to'] = { event_id: quoteTarget };
    }
    // eslint-disable-next-line no-await-in-loop
    const id = await sendRoomMessage(homeserver, accessToken, roomId, {
      msgtype: 'm.text',
      body: `Virt reply ${i}${longSuffix}`,
      'm.relates_to': relatesTo,
    });
    replyIds.push(id);
  }
  return { roomId, rootId, replyIds };
};

const openThread = async (page: Page, seeded: Seeded) => {
  await page.goto(
    `/home/${encodeURIComponent(seeded.roomId)}?threadId=${encodeURIComponent(seeded.rootId)}`
  );
  await page.waitForSelector('[data-message-item]', { timeout: 60_000 });
  await page.waitForTimeout(2_000);
};

const getScrollState = (page: Page) =>
  page.evaluate(() => {
    const row = document.querySelector<HTMLElement>('[data-message-item]');
    let el: HTMLElement | null = row?.parentElement ?? null;
    while (el) {
      const { overflowY } = window.getComputedStyle(el);
      if ((overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight)
        break;
      el = el.parentElement;
    }
    const mountedRects = Array.from(el?.querySelectorAll('[data-index]') ?? []).map((tile) =>
      tile.getBoundingClientRect()
    );
    return {
      scrollTop: el?.scrollTop ?? -1,
      scrollHeight: el?.scrollHeight ?? -1,
      clientHeight: el?.clientHeight ?? -1,
      mountedRows: document.querySelectorAll('[data-message-item]').length,
      mountedHeight: mountedRects.length
        ? Math.max(...mountedRects.map((rect) => rect.bottom)) -
          Math.min(...mountedRects.map((rect) => rect.top))
        : 0,
      tallestMountedRow: Math.max(0, ...mountedRects.map((rect) => rect.height)),
    };
  });

test.describe('virtualized thread behaviors', () => {
  test.use(blockWebKitServiceWorkers);
  test.skip(!hasCredentials, 'E2E_USERNAME / E2E_PASSWORD not set');
  test.setTimeout(420_000);

  test('opening a large thread lands the viewport at the latest reply', async ({ page }) => {
    const homeserver = getHomeserver();
    const { username, password } = getPrimaryCredentials();
    const session = await loginToMatrix(homeserver, username, password);
    const seeded = await seedThread(homeserver, session.accessToken);

    await loginWithPassword(page, { homeserver, username, password });
    await openThread(page, seeded);

    const lastReply = page.getByText(`Virt reply ${REPLY_COUNT}`, { exact: false }).last();
    await expect(lastReply).toBeInViewport({ timeout: 15_000 });

    const state = await getScrollState(page);
    expect(state.scrollTop + state.clientHeight).toBeGreaterThan(state.scrollHeight - 48);
    expect(state.mountedRows).toBeLessThan(REPLY_COUNT);
    expect(state.mountedHeight).toBeGreaterThan(0);
    // At the bottom, one viewport plus two screens of overscan stays mounted.
    // Bound real geometry: a fixed row count penalizes short, dense messages.
    expect(state.mountedHeight).toBeLessThanOrEqual(
      state.clientHeight * 3 + state.tallestMountedRow * 2
    );
    await expect(page.getByRole('button', { name: 'Jump to Latest' })).toHaveCount(0);
  });

  test('streaming edits do not yank a scrolled-up reader back to the bottom', async ({ page }) => {
    const homeserver = getHomeserver();
    const { username, password } = getPrimaryCredentials();
    const session = await loginToMatrix(homeserver, username, password);
    const seeded = await seedThread(homeserver, session.accessToken);

    await loginWithPassword(page, { homeserver, username, password });
    await openThread(page, seeded);

    // Real wheel input marks user scroll intent, then leaves the bottom zone.
    const timeline = page.locator('[data-message-item]').first();
    await timeline.hover();
    for (let i = 0; i < 12; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await page.mouse.wheel(0, -900);
      // eslint-disable-next-line no-await-in-loop
      await page.waitForTimeout(120);
    }
    const before = await getScrollState(page);
    expect(before.scrollTop + before.clientHeight).toBeLessThan(before.scrollHeight - 300);

    for (let step = 1; step <= 10; step += 1) {
      // eslint-disable-next-line no-await-in-loop
      await sendRoomMessage(homeserver, session.accessToken, seeded.roomId, {
        msgtype: 'm.text',
        body: `* streamed chunk ${step}`,
        'm.new_content': { msgtype: 'm.text', body: `streamed chunk ${step}` },
        'm.relates_to': {
          rel_type: 'm.replace',
          event_id: seeded.replyIds[seeded.replyIds.length - 1],
        },
      });
      // eslint-disable-next-line no-await-in-loop
      await page.waitForTimeout(150);
    }
    await page.waitForTimeout(1_500);

    const after = await getScrollState(page);
    // The reader must stay where they were (allow small measurement drift).
    expect(Math.abs(after.scrollTop - before.scrollTop)).toBeLessThan(200);
    expect(after.scrollTop + after.clientHeight).toBeLessThan(after.scrollHeight - 300);
    await expect(page.getByRole('button', { name: 'Jump to Latest' })).toBeVisible();
  });

  test('Jump to Latest reaches the newest reply while older history is still loading', async ({
    page,
  }) => {
    const homeserver = getHomeserver();
    const { username, password } = getPrimaryCredentials();
    const session = await loginToMatrix(homeserver, username, password);
    // More replies than one THREAD_BATCH_SIZE (200), so the thread model
    // still has older history to page in after the open.
    const replyCount = 260;
    const seeded = await seedThread(homeserver, session.accessToken, { replyCount });

    // Older-history pages never complete: a slow mobile network, where
    // each backward /relations page took ~350ms and a long thread needed
    // many of them. Jumping to the newest reply must not depend on them.
    const heldOlderPages: Route[] = [];
    await page.route('**/_matrix/client/**/relations/**', async (route) => {
      if (new URL(route.request().url()).searchParams.has('from')) {
        heldOlderPages.push(route);
        return;
      }
      await route.continue();
    });

    try {
      await loginWithPassword(page, { homeserver, username, password });
      await openThread(page, seeded);

      const timeline = page.locator('[data-message-item]').first();
      await timeline.hover();
      for (let i = 0; i < 12; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await page.mouse.wheel(0, -900);
        // eslint-disable-next-line no-await-in-loop
        await page.waitForTimeout(120);
      }
      const before = await getScrollState(page);
      expect(before.scrollTop + before.clientHeight).toBeLessThan(before.scrollHeight - 300);
      expect(heldOlderPages.length).toBeGreaterThan(0);

      await page.getByRole('button', { name: 'Jump to Latest' }).click();

      const lastReply = page.getByText(`Virt reply ${replyCount}`, { exact: true }).last();
      await expect(lastReply).toBeInViewport({ timeout: 5_000 });
      await expect(page.getByRole('button', { name: 'Jump to Latest' })).toHaveCount(0);
      await expect
        .poll(async () => {
          const after = await getScrollState(page);
          return after.scrollHeight - after.scrollTop - after.clientHeight;
        })
        .toBeLessThan(48);
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await Promise.all(heldOlderPages.map((route) => route.abort().catch(() => undefined)));
    }
  });

  test('scrolling up auto-loads older replies without the Load Older chip (task #125)', async ({
    page,
  }) => {
    const homeserver = getHomeserver();
    const { username, password } = getPrimaryCredentials();
    const session = await loginToMatrix(homeserver, username, password);
    const seeded = await seedThread(homeserver, session.accessToken, { replyCount: 460 });
    const targetReplyNumber = 100;
    const targetReplyId = seeded.replyIds[targetReplyNumber - 1];

    // Let the first relations page through, but abort continuations during login and open.
    // This stops the open-time drain after the interactive page and leaves a backward token
    // for the wheel walk, regardless of how fast the local homeserver responds.
    const relationsContinuation = (url: URL) =>
      url.pathname.includes('/relations/') && url.searchParams.has('from');
    const isTargetRelationsContinuation = (url: URL) =>
      relationsContinuation(url) &&
      decodeURIComponent(url.pathname).split('/relations/')[1]?.split('/')[0] === seeded.rootId &&
      url.searchParams.get('dir') === 'b';
    // Login also prefetches room history via /messages, which can cache the same replies.
    // Keep that alternate route to older history closed throughout the walk.
    const roomHistoryContinuation = (url: URL) =>
      decodeURIComponent(url.pathname).endsWith(`/rooms/${seeded.roomId}/messages`) &&
      url.searchParams.get('dir') === 'b' &&
      url.searchParams.has('from');
    const readThreadCount = async () =>
      Number(await page.locator('[data-thread-count]').getAttribute('data-thread-count'));
    const minMountedReplyNumber = () =>
      page.evaluate(() => {
        let min = Number.POSITIVE_INFINITY;
        document.querySelectorAll('[data-message-item]').forEach((row) => {
          const match = /Virt reply (\d+)\b/.exec(row.textContent ?? '');
          if (match) min = Math.min(min, Number(match[1]));
        });
        return Number.isFinite(min) ? min : undefined;
      });
    const readPaginationProbe = () =>
      page.evaluate(() => {
        const snapshot = window.__MINDROOM_CACHE_PROBE__?.snapshot();
        return {
          threadAutoPaginateBackFired: snapshot?.threadAutoPaginateBackFired ?? 0,
          threadPaginateBackNetworkCommits: snapshot?.threadPaginateBackNetworkCommits ?? 0,
        };
      });
    let abortedOpenContinuations = 0;
    let continuationRequestsDuringWalk = 0;
    const countContinuation = (request: Request) => {
      if (isTargetRelationsContinuation(new URL(request.url())))
        continuationRequestsDuringWalk += 1;
    };

    try {
      await page.route(relationsContinuation, async (route) => {
        if (isTargetRelationsContinuation(new URL(route.request().url())))
          abortedOpenContinuations += 1;
        await route.abort();
      });
      await page.route(roomHistoryContinuation, (route) => route.abort());
      await loginWithPassword(page, { homeserver, username, password });
      await openThread(page, seeded);
      // The open-time refresh must hit the abort before any continuation is allowed through.
      await expect.poll(() => abortedOpenContinuations).toBeGreaterThanOrEqual(1);

      // An unmounted target alone does not prove its history is unloaded.
      const initialThreadCount = await readThreadCount();
      expect(initialThreadCount).toBeGreaterThan(0);
      expect(initialThreadCount).toBeLessThan(350);
      expect(await page.locator(`[data-message-id="${targetReplyId}"]`).count()).toBe(0);
      await page.locator('[data-message-item]').first().hover();

      await page.unroute(relationsContinuation);
      page.on('request', countContinuation);
      // Use the oldest mounted reply as the depth marker: a prepend can skip an exact
      // target mount between polls. Never activate the manual Load Older Messages chip.
      let deepest: number | undefined;
      const probeBeforeWalk = await readPaginationProbe();
      for (let i = 0; i < 160; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await page.mouse.wheel(0, -1400);
        // eslint-disable-next-line no-await-in-loop
        await page.waitForTimeout(120);
        // eslint-disable-next-line no-await-in-loop
        const min = await minMountedReplyNumber();
        if (min !== undefined && (deepest === undefined || min < deepest)) deepest = min;
        if (deepest !== undefined && deepest <= targetReplyNumber) break;
      }
      expect(deepest).toBeLessThanOrEqual(targetReplyNumber);
      const finalThreadCount = await readThreadCount();
      expect(finalThreadCount).toBeGreaterThan(initialThreadCount);
      expect(continuationRequestsDuringWalk).toBeGreaterThanOrEqual(1);

      // Reaching the target is not enough: the walk must trigger pagination and commit a page.
      expect((await readPaginationProbe()).threadAutoPaginateBackFired).toBeGreaterThan(
        probeBeforeWalk.threadAutoPaginateBackFired
      );
      await expect
        .poll(async () => (await readPaginationProbe()).threadPaginateBackNetworkCommits, {
          timeout: 5_000,
        })
        .toBeGreaterThan(probeBeforeWalk.threadPaginateBackNetworkCommits);
    } finally {
      page.off('request', countContinuation);
      await page.unrouteAll({ behavior: 'wait' });
    }
  });

  test('clicking a reply quote targeting a loaded-but-unmounted row scrolls to it', async ({
    page,
  }) => {
    const homeserver = getHomeserver();
    const { username, password } = getPrimaryCredentials();
    const session = await loginToMatrix(homeserver, username, password);
    // Target a reply that is distant (far outside the mounted window) but
    // within the slice the thread-open pipeline actually loads. The oldest
    // ~30 replies of a large thread are not loaded by the current pipeline
    // (pre-existing loader gap, unrelated to virtualization).
    const QUOTE_TARGET_INDEX = 59;
    const seeded = await seedThread(homeserver, session.accessToken, {
      quoteTargetIndex: QUOTE_TARGET_INDEX,
    });

    await loginWithPassword(page, { homeserver, username, password });
    await openThread(page, seeded);
    await loadAllOlderThreadMessages(page);

    // Jump back to the bottom where the quoting message lives.
    const jump = page.getByRole('button', { name: 'Jump to Latest' });
    if ((await jump.count()) > 0) {
      await jump.first().click();
      await page.waitForTimeout(1_000);
    }

    // The last reply quotes reply #1; its quote block links the early event
    // (the message's own controls also carry data-event-id, so match the
    // quoted id specifically).
    const quote = page
      .locator(
        `[data-message-id="${seeded.replyIds[REPLY_COUNT - 1]}"] [data-event-id="${
          seeded.replyIds[QUOTE_TARGET_INDEX]
        }"]`
      )
      .first();
    await expect(quote).toBeVisible({ timeout: 15_000 });
    await quote.click();

    const earlyRow = page.locator(`[data-message-id="${seeded.replyIds[QUOTE_TARGET_INDEX]}"]`);
    await expect(earlyRow).toBeVisible({ timeout: 10_000 });
    await expect(earlyRow).toBeInViewport({ timeout: 10_000 });
  });

  test("a thread has no expand-all, and the room's leaves its long replies folded", async ({
    page,
  }) => {
    const homeserver = getHomeserver();
    const { username, password } = getPrimaryCredentials();
    const session = await loginToMatrix(homeserver, username, password);
    // Reset the account settings to their defaults.
    await setAccountData(
      homeserver,
      session.accessToken,
      session.userId,
      'io.mindroom.settings',
      {}
    );
    const seeded = await seedThread(homeserver, session.accessToken, {
      longBodies: true,
      replyCount: 30,
    });

    await loginWithPassword(page, { homeserver, username, password });
    await page.goto(`/home/${encodeURIComponent(seeded.roomId)}`);
    const expandAll = page.getByRole('button', { name: 'Expand all long messages', exact: true });
    const bulkToggle = page.getByRole('button', { name: /^(Expand|Collapse) all long messages$/ });
    await expandAll.click({ timeout: 60_000 });
    await expect(
      page.getByRole('button', { name: 'Collapse all long messages', exact: true })
    ).toBeVisible();

    // Opened in place, so the room's unfolded baseline is still set.
    await page.locator(`[data-thread-root-id="${seeded.rootId}"]`).first().click();
    await expect(page.locator('[data-thread-context-banner]')).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-message-item] [data-expanded="false"]').first()).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.locator('[data-message-item] [data-expanded="true"]')).toHaveCount(0);
    await expect(bulkToggle).toHaveCount(0);
  });

  test('manual Show full message survives scrolling out of and back into the virtual window', async ({
    page,
  }) => {
    const homeserver = getHomeserver();
    const { username, password } = getPrimaryCredentials();
    const session = await loginToMatrix(homeserver, username, password);
    // Reset the account settings to their defaults.
    await setAccountData(
      homeserver,
      session.accessToken,
      session.userId,
      'io.mindroom.settings',
      {}
    );
    const seeded = await seedThread(homeserver, session.accessToken, {
      longBodies: true,
      replyCount: 80,
    });
    const targetId = seeded.replyIds[seeded.replyIds.length - 1];

    await loginWithPassword(page, { homeserver, username, password });
    await openThread(page, seeded);

    const target = page.locator(`[data-message-id="${targetId}"]`);
    await expect(target).toBeVisible({ timeout: 15_000 });
    await target.getByRole('button', { name: 'Show full message' }).click();
    await expect(target.locator('div[data-expanded="true"]')).toBeVisible();

    const timeline = page.locator('[data-message-item]').first();
    await timeline.hover();
    for (let i = 0; i < 40; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      if ((await target.count()) === 0) break;
      // eslint-disable-next-line no-await-in-loop
      await page.mouse.wheel(0, -1600);
      // eslint-disable-next-line no-await-in-loop
      await page.waitForTimeout(80);
    }
    await expect(target).toHaveCount(0);

    await page.getByRole('button', { name: 'Jump to Latest' }).click();
    await expect(target).toBeVisible({ timeout: 15_000 });
    await expect(target.locator('div[data-expanded="true"]')).toBeVisible();
    await expect(target.getByRole('button', { name: 'Show less' })).toBeVisible();
  });

  test('an above-viewport expansion cannot reverse an upward desktop ride', async ({ page }) => {
    const DRIFT_TOLERANCE_PX = 48;
    const rideStartPx = 60;
    const tickPx = 30;
    const minTicks = 8;
    const minTicksAfterMeasurement = 5;
    const maxTicks = 18;
    const homeserver = getHomeserver();
    const { username, password } = getPrimaryCredentials();
    const session = await loginToMatrix(homeserver, username, password);
    // Reset the account settings to their defaults.
    await setAccountData(
      homeserver,
      session.accessToken,
      session.userId,
      'io.mindroom.settings',
      {}
    );
    const seeded = await seedThread(homeserver, session.accessToken, {
      longBodies: true,
      longBodyLines: 100,
      replyCount: 80,
    });

    await loginWithPassword(page, { homeserver, username, password });
    await openThread(page, seeded);

    const timeline = page.locator('[data-message-item]').first();
    await timeline.hover();
    const beforeSetupWheel = await getScrollState(page);
    const minSetupDistanceFromBottom =
      beforeSetupWheel.scrollHeight -
      beforeSetupWheel.scrollTop -
      beforeSetupWheel.clientHeight +
      300;
    await page.mouse.wheel(0, -500);

    type RideFrame = {
      anchorRectTop: number | null;
      distanceFromBottom: number;
      scrollTop: number;
      scrollHeight: number;
    };
    type RideWindow = Window & {
      __mindroomRideSampler?: {
        read: () => RideFrame;
        frames: RideFrame[];
        frameId: number;
      };
    };
    const startRideSampler = () =>
      page.evaluate((minDistanceFromBottom) => {
        const row = document.querySelector('[data-message-item]');
        let scroller = row?.parentElement ?? null;
        while (scroller) {
          const { overflowY } = window.getComputedStyle(scroller);
          if (
            (overflowY === 'auto' || overflowY === 'scroll') &&
            scroller.scrollHeight > scroller.clientHeight
          )
            break;
          scroller = scroller.parentElement;
        }
        // Hover can scroll the first mounted row into view. Wait for the setup wheel itself.
        if (
          !scroller ||
          scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < minDistanceFromBottom
        )
          return undefined;
        const viewport = scroller.getBoundingClientRect();
        const rows = Array.from(scroller.querySelectorAll<HTMLElement>('[data-message-item]'));
        const target = rows.find(
          (candidate) =>
            candidate.getBoundingClientRect().bottom <= viewport.top - 120 &&
            candidate.querySelector('[aria-label="Show full message"]')
        );
        // Prefer a fully visible row high in the viewport so the upward ticks can move it down.
        const findAnchor = (bottom: number) =>
          rows.find((candidate) => {
            const rect = candidate.getBoundingClientRect();
            return candidate !== target && rect.top >= viewport.top + 8 && rect.bottom <= bottom;
          });
        const anchor =
          findAnchor(viewport.top + viewport.height * 0.65) ?? findAnchor(viewport.bottom - 8);
        const targetId = target?.dataset.messageId;
        const anchorId = anchor?.dataset.messageId;
        const targetTile = target?.closest<HTMLElement>('[data-index]');
        const anchorTile = anchor?.closest<HTMLElement>('[data-index]');
        if (!target || !targetId || !anchorId || !targetTile || !anchorTile) return undefined;

        const scrollElement = scroller;
        const anchorSelector = `[data-message-id="${CSS.escape(anchorId)}"]`;
        const read = (): RideFrame => {
          const { scrollTop, scrollHeight, clientHeight } = scrollElement;
          return {
            anchorRectTop:
              scrollElement.querySelector(anchorSelector)?.getBoundingClientRect().top ?? null,
            distanceFromBottom: scrollHeight - scrollTop - clientHeight,
            scrollTop,
            scrollHeight,
          };
        };
        const sampler = { read, frames: [] as RideFrame[], frameId: 0 };
        const sample = () => {
          sampler.frames.push(read());
          sampler.frameId = requestAnimationFrame(sample);
        };
        (window as RideWindow).__mindroomRideSampler = sampler;
        sampler.frameId = requestAnimationFrame(sample);
        const anchorTileTopBefore = Number.parseFloat(anchorTile.style.top);
        return {
          targetId,
          anchorId,
          targetHeightBefore: target.getBoundingClientRect().height,
          anchorTileTopBefore,
          tileGapBefore: anchorTileTopBefore - Number.parseFloat(targetTile.style.top),
          startFrame: read(),
        };
      }, minSetupDistanceFromBottom);

    try {
      let baseline: Awaited<ReturnType<typeof startRideSampler>>;
      await expect
        .poll(async () => {
          baseline = await startRideSampler();
          return baseline;
        })
        .toBeTruthy();
      if (!baseline)
        throw new Error('Could not find an above-viewport target and a visible anchor');
      const {
        targetId,
        anchorId,
        targetHeightBefore,
        anchorTileTopBefore,
        tileGapBefore,
        startFrame,
      } = baseline;
      const target = page.locator(`[data-message-id="${targetId}"]`);
      const anchor = page.locator(`[data-message-id="${anchorId}"]`);
      const readExpansion = () =>
        page.evaluate(
          ({ targetId, anchorId, targetHeightBefore, tileGapBefore }) => {
            const targetRow = document.querySelector(`[data-message-id="${CSS.escape(targetId)}"]`);
            const anchorRow = document.querySelector(`[data-message-id="${CSS.escape(anchorId)}"]`);
            const tileTop = (row: Element | null) =>
              Number.parseFloat(row?.closest<HTMLElement>('[data-index]')?.style.top ?? '');
            return {
              expansionDelta: targetRow?.querySelector('div[data-expanded="true"]')
                ? targetRow.getBoundingClientRect().height - targetHeightBefore
                : 0,
              tileGapDelta: tileTop(anchorRow) - tileTop(targetRow) - tileGapBefore,
              anchorRectTop: anchorRow?.getBoundingClientRect().top ?? null,
            };
          },
          { targetId, anchorId, targetHeightBefore, tileGapBefore }
        );

      await page.mouse.wheel(0, -rideStartPx);
      await page.waitForFunction(
        (startDistanceFromBottom) => {
          const frame = (window as RideWindow).__mindroomRideSampler?.read();
          return frame && frame.distanceFromBottom > startDistanceFromBottom;
        },
        startFrame.distanceFromBottom,
        { timeout: 5_000 }
      );
      // DOM activation avoids Playwright scrolling the above-viewport button into view.
      await target
        .locator('[aria-label="Show full message"]')
        .evaluate((button: HTMLElement) => button.click());

      // The tile gap grows on both engines as soon as the resize is measured, even when
      // WebKit holds the anchor tile in place until the wheel goes quiet.
      let actualTicks = 0;
      let measurement: { tick: number; anchorRectTop: number; expansionDelta: number } | undefined;
      while (actualTicks < maxTicks) {
        // eslint-disable-next-line no-await-in-loop
        await page.mouse.wheel(0, -tickPx);
        // eslint-disable-next-line no-await-in-loop
        await page.waitForTimeout(30);
        actualTicks += 1;
        if (!measurement) {
          // eslint-disable-next-line no-await-in-loop
          const { anchorRectTop, expansionDelta, tileGapDelta } = await readExpansion();
          if (anchorRectTop !== null && expansionDelta > 500 && tileGapDelta > 500)
            measurement = { tick: actualTicks, anchorRectTop, expansionDelta };
        }
        if (
          measurement &&
          actualTicks >= Math.max(minTicks, measurement.tick + minTicksAfterMeasurement)
        )
          break;
      }
      if (!measurement)
        throw new Error('The virtual layout must measure the resize during the ride');
      const { expansionDelta } = measurement;
      const ticksAfterMeasurement = actualTicks - measurement.tick;
      expect(ticksAfterMeasurement).toBeGreaterThanOrEqual(minTicksAfterMeasurement);

      // Mark rest before polling for layout so a deferred correction is still measured.
      const endOfRide = await page.evaluate(() => {
        const sampler = (window as RideWindow).__mindroomRideSampler!;
        return { frame: sampler.read(), restStartIndex: sampler.frames.length };
      });
      // The anchor tile itself must also move once WebKit releases its wheel hold.
      await expect
        .poll(async () => {
          const anchorTileTopAfter = await anchor.evaluate((element) =>
            Number.parseFloat(element.closest<HTMLElement>('[data-index]')?.style.top ?? '')
          );
          return anchorTileTopAfter - anchorTileTopBefore;
        })
        .toBeGreaterThan(500);

      await page.waitForTimeout(300);
      const { frames, settled } = await page.evaluate(() => {
        const sampler = (window as RideWindow).__mindroomRideSampler!;
        return { frames: sampler.frames, settled: sampler.read() };
      });
      expect(endOfRide.restStartIndex).toBeGreaterThan(1);
      expect(frames.length).toBeGreaterThan(endOfRide.restStartIndex);
      expect(settled.distanceFromBottom).toBeGreaterThan(startFrame.distanceFromBottom);

      const startAnchorTop = startFrame.anchorRectTop;
      const endOfRideAnchorTop = endOfRide.frame.anchorRectTop;
      const afterSettleAnchorTop = settled.anchorRectTop;
      if (startAnchorTop === null || endOfRideAnchorTop === null || afterSettleAnchorTop === null)
        throw new Error('The reading anchor was unmounted');

      // After measurement, wheel input must account for the anchor's travel before rest.
      // A resize error alone can grow both the anchor position and distance from bottom.
      const expectedTravel = ticksAfterMeasurement * tickPx;
      const anchorTravel = endOfRideAnchorTop - measurement.anchorRectTop;
      expect(
        Math.abs(anchorTravel - expectedTravel),
        `Post-measurement anchor travel: ${anchorTravel}px for ${expectedTravel}px of wheel input`
      ).toBeLessThanOrEqual(DRIFT_TOLERANCE_PX);

      let previous = startFrame;
      let maxAnchorRectTop = startAnchorTop;
      let maxDistanceFromBottom = startFrame.distanceFromBottom;
      for (const [index, frame] of [...frames, settled].entries()) {
        const details = `Frame ${index}: ${JSON.stringify({
          previous,
          frame,
          maxAnchorRectTop,
          maxDistanceFromBottom,
        })}`;
        if (frame.anchorRectTop === null || previous.anchorRectTop === null)
          throw new Error(details);
        const anchorDelta = frame.anchorRectTop - previous.anchorRectTop;
        expect(anchorDelta, details).toBeGreaterThanOrEqual(-DRIFT_TOLERANCE_PX);
        expect(frame.anchorRectTop, details).toBeGreaterThanOrEqual(
          maxAnchorRectTop - DRIFT_TOLERANCE_PX
        );
        expect(frame.distanceFromBottom, details).toBeGreaterThanOrEqual(
          maxDistanceFromBottom - DRIFT_TOLERANCE_PX
        );
        expect(anchorDelta, details).toBeLessThan(expansionDelta / 2);
        if (index >= endOfRide.restStartIndex) {
          expect(Math.abs(frame.anchorRectTop - endOfRideAnchorTop), details).toBeLessThanOrEqual(
            DRIFT_TOLERANCE_PX
          );
        }
        previous = frame;
        maxAnchorRectTop = Math.max(maxAnchorRectTop, frame.anchorRectTop);
        maxDistanceFromBottom = Math.max(maxDistanceFromBottom, frame.distanceFromBottom);
      }
      const totalAnchorDelta = afterSettleAnchorTop - startAnchorTop;
      expect(totalAnchorDelta).toBeGreaterThanOrEqual(-DRIFT_TOLERANCE_PX);
      expect(totalAnchorDelta).toBeLessThanOrEqual(
        rideStartPx + actualTicks * tickPx + DRIFT_TOLERANCE_PX
      );
    } finally {
      await page.evaluate(() => {
        const rideWindow = window as RideWindow;
        const sampler = rideWindow.__mindroomRideSampler;
        if (sampler) cancelAnimationFrame(sampler.frameId);
        delete rideWindow.__mindroomRideSampler;
      });
    }
  });
});
