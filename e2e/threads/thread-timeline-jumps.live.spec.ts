import { randomUUID } from 'node:crypto';
import {
  type BrowserContextOptions,
  type Page,
  type Route,
  chromium,
  devices,
  expect,
  test,
} from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { png, send, wait } from '../helpers/busyThreadRoom';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER,
  type DisposableUser,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createDefaultThreadFilterState,
  createPrivateRoom,
  joinRoom,
  seedRoomOverviewState,
} from '../helpers/matrix';
import {
  clearProbeCacheStore,
  driveTouchScroll,
  getProbeScrollerCenter,
  installThreadJumpProbe,
  scrollProbeMidThread,
  startProbe,
  stopProbe,
  tapProbeScroller,
} from '../helpers/threadJumpProbe';
import { WEBKIT_EXECUTABLE, launchWebKit } from '../helpers/webkit';

/**
 * Verifies that a realistic 56-turn agent thread (folded steps, code, tables, and images) keeps
 * rows anchored across warm opens and slow cold-open back-pagination (pinned at bottom or reading
 * mid-thread), and across fast upward wheel scrolling in both Chromium and WebKit.
 */

type Setup = { engine: 'chromium' | 'webkit'; viewport: 'desktop' | 'phone'; userAgent?: string };
const OPEN_SETUPS: Setup[] = [
  { engine: 'chromium', viewport: 'desktop' },
  { engine: 'chromium', viewport: 'phone' },
  { engine: 'webkit', viewport: 'desktop' },
  { engine: 'webkit', viewport: 'phone' },
];
const SCROLL_SETUPS: Setup[] = [
  { engine: 'chromium', viewport: 'desktop' },
  { engine: 'webkit', viewport: 'desktop' },
];
const VIEWPORTS: Record<Setup['viewport'], BrowserContextOptions> = {
  desktop: { viewport: { width: 1440, height: 900 } },
  phone: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true },
};

const PASSWORD = 'thread-timeline-jumps-password';
const THREAD_ROWS = '[data-timeline-rows][data-thread-count]';
const DELAYED_URL = 'https://layout-notes.example/';

const inThread = (rootId: string, replyTo: string) => ({
  'm.relates_to': {
    rel_type: 'm.thread',
    event_id: rootId,
    is_falling_back: true,
    'm.in_reply_to': { event_id: replyTo },
  },
});

