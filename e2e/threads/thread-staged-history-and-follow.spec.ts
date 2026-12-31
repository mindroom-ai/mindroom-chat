import { setTimeout as wait } from 'node:timers/promises';
import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { readSessionStore } from '../helpers/accounts';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as homeserver,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  allowActiveRunsState,
  createPrivateRoom,
  joinRoom,
  matrixFetch,
  publishActiveRuns,
  registerAgentAccount,
  seedRoomOverviewState,
  sendLiveReplyFrame,
  sendRoomMessage,
  setRoomTyping,
  threadRelation,
} from '../helpers/matrix';
import { blockWebKitServiceWorkers } from '../helpers/webkit';
import { getThreadSummaryCacheDbName } from '../helpers/storage';
import {
  deferred,
  filterWithheldEvents,
  findThreadScroller,
  settlePaint,
  threadPath,
  threadRelations,
  withheldEventPaths,
  withholdEvents,
} from '../helpers/threadHistory';

test.use({ ...blockWebKitServiceWorkers, viewport: { width: 1200, height: 760 } });
test.setTimeout(90_000);

const row = (page: Page, id: string) =>
  page.locator(`[data-thread-count] [data-message-id=${JSON.stringify(id)}]`);
const boundary = (page: Page) =>
  page
    .locator('[data-thread-count]')
    .getByRole('button', { name: /^(Loading…|Loading\.\.\.|Load Older Messages)$/i });
const tall = (body: string) => ({
  body,
  format: 'org.matrix.custom.html',
  formatted_body: `<p>${body}</p><pre><code>${'placeholder\n'.repeat(14)}</code></pre>`,
});

const seed = async (tailLength: number, withOlder = false, tallPreview = false) => {
  const tag = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const reader = await registerDisposableUser(`stage_${tag}`, 'placeholder-e2e-password');
  const agent = await registerAgentAccount(homeserver, `stage_${tag}`);
  const room = await createPrivateRoom(homeserver, reader.accessToken, {
    name: 'Placeholder timeline',
    invite: [agent.userId],
  });
  await joinRoom(homeserver, agent.accessToken, room);
  const send = (token: string, content: Record<string, unknown>) =>
    sendRoomMessage(homeserver, token, room, { msgtype: 'm.text', ...content });
  const human = (content: Record<string, unknown>) => send(reader.accessToken, content);
  const bot = (content: Record<string, unknown>) => send(agent.accessToken, content);
  const root = await bot({ body: 'Placeholder root' });
  const ordered = (send: typeof human) => async (content: Record<string, unknown>) => {
    // The thread breaks server timestamp ties by event ID, not fixture send order.
    await wait(5);
    return send(content);
  };
  const seedHuman = ordered(human);
  const seedBot = ordered(bot);
  const relation = threadRelation(root);
  const older = withOlder
    ? await seedHuman({ ...tall('Placeholder older reply'), ...relation })
    : undefined;
  const question = await seedHuman({ body: 'Placeholder question', ...relation });
  const firstProgress = await seedBot({ body: 'Placeholder progress A', ...relation });
  const secondProgress = await seedBot({ body: 'Placeholder progress B', ...relation });
  await seedBot({ body: 'Placeholder progress C', ...relation });
  const preview = (body: string) => (tallPreview ? tall(body) : { body });
  const answer = await seedBot({ ...preview('Placeholder answer'), ...relation });
  const readerReply = await seedHuman({ ...preview('Placeholder reader reply'), ...relation });
  const tail: string[] = [];
  /* eslint-disable no-await-in-loop */
  for (let i = 0; i < tailLength; i += 1) {
    tail.push(await seedHuman({ ...tall(`Placeholder tail ${i}`), ...relation }));
  }
  /* eslint-enable no-await-in-loop */
  const empty = await seedHuman({ body: 'Placeholder empty root' });
  return {
    reader,
    agent,
    room,
    root,
    older,
    question,
    firstProgress,
    secondProgress,
    answer,
    readerReply,
    lastTail: tail.at(-1),
    tail,
    empty,
    human,
    bot,
  };
};
type Fixture = Awaited<ReturnType<typeof seed>>;

