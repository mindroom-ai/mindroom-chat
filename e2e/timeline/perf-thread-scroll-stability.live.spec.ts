import { expect, test, type Locator } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import {
  attachBrowserDiagnostics,
  expectNoUnexpectedBrowserDiagnostics,
} from '../helpers/browserDiagnostics';
import {
  createDefaultThreadFilterState,
  createPrivateRoom,
  loginToMatrix,
  seedRoomOverviewState,
  sendRoomMessage,
  setAccountData,
} from '../helpers/matrix';
import { startRideSampling, stopRideSampling } from '../helpers/rideRecorder';

/**
 * Wheel probe through expanded history in a chronological, agentless room.
 * Offset-vs-anchor residuals are diagnostic: offset and visual motion can
 * disagree without a user-visible jump.
 */

const hasCredentials = !!process.env.E2E_USERNAME;
const DEFAULT_MESSAGE_COUNT = 250;
const MESSAGE_COUNT = Number(process.env.PERF_REPLY_COUNT ?? DEFAULT_MESSAGE_COUNT);
const WHEEL_DELTA_PX = -1_000;
const MIN_RIDE_TRAVEL_PX = 5_000;
const EDGE_ALIGNMENT_PX = 2;
const MIN_OLDER_DEPTH = Math.min(40, MESSAGE_COUNT - 1); // Target twice the 20-event startup tail.

