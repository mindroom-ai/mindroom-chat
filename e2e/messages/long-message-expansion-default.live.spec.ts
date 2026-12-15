import { expect, test, type ElementHandle, type Locator, type Page } from '@playwright/test';
import { getRequiredEnv, hasRequiredEnv } from '../env';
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
import {
  analyzeRide,
  FULL_RIDE_BUDGETS,
  installScrollWriteProbe,
  runFlickRide,
  startRideSampling,
  stopRideSampling,
} from '../helpers/rideRecorder';
import { findThreadScroller, settlePaint } from '../helpers/threadHistory';

const hasDeployedFixtureEnv =
  hasRequiredEnv('E2E_DEPLOYED_BASE_URL') &&
  hasRequiredEnv('E2E_DEPLOYED_HOMESERVER') &&
  hasRequiredEnv('E2E_DEPLOYED_USERNAME') &&
  hasRequiredEnv('E2E_DEPLOYED_PASSWORD');

const DEPLOYED_BASE_URL = process.env.E2E_DEPLOYED_BASE_URL ?? 'http://127.0.0.1:28090';
const SETTINGS_EVENT_TYPE = 'io.mindroom.settings';
const REPLY_COUNT = 180;
const ANCHOR_DRIFT_BUDGET_PX = 2;
const MIN_RIDE_TRAVEL_PX = 5_000;
const EDGE_ALIGNMENT_PX = 2;
const TOGGLE_HEADROOM_PX = 1_000;
const WHEEL_STEPS = 45;
const WHEEL_DELTA_PX = -700;

const seedLongMessages = async (homeserver: string, accessToken: string) => {
  const roomId = await createPrivateRoom(homeserver, accessToken, {
    name: `Long-message default live proof ${Date.now()}`,
  });
  const firstId = await sendRoomMessage(homeserver, accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Long-message expansion default live proof',
  });

  let lastId = firstId;
  for (let reply = 1; reply <= REPLY_COUNT; reply += 1) {
    const lines = Array.from(
      { length: 34 },
      (_value, line) =>
        `Live proof line ${
          line + 1
        } of reply ${reply}: enough text to exercise real row measurement.`
    ).join('\n');
    // eslint-disable-next-line no-await-in-loop
    lastId = await sendRoomMessage(homeserver, accessToken, roomId, {
      msgtype: 'm.text',
      // In the room, not a thread: only the room has the expand-all toggle.
      body: `Long live reply ${reply}\n${lines}`,
    });
  }

  return { roomId, firstId, lastId };
};

const readView = (inner: Locator, scroller: ElementHandle<HTMLElement>) =>
  inner.evaluate(
    (list, scroll) => {
      if (!scroll.contains(list)) throw new Error('The room scroller was replaced');
      const { top, bottom, left } = scroll.getBoundingClientRect();
      const center = { x: left + scroll.clientWidth / 2, y: (top + bottom) / 2 };
      const inset = Number.parseFloat(getComputedStyle(scroll).scrollPaddingTop) || 0;
      return {
        scrollTop: scroll.scrollTop,
        bottomGapPx: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop,
        center,
        wheelHitsScroller: scroll.contains(document.elementFromPoint(center.x, center.y)),
        readerTop: top + inset + 8,
        readerBottom: bottom - 8,
        introMounted: list.querySelector('[data-room-intro]') !== null,
        rows: Array.from(list.querySelectorAll<HTMLElement>('[data-message-id]'), (row) => {
          const { top: rowTop, bottom: rowBottom } = row.getBoundingClientRect();
          return { id: row.dataset.messageId ?? '', top: rowTop, bottom: rowBottom };
        }),
      };
    },
    scroller,
    { timeout: 5_000 }
  );