const login = async (page: Page, { reader, room }: Fixture, viewMode?: 'threaded' | 'classic') => {
  await loginWithPassword(page, {
    homeserver,
    username: reader.username,
    password: reader.password,
  });
  await seedRoomOverviewState({ page, roomId: room, userId: reader.userId, viewMode });
};

const tearingDown = new WeakSet<Page>();
test.afterEach(async ({ page }) => {
  tearingDown.add(page);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const teardownSafe =
  (page: Page, handle: (route: Route) => Promise<void>) => async (route: Route) => {
    try {
      await handle(route);
    } catch (error) {
      if (page.isClosed()) return;
      if (
        tearingDown.has(page) &&
        error instanceof Error &&
        /Response has been disposed|Target page, context or browser has been closed/.test(
          error.message
        )
      )
        return;
      throw error;
    }
  };

const hideOlderEvents = (page: Page, ...ids: (string | undefined)[]) =>
  page.route(
    withheldEventPaths,
    teardownSafe(page, withholdEvents(new Set(ids.filter((id): id is string => !!id))))
  );

const sampleFoldFrames = async (page: Page, { readerReply, answer }: Fixture) => {
  const reader = row(page, readerReply);
  const scroll = await reader.evaluateHandle(findThreadScroller);
  try {
    return await reader.evaluateHandle(
      (element, { answerId, scroller }) => {
        const inner = element.closest('[data-thread-count]');
        if (!inner) throw new Error('Missing thread rows');
        const measure = () => {
          const viewportTop = scroller.getBoundingClientRect().top;
          const reader = inner.querySelector(
            `[data-message-id=${JSON.stringify(element.getAttribute('data-message-id'))}]`
          );
          const answer = inner.querySelector(`[data-message-id=${JSON.stringify(answerId)}]`);
          const folded = !!inner.querySelector('[data-turn-break] button[aria-expanded="false"]');
          return {
            folded,
            y: reader && reader.getBoundingClientRect().top - viewportTop,
            answerBottom: answer && answer.getBoundingClientRect().bottom - viewportTop,
          };
        };
        const before = measure();
        const frames: ReturnType<typeof measure>[] = [];
        let frame: number;
        const sample = () => {
          frames.push(measure());
          frame = requestAnimationFrame(sample);
        };
        frame = requestAnimationFrame(sample);
        return {
          stop: () => {
            cancelAnimationFrame(frame);
            return { before, frames };
          },
        };
      },
      { answerId: answer, scroller: scroll }
    );
  } finally {
    await scroll.dispose();
  }
};

const readScroll = async (
  rows: Locator,
  target?: { eventId: string; offset: number } | { gap: number }
) => {
  const scroller = await rows.evaluateHandle(findThreadScroller);
  try {
    return await rows.evaluate(
      (inner, { scroll, where }) => {
        if (where) {
          scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
          if ('gap' in where)
            scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight - where.gap;
          else {
            const item = inner.querySelector(`[data-message-id=${JSON.stringify(where.eventId)}]`);
            if (!item) throw new Error('Missing reader row');
            scroll.scrollTop +=
              item.getBoundingClientRect().top - scroll.getBoundingClientRect().top - where.offset;
          }
        }
        return {
          gap: Math.round(scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop),
          top: scroll.scrollTop,
        };
      },
      { scroll: scroller, where: target }
    );
  } finally {
    await scroller.dispose();
  }
};

const expectAtEdge = (rows: Locator) =>
  expect.poll(async () => (await readScroll(rows)).gap).toBeLessThanOrEqual(2);

/** Delay delivery of a completed scoped cache read, not the IndexedDB operations themselves. */
const holdThreadCache = async (page: Page, fixture: Fixture) => {
  const { room, root, question, reader } = fixture;
  const { activeSessionId } = await readSessionStore(page);
  if (!activeSessionId) throw new Error('Missing active session');
  const dbName = getThreadSummaryCacheDbName(activeSessionId);
  const raw = await matrixFetch<{ origin_server_ts: number }>(
    homeserver,
    `/rooms/${encodeURIComponent(room)}/event/${encodeURIComponent(question)}`,
    { accessToken: reader.accessToken }
  );
  await expect
    .poll(() =>
      page.evaluate(
        async (name) =>
          (await indexedDB.databases()).some((db) => db.name === name && (db.version ?? 0) >= 7),
        dbName
      )
    )
    .toBe(true);
  await page.evaluate(
    async ({ name, roomId, scope, eventId, rawEvent }) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const transaction = db.transaction('events', 'readwrite');
          transaction.objectStore('events').put({
            cacheKey: `${roomId}|${scope}|${eventId}`,
            roomId,
            scope,
            eventId,
            ts: rawEvent.origin_server_ts,
            rawEvent,
            approxBytes: JSON.stringify(rawEvent).length,
          });
          transaction.oncomplete = () => resolve();
          transaction.onabort = () => reject(transaction.error);
        });
      } finally {
        db.close();
      }
    },
    { name: dbName, roomId: room, scope: root, eventId: question, rawEvent: raw }
  );
  await page.addInitScript((scope) => {
    const released = new Promise<Event>((resolve) => {
      window.addEventListener('release-placeholder-cache', resolve, { once: true });
    });
    const getAll = IDBIndex.prototype.getAll;
    const completion = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete')!;
    IDBIndex.prototype.getAll = function (range, count) {
      const transaction = this.objectStore.transaction;
      if (
        this.name === 'by_scope_ts' &&
        transaction.mode === 'readonly' &&
        count === undefined &&
        range instanceof IDBKeyRange &&
        range.lower?.[1] === scope &&
        range.lower?.[2] === 0 &&
        !range.upperOpen
      ) {
        Object.defineProperty(transaction, 'oncomplete', {
          set(listener: (event: Event) => void) {
            completion.set?.call(transaction, (event: Event) => {
              document.documentElement.dataset.placeholderCacheHeld = 'true';
              void released.then(() => listener.call(transaction, event));
            });
          },
        });
      }
      return getAll.call(this, range, count);
    };
  }, root);
  return () => page.evaluate(() => window.dispatchEvent(new Event('release-placeholder-cache')));
};

