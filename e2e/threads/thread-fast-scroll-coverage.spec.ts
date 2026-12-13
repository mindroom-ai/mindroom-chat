import { expect, test, type ConsoleMessage, type Page, type TestInfo } from '@playwright/test';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';
import { recordRide } from './fastScrollCoverageFixture';
import {
  inspectPng,
  readFastScrollPoint,
  round,
  summarize,
  type Point,
  type Ride,
  type Shot,
} from './fastScrollCoverageMetrics';
import { startFastScrollFixture } from './fastScrollMatrixFixture';

const ANDROID_CHROME_PHONE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  userAgent:
    'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
};
const IPHONE_SAFARI_PHONE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  userAgent:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
};
test.use(ANDROID_CHROME_PHONE);

const FLIGHT_PX = 20_000;
const SPEED_PX_PER_MS = 6.5;
const MAX_BLANK_PX = 24;
const MIN_COVERAGE = 0.99;

async function checkRide(page: Page, browser: string, ride: Ride, info: TestInfo) {
  const fixture = await startFastScrollFixture();
  const resizeObserverLoopErrors: string[] = [];
  const recordLoopError = (message: string) => {
    if (/ResizeObserver loop/i.test(message)) resizeObserverLoopErrors.push(message);
  };
  const onPageError = (error: Error) => recordLoopError(error.message);
  const onConsole = (message: ConsoleMessage) => {
    if (message.type() === 'error') recordLoopError(message.text());
  };
  try {
    if (ride === 'D') {
      page.on('pageerror', onPageError);
      page.on('console', onConsole);
      // Chromium can report undelivered notifications only as window error events.
      await page.addInitScript(() => {
        const errors: string[] = [];
        Object.assign(window, { fastScrollResizeObserverErrors: errors });
        window.addEventListener('error', (event) => {
          if (/ResizeObserver loop/i.test(event.message)) errors.push(event.message);
        });
      });
    }
    await fixture.open(page);

    const shots: Shot[] = [];
    const captureErrors: { label: string; message: string }[] = [];
    let shotQueue = Promise.resolve();
    await page.exposeBinding('captureFastScroll', (_source, label: string, requested: Point) => {
      // Do not wait for the PNG on the page's rAF/RO path. The bracketing readings tell us
      // whether a screenshot actually landed in the requested phase (not just queued there).
      shotQueue = shotQueue.then(async () => {
        try {
          const before = await readFastScrollPoint(page);
          const png = await page.screenshot({
            path: info.outputPath(`${label}.png`),
            scale: 'css',
            timeout: 5_000,
          });
          shots.push({ label, requested, before, after: await readFastScrollPoint(page), png });
        } catch (error) {
          captureErrors.push({
            label,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      });
      return shotQueue;
    });
    const { samples, busyBursts, smoothAttempts, appScrollWrites, ...result } = await page.evaluate(
      recordRide,
      {
        ride,
        rowlessIds: fixture.rowlessIds,
        flightPx: FLIGHT_PX,
        speed: SPEED_PX_PER_MS,
        blankPx: MAX_BLANK_PX,
      }
    );
    const screenshots = await Promise.all(shots.map((shot) => inspectPng(page, shot)));
    const phases = [...new Set(samples.map((sample) => sample.phase))];
    const phaseStats = Object.fromEntries(
      phases.map((phase) => [phase, summarize(samples.filter((sample) => sample.phase === phase))])
    );
    const gapFrames = Object.fromEntries(
      phases
        .filter((p) => p.startsWith('gap-'))
        .map((p) => [
          p,
          samples.flatMap((s) =>
            s.phase !== p || !s.deliveryGap || s.source !== 'frame'
              ? []
              : [
                  {
                    px: round(s.deliveryGap.px),
                    ms: round(s.deliveryGap.ms),
                    ratio: round(s.coveredRatio),
                    blankPx: round(s.maxGapPx),
                  },
                ]
          ),
        ])
    );
    const summary = {
      browser,
      ride,
      ...result,
      nativeSmooth:
        ride === 'C'
          ? {
              coldAttempts: smoothAttempts.filter((attempt) => attempt.phase !== 'smooth-warm')
                .length,
              appScrollWrites: appScrollWrites.length,
              firstAppWrite: appScrollWrites[0],
            }
          : undefined,
      busyBursts: {
        n: busyBursts.length,
        maxMs: busyBursts.length ? round(Math.max(...busyBursts)) : null,
      },
      phases: phaseStats,
      gapFrames,
      screenshots,
      captureErrors,
    };
    console.log('[fast-scroll-probe]', JSON.stringify(summary));
    await info.attach('fast-scroll-telemetry', {
      body: JSON.stringify({ summary, samples, busyBursts, smoothAttempts, appScrollWrites }),
      contentType: 'application/json',
    });

    // Soft assertions keep all phases, including screenshots and the RO experiment, visible
    // in a failing baseline run. Pre-listener events are diagnostic, not painted frames.
    expect.soft(result.startedAtBottom).toBe(true);
    expect.soft(result.fixture.startScrollHeight).toBeGreaterThanOrEqual(25_000);
    expect.soft(result.fixture.virtualRowlessEvents).toBeGreaterThanOrEqual(200);
    if (ride === 'A') {
      expect.soft(result.fixture.observedCollapsedTurns).toBeGreaterThanOrEqual(10);
      expect.soft(result.fixture.observedMessageRows).toBeGreaterThanOrEqual(160);
      expect.soft(result.fixture.maxMessageHeightPx).toBeGreaterThanOrEqual(1_800);
    }
    if (ride === 'A' || ride === 'C') expect.soft(result.travelPx).toBeGreaterThanOrEqual(18_000);
    if (ride === 'B') {
      expect.soft(busyBursts.length).toBeGreaterThan(0);
      expect.soft(gapFrames['gap-900']?.at(-1)?.px).toBeGreaterThanOrEqual(650);
      expect.soft(gapFrames['gap-1800']?.at(-1)?.px).toBeGreaterThanOrEqual(1_600);
    }
    if (ride === 'C') {
      expect
        .soft(result.smoothFirstTravelPx, 'first native smooth command must not be cancelled')
        .toBeGreaterThanOrEqual(18_000);
      expect.soft(result.coldSmoothTravelPx).toBeGreaterThanOrEqual(18_000);
      expect.soft(Math.min(...result.warmSmoothTravelPx)).toBeGreaterThanOrEqual(18_000);
      const midFlick = screenshots.filter(
        (shot) =>
          shot.samePhase &&
          shot.movedDuringCapture &&
          shot.beforeDistancePx > 0 &&
          shot.beforeDistancePx < FLIGHT_PX - 2
      );
      expect
        .soft(midFlick.length, 'PNGs captured while the native smooth scroll was in flight')
        .toBeGreaterThanOrEqual(2);
    }
    if (ride === 'D') {
      expect.soft(result.heldResizeReports).toBeGreaterThanOrEqual(4);
      expect.soft(result.maxHeldScrollStepPx).toBeGreaterThanOrEqual(2_000);
      expect.soft(result.heldColdAdmissions).toBeGreaterThan(0);
      expect.soft(result.coldApproachItems).toBeGreaterThan(0);
      expect
        .soft(result.heldScrollSteps, 'upward scroll steps during the real RO hold')
        .toBeGreaterThan(0);
    }
    expect.soft(captureErrors).toEqual([]);
    expect
      .soft(
        screenshots.filter((shot) => shot.blank),
        'blank painted viewport PNGs'
      )
      .toEqual([]);
    for (const phase of phases) {
      // The screenshot dwell and between-pass reset are not real upward scroll steps.
      if (phase.startsWith('paint-') || phase === 'warm-reset') continue;
      const scored = samples.filter(
        (s) =>
          s.phase === phase &&
          (s.source === 'frame' ||
            s.source === 'post' ||
            s.source === 'gap-release' ||
            (s.source === 'row-report' && s.rowReportHeld))
      );
      expect.soft(scored.length, phase).toBeGreaterThan(0);
      expect
        .soft(Math.min(...scored.map((s) => s.coveredRatio)), `${phase}: min DOM coverage`)
        .toBeGreaterThanOrEqual(MIN_COVERAGE);
      expect
        .soft(
          scored.filter((s) => s.source === 'frame' && s.coveredPx === 0),
          `${phase}: zero-coverage rAFs`
        )
        .toHaveLength(0);
      expect
        .soft(Math.max(...scored.map((s) => s.maxGapPx)), `${phase}: worst blank band`)
        .toBeLessThanOrEqual(MAX_BLANK_PX);
    }
    if (ride === 'D') {
      const windowLoopErrors = await page.evaluate(
        () =>
          (window as Window & { fastScrollResizeObserverErrors?: string[] })
            .fastScrollResizeObserverErrors
      );
      expect.soft(windowLoopErrors, 'window ResizeObserver loop errors').toEqual([]);
      expect
        .soft(resizeObserverLoopErrors, 'page or console ResizeObserver loop errors')
        .toEqual([]);
    }
  } finally {
    if (ride === 'D') {
      page.off('pageerror', onPageError);
      page.off('console', onConsole);
    }
    await fixture.close();
  }
}

const cases = {
  A: 'unthrottled upward flick',
  B: 'busy main thread and controlled scroll-delivery gaps',
  C: 'native smooth upward scroll and painted PNGs',
  D: 'upward scroll during ResizeObserver row-report hold',
} as const;

for (const ride of ['A', 'B', 'C', 'D'] as const) {
  test(`phone thread coverage ${ride}: ${cases[ride]} in Chromium`, ({ page }, info) =>
    checkRide(page, 'Chromium', ride, info));
  if (WEBKIT_EXECUTABLE) {
    test(`phone thread coverage ${ride}: ${cases[ride]} in WebKit`, ({ baseURL }, info) =>
      onWebKitPage({ ...IPHONE_SAFARI_PHONE, baseURL }, (page) =>
        checkRide(page, 'WebKit', ride, info)
      ));
  }
}
