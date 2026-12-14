import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials } from '../env';
import { readSessionStore } from '../helpers/accounts';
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
const OPENING_OBSERVATION_MS = 12_000;
const MAX_DRIFT_PX = 2;
type Sample = {
  time: number;
  phase: 'raf' | 'task';
  rootBottom: number;
  scrollTop: number;
  scrollHeight: number;
  latest: { top: number; height: number } | null;
  olderMounted: boolean;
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
      const image = new Image();
      image.src = `data:image/png;base64,${frame.data}`;
      // eslint-disable-next-line no-await-in-loop
      await image.decode();
      canvas.width = image.width;
      canvas.height = image.height;
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, image.width, image.height).data;
      const mark: PaintedMarker = {
        timestamp: frame.timestamp,
        latestTop: null,
        latestBottom: null,
        rootBottom: null,
        anchorTop: null,
        anchorBottom: null,
        olderPainted: false,
      };
      for (let y = 0; y < image.height; y += 1) {
        for (let x = 0; x < image.width; x += 1) {
          const offset = (y * image.width + x) * 4;
          const r = pixels[offset]!;
          const g = pixels[offset + 1]!;
          const b = pixels[offset + 2]!;
          if (r > 245 && g < 10 && b > 245) {
            mark.latestTop ??= y;
            mark.latestBottom = y;
          }
          if (r < 10 && g > 245 && b > 245) mark.rootBottom = y;
          if (r > 245 && g >= 60 && g <= 68 && b < 10) mark.olderPainted = true;
          if (r > 245 && g > 245 && b < 10) {
            mark.anchorTop ??= y;
            mark.anchorBottom = y;
          }
        }
      }
      output.push(mark);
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
        const older = findRow(olderId);
        mark(root, 'rgb(0, 255, 255)');
        mark(latest, 'rgb(255, 0, 255)');
        mark(findRow(anchorId), 'rgb(255, 255, 0)');
        mark(older, 'rgb(255, 64, 0)');
        if (!recorder.classicSamples.length && !latest) return;
        const bounds = latest?.getBoundingClientRect();
        recorder.classicSamples.push({
          time: performance.timeOrigin + performance.now(),
          phase,
          rootBottom: root.getBoundingClientRect().bottom,
          scrollTop: root.scrollTop,
          scrollHeight: root.scrollHeight,
          latest: bounds ? { top: bounds.top, height: bounds.height } : null,
          olderMounted: !!older,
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

// Same per-session cache as cached-room-population. Read the real offline commit,
// not a network completion that can precede the controller's next-page decision.
const readOfflineCommit = (page: Page, sessionId: string, roomId: string, cursor: string) =>
  page.evaluate(
    ({ dbName, key, cursor }) =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open(dbName);
        open.onupgradeneeded = () => open.transaction?.abort();
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains('meta')) {
            db.close();
            reject(new Error('Missing room cache metadata store'));
            return;
          }
          const request = db.transaction('meta').objectStore('meta').get(key);
          db.close();
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const row = request.result as
              | { updatedAt: number; offline?: { nextToken?: string; savedEvents?: number } }
              | undefined;
            resolve(
              row?.offline?.nextToken === cursor && row.offline.savedEvents === 200
                ? row.updatedAt
                : 0
            );
          };
        };
      }),
    { dbName: `mindroom-cache::${sessionId}`, key: `${roomId}|__offline`, cursor }
  );

