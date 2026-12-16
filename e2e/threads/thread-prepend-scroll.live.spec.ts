import { devices, expect, test, type Page, type Response, type Route } from '@playwright/test';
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
  threadRelation,
} from '../helpers/matrix';
import { abortRelationsContinuations } from '../helpers/rideRecorder';
import {
  deferred,
  settlePaint,
  threadPath,
  withheldEventPaths,
  withholdEvents,
} from '../helpers/threadHistory';
import { loadAllOlderThreadMessages } from '../helpers/threadTimeline';

const hasCredentials = !!process.env.E2E_USERNAME;
const REPLY_COUNT = 450;
const OPENING_REPLY_COUNT = 100;
const MAX_ANCHOR_DRIFT_PX = 64;
const iPhone13 = devices['iPhone 13'];

test.use({
  viewport: iPhone13.viewport,
  userAgent: iPhone13.userAgent,
  deviceScaleFactor: iPhone13.deviceScaleFactor,
  // Keep the phone layout and touch support. Playwright only dispatches real mouse wheels
  // to a desktop WebKit context, and the test needs one to release the opening pin.
  isMobile: async ({ browserName }, apply) => apply(browserName !== 'webkit' && iPhone13.isMobile),
  hasTouch: iPhone13.hasTouch,
  // WebKit's service worker can fetch continuations outside the page's route barrier.
  serviceWorkers: 'block',
});

type VisibleAnchor = {
  bottom: number;
  eventId: string;
  top: number;
  text: string;
  viewportBottom: number;
  viewportTop: number;
};

type LoadOlderClick = {
  clicked: boolean;
  clickedAt: number;
};

type ThreadViewport = {
  anchorIntersects: boolean;
  bottomGap: number;
  scrollTop: number;
  threadCount: number;
};

type HeldContinuation = {
  eventIds: string[];
  requestStartedAt: number;
  status: number;
};

type AnchorSample = {
  found: boolean;
  textMatches: boolean;
  threadCount: number;
  top: number | null;
};

type SamplerWindow = Window & {
  __issue070AnchorSampler?: { active: boolean; samples: AnchorSample[] };
};

type RelationsBody = { chunk?: { event_id?: unknown }[] };

const relationEventIds = (body: RelationsBody) =>
  (body.chunk ?? [])
    .map((event) => event.event_id)
    .filter((eventId): eventId is string => typeof eventId === 'string');

const targetRelations = (roomId: string, rootId: string) => (url: URL) =>
  decodeURIComponent(url.pathname).includes(`/rooms/${roomId}/relations/${rootId}`);

const waitForContinuationWithDeadline = async (
  continuation: Promise<HeldContinuation>
): Promise<HeldContinuation> => {
  const timeoutMs = 5_000;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      continuation,
      new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          reject(
            new Error(
              `Timed out after ${timeoutMs}ms waiting for the target thread continuation after Load Older activation`
            )
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
};

const runReleaseFirstCleanup = async (
  releaseBarrier: () => Promise<unknown> | unknown,
  steps: Record<string, () => unknown>
): Promise<void> => {
  const failures: { name: string; reason: unknown }[] = [];
  try {
    await releaseBarrier();
  } catch (reason) {
    failures.push({ name: 'release barrier', reason });
  }

  const entries = Object.entries(steps);
  const results = await Promise.allSettled(
    entries.map(async ([, run]) => {
      await run();
    })
  );
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      failures.push({ name: entries[index]![0], reason: result.reason });
    }
  });

  if (failures.length > 0) {
    throw new AggregateError(
      failures.map((failure) => failure.reason),
      `ISSUE-070 cleanup failed: ${failures.map((failure) => failure.name).join(', ')}`
    );
  }
};

const readThreadViewport = async (page: Page): Promise<ThreadViewport> =>
  page.evaluate(() => {
    const firstMessage = document.querySelector<HTMLElement>(
      '[data-thread-count] [data-message-id]'
    );
    let scrollContainer: HTMLElement | null = firstMessage?.parentElement ?? null;
    for (; scrollContainer; scrollContainer = scrollContainer.parentElement) {
      const { overflowY } = window.getComputedStyle(scrollContainer);
      if (
        (overflowY === 'auto' || overflowY === 'scroll') &&
        scrollContainer.scrollHeight > scrollContainer.clientHeight
      ) {
        break;
      }
    }
    if (!scrollContainer) {
      return { anchorIntersects: false, bottomGap: 0, scrollTop: 0, threadCount: -1 };
    }

    const viewport = scrollContainer.getBoundingClientRect();
    const anchorIntersects = Array.from(
      scrollContainer.querySelectorAll<HTMLElement>('[data-message-id]')
    ).some((message) => {
      const rect = message.getBoundingClientRect();
      return rect.top >= viewport.top && rect.bottom <= viewport.bottom;
    });
    const threadCount = Number(
      scrollContainer.querySelector<HTMLElement>('[data-thread-count]')?.dataset.threadCount ?? -1
    );
    return {
      anchorIntersects,
      bottomGap:
        scrollContainer.scrollHeight - scrollContainer.clientHeight - scrollContainer.scrollTop,
      scrollTop: scrollContainer.scrollTop,
      threadCount,
    };
  });