type TailFrame = { t: number; y: number | null; overflow: number | null; count: number };

test('cold direct Latest keeps its fitting SDK tail in place during hydration @webkit', async ({
  page,
}) => {
  const f = await seed(0, true);
  await hideOlderEvents(page, f.root, f.older, f.question, f.firstProgress, f.secondProgress);
  await page.route(
    (url) => decodeURIComponent(url.pathname).endsWith(`/event/${f.root}`),
    (route) => route.fulfill({ status: 404, json: { errcode: 'M_NOT_FOUND' } })
  );
  const history = deferred<void>();
  let firstPageHasOlder = false;
  let requestedOlder = false;
  await page.route(
    threadRelations(f.root),
    teardownSafe(page, async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get('from')) {
        requestedOlder = true;
        await history.promise;
      } else {
        url.searchParams.set('limit', '3');
      }
      const response = await route.fetch({ url: url.href });
      if (!url.searchParams.get('from')) {
        const json = (await response.json()) as { chunk: unknown[]; next_batch?: string };
        firstPageHasOlder ||= json.chunk.length === 3 && !!json.next_batch;
      }
      await route.fulfill({ response });
    })
  );
  await login(page, f);
  const releaseCache = await holdThreadCache(page, f);
  await page.addInitScript((id) => {
    const frames: TailFrame[] = [];
    const channel = new MessageChannel();
    const next = () => requestAnimationFrame(() => channel.port2.postMessage(0));
    Object.assign(window, { placeholderTailFrames: frames });
    channel.port1.onmessage = () => {
      const rows = document.querySelector('[data-thread-count]');
      const scroller = rows?.closest('[data-message-scrollport]');
      const latest = rows?.querySelector(`[data-message-id=${JSON.stringify(id)}]`);
      let y = null;
      if (latest && scroller && getComputedStyle(latest).visibility === 'visible') {
        const text = document.createTreeWalker(latest, NodeFilter.SHOW_TEXT);
        for (let node = text.nextNode(); node; node = text.nextNode()) {
          if (node.textContent !== 'Placeholder reader reply') continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const { top, bottom, height } = range.getBoundingClientRect();
          const bounds = scroller.getBoundingClientRect();
          const banner = scroller.querySelector('[data-thread-header-banner]');
          const composer = document.querySelector('[contenteditable="true"]');
          const readableTop = Math.max(
            bounds.top,
            banner?.getBoundingClientRect().bottom ?? bounds.top
          );
          const readableBottom = Math.min(
            bounds.bottom,
            composer?.getBoundingClientRect().top ?? bounds.bottom
          );
          if (height && top >= readableTop && bottom <= readableBottom) y = top;
          break;
        }
      }
      frames.push({
        t: Math.round(performance.now()),
        y,
        overflow: scroller ? scroller.scrollHeight - scroller.clientHeight : null,
        count: Number(rows?.getAttribute('data-thread-count')),
      });
      next();
    };
    next();
  }, f.readerReply);
  const frames = () =>
    page.evaluate(
      () => (window as unknown as { placeholderTailFrames: TailFrame[] }).placeholderTailFrames
    );
  try {
    await page.goto(threadPath(f.room, f.root));
    await expect(page.locator('html')).toHaveAttribute('data-placeholder-cache-held', 'true');
    await expect.poll(() => firstPageHasOlder).toBe(true);
    await expect.poll(() => requestedOlder).toBe(true);
    await expect.poll(async () => (await frames()).some(({ y }) => y !== null)).toBe(true);
    await expect(row(page, f.root)).toHaveCount(0);
    await expect(row(page, f.question)).toHaveCount(0);
    await expect(row(page, f.older!)).toHaveCount(0);
    await releaseCache();
    history.resolve();
    await expect(row(page, f.older!)).toBeAttached();
    await expect(boundary(page)).toHaveCount(0);
    await settlePaint(page);
    const samples = await frames();
    const painted = samples.slice(samples.findIndex(({ y }) => y !== null));
    const first = painted[0]!;
    const last = painted.at(-1)!;
    const missing = painted.filter(({ y }) => y === null).length;
    const shift = Math.max(
      ...painted.flatMap(({ y }) => (y === null ? [] : [Math.abs(y - (last.y ?? 0))]))
    );
    const changes = painted.filter(({ y, count }, i) => {
      const before = painted[i - 1];
      return before?.y !== y || before?.count !== count;
    });
    const geometry = JSON.stringify({ first, last, missing, shift, changes });
    console.info(geometry);
    expect(first.overflow, geometry).toBe(0);
    expect(first.count, geometry).toBe(3);
    expect(last.count, geometry).toBeGreaterThan(first.count);
    expect(shift, geometry).toBeLessThanOrEqual(2);
    expect(missing, geometry).toBe(0);
  } finally {
    history.resolve();
  }
});

