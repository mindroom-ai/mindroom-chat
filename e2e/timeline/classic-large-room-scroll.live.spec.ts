import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import {
  createDefaultThreadFilterState,
  createPrivateRoom,
  loginToMatrix,
  matrixFetch,
  seedRoomOverviewState,
  sendRoomMessage,
  setAccountData,
} from '../helpers/matrix';

const hasCredentials = !!process.env.E2E_USERNAME;
const MESSAGE_COUNT = 700;
const BACK_PAGE_LATENCY_MS = 250;
const MAX_DRIFT_PX = 2;
type Row = { id: string; top: number; bottom: number; height: number };
type Sample = {
  time: number;
  phase: 'raf' | 'task';
  rootTop: number;
  rootBottom: number;
  clientHeight: number;
  scrollTop: number;
  scrollHeight: number;
  latest: Row | null;
  latestPaintVisible: boolean;
  rows: Row[];
};
type RecorderWindow = Window & { classicSamples: Sample[]; classicStop: boolean };
type Paint = { timestamp: number; data: string };
type MatrixEventRef = { event_id: string; type: string };
type StartupTimeline = { prev_batch?: string; events: MatrixEventRef[] };
type StartupSync = { rooms?: { join?: Record<string, { timeline?: StartupTimeline }> } };
type PaintedMarker = {
  timestamp: number;
  latestTop: number | null;
  latestBottom: number | null;
  rootBottom: number | null;
  anchorTop: number | null;
  anchorBottom: number | null;
  olderPainted: boolean;
};
type BackPage = {
  kind: 'foreground' | 'offline' | 'unexpected-token';
  phase: 'startup' | 'opening';
  requestedAt: number;
  releasedAt?: number;
  deliveredAt?: number;
  status?: number;
  hasOlder?: boolean;
  error?: string;
};

const gate = () => {
  let release = () => undefined as void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
};

const sendLargeRoomMessages = async (
  homeserver: string,
  accessToken: string,
  roomId: string,
  stamp: number
) => {
  const message = (index: number) =>
    sendRoomMessage(homeserver, accessToken, roomId, {
      msgtype: 'm.text',
      body: `ISSUE-077 classic large room ${stamp} message ${String(index).padStart(4, '0')}`,
    });
  let nextIndex = 1;
  await Promise.all(
    Array.from({ length: 20 }, async () => {
      while (nextIndex <= MESSAGE_COUNT - 3) {
        // eslint-disable-next-line no-await-in-loop
        await message(nextIndex++);
      }
    })
  );
  const olderEventId = await message(MESSAGE_COUNT - 2);
  // A normal startup sync takes 20 events. Leave two real rows on screen and older
  // messages behind its token, so automatic fill needs a page without any scrolling.
  await Promise.all(
    Array.from({ length: 18 }, (_, index) =>
      matrixFetch(
        homeserver,
        `/rooms/${encodeURIComponent(roomId)}/send/io.mindroom.test.hidden/${index}`,
        { method: 'PUT', accessToken, body: JSON.stringify({ index }) }
      )
    )
  );
  const anchorEventId = await message(MESSAGE_COUNT - 1);
  const latestEventId = await message(MESSAGE_COUNT);
  return { latestEventId, anchorEventId, olderEventId };
};