const wheelToSettledReadingPosition = async (
  page: Page,
  latestReplyId: string
): Promise<ThreadViewport> => {
  const latestReply = page.locator(`[data-thread-count] [data-message-id="${latestReplyId}"]`);
  await expect(latestReply).toBeInViewport({ ratio: 1 });
  await expect
    .poll(async () => {
      const { bottomGap, threadCount } = await readThreadViewport(page);
      return { atLatest: Math.abs(bottomGap) <= 2, threadCount };
    })
    .toEqual({ atLatest: true, threadCount: OPENING_REPLY_COUNT + 1 });
  // The composer can intercept a hover over the latest row. Aim inside the scrollport instead.
  await page.locator('[data-message-scrollport]').filter({ has: latestReply }).hover();
  const before = await readThreadViewport(page);
  await page.mouse.wheel(0, -800);
  let previous: ThreadViewport | undefined;
  // Do not sample the prepend anchor while WebKit still has setup wheel movement in flight.
  // History can grow after the first sample, so compare departure from the tail, not scrollTop.
  await expect
    .poll(
      async () => {
        const viewport = await readThreadViewport(page);
        const settled =
          viewport.bottomGap > Math.max(0, before.bottomGap) &&
          viewport.anchorIntersects &&
          viewport.scrollTop === previous?.scrollTop &&
          viewport.bottomGap === previous.bottomGap;
        previous = viewport;
        return settled;
      },
      { intervals: [200] }
    )
    .toBe(true);
  return previous!;
};

const holdNextRelationsContinuation = async (
  page: Page,
  roomId: string,
  rootId: string
): Promise<{
  ready: Promise<HeldContinuation>;
  release: () => void;
}> => {
  const matchesTarget = targetRelations(roomId, rootId);
  const matcher = (url: URL) => matchesTarget(url) && url.searchParams.has('from');
  let captured = false;
  let released = false;
  const {
    promise: ready,
    resolve: resolveReady,
    reject: rejectReady,
  } = deferred<HeldContinuation>();
  const { promise: releaseGate, resolve: resolveRelease } = deferred<void>();
  const release = () => {
    if (released) return;
    released = true;
    resolveRelease();
  };
  const handler = async (route: Route) => {
    if (captured) {
      if (released) {
        await route.continue();
      } else {
        await route.abort();
      }
      return;
    }
    captured = true;
    const requestStartedAt = Date.now();
    try {
      const response = await route.fetch();
      const body = (await response.json()) as RelationsBody;
      resolveReady({
        eventIds: relationEventIds(body),
        requestStartedAt,
        status: response.status(),
      });
      await releaseGate;
      await route.fulfill({ response });
    } catch (error) {
      rejectReady(error);
      throw error;
    }
  };
  await page.route(matcher, handler);
  return { ready, release };
};

const startAnchorSampler = async (page: Page, anchor: VisibleAnchor): Promise<void> =>
  page.evaluate((expected) => {
    const sampleWindow = window as SamplerWindow;
    const sampler = { active: true, samples: [] as AnchorSample[] };
    sampleWindow.__issue070AnchorSampler = sampler;
    const sample = () => {
      const anchorElement = document.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(expected.eventId)}"]`
      );
      const firstMessage = document.querySelector<HTMLElement>('[data-message-id]');
      let scrollContainer = firstMessage?.parentElement ?? null;
      for (; scrollContainer; scrollContainer = scrollContainer.parentElement) {
        const { overflowY } = window.getComputedStyle(scrollContainer);
        if (
          (overflowY === 'auto' || overflowY === 'scroll') &&
          scrollContainer.scrollHeight > scrollContainer.clientHeight
        ) {
          break;
        }
      }
      sampler.samples.push({
        found: !!anchorElement,
        textMatches: anchorElement?.textContent === expected.text,
        threadCount: Number(
          scrollContainer?.querySelector<HTMLElement>('[data-thread-count]')?.dataset.threadCount ??
            -1
        ),
        top: anchorElement?.getBoundingClientRect().top ?? null,
      });
      if (sampler.active) window.requestAnimationFrame(sample);
    };
    window.requestAnimationFrame(sample);
  }, anchor);