const uploadPng = async (token: string, width: number, height: number, hue: number) => {
  const res = await fetch(`${DISPOSABLE_HOMESERVER}/_matrix/media/v3/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' },
    body: new Uint8Array(png(width, height, hue)),
  });
  return ((await res.json()) as { content_uri: string }).content_uri;
};

const longCollapsibleText = (turn: number): string =>
  [
    `User detailed log paste for turn #${turn}:`,
    ...Array.from(
      { length: 48 },
      (_, i) =>
        `line ${i + 1}: worker=${turn} trace=0x${((turn * 100 + i) * 2654435761)
          .toString(16)
          .slice(0, 8)} checking thread timeline scroll anchoring and layout heights`
    ),
  ].join('\n');

const longAgentAnswer = (turn: number) => {
  const extraCode = turn % 3 === 0 ? 55 : turn % 2 === 0 ? 28 : 10;
  const codeLines = Array.from(
    { length: extraCode },
    (_, i) =>
      `const step_${turn}_${i} = computeAnchorOffset(rows[${i}], scrollTop + inset - listTop);`
  ).join('\n');
  const tableRows = Array.from(
    { length: 5 },
    (_, i) => `<tr><td>metric_${turn}_${i}</td><td>${120 + i * 37}px</td><td>verified</td></tr>`
  ).join('');
  return {
    msgtype: 'm.text',
    body: `🔧 bash [1]\n\nTurn #${turn} summary.\n\n\`\`\`ts\n${codeLines}\n\`\`\`\n\nDone for turn #${turn}.`,
    format: 'org.matrix.custom.html',
    formatted_body: [
      '<p>🔧 <code>bash</code> [1]</p>',
      `<p>Turn #${turn} summary: investigated layout and scroll measurements with folded steps, code blocks, and images.</p>`,
      `<pre><code class="language-ts">${codeLines}</code></pre>`,
      `<table><thead><tr><th>Metric</th><th>Delta</th><th>Status</th></tr></thead><tbody>${tableRows}</tbody></table>`,
      `<p>Follow-up notes for turn #${turn}.</p>`,
    ].join('\n'),
    'io.mindroom.stream_status': 'completed',
    'io.mindroom.tool_trace': {
      version: 2,
      events: [
        {
          type: 'tool_call_completed',
          tool_name: 'bash',
          args_preview: `rg "scrollTop" src/app/timeline/ # turn ${turn}`,
          result_preview: `Found 14 matches across 6 files for turn ${turn}\n`.repeat(8),
          truncated: false,
        },
      ],
    },
  };
};

type FixtureThread = { roomId: string; longThreadRootId: string };
const COLD_REPLIES = 47;
const COLD_PAGE_SIZE = 30;

type FixtureWorld = FixtureThread & {
  reader: DisposableUser;
  agent: DisposableUser;
  cold: FixtureThread & { latestId: string; anchorId: string };
  editTargets: string[];
  previewEventId: string;
};

const buildFixtureWorld = async (): Promise<FixtureWorld> => {
  const tag = randomUUID().slice(0, 8);
  const reader = await registerDisposableUser(`jreader_${tag}`, PASSWORD);
  const agent = await registerDisposableUser(`mindroom_dev_${tag}`, PASSWORD);
  const roomId = await createPrivateRoom(DISPOSABLE_HOMESERVER, reader.accessToken, {
    name: `Timeline Jumps ${tag}`,
    topic: 'Realistic agent thread timeline jump regression fixture',
    invite: [agent.userId],
  });
  await joinRoom(DISPOSABLE_HOMESERVER, agent.accessToken, roomId);

  const imgSized = await uploadPng(agent.accessToken, 800, 520, 40);
  const imgUnsized = await uploadPng(agent.accessToken, 680, 560, 160);
  const longThreadRootId = await send(reader, roomId, 'm.room.message', {
    msgtype: 'm.text',
    body: `Realistic agent thread (${tag})`,
  });
  let lastId = longThreadRootId;
  const editTargets: string[] = [];
  let previewEventId = '';
  const sendInThread = async (user: DisposableUser, content: Record<string, unknown>) => {
    lastId = await send(user, roomId, 'm.room.message', {
      ...content,
      ...inThread(longThreadRootId, lastId),
    });
  };

  for (let turn = 1; turn <= 56; turn += 1) {
    const editTarget = turn <= 12 && turn % 3 !== 0;
    const body = editTarget
      ? 'Thinking...'
      : turn % 3 === 0
        ? longCollapsibleText(turn)
        : `Turn #${turn}: check scroll stability across folded turns and older history pages.`;
    await sendInThread(reader, { msgtype: 'm.text', body });
    if (editTarget) editTargets.push(lastId);
    if (turn === 54) {
      await sendInThread(reader, { msgtype: 'm.text', body: DELAYED_URL });
      previewEventId = lastId;
    }
    // 3 intermediate agent messages -> folded behind TurnBreak by planThreadTurnFolds
    for (let step = 1; step <= 3; step += 1) {
      await sendInThread(agent, {
        msgtype: 'm.text',
        body: `Step ${step}/3 for turn #${turn}: inspecting scroll ledger measurements.\n`.repeat(
          4
        ),
        'io.mindroom.stream_status': 'completed',
      });
    }
    if (turn % 4 === 1) {
      const hasDims = turn % 8 === 1;
      await sendInThread(agent, {
        msgtype: 'm.image',
        body: `screenshot-turn-${turn}.png`,
        url: hasDims ? imgSized : imgUnsized,
        info: hasDims ? { mimetype: 'image/png', w: 800, h: 520 } : { mimetype: 'image/png' },
      });
    }
    await sendInThread(agent, longAgentAnswer(turn));
  }

  await sendInThread(agent, {
    msgtype: 'm.notice',
    body: 'Realistic agent thread timeline jump regression',
    'io.mindroom.thread_summary': {
      version: 1,
      summary: 'Realistic agent thread timeline jump regression',
      message_count: 295,
      generated_at: new Date().toISOString(),
      model: 'test',
    },
  });
  const coldRoom = await createPrivateRoom(DISPOSABLE_HOMESERVER, reader.accessToken, {
    name: `Cold Thread ${tag}`,
    invite: [agent.userId],
  });
  await joinRoom(DISPOSABLE_HOMESERVER, agent.accessToken, coldRoom);
  const coldRoot = await send(reader, coldRoom, 'm.room.message', {
    msgtype: 'm.text',
    body: 'Uncached scroll position',
  });
  let latestId = coldRoot;
  let anchorId = coldRoot;
  for (let reply = 1; reply <= COLD_REPLIES; reply += 1) {
    latestId = await send(reply % 2 ? reader : agent, coldRoom, 'm.room.message', {
      msgtype: 'm.text',
      body: `Note ${reply} while reviewing the timeline.`,
      ...inThread(coldRoot, latestId),
    });
    if (reply === COLD_REPLIES - 5) anchorId = latestId;
  }
  return {
    reader,
    agent,
    roomId,
    longThreadRootId,
    editTargets,
    previewEventId,
    cold: { roomId: coldRoom, longThreadRootId: coldRoot, latestId, anchorId },
  };
};

const routeQuietly = (page: Page, pattern: string, handler: (route: Route) => Promise<void>) =>
  page.route(pattern, async (route) => {
    try {
      await handler(route);
    } catch {
      // Page closed while a delayed background request was in flight.
    }
  });

const holdResponse = () => {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  return { promise, release, ready, markReady };
};

const openAndRun = async (
  setup: Setup,
  baseURL: string | undefined,
  fixture: Pick<FixtureWorld, 'reader' | 'roomId'>,
  body: (page: Page) => Promise<void>,
  beforeLogin?: (page: Page) => Promise<void>
) => {
  const browser =
    setup.engine === 'webkit'
      ? await launchWebKit()
      : await chromium.launch({
          executablePath: process.env.CHROMIUM_PATH || undefined,
          args: CHROMIUM_WITH_SCROLLBARS.args,
        });
  try {
    const context = await browser.newContext({
      ...VIEWPORTS[setup.viewport],
      ...(setup.userAgent ? { userAgent: setup.userAgent } : {}),
      baseURL,
    });
    const page = await context.newPage();
    await page.addInitScript(installThreadJumpProbe);
    if (beforeLogin) await beforeLogin(page);

    await loginWithPassword(page, {
      homeserver: DISPOSABLE_HOMESERVER,
      username: fixture.reader.username,
      password: PASSWORD,
    });
    await seedRoomOverviewState({
      page,
      roomId: fixture.roomId,
      userId: fixture.reader.userId,
      viewMode: 'compact',
      filterState: createDefaultThreadFilterState(),
    });
    try {
      await body(page);
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => undefined);
      await context.close().catch(() => undefined);
    }
  } finally {
    await browser.close();
  }
};