const paintDrift = (before: PaintedMarker, after: PaintedMarker, marker: 'latest' | 'anchor') => {
  const delta = (key: 'rootBottom' | 'latestTop' | 'latestBottom' | 'anchorTop' | 'anchorBottom') =>
    (after[key] ?? NaN) - (before[key] ?? NaN);
  const resize = delta('rootBottom');
  const drift = Math.min(
    Math.abs(delta(`${marker}Top`) - resize),
    Math.abs(delta(`${marker}Bottom`) - resize)
  );
  return Number.isFinite(drift) ? drift : Infinity;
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
    const offline = gate();
    const pages: BackPage[] = [];
    let openingToken: string | undefined;
    let openedAt = 0;
    let offlineCursor: string | undefined;
    let offlineCommittedAt = 0;
    await page.route(
      (url) =>
        url.origin === origin &&
        decodeURIComponent(url.pathname).endsWith(`/rooms/${roomId}/messages`) &&
        url.searchParams.get('dir') === 'b',
      async (route) => {
        const from = new URL(route.request().url()).searchParams.get('from');
        const interactiveCursor = openedAt > 0 && from === openingToken;
        const kind = !from ? 'offline' : interactiveCursor ? 'foreground' : 'unexpected-token';
        const entry: BackPage = { kind, requestedAt: Date.now() };
        pages.push(entry);
        try {
          // Hold independent offline history so only the viewport page can supply older rows.
          await Promise.all([
            delay(BACK_PAGE_LATENCY_MS),
            kind === 'foreground' ? interactive.wait : offline.wait,
          ]);
          const response = await route.fetch({ timeout: 8_000 });
          entry.status = response.status();
          if (response.ok() && kind !== 'unexpected-token') {
            const { chunk, end } = (await response.json()) as {
              chunk: MatrixEventRef[];
              end?: string;
            };
            if (kind === 'foreground')
              entry.hasOlder = chunk.some((event) => event.event_id === olderEventId);
            else offlineCursor ??= end;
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
    // Keep desktop layout and online transport; use the same Save-Data policy as offlineConnection.
    await page.addInitScript(() => {
      const nav = navigator as Navigator & { connection?: EventTarget };
      const connection = nav.connection ?? new EventTarget();
      Object.defineProperty(connection, 'saveData', { value: true });
      if (!nav.connection) Object.defineProperty(nav, 'connection', { value: connection });
    });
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
    const readPaints = async () => {
      if (painted.length < frames.length)
        painted.push(...(await decodePaints(page, frames.slice(painted.length))));
      return firstRowPaint(painted);
    };
    let samples: Sample[] = [];
    let commitAt = 0;
    let initialRows: string[] = [];
    let failure: unknown;
    const foregroundPage = () => pages.find((entry) => entry.kind === 'foreground');
    const offlinePages = () => pages.filter((entry) => entry.kind === 'offline');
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
      const { activeSessionId } = await readSessionStore(page);
      if (!activeSessionId) throw new Error('Missing logged-in cache session');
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
        .poll(async () => {
          if (!foregroundPage()) return 'missing startup-cursor request';
          return (await readPaints()) < 0 ? 'missing row paint with the page held' : 'held and painted';
        }, { timeout: 12_000, message: 'Classic opening never painted before backfill' })
        .toBe('held and painted');
      const first = painted[firstRowPaint(painted)]!;
      expect(tracksAnchors(first) && !first.olderPainted, 'Incomplete first row paint').toBe(true);
      interactive.release();
      const backPage = foregroundPage()!;
      await expect
        .poll(() => Boolean(backPage.deliveredAt || backPage.error), {
          message: 'No interactive history response delivered',
        })
        .toBe(true);
      expect(backPage, 'Interactive page must deliver the known older row').toMatchObject({
        deliveredAt: expect.any(Number),
        status: 200,
        hasOlder: true,
      });
      const olderWasPainted = async () => {
        commitAt = await page.evaluate(
          (releasedAt) =>
            (window as unknown as RecorderWindow).classicSamples.find(
              (sample) => sample.time >= releasedAt && sample.olderMounted
            )?.time ?? 0,
          backPage.releasedAt!
        );
        await readPaints();
        return (
          commitAt > 0 && painted.some(
            (frame) => frame.olderPainted && frame.timestamp * 1000 >= commitAt && tracksAnchors(frame)
          )
        );
      };
      await expect
        .poll(olderWasPainted, { timeout: 8_000, message: 'Older row never committed and painted' })
        .toBe(true);

      const offlineReleasedAt = Date.now();
      offline.release();
      const visitSettled = async () => {
        const [entry] = offlinePages();
        if (entry && !offlineCommittedAt) {
          if (entry.error || (entry.status !== undefined && entry.status !== 200))
            throw new Error('Offline history request failed');
          if (!entry.deliveredAt || !offlineCursor) return false;
          offlineCommittedAt = await readOfflineCommit(page, activeSessionId, roomId, offlineCursor);
          if (!offlineCommittedAt) return false;
        }
        // Keep the original full observation after the real commit so the controller
        // can make another paging decision with routing and paint still armed.
        return Date.now() - Math.max(offlineReleasedAt, offlineCommittedAt) >= OPENING_OBSERVATION_MS;
      };
      await expect
        .poll(visitSettled, { timeout: 36_000, message: 'Offline history did not settle in this visit' })
        .toBe(true);
    } catch (error) {
      failure = error;
    } finally {
      // On failure, unblock both routes before waiting for route teardown.
      offline.release();
      interactive.release();
      await session.send('Page.stopScreencast').catch(() => undefined);
      await Promise.all(acknowledgements);
      await session.detach().catch(() => undefined);
      samples = await page.evaluate(() => {
        const recorder = window as unknown as RecorderWindow;
        recorder.classicStop = true;
        return recorder.classicSamples ?? [];
      }).catch(() => []);
      await page.unrouteAll({ behavior: 'wait' });
      await readPaints().catch(() => captureErrors.push('Compositor decode failed'));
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
        offlineCommittedAt,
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
    expect(trackedFrames.length, 'Insufficient compositor coverage').toBeGreaterThanOrEqual(3);
    expect(taskSamples.length, 'Missing post-rAF samples').toBeGreaterThan(100);
    const foreground = pages.filter((entry) => entry.kind === 'foreground');
    expect(foreground, 'Visible timeline must fill with one backward page').toHaveLength(1);
    expect(
      pages.filter((entry) => entry.kind === 'unexpected-token'),
      'Unexpected history cursor'
    ).toEqual([]);
    expect(
      pages.filter((entry) => entry.error || entry.status !== 200 || !entry.deliveredAt),
      'History route failed or remained pending'
    ).toEqual([]);
    const release = foreground[0]!.releasedAt!;
    expect(release - foreground[0]!.requestedAt).toBeGreaterThanOrEqual(BACK_PAGE_LATENCY_MS);
    const firstPaintAt = baseline!.timestamp * 1000;
    expect(firstPaintAt, 'First row paint must follow room opening').toBeGreaterThanOrEqual(openedAt);
    expect(firstPaintAt, 'First row paint must precede interactive release').toBeLessThan(release);
    const olderWasPrefilled = samples.some(
      (sample) => sample.time < release && sample.olderMounted
    );
    expect(olderWasPrefilled, 'Older history appeared before interactive release').toBe(false);
    expect(
      Math.max(...paintDrifts, ...totalPaintDrifts, ...anchorPaintDrifts),
      'Painted latest-event displacement, corrected for viewport and own row resize'
    ).toBeLessThanOrEqual(MAX_DRIFT_PX);
    expect(offlinePages(), 'Save-Data allows at most one offline page').toHaveLength(
      offlineCommittedAt ? 1 : 0
    );
  });
});