test.describe('PERF: timeline scroll stability under expand-all', () => {
  test.skip(!hasCredentials, 'E2E_USERNAME / E2E_PASSWORD not set');
  test.setTimeout(600_000);

  test('sample anchor motion during a fast upward wheel ride', async ({ page }, testInfo) => {
    const diagnostics = attachBrowserDiagnostics(page);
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
    const roomId = await createPrivateRoom(homeserver, session.accessToken, {
      name: `Scroll stability ${Date.now()}`,
    });
    const rootId = await sendRoomMessage(homeserver, session.accessToken, roomId, {
      msgtype: 'm.text',
      body: 'Scroll stability root',
    });
    const messageIds: string[] = [];
    for (let i = 1; i <= MESSAGE_COUNT; i += 1) {
      const lines = Array.from(
        { length: 10 },
        (_v, l) => `line ${l} of reply ${i} with some longer text for real row height`
      ).join('\n');
      // eslint-disable-next-line no-await-in-loop
      const id = await sendRoomMessage(homeserver, session.accessToken, roomId, {
        msgtype: 'm.text',
        body: `Stability reply ${i}\n${lines}`,
      });
      messageIds.push(id);
    }

    await loginWithPassword(page, { homeserver, username, password });
    await seedRoomOverviewState({
      page,
      roomId,
      userId: session.userId,
      viewMode: 'threaded',
      filterState: { ...createDefaultThreadFilterState(), sortDirection: 'asc' },
    });
    await page.goto(`/home/${encodeURIComponent(roomId)}`);
    const inner = page.getByTestId('room-virtual-inner');
    const message = (id: string) => inner.locator(`[data-message-id="${id}"]`);
    const oldest = message(messageIds[0]!);
    const latest = message(messageIds.at(-1)!);
    const clippedPixels = (row: Locator, expanded: boolean) =>
      row
        .locator(`[data-expanded="${expanded}"]`)
        .evaluate((content) => content.scrollHeight - content.clientHeight, undefined, {
          timeout: 5_000,
        });
    const expectExpanded = async (row: Locator) => {
      await expect(row.getByRole('button', { name: 'Show less', exact: true })).toBeVisible();
      await expect.poll(() => clippedPixels(row, true)).toBeLessThanOrEqual(1);
    };
    await expect(latest).toBeInViewport({ timeout: 30_000 });
    const showFull = latest.getByRole('button', { name: 'Show full message', exact: true });
    await expect(showFull).toBeVisible();
    await expect.poll(() => clippedPixels(latest, false)).toBeGreaterThan(1);

    const readWheelTarget = (probe?: { ids: string[]; expanded?: boolean }) =>
      inner.evaluate(
        (list, witness) => {
          let scroller = list.parentElement;
          while (scroller && !['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY))
            scroller = scroller.parentElement;
          if (!scroller || scroller.scrollHeight <= scroller.clientHeight)
            throw new Error('Scrollable room rows not found');
          const { left, top } = scroller.getBoundingClientRect();
          const x = left + scroller.clientWidth / 2;
          const y = top + scroller.clientHeight / 2;
          if (!scroller.contains(document.elementFromPoint(x, y)))
            throw new Error('Wheel target is outside the room scroller');
          const bottomGapPx = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
          const bottom = top + scroller.clientHeight;
          const row =
            witness &&
            Array.from(list.querySelectorAll('[data-message-id]')).find((item) => {
              if (!witness.ids.includes(item.getAttribute('data-message-id') ?? '')) return false;
              const content = witness.expanded
                ? item.querySelector('[data-expanded="true"]')
                : item;
              if (!content?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }))
                return false;
              const rect = content.getBoundingClientRect();
              return (
                Math.min(rect.bottom, bottom) - Math.max(rect.top, top) >= 1 &&
                (!witness.expanded || content.scrollHeight - content.clientHeight <= 1)
              );
            });
          return { x, y, bottomGapPx, visibleId: row?.getAttribute('data-message-id') ?? null };
        },
        probe,
        { timeout: 1_000 }
      );
    const wheelUp = async () => {
      await page.mouse.wheel(0, WHEEL_DELTA_PX);
      await page.waitForTimeout(35);
    };
    // Expand All leads any loaded window. Only the seed root proves we reached the start.
    const expandAll = inner.getByRole('button', { name: 'Expand all long messages', exact: true });
    const setupDeadline = Date.now() + 15_000;
    let setup = await readWheelTarget({ ids: [rootId] });
    await page.mouse.move(setup.x, setup.y);
    while (!setup.visibleId && Date.now() < setupDeadline) {
      // eslint-disable-next-line no-await-in-loop
      await wheelUp();
      // eslint-disable-next-line no-await-in-loop
      setup = await readWheelTarget({ ids: [rootId] });
    }
    expect(setup.visibleId, 'Wheel preflight did not reach the seed root in 15 seconds').toBe(
      rootId
    );
    await expandAll.click({ timeout: 5_000 });
    await expect(
      inner.getByRole('button', { name: 'Collapse all long messages', exact: true })
    ).toBeVisible();
    await expect(oldest).toBeInViewport();
    await expectExpanded(oldest);
    const jump = page.getByRole('button', { name: 'Jump to Latest', exact: true });
    await jump.click({ timeout: 5_000 });
    await expect(jump).toBeHidden();
    await expect(latest).toBeInViewport();
    await expectExpanded(latest);
    // Jump to Latest hides near the end; the wheel stream starts at the actual end.
    await expect
      .poll(async () => Math.abs((await readWheelTarget()).bottomGapPx), {
        message: 'Jump to Latest reaches the latest end of the room scroller',
      })
      .toBeLessThanOrEqual(EDGE_ALIGNMENT_PX);

    const { x, y } = await readWheelTarget();
    await page.mouse.move(x, y);
    await startRideSampling(page, { measureVisualTravel: true });
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
    // Keep the original real wheel stream and settling tail.
    for (let i = 0; i < 60; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await wheelUp();
    }
    await page.waitForTimeout(2_000);
    const settled = await readWheelTarget({ ids: messageIds, expanded: true });
    const { frames } = await stopRideSampling(page);
    const report = {
      frames: frames.length,
      startBottomGapPx: frames[0]?.distFromBottom ?? null,
      anchoredFrames: 0,
      // Legacy field names are retained for readers of this report.
      jumpMetric: 'Offset-vs-anchor residual, not a confirmed visible jump',
      visibleJumpFrames: 0,
      maxVisibleJumpPx: 0,
      totalJumpPx: 0,
      signedVisualTravelPx: 0,
      movingComparisons: 0,
      settledExpandedDepth: settled.visibleId
        ? messageIds.length - 1 - messageIds.indexOf(settled.visibleId)
        : null,
    };
    frames.slice(1).forEach((frame, index) => {
      // visualDeltaPx compares the same row, visible at the start of the interval.
      if (frame.visualDeltaPx === undefined) return;
      report.anchoredFrames += 1;
      const scrollDelta = frame.scrollTop - frames[index]!.scrollTop;
      if (Math.abs(scrollDelta) > 2_000) return;
      if (Math.abs(scrollDelta) > 1) report.signedVisualTravelPx += frame.visualDeltaPx;
      if (scrollDelta < -1) report.movingComparisons += 1;
      const residual = Math.abs(frame.visualDeltaPx + scrollDelta);
      if (residual > 40) {
        report.visibleJumpFrames += 1;
        report.maxVisibleJumpPx = Math.max(report.maxVisibleJumpPx, residual);
        report.totalJumpPx += residual;
      }
    });

    // eslint-disable-next-line no-console
    console.log(`PERF-SCROLL-STABILITY ${JSON.stringify(report, null, 2)}`);
    await testInfo.attach('perf-scroll-stability.json', {
      body: JSON.stringify(report, null, 2),
      contentType: 'application/json',
    });

    // Residuals are informational. Idle samples and movement in the latest tail are not coverage.
    expect(report.frames).toBeGreaterThan(20);
    expect(
      Math.abs(report.startBottomGapPx ?? Infinity),
      'First ride sample is at the latest end'
    ).toBeLessThanOrEqual(EDGE_ALIGNMENT_PX);
    expect(report.anchoredFrames).toBeGreaterThan(20);
    const availableTravel = frames[0]!.scrollTop;
    if (MESSAGE_COUNT < DEFAULT_MESSAGE_COUNT && availableTravel <= MIN_RIDE_TRAVEL_PX) {
      // A shorter profiling fixture must cover its full scroll range, not pass on idle samples.
      const minTravel = availableTravel - EDGE_ALIGNMENT_PX;
      expect(report.signedVisualTravelPx).toBeGreaterThan(0);
      expect(report.signedVisualTravelPx).toBeGreaterThanOrEqual(minTravel);
      expect(report.movingComparisons).toBeGreaterThanOrEqual(
        Math.max(1, Math.ceil(minTravel / -WHEEL_DELTA_PX))
      );
      expect(Math.abs(frames.at(-1)!.scrollTop)).toBeLessThanOrEqual(EDGE_ALIGNMENT_PX);
    } else {
      expect(report.signedVisualTravelPx).toBeGreaterThan(MIN_RIDE_TRAVEL_PX);
      expect(report.movingComparisons).toBeGreaterThanOrEqual(MIN_RIDE_TRAVEL_PX / -WHEEL_DELTA_PX);
    }
    expect(
      report.settledExpandedDepth ?? -1,
      'The real wheel ride settles on unclipped seeded content older than the startup tail'
    ).toBeGreaterThanOrEqual(MIN_OLDER_DEPTH);
    await expectNoUnexpectedBrowserDiagnostics(diagnostics, 'perf-thread-scroll-stability');
  });
});