const stopAnchorSampler = async (page: Page): Promise<AnchorSample[]> =>
  page.evaluate(() => {
    const sampleWindow = window as SamplerWindow;
    const sampler = sampleWindow.__issue070AnchorSampler;
    if (!sampler) return [];
    sampler.active = false;
    return sampler.samples;
  });

const readAnchorSamples = async (page: Page): Promise<AnchorSample[]> =>
  page.evaluate(() => {
    return (window as SamplerWindow).__issue070AnchorSampler?.samples ?? [];
  });

const captureVisibleThreadAnchor = async (
  page: Page,
  expectedEventIds: string[]
): Promise<VisibleAnchor | null> =>
  page.evaluate((expectedIds) => {
    const firstMessage = document.querySelector<HTMLElement>('[data-message-id]');
    let scrollContainer = firstMessage?.parentElement ?? null;
    for (; scrollContainer; scrollContainer = scrollContainer.parentElement) {
      const { overflowY } = window.getComputedStyle(scrollContainer);
      if (
        (overflowY === 'auto' || overflowY === 'scroll') &&
        scrollContainer.scrollHeight > scrollContainer.clientHeight
      ) {
        break;
      }
    }
    if (!scrollContainer) return null;

    const scrollRect = scrollContainer.getBoundingClientRect();
    const anchor = Array.from(
      scrollContainer.querySelectorAll<HTMLElement>('[data-message-id]')
    ).find((item) => {
      if (!expectedIds.includes(item.getAttribute('data-message-id') ?? '')) return false;
      const rect = item.getBoundingClientRect();
      return rect.top >= scrollRect.top && rect.bottom <= scrollRect.bottom;
    });
    const eventId = anchor?.getAttribute('data-message-id');
    if (!anchor || !eventId) return null;

    return {
      bottom: anchor.getBoundingClientRect().bottom,
      eventId,
      top: anchor.getBoundingClientRect().top,
      text: anchor.textContent ?? '',
      viewportBottom: scrollRect.bottom,
      viewportTop: scrollRect.top,
    };
  }, expectedEventIds);

const clickLoadOlderAtomically = async (page: Page): Promise<LoadOlderClick> =>
  page.evaluate(() => {
    const loadOlderButton = Array.from(
      document.querySelectorAll<HTMLElement>('button, [role="button"]')
    ).find((button) => {
      const label =
        button.getAttribute('aria-label') ?? button.getAttribute('title') ?? button.textContent;
      return label?.includes('Load Older Messages');
    });
    const clickedAt = Date.now();
    loadOlderButton?.click();

    return {
      clicked: !!loadOlderButton,
      clickedAt,
    };
  });

const getAnchorDisplacement = async (
  page: Page,
  anchor: VisibleAnchor
): Promise<{ found: boolean; top: number | null; text: string }> =>
  page.evaluate((expected) => {
    const anchorElement = document.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(expected.eventId)}"]`
    );
    return {
      found: !!anchorElement,
      top: anchorElement?.getBoundingClientRect().top ?? null,
      text: anchorElement?.textContent ?? '',
    };
  }, anchor);

