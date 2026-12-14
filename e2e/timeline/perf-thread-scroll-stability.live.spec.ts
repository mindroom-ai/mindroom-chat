import { expect, test } from '@playwright/test';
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
 * Scroll-stability probe for the virtualized timeline (informational). A
 * thread has no expand-all toggle, so the long messages are the room's own,
 * in a room without agents, which shows them in order like the Full view.
 * Expands all rows, then wheel-scrolls up fast with real input while sampling
 * the viewport position of a mid-screen row every frame. A frame where the
 * row's viewport delta does not match the scroll delta is a user-visible jump
 * (content shifted under the viewport). Reports jump count/magnitude.
 */

const hasCredentials = !!process.env.E2E_USERNAME;
const MESSAGE_COUNT = Number(process.env.PERF_REPLY_COUNT ?? 250);
const WHEEL_DELTA_PX = -1_000;
const MIN_RIDE_TRAVEL_PX = 5_000;
const LATEST_ALIGNMENT_PX = 2;

test.describe('PERF: timeline scroll stability under expand-all', () => {
  test.skip(!hasCredentials, 'E2E_USERNAME / E2E_PASSWORD not set');
  test.setTimeout(600_000);

  test('measure visible jumps during fast upward wheel scrolling', async ({ page }, testInfo) => {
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
    await sendRoomMessage(homeserver, session.accessToken, roomId, {
      msgtype: 'm.text',
      body: 'Scroll stability root',
    });
    let latestId = '';
    for (let i = 1; i <= MESSAGE_COUNT; i += 1) {
      const lines = Array.from(
        { length: 10 },
        (_v, l) => `line ${l} of reply ${i} with some longer text for real row height`
      ).join('\n');
      // eslint-disable-next-line no-await-in-loop
      latestId = await sendRoomMessage(homeserver, session.accessToken, roomId, {
        msgtype: 'm.text',
        body: `Stability reply ${i}\n${lines}`,
      });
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
    const latest = inner.locator(`[data-message-id="${latestId}"]`);
    const showFull = latest.getByRole('button', { name: 'Show full message', exact: true });
    const showLess = latest.getByRole('button', { name: 'Show less', exact: true });
    const clippedPixels = (expanded: boolean) =>
      latest
        .locator(`[data-expanded="${expanded}"]`)
        .evaluate((content) => content.scrollHeight - content.clientHeight, undefined, {
          timeout: 5_000,
        });
    await expect(latest).toBeInViewport({ timeout: 30_000 });
    await expect(showFull).toBeVisible();
    await expect.poll(() => clippedPixels(false)).toBeGreaterThan(1);

    const readWheelTarget = () =>
      inner.evaluate((list) => {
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
        return { x, y, bottomGapPx };
      });
    const aimWheel = async () => {
      const { x, y } = await readWheelTarget();
      await page.mouse.move(x, y);
    };
    const wheelUp = async () => {
      await page.mouse.wheel(0, WHEEL_DELTA_PX);
      await page.waitForTimeout(35);
    };
    // The toggle belongs to the leading virtual tile. Bound navigation independently of
    // the profiling row-count override, allowing real wheel input time across page loads.
    const expandAll = inner.getByRole('button', { name: 'Expand all long messages', exact: true });
    await aimWheel();
    const setupDeadline = Date.now() + 15_000;
    while (Date.now() < setupDeadline) {
      // eslint-disable-next-line no-await-in-loop
      if (await expandAll.isVisible()) break;
      // eslint-disable-next-line no-await-in-loop
      await wheelUp();
    }
    await expect(expandAll, 'Wheel navigation did not mount the leading bulk control').toBeVisible();
    await expandAll.click({ timeout: 5_000 });
    await expect(
      inner.getByRole('button', { name: 'Collapse all long messages', exact: true })
    ).toBeVisible();
    const jump = page.getByRole('button', { name: 'Jump to Latest', exact: true });
    await jump.click({ timeout: 5_000 });
    await expect(jump).toBeHidden();
    await expect(latest).toBeInViewport();
    await expect(showLess).toBeVisible();
    await expect.poll(() => clippedPixels(true)).toBeLessThanOrEqual(1);
    // Jump to Latest hides near the end; the wheel stream starts at the actual end.
    await expect
      .poll(async () => Math.abs((await readWheelTarget()).bottomGapPx), {
        message: 'Jump to Latest reaches the latest end of the room scroller',
      })
      .toBeLessThanOrEqual(LATEST_ALIGNMENT_PX);

    await aimWheel();
    await startRideSampling(page, { measureVisualTravel: true });
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => done())));
    // Keep the original real wheel stream and settling tail.
    for (let i = 0; i < 60; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await wheelUp();
    }
    await page.waitForTimeout(2_000);
    const { frames } = await stopRideSampling(page);
    const report = {
      frames: frames.length,
      startBottomGapPx: frames[0]?.distFromBottom ?? null,
      anchoredFrames: 0,
      visibleJumpFrames: 0,
      maxVisibleJumpPx: 0,
      totalJumpPx: 0,
      signedVisualTravelPx: 0,
      movingComparisons: 0,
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

    // The jump metric is informational. Idle anchor samples are not wheel coverage.
    expect(report.frames).toBeGreaterThan(20);
    expect(
      Math.abs(report.startBottomGapPx ?? Infinity),
      'First ride sample is at the latest end'
    ).toBeLessThanOrEqual(LATEST_ALIGNMENT_PX);
    expect(report.anchoredFrames).toBeGreaterThan(20);
    expect(report.signedVisualTravelPx).toBeGreaterThan(MIN_RIDE_TRAVEL_PX);
    expect(report.movingComparisons).toBeGreaterThanOrEqual(MIN_RIDE_TRAVEL_PX / -WHEEL_DELTA_PX);
    await expectNoUnexpectedBrowserDiagnostics(diagnostics, 'perf-thread-scroll-stability');
  });
});