for (const source of ['relations', 'cache'] as const) {
  test(`staged ${source}: folding keeps the visible reply stationary @webkit`, async ({ page }) => {
    const f = await seed(source === 'cache' ? 11 : 2, source === 'relations');
    await hideOlderEvents(page, f.question, f.older);
    const { promise: heldNetwork, resolve: releaseNetwork } = deferred<void>();
    let held = false;
    await page.route(
      threadRelations(f.root),
      teardownSafe(page, async (route) => {
        held = true;
        if (source === 'relations') await heldNetwork;
        const response = await route.fetch();
        if (source === 'relations') await route.fulfill({ response });
        else {
          const json = (await response.json()) as { chunk: { event_id: string }[] };
          await route.fulfill({
            response,
            json: { ...json, chunk: filterWithheldEvents(json.chunk, new Set([f.question])) },
          });
        }
      })
    );
    await login(page, f);
    const releaseCache = source === 'cache' ? await holdThreadCache(page, f) : undefined;
    await page.goto(threadPath(f.room, f.root));
    try {
      const reply = row(page, f.readerReply);
      if (source === 'relations') {
        await expect.poll(() => held).toBe(true);
      } else {
        await expect(page.locator('html')).toHaveAttribute('data-placeholder-cache-held', 'true');
      }
      // Scroll before the staged update. Position the top inside a progress row, so the row
      // core would anchor to goes away; the reader's reply below the fold is already visible.
      const rows = page.locator('[data-thread-count]');
      await expect(rows).toBeAttached();
      if (source === 'cache') {
        await readScroll(rows, { gap: 1e9 });
        await expect(row(page, f.secondProgress)).toBeAttached();
        await readScroll(rows, { eventId: f.secondProgress, offset: 15 });
      } else {
        const chip = boundary(page);
        await expect(chip).toBeDisabled();
        await expect(reply).toBeInViewport();
        // The first provable reader choice is on the visible preview, not the hidden loading band.
        await readScroll(rows, { gap: 1e9 });
        await expect.poll(async () => (await readScroll(rows)).top).toBe(0);
        const root = await row(page, f.root).boundingBox();
        const line = await chip.boundingBox();
        const first = await row(page, f.firstProgress).boundingBox();
        expect(line!.y).toBeGreaterThan(root!.y);
        expect(line!.y + line!.height).toBeLessThanOrEqual(first!.y + 1);
      }
      await expect(reply).toBeInViewport({ ratio: 1 });
      await expect(row(page, f.question)).toHaveCount(0);
      if (source === 'cache') expect((await readScroll(rows)).gap).toBeGreaterThan(1500);
      const sampler = await sampleFoldFrames(page, f);
      if (releaseCache) await releaseCache();
      else releaseNetwork();
      await expect(
        page.getByRole('button', { name: '3 earlier messages', exact: true })
      ).toHaveAttribute('aria-expanded', 'false');
      await expect(reply).toBeInViewport({ ratio: 1 });
      // Include ResizeObserver/paint, not just the commit that inserted the question.
      await settlePaint(page);
      const { before, frames } = await sampler.evaluate((sampler) => sampler.stop());
      await sampler.dispose();
      expect(before.folded).toBe(false);
      expect(before.y).not.toBeNull();
      const firstFold = frames.findIndex((frame) => frame.folded);
      expect(firstFold, 'captured the first folded RAF').toBeGreaterThanOrEqual(0);
      expect(frames.length - firstFold, 'captured settlement after the fold').toBeGreaterThan(1);
      expect(frames.at(-1)?.folded).toBe(true);
      for (const [i, { y, answerBottom }] of frames.entries()) {
        expect(y, `reader mounted on RAF ${i}`).not.toBeNull();
        expect(answerBottom, `answer mounted on RAF ${i}`).not.toBeNull();
        expect(Math.abs(y! - before.y!), `reader displacement on RAF ${i}`).toBeLessThanOrEqual(2);
        expect(answerBottom!, `answer overlaps reader on RAF ${i}`).toBeLessThanOrEqual(y! + 1);
      }
      if (source === 'cache') expect((await readScroll(rows)).gap).toBeGreaterThan(1500);
      await expect(boundary(page)).toHaveCount(0);
    } finally {
      releaseNetwork();
    }
  });
}