test.describe('ISSUE-070: thread prepend pagination preserves scroll anchor', () => {
  test.skip(!hasCredentials, 'E2E_USERNAME / E2E_PASSWORD not set');

  test('loading older thread messages does not jump back to the thread bottom @webkit', async ({
    page,
  }, testInfo) => {
    test.slow();

    const diagnostics = attachBrowserDiagnostics(page);
    const homeserver = getHomeserver();
    const { username, password } = getPrimaryCredentials();
    const session = await loginToMatrix(homeserver, username, password);
    const stamp = Date.now();
    const roomId = await createPrivateRoom(homeserver, session.accessToken, {
      name: `ISSUE-070 ${stamp}`,
      topic: 'Regression fixture for thread prepend scroll anchoring',
    });
    const rootBody = `ISSUE-070 long thread root ${stamp}`;

    const rootId = await sendRoomMessage(
      homeserver,
      session.accessToken,
      roomId,
      {
        msgtype: 'm.text',
        body: rootBody,
      },
      'issue-070-root'
    );

    const replyIds: string[] = [];
    for (let index = 1; index <= REPLY_COUNT; index += 1) {
      const replyId = await sendRoomMessage(
        homeserver,
        session.accessToken,
        roomId,
        {
          msgtype: 'm.text',
          body: `ISSUE-070 reply ${index}`,
          ...threadRelation(rootId),
        },
        `issue-070-reply-${index}`
      );
      replyIds.push(replyId);
    }

    const initialResponseIds = new Set<string>();
    const initialResponseReads: Promise<void>[] = [];
    const matchesTarget = targetRelations(roomId, rootId);
    const matchesOpening = (url: URL) => matchesTarget(url) && !url.searchParams.has('from');
    const recordInitialRelationResponse = (response: Response) => {
      if (!matchesOpening(new URL(response.url()))) return;
      initialResponseReads.push(
        response.json().then((body: RelationsBody) => {
          relationEventIds(body).forEach((eventId) => initialResponseIds.add(eventId));
        })
      );
    };
    page.on('response', recordInitialRelationResponse);

    let continuationBarrier: Awaited<ReturnType<typeof holdNextRelationsContinuation>> | undefined;
    let samplerStarted = false;

    try {
      // Abort continuation pages before login so room overview work cannot
      // drain this target thread before its reading position is established.
      const unrouteAbort = await abortRelationsContinuations(page);
      // Room sync and history can deliver the same older replies around the relations barrier.
      // Keep one opening window on all paths, without replacing the server's real cursor.
      await page.route(
        withheldEventPaths,
        withholdEvents(new Set(replyIds.slice(0, -OPENING_REPLY_COUNT)))
      );
      await page.route(matchesOpening, (route) => {
        const url = new URL(route.request().url());
        url.searchParams.set('limit', String(OPENING_REPLY_COUNT));
        return route.continue({ url: url.href });
      });

      await loginWithPassword(page, { homeserver, username, password });
      await seedRoomOverviewState({
        page,
        roomId,
        userId: session.userId,
        viewMode: 'threaded',
        filterState: createDefaultThreadFilterState(),
      });

      await page.goto(threadPath(roomId, rootId));

      await expect(page.locator('[data-thread-context-banner]')).toBeVisible({ timeout: 30_000 });
      await expect(page.locator('[data-message-id]').first()).toBeVisible({ timeout: 30_000 });

      const loadOlderButton = page.getByRole('button', { name: 'Load Older Messages' });
      await expect(loadOlderButton).toBeVisible({ timeout: 30_000 });

      const readingViewport = await wheelToSettledReadingPosition(page, replyIds.at(-1)!);
      expect(readingViewport.bottomGap).toBeGreaterThan(0);
      expect(readingViewport.anchorIntersects).toBe(true);
      expect(readingViewport.threadCount).toBe(OPENING_REPLY_COUNT + 1);
      const { threadCount: initialThreadCount } = readingViewport;

      const anchor = await captureVisibleThreadAnchor(page, replyIds);
      expect(anchor).not.toBeNull();
      if (!anchor) throw new Error('No fully intersecting thread anchor was available');
      expect(anchor.bottom).toBeLessThanOrEqual(anchor.viewportBottom);
      expect(anchor.top).toBeGreaterThanOrEqual(anchor.viewportTop);
      expect(replyIds).toContain(anchor.eventId);
      expect(anchor.text).toContain('ISSUE-070 reply');

      await startAnchorSampler(page, anchor);
      samplerStarted = true;

      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            window.requestAnimationFrame(() => resolve());
          })
      );
      const preReleaseSamples = await readAnchorSamples(page);
      const preReleaseSample = preReleaseSamples.at(-1);
      expect(preReleaseSample?.found).toBe(true);
      expect(preReleaseSample?.textMatches).toBe(true);
      expect(preReleaseSample?.threadCount).toBe(initialThreadCount);

      // Newer route handlers run before older handlers. Install a one-page
      // real-response barrier while abort remains armed, then use the chip's
      // DOM activation so Playwright cannot scroll it into view and disturb
      // the established anchor.
      continuationBarrier = await holdNextRelationsContinuation(page, roomId, rootId);
      const loadOlderClick = await clickLoadOlderAtomically(page);
      expect(loadOlderClick.clicked).toBe(true);
      const heldContinuation = await waitForContinuationWithDeadline(continuationBarrier.ready);
      expect((await readThreadViewport(page)).threadCount).toBe(initialThreadCount);
      await Promise.all(initialResponseReads);
      page.off('response', recordInitialRelationResponse);
      const preReleaseResponseIds = [...initialResponseIds];
      const newlyIntroducedReplyIds = heldContinuation.eventIds.filter(
        (eventId) => replyIds.includes(eventId) && !initialResponseIds.has(eventId)
      );
      expect(heldContinuation.status).toBe(200);
      expect(newlyIntroducedReplyIds.length).toBeGreaterThan(0);

      await unrouteAbort();
      continuationBarrier.release();

      await expect
        .poll(async () => (await readThreadViewport(page)).threadCount, {
          message: 'Expected the held real continuation page to grow the partial thread window',
        })
        .toBeGreaterThan(initialThreadCount);
      const observedCountAfterFirstGrowth = (await readThreadViewport(page)).threadCount;

      const drainActivations = await loadAllOlderThreadMessages(page);
      await expect
        .poll(async () => (await readThreadViewport(page)).threadCount, {
          timeout: 30_000,
          message: `Expected the thread window to cover the root and all ${REPLY_COUNT} replies`,
        })
        .toBe(REPLY_COUNT + 1);

      await settlePaint(page);
      const samples = await stopAnchorSampler(page);
      samplerStarted = false;

      expect(samples.length).toBeGreaterThan(0);
      const missingAnchorSampleCount = samples.filter((sample) => !sample.found).length;
      const textMismatchSampleCount = samples.filter((sample) => !sample.textMatches).length;
      expect(missingAnchorSampleCount).toBe(0);
      expect(textMismatchSampleCount).toBe(0);
      const growthSamples = samples.filter((sample) => sample.threadCount > initialThreadCount);
      expect(growthSamples.length).toBeGreaterThan(0);
      const firstSampledGrowthCount = growthSamples[0]?.threadCount ?? -1;
      expect(firstSampledGrowthCount).toBeGreaterThan(initialThreadCount);
      const maxAnchorDrift = Math.max(
        ...samples.map((sample) => Math.abs((sample.top ?? Number.POSITIVE_INFINITY) - anchor.top))
      );
      expect(maxAnchorDrift).toBeLessThanOrEqual(MAX_ANCHOR_DRIFT_PX);

      const displacement = await getAnchorDisplacement(page, anchor);
      expect(displacement.found).toBe(true);
      expect(displacement.text).toBe(anchor.text);
      expect(Math.abs((displacement.top ?? 0) - anchor.top)).toBeLessThanOrEqual(
        MAX_ANCHOR_DRIFT_PX
      );
      await expect(page.getByText('Failed to load this thread')).toHaveCount(0);

      const requestOwnership =
        heldContinuation.requestStartedAt >= loadOlderClick.clickedAt
          ? 'manual-click-correlated'
          : 'background-before-click';
      const evidence = {
        anchor: {
          eventId: anchor.eventId,
          initialBottom: anchor.bottom,
          maxDriftPx: maxAnchorDrift,
          text: anchor.text,
          top: anchor.top,
          viewportBottom: anchor.viewportBottom,
          viewportTop: anchor.viewportTop,
        },
        drainActivations,
        finalThreadCount: (await readThreadViewport(page)).threadCount,
        firstSampledGrowthCount,
        growthSampleCount: growthSamples.length,
        heldResponseEventIds: heldContinuation.eventIds,
        initialResponseEventIds: preReleaseResponseIds,
        initialThreadCount,
        missingAnchorSampleCount,
        newlyIntroducedReplyIds,
        observedCountAfterFirstGrowth,
        preReleaseSample,
        readingPosition: readingViewport,
        requestOwnership,
        requestStartedAt: heldContinuation.requestStartedAt,
        sampleCount: samples.length,
        textMismatchSampleCount,
      };
      // eslint-disable-next-line no-console
      console.log(
        `ISSUE-070-PREPEND ${JSON.stringify({
          anchor: evidence.anchor,
          finalThreadCount: evidence.finalThreadCount,
          firstSampledGrowthCount,
          growthSampleCount: growthSamples.length,
          heldResponseEventCount: heldContinuation.eventIds.length,
          initialThreadCount,
          missingAnchorSampleCount,
          newlyIntroducedReplyIds,
          observedCountAfterFirstGrowth,
          readingPosition: readingViewport,
          requestOwnership,
          sampleCount: samples.length,
          textMismatchSampleCount,
        })}`
      );
      await testInfo.attach('issue070-prepend-evidence.json', {
        body: JSON.stringify({ evidence, samples }, null, 2),
        contentType: 'application/json',
      });

      await expectNoUnexpectedBrowserDiagnostics(diagnostics, 'thread-prepend-scroll');
    } finally {
      await runReleaseFirstCleanup(() => continuationBarrier?.release(), {
        'anchor sampler': async () => {
          if (samplerStarted) await stopAnchorSampler(page);
        },
        routes: () => page.unrouteAll({ behavior: 'wait' }),
        'response listener': () => page.off('response', recordInitialRelationResponse),
        'response readers': () => Promise.all(initialResponseReads),
      });
    }
  });
});