// Same reader band and fully-visible preference as the app. Keep the raw top for the after read.
const pickAnchor = (view: Awaited<ReturnType<typeof readView>>) =>
  view.rows
    .flatMap((row) => {
      const visibleTop = Math.max(row.top, view.readerTop);
      const visibleBottom = Math.min(row.bottom, view.readerBottom);
      if (visibleTop >= visibleBottom) return [];
      const fullyVisible = visibleTop === row.top && visibleBottom === row.bottom;
      const distance = Math.abs((visibleTop + visibleBottom) / 2 - view.center.y);
      return [{ ...row, visibleTop, fullyVisible, distance }];
    })
    .sort((a, b) => Number(b.fullyVisible) - Number(a.fullyVisible) || a.distance - b.distance)[0];

const settleBulkLayout = (page: Page) =>
  page.evaluate(async () => {
    // Let restoration and the ensuing paint finish, rather than polling for a passing drift.
    const restorationFrames = 30;
    const paintFrames = 2;
    for (let frame = 0; frame < restorationFrames + paintFrames; frame += 1) {
      // eslint-disable-next-line no-await-in-loop
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
    }
  });

const auditNativeWheel = (scroller: ElementHandle<HTMLElement>) =>
  scroller.evaluateHandle((scroll) => {
    const { __appScrollWrites: writes } = window as Window & { __appScrollWrites?: unknown[] };
    if (!Array.isArray(writes)) throw new Error('Scroll write probe missing');
    if (scroll.dataset.e2eScroller !== '1')
      throw new Error('Ride sampler marked the wrong scroller');
    const inputs: { deltaY: number; deltaMode: number; trusted: boolean }[] = [];
    const record = (event: WheelEvent) => {
      inputs.push({ deltaY: event.deltaY, deltaMode: event.deltaMode, trusted: event.isTrusted });
    };
    scroll.addEventListener('wheel', record, { capture: true, passive: true });
    return () => {
      scroll.removeEventListener('wheel', record, true);
      return inputs;
    };
  });

const expectLongMessage = async (row: Locator, expanded: boolean) => {
  await expect(
    row.getByRole('button', { name: expanded ? 'Show less' : 'Show full message', exact: true })
  ).toBeVisible();
  const content = row.locator(`[data-expanded="${expanded}"]`);
  const clipped = () =>
    content.evaluate(
      (el) => (el.clientHeight > 0 ? el.scrollHeight > el.clientHeight + 1 : null),
      undefined,
      { timeout: 5_000 }
    );
  await expect.poll(clipped, { message: 'Long content clipping' }).toBe(!expanded);
};

test.use({ baseURL: DEPLOYED_BASE_URL });