const clickVisibleControl = async (page: Page, button: Locator) => {
  await expect(button).toBeInViewport();
  const box = await button.boundingBox();
  if (!box) throw new Error('Missing visible control');
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  // Use a trusted click without Playwright scrolling the control into view first.
  expect(
    await button.evaluate((el, { x, y }) => el.contains(document.elementFromPoint(x, y)), point)
  ).toBe(true);
  await page.mouse.click(point.x, point.y);
};

for (const action of ['header action', 'held press', 'scroll away', 'edit reply'] as const) {
  test(`staged latest: ${action} during history hydration @webkit`, async ({ page }) => {
    if (action === 'held press') await page.setViewportSize({ width: 390, height: 740 });
    const f = await seed(8, false, action !== 'edit reply');
    await hideOlderEvents(page, ...f.tail);
    const { promise: history, resolve: release } = deferred<void>();
    await page.route(
      threadRelations(f.root),
      teardownSafe(page, async (route) => {
        await history;
        await route.fulfill({ response: await route.fetch() });
      })
    );
    await login(page, f);
    await page.goto(threadPath(f.room, f.root));
    const rows = page.locator('[data-thread-count]');
    const banner = page.locator('[data-thread-context-banner]');
    const preview = row(page, action === 'edit reply' ? f.question : f.readerReply);
    const answer = row(page, f.answer);
    const newest = row(page, f.lastTail!);
    const editor = preview.locator('[data-editable-name="MessageEditor"]');
    let held = false;
    try {
      await expect(preview).toBeInViewport();
      await expect(newest).toHaveCount(0);
      await expectAtEdge(rows);
      const count = Number(await rows.getAttribute('data-thread-count'));
      if (action === 'header action') {
        await clickVisibleControl(
          page,
          banner.getByRole('button', { name: 'Thread options', exact: true })
        );
        await expect(page.getByRole('menu', { name: 'Thread options' })).toBeVisible();
        await page.keyboard.press('Escape');
      } else if (action === 'edit reply') {
        await preview.getByText('Placeholder question', { exact: true }).hover();
        await expectAtEdge(rows);
        await clickVisibleControl(
          page,
          preview.getByRole('button', { name: 'Edit Message', exact: true })
        );
        await expect(editor).toBeFocused();
        await expect(editor).toBeInViewport({ ratio: 1 });
      } else if (action === 'held press') {
        const box = await preview.boundingBox();
        const scroller = await rows.evaluateHandle(findThreadScroller);
        const viewport = await scroller.boundingBox();
        await scroller.dispose();
        if (!box || !viewport) throw new Error('Missing preview reply or viewport');
        const x = box.x + box.width / 2;
        const y = Math.min(box.y + box.height / 2, viewport.y + viewport.height - 80);
        expect(
          await preview.evaluate(
            (el, point) => el.contains(document.elementFromPoint(point.x, point.y)),
            { x, y }
          )
        ).toBe(true);
        await page.mouse.move(x, y);
        await page.mouse.down();
        held = true;
      } else {
        await banner.hover();
        await page.mouse.wheel(0, -220);
        await expect.poll(async () => (await readScroll(rows)).gap).toBeGreaterThan(20);
        await settlePaint(page);
        await expect(answer).toBeInViewport({ ratio: 0.5 });
      }
      release();
      await expect
        .poll(async () => Number(await rows.getAttribute('data-thread-count')))
        .toBeGreaterThan(count);
      await settlePaint(page);
      if (action === 'scroll away') {
        await expect(answer).toBeInViewport({ ratio: 0.5 });
        await expect.poll(async () => (await readScroll(rows)).gap).toBeGreaterThan(500);
        await expect(newest).not.toBeInViewport();
      } else if (action === 'edit reply') {
        await expect(editor).toBeFocused();
        await expect(editor).toBeInViewport({ ratio: 1 });
        await expect(newest).not.toBeInViewport();
      } else {
        if (held) {
          await expect(preview).toBeInViewport();
          await expect(newest).not.toBeInViewport();
          await page.mouse.up();
          held = false;
        }
        await expect(newest).toBeInViewport();
        await expectAtEdge(rows);
      }
    } finally {
      release();
      if (held) await page.mouse.up();
    }
  });
}