const decodePaints = (page: Page, frames: Paint[]) =>
  page.evaluate(async (captured): Promise<PaintedMarker[]> => {
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) throw new Error('Compositor frame decoding unavailable');
    const output: PaintedMarker[] = [];
    for (const frame of captured) {
      // eslint-disable-next-line no-await-in-loop
      const image = await new Promise<HTMLImageElement>((done, fail) => {
        const img = document.createElement('img');
        img.addEventListener('load', () => done(img), { once: true });
        img.addEventListener(
          'error',
          () => fail(new Error('Compositor frame could not be decoded')),
          { once: true }
        );
        img.src = `data:image/png;base64,${frame.data}`;
      });
      canvas.width = image.width;
      canvas.height = image.height;
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, image.width, image.height).data;
      let latestTop: number | null = null;
      let latestBottom: number | null = null;
      let rootBottom: number | null = null;
      let anchorTop: number | null = null;
      let anchorBottom: number | null = null;
      let olderPainted = false;
      for (let y = 0; y < image.height; y += 1) {
        for (let x = 0; x < image.width; x += 1) {
          const offset = (y * image.width + x) * 4;
          const r = pixels[offset]!;
          const g = pixels[offset + 1]!;
          const b = pixels[offset + 2]!;
          if (r > 245 && g < 10 && b > 245) {
            latestTop ??= y;
            latestBottom = y;
          }
          if (r < 10 && g > 245 && b > 245) rootBottom = y;
          if (r > 245 && g >= 60 && g <= 68 && b < 10) olderPainted = true;
          if (r > 245 && g > 245 && b < 10) {
            anchorTop ??= y;
            anchorBottom = y;
          }
        }
      }
      output.push({
        timestamp: frame.timestamp,
        latestTop,
        latestBottom,
        rootBottom,
        anchorTop,
        anchorBottom,
        olderPainted,
      });
    }
    return output;
  }, frames);

const startSampling = (page: Page, ids: { latestId: string; anchorId: string; olderId: string }) =>
  page.evaluate(
    ({ latestId, anchorId, olderId }) => {
      const recorder = window as unknown as RecorderWindow;
      recorder.classicSamples = [];
      recorder.classicStop = false;
      let root: HTMLElement | null | undefined;
      const sample = (phase: 'raf' | 'task') => {
        if (recorder.classicStop) return;
        const inner = document.querySelector('[data-testid="room-virtual-inner"]');
        const findRow = (id: string) =>
          inner?.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(id)}"]`);
        const latest = findRow(latestId);
        if (!root) {
          root = inner?.parentElement;
          while (root && !['auto', 'scroll'].includes(getComputedStyle(root).overflowY))
            root = root.parentElement;
        }
        if (!root) return;
        // Outlines affect paint only, not layout or measurement.
        const mark = (element: HTMLElement | null | undefined, color: string) => {
          if (!element || element.style.outlineColor === color) return;
          element.style.outline = `3px solid ${color}`;
          element.style.outlineOffset = '-3px';
        };
        mark(root, 'rgb(0, 255, 255)');
        mark(latest, 'rgb(255, 0, 255)');
        mark(findRow(anchorId), 'rgb(255, 255, 0)');
        mark(findRow(olderId), 'rgb(255, 64, 0)');
        const rect = root.getBoundingClientRect();
        const row = (element: HTMLElement): Row => {
          const { top, bottom, height } = element.getBoundingClientRect();
          return { id: element.dataset.messageId ?? '', top, bottom, height };
        };
        const latestRow = latest ? row(latest) : null;
        if (!recorder.classicSamples.length && !latestRow) return;
        recorder.classicSamples.push({
          time: performance.timeOrigin + performance.now(),
          phase,
          rootTop: rect.top,
          rootBottom: rect.bottom,
          clientHeight: root.clientHeight,
          scrollTop: root.scrollTop,
          scrollHeight: root.scrollHeight,
          latest: latestRow,
          latestPaintVisible: !!latest && getComputedStyle(latest).visibility === 'visible',
          rows: Array.from(root.querySelectorAll<HTMLElement>('[data-message-id]')).map(row),
        });
      };
      const tick = () => {
        if (recorder.classicStop) return;
        sample('raf');
        // ResizeObserver runs after rAF; pair it with a task and retain painted proof.
        setTimeout(() => sample('task'), 0);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    },
    ids
  );

const firstRowPaint = (frames: PaintedMarker[]) =>
  frames.findIndex(
    (frame) => frame.latestTop !== null || frame.anchorTop !== null || frame.olderPainted
  );

const tracksAnchors = (frame: PaintedMarker) =>
  frame.latestTop !== null && frame.rootBottom !== null && frame.anchorTop !== null;