test.use({ trace: 'off', video: 'off' });

test.describe('thread timeline jumps reproducers', () => {
  test.setTimeout(8 * 60_000);
  let world: FixtureWorld | undefined;

  test.beforeAll(async () => {
    test.setTimeout(4 * 60_000);
    if (await disposableHomeserverIsUp()) world = await buildFixtureWorld();
  });

  const requireFixture = (setup: Setup): FixtureWorld => {
    test.skip(!world, 'disposable homeserver is not running');
    test.skip(
      setup.engine === 'webkit' && !WEBKIT_EXECUTABLE,
      'PLAYWRIGHT_WEBKIT_EXECUTABLE not set'
    );
    return world!;
  };

  const delayMediaAndRelations = async (page: Page, mediaMs: number, relationsMs: number) => {
    await routeQuietly(page, '**/_matrix/client/v1/media/**', async (route) => {
      await wait(mediaMs);
      await route.continue();
    });
    await routeQuietly(page, '**/relations/**', async (route) => {
      if (route.request().url().includes('from=')) await wait(relationsMs);
      await route.continue();
    });
  };

  const gotoThreadCard = async (page: Page, fixture: FixtureThread) => {
    await page.goto(`/home/${encodeURIComponent(fixture.roomId)}`);
    const card = page.locator(
      `[data-compact-room-view="true"] [data-thread-root-id="${fixture.longThreadRootId}"]`
    );
    await expect(card).toBeVisible({ timeout: 30_000 });
    return card;
  };

  const setupColdThreadRoutes = async (
    page: Page,
    fixture: FixtureWorld,
    net: { relationsPages: number; relationsDone: boolean }
  ) => {
    const encodedRoot = encodeURIComponent(fixture.longThreadRootId);
    // Delay images into the ~150 ms unsettled window right after page 1 mounts Load Older.
    await routeQuietly(page, '**/_matrix/client/v1/media/**', async (route) => {
      await wait(960);
      await route.continue();
    });
    // Keep room /messages backfill from pre-populating the thread SDK timeline before cold open.
    await routeQuietly(page, '**/_matrix/client/*/rooms/*/messages**', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ chunk: [], start: '', end: '' }),
      })
    );
    await routeQuietly(page, '**/relations/**', async (route) => {
      const url = new URL(route.request().url());
      const isThreadTimeline =
        url.pathname.endsWith(`/relations/${encodedRoot}`) ||
        url.pathname.endsWith(`/relations/${fixture.longThreadRootId}`);
      if (!isThreadTimeline) {
        await route.continue();
        return;
      }
      url.searchParams.set('limit', '20');
      await wait(url.searchParams.has('from') ? 450 : 900);
      const response = await route.fetch({ url: url.toString() });
      const body = await response.text();
      net.relationsPages += 1;
      try {
        if (!(JSON.parse(body) as { next_batch?: string }).next_batch) net.relationsDone = true;
      } catch {
        // Ignore non-JSON error responses.
      }
      await route.fulfill({ response, body });
    });
  };

  for (const setup of [...SCROLL_SETUPS, { engine: 'webkit', viewport: 'phone' } as const]) {
    test(`${setup.engine} ${setup.viewport}: small upward scroll stays anchored across cold Page 2`, async ({
      baseURL,
    }, info) => {
      const { reader, cold } = requireFixture(setup);
      const first = holdResponse();
      const older = holdResponse();
      const pages = new Map<string | null, number>();
      await openAndRun(
        setup,
        baseURL,
        { reader, roomId: cold.roomId },
        async (page) => {
          try {
            const card = await gotoThreadCard(page, cold);
            await clearProbeCacheStore(page);
            const rows = page.locator(THREAD_ROWS);
            const scroller = page.locator('[data-thread-header-scroller]').filter({ has: rows });
            const bottomGap = () =>
              scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
            await card.click();
            await expect(rows).toHaveAttribute('data-thread-count', '2');
            expect(await scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);

            await startProbe(page, 'open');
            first.release();
            await expect(rows).toHaveAttribute('data-thread-count', String(COLD_PAGE_SIZE + 1));
            await expect.poll(bottomGap).toBeLessThanOrEqual(2);
            const opening = await stopProbe(page);
            const anchor = rows.locator(`[data-message-id="${cold.anchorId}"]`);
            await expect(anchor).toBeInViewport();
            const anchorY = async () => (await anchor.boundingBox())!.y;
            await test.step('Wait for Page 2 to be ready to fulfill', () => older.ready, {
              timeout: 30_000,
            });
            await startProbe(page, 'scrollUp', cold.anchorId);
            if (setup.viewport === 'desktop') {
              const center = await getProbeScrollerCenter(page);
              await page.mouse.move(center.x, center.y);
            }
            await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
            const before = await anchorY();
            // Land Page 2 just after the first notch, without giving it credit for the next one.
            const notchPx = 20;
            const notch = (touch: 'touchstart' | 'touchend') =>
              setup.viewport === 'phone'
                ? driveTouchScroll(page, notchPx, touch)
                : page.mouse.wheel(0, -notchPx);
            await notch('touchstart');
            await expect.poll(anchorY, { intervals: [10] }).toBeCloseTo(before + notchPx, -1);
            older.release();
            await expect(rows, 'Page 2 commits before the second notch').toHaveAttribute(
              'data-thread-count',
              String(COLD_REPLIES + 1)
            );
            await expect.poll(anchorY).toBeCloseTo(before + notchPx, -1);
            await notch('touchend');
            await expect.poll(anchorY).toBeCloseTo(before + 2 * notchPx, -1);
            await wait(200); // Include the wheel or touch hold flush.
            const report = await stopProbe(page);
            await info.attach('cold-scroll-motion', {
              body: JSON.stringify(report),
              contentType: 'application/json',
            });
            expect(pages.get(null)).toBe(COLD_PAGE_SIZE);
            expect(
              [...pages].filter(([cursor]) => cursor !== null).map(([, count]) => count)
            ).toContain(COLD_REPLIES - COLD_PAGE_SIZE);
            expect(opening.maxScrollToOvershootPx).toBeLessThanOrEqual(2);
            // Allow small measurement corrections, not a reversal of the prepend's scroll write.
            expect(report.maxBackwardScrollToPx).toBeLessThanOrEqual(notchPx);
            expect(report.minVisibleCount).toBeGreaterThan(0);
            expect(report.lostPlaceFrames).toBe(0);
            expect(report.maxReversalPx).toBeLessThanOrEqual(2);
            expect(report.trackedRowFrames).toBe(report.visibleFrames);
            expect(report.maxTrackedRowReversalPx).toBeLessThanOrEqual(2);
            expect(report.maxUnexplainedPx).toBeLessThanOrEqual(4);
            expect(await anchorY()).toBeCloseTo(before + 2 * notchPx, -1);
          } finally {
            first.release();
            older.release();
          }
        },
        async (page) => {
          await routeQuietly(page, '**/_matrix/client/*/rooms/*/messages**', (route) =>
            route.fulfill({ json: { chunk: [], start: '', end: '' } })
          );
          await routeQuietly(page, '**/sync?**', async (route) => {
            if (new URL(route.request().url()).searchParams.has('since')) return route.continue();
            const response = await route.fetch();
            const json = (await response.json()) as {
              rooms?: {
                join?: Record<
                  string,
                  { timeline?: { events: { event_id: string; type: string }[] } }
                >;
              };
            };
            const timeline = json.rooms?.join?.[cold.roomId]?.timeline;
            if (timeline)
              timeline.events = timeline.events.filter(
                (event) =>
                  event.type !== 'm.room.message' ||
                  event.event_id === cold.longThreadRootId ||
                  event.event_id === cold.latestId
              );
            await route.fulfill({ response, json });
          });
          await routeQuietly(page, '**/relations/**', async (route) => {
            const url = new URL(route.request().url());
            const relation = decodeURIComponent(url.pathname).split('/relations/')[1];
            if (
              relation !== cold.longThreadRootId &&
              relation !== `${cold.longThreadRootId}/m.thread`
            ) {
              await route.continue();
              return;
            }
            const cursor = url.searchParams.get('from');
            url.searchParams.set('limit', String(COLD_PAGE_SIZE));
            const response = await route.fetch({ url: url.toString() });
            const json = (await response.json()) as { chunk: unknown[] };
            const gate = cursor === null ? first : older;
            gate.markReady();
            await gate.promise;
            pages.set(cursor, json.chunk.length);
            await route.fulfill({ response, json });
          });
        }
      );
    });
  }

  OPEN_SETUPS.forEach((setup, index) => {
    test(`${setup.engine} ${setup.viewport}: edits above a scrolled-up reader keep rows anchored`, async ({
      baseURL,
    }) => {
      const fixture = requireFixture(setup);
      const targets = fixture.editTargets.slice(2 * index, 2 * index + 2);
      expect(targets).toHaveLength(2);
      const editsReady = holdResponse();
      const resumeSync = holdResponse();
      let pauseSync = false;
      await openAndRun(
        setup,
        baseURL,
        fixture,
        async (page) => {
          try {
            await (await gotoThreadCard(page, fixture)).click();
            const rows = page.locator(THREAD_ROWS);
            const editedRows = rows.locator(
              targets.map((eventId) => `[data-message-id="${eventId}"]`).join(', ')
            );
            const count = async () => Number(await rows.getAttribute('data-thread-count'));
            const height = () => rows.evaluate((el: HTMLElement) => parseFloat(el.style.height));
            await expect(rows).toBeVisible({ timeout: 30_000 });
            await expect.poll(count, { timeout: 30_000 }).toBeGreaterThanOrEqual(280);
            expect((await scrollProbeMidThread(page, 2500)).ok).toBe(true);
            await page.waitForTimeout(600); // Let newly mounted rows settle.
            await expect(editedRows).toHaveCount(0);
            const beforeHeight = await height();
            const beforeCount = await count();
            await startProbe(page, 'open');
            await page.waitForTimeout(100); // Give the probe a pre-edit frame.
            pauseSync = true;
            const lines = Array.from({ length: 10 }, (_, i) => `Updated checklist item ${i + 1}.`);
            const body = lines.join('\n');
            await Promise.all(
              targets.map((eventId) =>
                send(fixture.reader, fixture.roomId, 'm.room.message', {
                  msgtype: 'm.text',
                  body: `* ${body}`,
                  'm.new_content': {
                    msgtype: 'm.text',
                    body,
                    format: 'org.matrix.custom.html',
                    formatted_body: lines.map((line) => `<p>${line}</p>`).join(''),
                  },
                  'm.relates_to': { event_id: eventId, rel_type: 'm.replace' },
                })
              )
            );
            editsReady.release();
            await expect.poll(height).toBeGreaterThan(beforeHeight + 200);
            await page.waitForTimeout(150); // Sample frames after the estimate rebuild.
            const r = await stopProbe(page);
            await expect(editedRows).toHaveCount(0);
            expect(r.visibleFrames).toBeGreaterThan(0);
            expect(await count()).toBe(beforeCount);
            expect(r.maxRowJumpPx, JSON.stringify(r.jumps.slice(0, 4))).toBeLessThanOrEqual(4);
            expect(r.maxAnchorDriftPx).toBeLessThanOrEqual(20);
            expect(r.lostPlaceFrames).toBe(0);
            expect(r.minVisibleCount).toBeGreaterThan(0);
          } finally {
            editsReady.release();
            resumeSync.release();
          }
        },
        async (page) => {
          // Deliver the real edits only through backfill so they resize existing rows without adding raw events.
          await routeQuietly(page, '**/relations/**', async (route) => {
            const path = decodeURIComponent(new URL(route.request().url()).pathname);
            if (targets.some((id) => path.includes(`/relations/${id}/m.replace/`)))
              await editsReady.promise;
            await route.continue();
          });
          await routeQuietly(page, '**/_matrix/client/*/sync?**', async (route) => {
            const response = await route.fetch({ timeout: 60_000 });
            if (pauseSync) await resumeSync.promise;
            await route.fulfill({ response });
          });
        }
      );
    });

    test(`${setup.engine} ${setup.viewport}: opening a realistic folded-turn thread does not jump or flash blank`, async ({
      baseURL,
    }) => {
      const fixture = requireFixture(setup);
      await openAndRun(setup, baseURL, fixture, async (page) => {
        await delayMediaAndRelations(page, 350, 350);
        const card = await gotoThreadCard(page, fixture);
        await page.waitForTimeout(600);

        await startProbe(page, 'open');
        await card.click();
        await expect(page.locator(THREAD_ROWS)).toBeVisible({ timeout: 30_000 });
        await page.waitForTimeout(2_000);
        const r = await stopProbe(page);
        const summary = JSON.stringify({
          maxRowJumpPx: r.maxRowJumpPx,
          maxBottomGapJumpPx: r.maxBottomGapJumpPx,
          minVisibleCount: r.minVisibleCount,
          topJumps: r.jumps.slice(0, 4),
        });
        const msg = (label: string) => `${label}: ${summary}`;
        expect(r.visibleFrames, 'visible open frames').toBeGreaterThan(20);
        expect(r.minVisibleCount, msg('blank screen on open')).toBeGreaterThan(0);
        expect(r.maxRowJumpPx, msg('row jump after reveal')).toBeLessThanOrEqual(4);
        expect(r.maxBottomGapJumpPx, msg('bottom-gap jump')).toBeLessThanOrEqual(20);
      });
    });

    (['bottom', 'mid-thread'] as const).forEach((start) => {
      test(`${setup.engine} ${setup.viewport}: cold open (${start}) across 10+ slow /relations pages does not jump`, async ({
        baseURL,
      }) => {
        const fixture = requireFixture(setup);
        const net = { relationsPages: 0, relationsDone: false };
        await openAndRun(
          setup,
          baseURL,
          fixture,
          async (page) => {
            const card = await gotoThreadCard(page, fixture);
            await clearProbeCacheStore(page);

            let scrolledUp = { ok: true, before: 0, after: 0 };
            if (start === 'bottom') {
              await startProbe(page, 'open');
              await card.click();
              await expect(page.locator(THREAD_ROWS)).toBeVisible({ timeout: 30_000 });
              // Tapping hands anchoring from the open-pin loop to upstream anchoring + useFooterBottomPin.
              await page.waitForTimeout(250);
              await tapProbeScroller(page);
              // Once pagination starts bringing older pages in, add a composer line while pages are
              // still landing so useFooterBottomPin and useListEndClamp both run mid-backfill.
              await expect
                .poll(() => net.relationsPages, { timeout: 30_000, intervals: [15] })
                .toBeGreaterThanOrEqual(2);
              const composer = page.locator('[contenteditable="true"]').last();
              if (await composer.isVisible().catch(() => false)) {
                await composer.click();
                await page.keyboard.type('a');
                await page.keyboard.press('Shift+Enter');
                await page.keyboard.type('b');
              }
            } else {
              await card.click();
              await expect(page.locator(THREAD_ROWS)).toBeVisible({ timeout: 30_000 });
              await expect
                .poll(() => net.relationsPages, { timeout: 30_000 })
                .toBeGreaterThanOrEqual(2);
              await page.waitForTimeout(120);
              scrolledUp = await scrollProbeMidThread(page);
              await page.waitForTimeout(200);
              await startProbe(page, 'open');
            }

            await expect
              .poll(() => net.relationsDone && net.relationsPages >= 10, { timeout: 60_000 })
              .toBe(true);
            await page.waitForTimeout(800);
            const r = await stopProbe(page);
            const summary = JSON.stringify({
              start,
              relationsPages: net.relationsPages,
              ...(start === 'mid-thread' ? { scrolledUp } : {}),
              threadCountStart: r.threadCountStart,
              threadCountEnd: r.threadCountEnd,
              minVisibleCount: r.minVisibleCount,
              maxRowJumpPx: r.maxRowJumpPx,
              maxBottomOffsetPx: r.maxBottomOffsetPx,
              maxBottomGapJumpPx: r.maxBottomGapJumpPx,
              maxAnchorDriftPx: r.maxAnchorDriftPx,
              topJumps: r.jumps.slice(0, 10),
            });
            const msg = (label: string) => `${label}: ${summary}`;
            expect(net.relationsPages, msg('10+ /relations pages')).toBeGreaterThanOrEqual(10);
            expect(r.threadCountEnd, msg('full thread loaded')).toBeGreaterThanOrEqual(280);
            expect(r.visibleFrames, `visible cold-open (${start}) frames`).toBeGreaterThan(20);
            expect(r.minVisibleCount, msg(`blank cold open (${start})`)).toBeGreaterThan(0);
            if (start === 'bottom') {
              expect(r.threadCountStart, msg('cold open start')).toBeLessThanOrEqual(40);
              expect(r.maxBottomOffsetPx, msg('bottom displacement')).toBeLessThanOrEqual(4);
            } else {
              expect(scrolledUp.ok, msg('scroll mid-thread')).toBe(true);
              expect(r.maxRowJumpPx, msg('mid-thread row jump')).toBeLessThanOrEqual(4);
              expect(r.maxAnchorDriftPx, msg('mid-thread anchor drift')).toBeLessThanOrEqual(20);
            }
          },
          (page) => setupColdThreadRoutes(page, fixture, net)
        );
      });
    });
  });

  test('webkit phone: delayed URL preview does not send an upward drag backward', async ({
    baseURL,
  }, info) => {
    const setup: Setup = {
      engine: 'webkit',
      viewport: 'phone',
      userAgent: devices['iPhone 13'].userAgent,
    };
    const fixture = requireFixture(setup);
    let previewRequested = false;
    const preview = holdResponse();
    const title = 'Layout field notes';
    await openAndRun(setup, baseURL, fixture, async (page) => {
      try {
        await routeQuietly(page, '**/_matrix/**/media/**', async (route) => {
          const url = new URL(route.request().url());
          if (
            !url.pathname.endsWith('/preview_url') ||
            url.searchParams.get('url') !== DELAYED_URL
          ) {
            await route.continue();
            return;
          }
          previewRequested = true;
          await preview.promise;
          await route.fulfill({
            json: {
              'og:title': title,
              'og:description': 'This preview deliberately arrives late. '.repeat(8),
              'og:site_name': 'Scroll test',
            },
          });
        });
        await (await gotoThreadCard(page, fixture)).tap();
        const rows = page.locator(THREAD_ROWS);
        await expect
          .poll(async () => Number(await rows.getAttribute('data-thread-count')))
          .toBeGreaterThanOrEqual(280);
        const message = rows.locator(`[data-message-id="${fixture.previewEventId}"]`);
        for (let i = 0; i < 8 && !(await message.count()); i += 1) {
          await scrollProbeMidThread(page, 540);
          await page.waitForTimeout(85);
        }
        await expect(message).toBeAttached();
        await expect
          .poll(() => previewRequested, { message: 'URL preview request', timeout: 10_000 })
          .toBe(true);
        const approach = 72;
        const smallHeight = await message.evaluate((node, approach) => {
          const tile = node.closest<HTMLElement>('[data-index]')!;
          const scroller = tile.closest<HTMLElement>('[data-thread-header-scroller]')!;
          const height = tile.getBoundingClientRect().height;
          scroller.scrollTop = parseFloat(tile.style.top) + height / 2 + approach;
          return height;
        }, approach);
        expect(smallHeight).toBe(30); // Real DOM height was exactly the estimate in the original jump.
        await startProbe(page, 'scrollUp', fixture.previewEventId);
        await expect.poll(async () => (await message.boundingBox())?.height).toBeGreaterThan(0);
        await page.waitForTimeout(100); // A pre-gesture frame before the upward approach.
        await driveTouchScroll(page, approach, 'touchstart');
        const tile = message.locator('xpath=ancestor::*[@data-index][1]');
        const banner = page.locator('[data-thread-context-banner]');
        const box = (await tile.boundingBox())!;
        const header = (await banner.boundingBox())!;
        expect(box.y + box.height).toBeGreaterThan(header.y + header.height);
        preview.release();
        await expect(message.getByText(title)).toBeVisible();
        await expect.poll(async () => (await tile.boundingBox())?.height).toBe(smallHeight + 140);
        await driveTouchScroll(page, 24, 'touchend');
        await page.waitForTimeout(350); // Include the gesture hold's release.
        const report = await stopProbe(page);
        await info.attach('upward-preview-motion', {
          body: JSON.stringify(report),
          contentType: 'application/json',
        });
        expect(report.visibleFrames).toBeGreaterThan(0);
        expect(report.minVisibleCount).toBeGreaterThan(0);
        expect(report.lostPlaceFrames, JSON.stringify(report.jumps)).toBe(0);
        expect(report.scrolledPx).toBeGreaterThanOrEqual(approach + 24);
        expect(report.maxReversalPx, JSON.stringify(report.jumps)).toBeLessThanOrEqual(2);
        expect(report.maxUnexplainedPx).toBeLessThanOrEqual(2);
        expect(report.maxSpreadPx).toBeLessThanOrEqual(2);
      } finally {
        preview.release();
      }
    });
  });

  SCROLL_SETUPS.forEach((setup) => {
    test(`${setup.engine} ${setup.viewport}: fast upward wheel scrolling through realistic history does not jump`, async ({
      baseURL,
    }) => {
      const fixture = requireFixture(setup);
      await openAndRun(setup, baseURL, fixture, async (page) => {
        await delayMediaAndRelations(page, 350, 650);
        const card = await gotoThreadCard(page, fixture);
        await page.waitForTimeout(600);

        await card.click();
        await expect(page.locator(THREAD_ROWS)).toBeVisible({ timeout: 30_000 });
        await expect
          .poll(async () => page.locator('[data-message-item]').count(), { timeout: 15_000 })
          .toBeGreaterThan(0);
        await page.waitForTimeout(250);

        const center = await getProbeScrollerCenter(page);
        // Bursts pause 220 ms or 450 ms: wheel-hold flushes 150 ms after each burst ends.
        await startProbe(page, 'scrollUp');
        await page.mouse.move(center.x, center.y);
        for (let burst = 0; burst < 24; burst += 1) {
          for (let notch = 0; notch < 16; notch += 1) {
            await page.mouse.wheel(0, -240);
            await page.waitForTimeout(16);
          }
          await page.waitForTimeout(burst % 3 === 0 ? 450 : 220);
        }
        await page.waitForTimeout(1_000);
        const r = await stopProbe(page);
        const summary = JSON.stringify({
          scrolledPx: r.scrolledPx,
          threadCountStart: r.threadCountStart,
          threadCountEnd: r.threadCountEnd,
          maxReversalPx: r.maxReversalPx,
          maxUnexplainedPx: r.maxUnexplainedPx,
          maxSpreadPx: r.maxSpreadPx,
          lostPlaceFrames: r.lostPlaceFrames,
          topJumps: r.jumps.slice(0, 5),
        });
        const msg = (label: string) => `${label}: ${summary}`;
        expect(r.scrolledPx, 'scrolled upward').toBeGreaterThan(10_000);
        expect(r.lostPlaceFrames, msg('lost place')).toBe(0);
        expect(r.maxReversalPx, msg('reversal jump')).toBeLessThanOrEqual(8);
        expect(r.maxUnexplainedPx, msg('unexplained jump')).toBeLessThanOrEqual(12);
        expect(r.maxSpreadPx, msg('row spread jump')).toBeLessThanOrEqual(4);
      });
    });
  });
});