for (const mode of ['complete', 'empty', 'error', 'targeted'] as const) {
  test(`${mode} opens without a phantom older boundary @webkit`, async ({ page }) => {
    const f = await seed(0);
    const matchesRelations = threadRelations(f.root);
    if (mode === 'error' || mode === 'targeted') {
      await hideOlderEvents(page, f.question);
      const response =
        mode === 'error'
          ? { status: 403, json: { errcode: 'M_FORBIDDEN', error: 'Placeholder history error' } }
          : { status: 200, json: { chunk: [] } };
      await page.route(
        matchesRelations,
        teardownSafe(page, async (route) => {
          await route.fulfill(response);
        })
      );
    }
    await login(page, f);
    const historyResponse =
      mode !== 'empty'
        ? page
            .waitForResponse(
              (response) =>
                matchesRelations(new URL(response.url())) &&
                (mode === 'error' ? response.status() === 403 : response.ok())
            )
            .then((response) => response.finished())
        : undefined;
    // A known-empty thread can settle without fetching relations.
    await Promise.all([
      historyResponse,
      page.goto(
        threadPath(
          f.room,
          mode === 'empty' ? f.empty : f.root,
          mode === 'targeted' ? f.readerReply : undefined
        )
      ),
    ]);
    const visibleRow = row(page, mode === 'empty' ? f.empty : f.readerReply);
    await expect(visibleRow).toBeVisible();
    if (mode === 'complete') await expect(row(page, f.question)).toBeVisible();
    await settlePaint(page);
    if (mode === 'targeted') await expect(visibleRow).toBeInViewport();
    if (mode === 'error') await expect(row(page, f.question)).toHaveCount(0);
    await expect(boundary(page)).toHaveCount(0);
  });
}