const paintDrift = (before: PaintedMarker, after: PaintedMarker, marker: 'latest' | 'anchor') => {
  const aTop = before[`${marker}Top`];
  const aBottom = before[`${marker}Bottom`];
  const bTop = after[`${marker}Top`];
  const bBottom = after[`${marker}Bottom`];
  if (
    aTop === null ||
    aBottom === null ||
    bTop === null ||
    bBottom === null ||
    before.rootBottom === null ||
    after.rootBottom === null
  )
    return Infinity;
  const resize = after.rootBottom - before.rootBottom;
  return Math.min(Math.abs(bTop - aTop - resize), Math.abs(bBottom - aBottom - resize));
};

test.use({ serviceWorkers: 'block' });

test.describe('ISSUE-077: classic large room loading scroll stability', () => {
  test.skip(!hasCredentials, 'E2E_USERNAME / E2E_PASSWORD not set');
  test('opening a large classic room does not jump while backfill is loading', async ({
    page,
  }, testInfo) => {
    test.slow();
    const homeserver = getHomeserver();
    const { username, password } = getPrimaryCredentials();
    const { accessToken, userId } = await loginToMatrix(homeserver, username, password);
    await setAccountData(homeserver, accessToken, userId, 'io.mindroom.settings', {});
    const stamp = Date.now();
    const roomId = await createPrivateRoom(homeserver, accessToken, {
      name: `ISSUE-077 Classic Large ${stamp}`,
      topic: 'Regression fixture for classic large-room loading scroll stability.',
    });
    const { latestEventId, anchorEventId, olderEventId } = await sendLargeRoomMessages(
      homeserver,
      accessToken,
      roomId,
      stamp
    );
    const origin = new URL(homeserver).origin;
    const interactive = gate();
    const visitDone = gate();
    const pages: BackPage[] = [];
    let openingToken: string | undefined;
    let openedAt = 0;
    let visitPageCount: number | undefined;
    await page.route(
      (url) =>
        url.origin === origin &&
        decodeURIComponent(url.pathname).endsWith(`/rooms/${roomId}/messages`) &&
        url.searchParams.get('dir') === 'b',
      async (route) => {
        const from = new URL(route.request().url()).searchParams.get('from');
        const phase = openedAt ? 'opening' : 'startup';
        const isForeground = phase === 'opening' && from === openingToken;
        const kind = !from ? 'offline' : isForeground ? 'foreground' : 'unexpected-token';
        const entry: BackPage = { kind, phase, requestedAt: Date.now() };
        pages.push(entry);
        try {
          // Hold independent offline history so only the viewport page can supply older rows.
          await Promise.all([
            delay(BACK_PAGE_LATENCY_MS),
            kind === 'foreground' ? interactive.wait : visitDone.wait,
          ]);
          if (visitPageCount !== undefined && kind === 'foreground') {
            await route.abort();
            return;
          }
          const response = await route.fetch({ timeout: 8_000 });
          entry.status = response.status();
          if (kind === 'foreground' && response.ok()) {
            const { chunk } = (await response.json()) as { chunk: { event_id: string }[] };
            entry.hasOlder = chunk.some((event) => event.event_id === olderEventId);
          }
          entry.releasedAt = Date.now();
          await route.fulfill({ response });
          entry.deliveredAt = Date.now();
        } catch (error) {
          entry.error = error instanceof Error ? error.name : 'History route failed';
          await route.abort().catch(() => undefined);
        }
      }
    );
    const session = await page.context().newCDPSession(page);
    const frames: Paint[] = [];
    const acknowledgements: Promise<void>[] = [];
    const captureErrors: string[] = [];
    session.on('Page.screencastFrame', (frame) => {
      frames.push({ timestamp: frame.metadata.timestamp ?? 0, data: frame.data });
      acknowledgements.push(
        session.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).then(
          () => undefined,
          () => {
            captureErrors.push('Compositor acknowledgement failed');
          }
        )
      );
    });
    const painted: PaintedMarker[] = [];
    const decodePending = async () => {
      if (painted.length < frames.length)
        painted.push(...(await decodePaints(page, frames.slice(painted.length))));
    };
    let samples: Sample[] = [];
    let commitAt = 0;
    let initialRows: string[] = [];
    let failure: unknown;
    const foregroundPages = () => pages.filter((entry) => entry.kind === 'foreground');
    try {
      const [startup] = await Promise.all([
        page.waitForResponse(
          (response) => {
            const url = new URL(response.url());
            return (
              url.origin === origin &&
              url.pathname.endsWith('/sync') &&
              !url.searchParams.has('since')
            );
          },
          { timeout: 30_000 }
        ),
        loginWithPassword(page, { homeserver, username, password }),
      ]);
      expect(startup.status(), 'Initial Matrix sync').toBe(200);
      const sync = (await startup.json()) as StartupSync;
      const timeline = sync.rooms?.join?.[roomId]?.timeline;
      initialRows =
        timeline?.events.flatMap((event) =>
          event.type === 'm.room.message' ? [event.event_id] : []
        ) ?? [];
      openingToken = timeline?.prev_batch;
      expect(openingToken, 'Startup must leave a real backward cursor').toBeTruthy();
      expect(initialRows, 'Startup slice must not have prefilled older rows').toEqual([
        anchorEventId,
        latestEventId,
      ]);
      await seedRoomOverviewState({
        page,
        roomId,
        userId,
        viewMode: 'classic',
        filterState: createDefaultThreadFilterState(),
      });
      await startSampling(page, {
        latestId: latestEventId,
        anchorId: anchorEventId,
        olderId: olderEventId,
      });
      await session.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 });
      openedAt = Date.now();
      await page.evaluate((path) => {
        window.history.pushState(null, '', path);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }, `/home/${encodeURIComponent(roomId)}`);
      await expect
        .poll(() => foregroundPages().length, {
          timeout: 12_000,
          message: 'Classic opening did not request the startup cursor',
        })
        .toBeGreaterThan(0);
      const readFirstPaint = async () => {
        await decodePending();
        return firstRowPaint(painted);
      };
      await expect
        .poll(readFirstPaint, { message: 'No row painted with the interactive page held' })
        .toBeGreaterThanOrEqual(0);
      const first = painted[firstRowPaint(painted)]!;
      expect(tracksAnchors(first) && !first.olderPainted, 'Incomplete first row paint').toBe(true);
      interactive.release();
      const backPage = foregroundPages()[0]!;
      await expect
        .poll(() => Boolean(backPage.deliveredAt || backPage.error), {
          message: 'No interactive history response delivered',
        })
        .toBe(true);
      expect(backPage.error, 'Interactive request failed').toBeUndefined();
      expect(backPage.status, 'Real interactive history response').toBe(200);
      expect(backPage.hasOlder, 'Interactive response lacks the older message').toBe(true);
      const openingCoverage = async () => {
        const observation = await page.evaluate(
          ({ eventId, releasedAt }) => {
            const { classicSamples } = window as unknown as RecorderWindow;
            const commit = classicSamples.find(
              (sample) => sample.time >= releasedAt && sample.rows.some((row) => row.id === eventId)
            );
            return {
              commitAt: commit?.time ?? 0,
              taskCount: classicSamples.filter((sample) => sample.phase === 'task').length,
            };
          },
          { eventId: olderEventId, releasedAt: backPage.releasedAt! }
        );
        commitAt = observation.commitAt;
        await decodePending();
        const tracked = painted.slice(firstRowPaint(painted));
        const olderPainted = tracked.some(
          (frame) => frame.olderPainted && frame.timestamp * 1000 >= commitAt && tracksAnchors(frame)
        );
        return {
          tasks: observation.taskCount > 100,
          paints: tracked.length >= 3,
          older: commitAt > 0 && olderPainted,
        };
      };
      await expect
        .poll(openingCoverage, {
          timeout: 8_000,
          message: 'Missing coverage of the older-row commit',
        })
        .toEqual({ tasks: true, paints: true, older: true });
    } catch (error) {
      failure = error;
    } finally {
      // Freeze observation before releasing offline history, even on failure.
      visitPageCount = pages.length;
      await session.send('Page.stopScreencast').catch(() => undefined);
      await Promise.all(acknowledgements);
      await session.detach().catch(() => undefined);
      samples = await page.evaluate(() => {
        const recorder = window as unknown as RecorderWindow;
        recorder.classicStop = true;
        return recorder.classicSamples ?? [];
      }).catch(() => []);
      visitDone.release();
      interactive.release();
      await page.unrouteAll({ behavior: 'wait' });
      await decodePending().catch(() => captureErrors.push('Compositor decode failed'));
    }
    const firstMarker = firstRowPaint(painted);
    const trackedFrames = firstMarker < 0 ? [] : painted.slice(firstMarker);
    const taskSamples = samples.filter((sample) => sample.phase === 'task');
    const taskDrifts = taskSamples.slice(1).map((sample, index) => {
      const previous = taskSamples[index]!;
      if (!sample.latest || !previous.latest) return Infinity;
      const topMove = sample.latest.top - previous.latest.top;
      const resize = sample.rootBottom - previous.rootBottom;
      const ownResize = sample.latest.height - previous.latest.height;
      return Math.min(Math.abs(topMove - resize), Math.abs(topMove - resize + ownResize));
    });
    const paintDrifts = trackedFrames.slice(1).map((frame, index) =>
      paintDrift(trackedFrames[index]!, frame, 'latest')
    );
    const baseline = trackedFrames[0];
    const totalPaintDrifts = trackedFrames.map((frame) => paintDrift(baseline!, frame, 'latest'));
    const anchorPaintDrifts = trackedFrames.map((frame) => paintDrift(baseline!, frame, 'anchor'));
    await testInfo.attach('classic-visual-evidence', {
      body: JSON.stringify({
        latestEventId,
        anchorEventId,
        olderEventId,
        initialRows,
        openedAt,
        commitAt,
        pages,
        visitPageCount,
        samples,
        painted,
        taskDrifts,
        paintDrifts,
        totalPaintDrifts,
        anchorPaintDrifts,
        captureErrors,
      }),
      contentType: 'application/json',
    });
    const badFrame = trackedFrames.findIndex(
      (_, index) =>
        Math.max(paintDrifts[index - 1] ?? 0, totalPaintDrifts[index]!, anchorPaintDrifts[index]!) >
        MAX_DRIFT_PX
    );
    if (badFrame >= 0)
      await testInfo.attach('classic-bad-painted-frame', {
        body: Buffer.from(frames[firstMarker + badFrame]!.data, 'base64'),
        contentType: 'image/png',
      });
    if (failure !== undefined) throw failure;
    expect(captureErrors, 'Compositor capture failed').toEqual([]);
    const visitPages = pages.slice(0, visitPageCount);
    const foreground = visitPages.filter((entry) => entry.kind === 'foreground');
    expect(foreground, 'Visible timeline must fill with one backward page').toHaveLength(1);
    expect(visitPages.filter((entry) => entry.kind === 'unexpected-token')).toEqual([]);
    expect(visitPages.filter((entry) => entry.error), 'History route failed').toEqual([]);
    const release = foreground[0]!.releasedAt!;
    expect(release - foreground[0]!.requestedAt).toBeGreaterThanOrEqual(BACK_PAGE_LATENCY_MS);
    const firstPaintAt = baseline!.timestamp * 1000;
    expect(firstPaintAt, 'First row paint must follow room opening').toBeGreaterThanOrEqual(openedAt);
    expect(firstPaintAt, 'First row paint must precede interactive release').toBeLessThan(release);
    const olderWasPrefilled = samples.some(
      (sample) => sample.time < release && sample.rows.some((row) => row.id === olderEventId)
    );
    expect(olderWasPrefilled, 'Older history appeared before interactive release').toBe(false);
    expect(
      Math.max(...paintDrifts, ...totalPaintDrifts, ...anchorPaintDrifts),
      'Painted latest-event displacement, corrected for viewport and own row resize'
    ).toBeLessThanOrEqual(MAX_DRIFT_PX);
    // Unknown (non-Wi-Fi) connections allow one 200-event offline page per visit.
    expect(
      visitPages.filter((entry) => entry.kind === 'offline').length,
      'Offline history must stay within its visit allowance'
    ).toBeLessThanOrEqual(1);
  });
});
