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
const MIN_RIDE_TRAVEL_PX = 5_000;
const EDGE_ALIGNMENT_PX = 2;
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

test.describe('live long-message folding and scrolling', () => {
  test.skip(
    !hasDeployedFixtureEnv,
    'Deployed preview, Matrix homeserver, and live account credentials are required.'
  );
  test.setTimeout(600_000);

  test('long messages fold individually and scroll smoothly', async ({ page }, testInfo) => {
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
    const showMore = inner.getByRole('button', { name: 'Show full message', exact: true });
    const showLess = inner.getByRole('button', { name: 'Show less', exact: true });

    await expect(latest).toBeInViewport({ timeout: 60_000 });
    await expectLongMessage(latest, false);
    await expect(showLess).toHaveCount(0);
    const foldedShowMoreCount = await showMore.count();
    expect(foldedShowMoreCount).toBeGreaterThan(1);

    const attachResult = (name: string, result: unknown) =>
      testInfo.attach(name, {
        body: JSON.stringify(result, null, 2),
        contentType: 'application/json',
      });
    await latest.getByRole('button', { name: 'Show full message', exact: true }).click();
    await expectLongMessage(latest, true);
    await expect(showLess).toHaveCount(1);
    await expect(showMore.first()).toBeVisible();
    await latest.getByRole('button', { name: 'Show less', exact: true }).click();
    await expectLongMessage(latest, false);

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

    const jumpToLatest = async () => {
      const jump = page.getByRole('button', { name: 'Jump to Latest', exact: true });
      await jump.click({ timeout: 5_000 });
      await expect(jump).toBeHidden();
      await expect(latest).toBeInViewport();
      await expectLongMessage(latest, false);
      await expect
        .poll(async () => Math.abs((await view()).bottomGapPx))
        .toBeLessThanOrEqual(EDGE_ALIGNMENT_PX);
      await settlePaint(page);
    };
    const expectRideStart = (gap: number | undefined) =>
      expect(Math.abs(gap ?? Infinity), 'First ride frame is at the end').toBeLessThanOrEqual(
        EDGE_ALIGNMENT_PX
      );

    await wheelToStart();
    await expect(intro).toBeInViewport();
    await jumpToLatest();
    await aimWheel();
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
    const { appWrites, ...wheelSampling } = await stopRideSampling(page);
    const inputs = await wheelAudit.evaluate((stop) => stop());
    await wheelAudit.dispose();
    const realWheelEnd = await view();
    const wheelIntervals = wheelSampling.frames.slice(1);
    const realWheelTravelPx = wheelIntervals.reduce(
      (sum, frame) => sum + (frame.visualDeltaPx ?? 0),
      0
    );
    const realWheelInputPx = inputs.reduce((sum, input) => sum + input.deltaY, 0);
    await attachResult('folded-real-wheel-measurements.json', {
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
    await expect(showLess).toHaveCount(0);
    await expect(showMore.first()).toBeVisible();

    await jumpToLatest();
    const ride = await runFlickRide(page, {
      cycles: Array.from({ length: 18 }, () => ({ steps: 8, stepPx: 90, pauseMs: 80 })),
    });
    const rideAnalysis = analyzeRide(ride, FULL_RIDE_BUDGETS);
    const deterministicTravelPx =
      (ride.frames[0]?.scrollTop ?? 0) - (ride.frames.at(-1)?.scrollTop ?? 0);
    await attachResult('folded-paced-ride.json', { ride, rideAnalysis, deterministicTravelPx });
    expect(ride.error).toBeUndefined();
    expectRideStart(ride.frames[0]?.distFromBottom);
    expect(deterministicTravelPx).toBeGreaterThan(10_000);
    expect(ride.frames.length).toBeGreaterThan(FULL_RIDE_BUDGETS.minFrames);
    expect(rideAnalysis.violations).toEqual([]);
    expect(ride.appWrites).toEqual([]);

    const report = {
      replyCount: REPLY_COUNT,
      foldedShowMoreCount,
      mountedRows: realWheelEnd.rows.length,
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
    await attachResult('long-message-default-live.json', report);
    await expectNoUnexpectedBrowserDiagnostics(diagnostics, 'long-message folding live');
    // Visible motion must account for every trusted notch, even if Chromium coalesces them.
    const invalidWheelIntervals = wheelIntervals.filter(
      ({ visualDeltaPx: delta }) => delta === undefined || delta < 0 || delta % WHEEL_DELTA_PX !== 0
    );
    expect(invalidWheelIntervals, 'Native motion is in whole upward notches').toEqual([]);
    expect(realWheelTravelPx).toBe(-realWheelInputPx);
    const nativeMaxGapPx = Math.max(...wheelSampling.frames.map(({ gapPx }) => gapPx));
    expect(nativeMaxGapPx).toBeLessThan(FULL_RIDE_BUDGETS.maxGapPx);
  });
});