type LiveFrame = { type: string; content?: { reply?: string; seq?: number } };
type LiveSync = { rooms?: { join?: Record<string, { ephemeral?: { events?: LiveFrame[] } }> } };

test('live traffic follows the edge, not UI proximity @webkit', async ({ page }) => {
  const f = await seed(3);
  await allowActiveRunsState(homeserver, f.reader.accessToken, f.room);
  await publishActiveRuns(homeserver, f.agent, f.room, [f.root]);
  const otherReply = await f.bot({
    body: 'Placeholder neighboring stream',
    ...threadRelation(f.empty),
    'io.mindroom.stream_status': 'streaming',
  });
  await login(page, f);
  await page.goto(threadPath(f.room, f.root));
  await expect(row(page, f.lastTail!)).toBeVisible();
  const rows = page.locator('[data-thread-count]');
  await expectAtEdge(rows);
  const jump = page.getByRole('button', { name: 'Jump to Latest' });
  const edit = (id: string, text: string) =>
    f.bot({
      body: `* ${text}`,
      'm.new_content': { msgtype: 'm.text', ...tall(text) },
      'm.relates_to': { rel_type: 'm.replace', event_id: id },
    });
  let latest = await f.bot({ body: 'Placeholder live row', ...threadRelation(f.root) });
  await expect(row(page, latest)).toBeVisible();
  const typingStatus = page.getByRole('status').filter({ hasText: 'is typing' });
  /* eslint-disable no-await-in-loop */
  for (const [gap, width] of [
    [30, 1100],
    [60, 1200],
    [85, 1100],
    [140, 1200],
  ] as const) {
    await readScroll(rows, { gap });
    // A neighbor's frame must not give this viewport permission to follow an edit or rewrap.
    const frameReceived = page
      .waitForResponse(async (response) => {
        if (!new URL(response.url()).pathname.endsWith('/sync') || !response.ok()) return false;
        const sync = (await response.json().catch(() => undefined)) as LiveSync | undefined;
        return (
          sync?.rooms?.join?.[f.room]?.ephemeral?.events?.some(
            (event) =>
              event.type === 'io.mindroom.live' &&
              event.content?.reply === otherReply &&
              event.content?.seq === gap
          ) === true
        );
      })
      .then((response) => response.finished());
    const sendFrame = sendLiveReplyFrame(
      homeserver,
      f.room,
      f.agent.accessToken,
      `placeholder-${gap}`,
      {
        reply: otherReply,
        sid: '1761858000123-0a1b2c3d',
        seq: gap,
        md: 'Placeholder frame',
      }
    );
    const [frame] = await Promise.all([sendFrame, frameReceived]);
    expect(frame.ok).toBe(true);
    await setRoomTyping(homeserver, f.room, f.agent, true);
    await expect(typingStatus).toBeVisible();
    await settlePaint(page);
    await edit(latest, `Placeholder longer edit ${gap}`);
    await expect(row(page, latest)).toContainText(`Placeholder longer edit ${gap}`);
    await settlePaint(page);
    expect((await readScroll(rows)).gap).toBeGreaterThanOrEqual(gap - 2);
    // Leave the edited answer visible: a new agent reply in the same turn would fold the
    // old answer out and physically clamp the bottom, unrelated to follow ownership.
    await f.human({ body: `Placeholder next question ${gap}`, ...threadRelation(f.root) });
    latest = await f.bot({ body: `Placeholder arrival ${gap}`, ...threadRelation(f.root) });
    await setRoomTyping(homeserver, f.room, f.agent, false);
    await expect(row(page, latest)).toBeAttached();
    await expect(typingStatus).toHaveCount(0);
    expect((await readScroll(rows)).gap).toBeGreaterThanOrEqual(gap - 2);
    await page.setViewportSize({ width, height: 760 });
    await settlePaint(page);
    expect((await readScroll(rows)).gap).toBeGreaterThanOrEqual(gap - 2);
  }
  /* eslint-enable no-await-in-loop */
  await jump.click();
  await expectAtEdge(rows);
  // End the explicit Jump to Latest ownership, then return with an ordinary scroll.
  await readScroll(rows, { gap: 140 });
  await expect.poll(async () => (await readScroll(rows)).gap).toBe(140);
  const column = await rows.evaluate((inner) => {
    const bounds = inner.getBoundingClientRect();
    return { x: bounds.left + bounds.width / 2, y: window.innerHeight / 2 };
  });
  await page.mouse.move(column.x, column.y);
  await page.mouse.wheel(0, 600);
  await expectAtEdge(rows);
  await settlePaint(page);
  await f.human({
    body: 'Placeholder new question after returning to the edge',
    ...threadRelation(f.root),
  });
  const atEdge = await f.bot({
    ...tall('Placeholder latest at the edge'),
    ...threadRelation(f.root),
  });
  await expect(row(page, atEdge)).toBeAttached();
  await expectAtEdge(rows);
});

test('room rows and thread-only activity do not pin a nearby reader @webkit', async ({ page }) => {
  const f = await seed(4);
  await login(page, f, 'classic');
  await page.goto(`/home/${encodeURIComponent(f.room)}`);
  const roomRows = page.locator('[data-testid="room-virtual-inner"]');
  await expect(roomRows.getByText('Placeholder empty root', { exact: true })).toBeInViewport();
  await expectAtEdge(roomRows);
  /* eslint-disable no-await-in-loop */
  for (const gap of [60, 140]) {
    expect((await readScroll(roomRows, { gap })).gap).toBe(gap);
    for (const [arrival, relation] of [
      ['thread-only activity', threadRelation(f.empty)],
      ['main room arrival', {}],
    ] as const) {
      const body = `Placeholder ${arrival} ${gap}`;
      await f.bot({ body, ...relation });
      await expect(roomRows.getByText(body, { exact: true })).toBeAttached();
      await settlePaint(page);
      expect((await readScroll(roomRows)).gap).toBeGreaterThanOrEqual(gap - 2);
    }
  }
  /* eslint-enable no-await-in-loop */
});