test.describe('live long-message expand-all and collapse-all', () => {
  test.skip(
    !hasDeployedFixtureEnv,
    'Deployed preview, Matrix homeserver, and live account credentials are required.'
  );
  test.setTimeout(600_000);

  test('long messages fold by default, the toggles keep the anchor, and expanded scrolling stays stable', async ({
    page,
  }, testInfo) => {
    const diagnostics = attachBrowserDiagnostics(page);
    const homeserver = getRequiredEnv('E2E_DEPLOYED_HOMESERVER');
    const username = getRequiredEnv('E2E_DEPLOYED_USERNAME');
    const password = getRequiredEnv('E2E_DEPLOYED_PASSWORD');
    const session = await loginToMatrix(homeserver, username, password);
    await setAccountData(homeserver, session.accessToken, session.userId, SETTINGS_EVENT_TYPE, {});
    const seeded = await seedLongMessages(homeserver, session.accessToken);

    await installScrollWriteProbe(page);
    await loginWithPassword(page, { homeserver, username, password });
    await seedRoomOverviewState({
      page,
      roomId: seeded.roomId,
      userId: session.userId,
      viewMode: 'threaded',
      filterState: { ...createDefaultThreadFilterState(), sortDirection: 'asc' },
    });
    await page.goto(`/home/${encodeURIComponent(seeded.roomId)}`);
    const inner = page.getByTestId('room-virtual-inner');
    const message = (id: string) => inner.locator(`[data-message-id=${JSON.stringify(id)}]`);
    const latest = message(seeded.lastId);
    const intro = inner.locator('[data-room-intro]');
    const expandAll = inner.getByRole('button', { name: 'Expand all long messages', exact: true });
    const collapseAll = inner.getByRole('button', {
      name: 'Collapse all long messages',
      exact: true,
    });
    const showMore = inner.getByRole('button', { name: 'Show full message', exact: true });
    const showLess = inner.getByRole('button', { name: 'Show less', exact: true });

    await expect(latest).toBeInViewport({ timeout: 60_000 });
    await expectLongMessage(latest, false);
    await expect(showLess).toHaveCount(0);
    const foldedShowMoreCount = await showMore.count();
    expect(foldedShowMoreCount).toBeGreaterThan(1);

    const screenshot = async (name: string) => {
      const path = testInfo.outputPath(name);
      await page.screenshot({ path });
      await testInfo.attach(name, { path, contentType: 'image/png' });
    };
    const attachResult = (name: string, result: unknown) =>
      testInfo.attach(name, {
        body: JSON.stringify(result, null, 2),
        contentType: 'application/json',
      });
    await screenshot('folded-by-default.png');

    const scroller = await inner.evaluateHandle(findThreadScroller);
    const view = () => readView(inner, scroller);
    const aimWheel = async () => {
      const state = await view();
      expect(state.wheelHitsScroller, 'Wheel point is in the room scroller').toBe(true);
      await page.mouse.move(state.center.x, state.center.y);
      return state;
    };
    const wheelToStart = async () => {
      await aimWheel();
      // The leading control also mounts at the start of a partial history window.
      const deadline = Date.now() + 15_000;
      let last;
      /* eslint-disable no-await-in-loop */
      do {
        await page.mouse.wheel(0, -1_000);
        await settlePaint(page);
        const { scrollTop, bottomGapPx, introMounted, rows, readerTop, readerBottom } =
          await view();
        const root = rows.find(({ id }) => id === seeded.firstId);
        const rootVisible = !!root && root.top < readerBottom && root.bottom > readerTop;
        last = { scrollTop, bottomGapPx, introMounted, rootMounted: !!root, rootVisible };
        if (Math.abs(scrollTop) <= EDGE_ALIGNMENT_PX && introMounted && rootVisible) {
          await expect(message(seeded.firstId)).toBeInViewport();
          return;
        }
      } while (Date.now() < deadline);
      /* eslint-enable no-await-in-loop */
      throw new Error(`Native wheel did not reach the room start: ${JSON.stringify(last)}`);
    };

    const toggleFromHistory = async (expanding: boolean) => {
      const control = expanding ? expandAll : collapseAll;
      const nextControl = expanding ? collapseAll : expandAll;
      await wheelToStart();
      await expect(intro).toBeInViewport();
      await expect(control).toBeInViewport();
      await intro.click({ timeout: 5_000 });
      await page.keyboard.press('Tab');
      await expect(control).toBeFocused();
      const start = await aimWheel();
      const { center, readerTop, readerBottom } = start;
      // Stay in the first few rows so overscan retains focused item 0. Center a folded row;
      // for collapse, place the bottom of a tall row in the band with its top already clipped.
      const edge = expanding ? center.y : readerTop;
      const target = start.rows.find((row) => row.top - edge > TOGGLE_HEADROOM_PX);
      if (!target) throw new Error('No mounted early message with room to wheel down');
      const tallVisibleHeight =
        0.75 * Math.min(target.bottom - target.top, readerBottom - readerTop);
      const wheelDownPx = expanding
        ? (target.top + target.bottom) / 2 - center.y
        : target.bottom - readerTop - tallVisibleHeight;
      await page.mouse.wheel(0, Math.round(wheelDownPx));
      const wheelLanded = async () => {
        const landing = await view();
        if (pickAnchor(landing)?.id !== target.id) return false;
        await settlePaint(page);
        return (await view()).scrollTop === landing.scrollTop;
      };
      await expect.poll(wheelLanded, { message: 'Wheel settles on the target anchor' }).toBe(true);
      await expectLongMessage(message(target.id), !expanding);
      await expect(control).not.toBeInViewport();
      await expect(control).toBeFocused();

      const before = await view();
      expect(before.scrollTop).toBeGreaterThan(TOGGLE_HEADROOM_PX);
      expect(before.bottomGapPx).toBeGreaterThan(TOGGLE_HEADROOM_PX);
      const anchor = pickAnchor(before);
      if (!anchor) throw new Error('No reader-visible message to anchor');
      expect(anchor.id).toBe(target.id);
      expect(anchor.fullyVisible).toBe(expanding);
      if (!expanding) {
        expect(
          anchor.visibleTop - anchor.top,
          'Tall anchor is clipped at the reader top'
        ).toBeGreaterThan(ANCHOR_DRIFT_BUDGET_PX);
      }
      // The button remains focused offscreen. A locator press or click could move the reader.
      await page.keyboard.press('Enter');

      await expect(nextControl).toBeVisible();
      await expect(expanding ? showMore : showLess).toHaveCount(0);
      await expect.poll(() => (expanding ? showLess : showMore).count()).toBeGreaterThan(1);
      await expectLongMessage(message(anchor.id), expanding);
      await settleBulkLayout(page);
      const after = await view();
      const restored = after.rows.find(({ id }) => id === anchor.id);
      if (!restored) throw new Error('The same anchor message was not mounted after remeasurement');
      const expectedTop = expanding ? anchor.top : anchor.visibleTop;
      const driftPx = Math.abs(restored.top - expectedTop);
      await attachResult(expanding ? 'expand-anchor.json' : 'collapse-anchor.json', {
        beforeScrollTop: before.scrollTop,
        afterScrollTop: after.scrollTop,
        anchor,
        restored,
        driftPx,
      });
      const growthPx = restored.bottom - restored.top - (anchor.bottom - anchor.top);
      expect(expanding ? growthPx : -growthPx, 'The same row was remeasured').toBeGreaterThan(0);
      expect(driftPx, 'Settled drift of the same message').toBeLessThan(ANCHOR_DRIFT_BUDGET_PX);
      return driftPx;
    };

    const toggleAnchorDriftPx = await toggleFromHistory(true);
    await screenshot('expanded-all.png');

    const jumpToLatest = async () => {
      const jump = page.getByRole('button', { name: 'Jump to Latest', exact: true });
      await jump.click({ timeout: 5_000 });
      await expect(jump).toBeHidden();
      await expect(latest).toBeInViewport();
      await expectLongMessage(latest, true);
      await expect
        .poll(async () => Math.abs((await view()).bottomGapPx))
        .toBeLessThanOrEqual(EDGE_ALIGNMENT_PX);
      await settlePaint(page);
    };
    const expectRideStart = (gap: number | undefined) =>
      expect(Math.abs(gap ?? Infinity), 'First ride frame is at the end').toBeLessThanOrEqual(
        EDGE_ALIGNMENT_PX
      );

    await jumpToLatest();
    const realWheelStart = await aimWheel();
    await startRideSampling(page, { measureVisualTravel: true });
    const wheelAudit = await auditNativeWheel(scroller);
    await settlePaint(page);
    for (let step = 0; step < WHEEL_STEPS; step += 1) {
      // eslint-disable-next-line no-await-in-loop
      await page.mouse.wheel(0, WHEEL_DELTA_PX);
      // eslint-disable-next-line no-await-in-loop
      await page.waitForTimeout(35);
    }
    await page.waitForTimeout(300);
    const { appWrites, frames, threadCountStart, threadCountEnd } = await stopRideSampling(page);
    const wheelSampling = { frames, threadCountStart, threadCountEnd };
    const inputs = await wheelAudit.evaluate((stop) => stop());
    await wheelAudit.dispose();
    const realWheelEnd = await view();
    const wheelIntervals = wheelSampling.frames.slice(1);
    const realWheelTravelPx = wheelIntervals.reduce(
      (sum, frame) => sum + (frame.visualDeltaPx ?? 0),
      0
    );
    const realWheelInputPx = inputs.reduce((sum, input) => sum + input.deltaY, 0);
    await attachResult('expanded-real-wheel-measurements.json', {
      realWheelStart,
      realWheelEnd,
      realWheelTravelPx,
      realWheelInputPx,
      wheelSampling,
      inputs,
      appWrites,
    });
    expectRideStart(wheelSampling.frames[0]?.distFromBottom);
    const trustedNotch = { deltaY: WHEEL_DELTA_PX, deltaMode: 0, trusted: true };
    expect(inputs).toEqual(Array.from({ length: WHEEL_STEPS }, () => trustedNotch));
    expect(wheelSampling.frames.length).toBeGreaterThan(FULL_RIDE_BUDGETS.minFrames);
    expect(wheelIntervals.every((frame) => Number.isFinite(frame.visualDeltaPx))).toBe(true);
    expect(realWheelTravelPx).toBeGreaterThan(MIN_RIDE_TRAVEL_PX);
    await expect(showMore).toHaveCount(0);
    await expect(showLess.first()).toBeVisible();
    await screenshot('expanded-real-wheel-ride.png');

    await jumpToLatest();
    const ride = await runFlickRide(page, {
      cycles: Array.from({ length: 18 }, () => ({ steps: 8, stepPx: 90, pauseMs: 80 })),
    });
    const rideAnalysis = analyzeRide(ride, FULL_RIDE_BUDGETS);
    const deterministicTravelPx =
      (ride.frames[0]?.scrollTop ?? 0) - (ride.frames.at(-1)?.scrollTop ?? 0);
    await attachResult('expanded-paced-ride.json', { ride, rideAnalysis, deterministicTravelPx });
    expect(ride.error).toBeUndefined();
    expectRideStart(ride.frames[0]?.distFromBottom);
    expect(deterministicTravelPx).toBeGreaterThan(10_000);
    expect(ride.frames.length).toBeGreaterThan(FULL_RIDE_BUDGETS.minFrames);
    expect(rideAnalysis.violations).toEqual([]);
    expect(ride.appWrites).toEqual([]);

    const collapseAnchorDriftPx = await toggleFromHistory(false);
    await screenshot('folded-from-tall-message.png');

    const report = {
      replyCount: REPLY_COUNT,
      foldedShowMoreCount,
      toggleAnchorDriftPx,
      collapseAnchorDriftPx,
      expandedMountedRows: realWheelEnd.rows.length,
      realWheelInputPx,
      realWheelTravelPx,
      realWheelAppScrollWrites: appWrites.length,
      deterministicTravelPx,
      scroll: {
        sampledFrames: ride.frames.length,
        ...rideAnalysis,
        appScrollWrites: ride.appWrites.length,
      },
    };
    // eslint-disable-next-line no-console
    console.log(`LONG-MESSAGE-DEFAULT-LIVE ${JSON.stringify(report)}`);
    await attachResult('long-message-default-live.json', {
      report: {
        ...report,
        productionBaseUrl: DEPLOYED_BASE_URL,
        homeserver,
        roomId: seeded.roomId,
        firstId: seeded.firstId,
        lastId: seeded.lastId,
      },
      ride,
    });
    await expectNoUnexpectedBrowserDiagnostics(diagnostics, 'long-message expand-all live');
    // Visible motion must account for every trusted notch, even if Chromium coalesces them.
    const invalidWheelIntervals = wheelIntervals.filter(
      ({ visualDeltaPx: delta }) => delta === undefined || delta < 0 || delta % WHEEL_DELTA_PX !== 0
    );
    expect(invalidWheelIntervals, 'Native motion is in whole upward notches').toEqual([]);
    expect(realWheelTravelPx).toBe(-realWheelInputPx);
    const nativeMaxGapPx = Math.max(...frames.map(({ gapPx }) => gapPx));
    expect(nativeMaxGapPx).toBeLessThan(FULL_RIDE_BUDGETS.maxGapPx);
  });
});
