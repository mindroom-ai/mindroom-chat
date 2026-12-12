import { expect, test, type Page, type Route } from '@playwright/test';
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
  sendRoomMessage,
} from '../helpers/matrix';
import { blockWebKitServiceWorkers } from '../helpers/webkit';
import { getThreadSummaryCacheDbName } from '../helpers/storage';

test.use({ ...blockWebKitServiceWorkers, viewport: { width: 1200, height: 760 } });
test.setTimeout(90_000);

const row = (page: Page, id: string) =>
  page.locator(`[data-thread-count] [data-message-id=${JSON.stringify(id)}]`);
const boundary = (page: Page) =>
  page
    .locator('[data-thread-count]')
    .getByRole('button', { name: /^(Loading…|Loading\.\.\.|Load Older Messages)$/i });
const path = (room: string, root: string, target?: string) =>
  `/home/${encodeURIComponent(room)}${target ? `/${encodeURIComponent(target)}` : ''}?threadId=${encodeURIComponent(root)}`;
const relation = (root: string) => ({
  'm.relates_to': {
    rel_type: 'm.thread',
    event_id: root,
    is_falling_back: true,
    'm.in_reply_to': { event_id: root },
  },
});
const tall = (body: string) => ({
  body,
  format: 'org.matrix.custom.html',
  formatted_body: `<p>${body}</p><pre><code>${'placeholder\n'.repeat(14)}</code></pre>`,
});

const seed = async (tailLength: number, withOlder = false) => {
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
  const older = withOlder
    ? await human({ ...tall('Placeholder older reply'), ...relation(root) })
    : undefined;
  const question = await human({ body: 'Placeholder question', ...relation(root) });
  const progress: string[] = [];
  for (const body of [
    'Placeholder progress A',
    'Placeholder progress B',
    'Placeholder progress C',
  ]) {
    // eslint-disable-next-line no-await-in-loop
    progress.push(await bot({ body, ...relation(root) }));
  }
  const answer = await bot({
    body: 'Placeholder answer',
    ...relation(root),
  });
  const readerReply = await human({ body: 'Placeholder reader reply', ...relation(root) });
  const tail: string[] = [];
  for (let i = 0; i < tailLength; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    tail.push(await human({ ...tall(`Placeholder tail ${i}`), ...relation(root) }));
  }
  const empty = await human({ body: 'Placeholder empty root' });
  return {
    reader,
    agent,
    room,
    root,
    older,
    question,
    progress,
    answer,
    readerReply,
    tail,
    empty,
    human,
    bot,
  };
};
type Fixture = Awaited<ReturnType<typeof seed>>;

const login = async (
  page: Page,
  { reader, room }: Fixture,
  viewMode: 'threaded' | 'classic' = 'threaded'
) => {
  await loginWithPassword(page, {
    homeserver,
    username: reader.username,
    password: reader.password,
  });
  await seedRoomOverviewState({ page, roomId: room, userId: reader.userId, viewMode });
};

const threadRelations = (root: string) => (url: URL) => {
  const relationPath = decodeURIComponent(url.pathname).split('/relations/')[1];
  return (
    relationPath === root ||
    relationPath === `${root}/m.thread` ||
    relationPath === `${root}/m.thread/m.room.message`
  );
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
      if (
        !page.isClosed() &&
        !(
          tearingDown.has(page) &&
          error instanceof Error &&
          /Response has been disposed|Target page, context or browser has been closed/.test(
            error.message
          )
        )
      )
        throw error;
    }
  };

/** Filter just the withheld synthetic events, leaving the root's bundled count intact. */
const hideOlderEvents = (page: Page, ...ids: (string | undefined)[]) =>
  page.route(
    /\/_matrix\/client\/.*\/(sync|messages|context|threads)([/?]|$)/,
    teardownSafe(page, async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/sync')) url.searchParams.set('timeout', '500');
      const response = await route.fetch({ url: url.href });
      await route.fulfill({
        response,
        json: JSON.parse(
          JSON.stringify(await response.json(), (_, value) =>
            Array.isArray(value)
              ? value.filter((event) => !event?.event_id || !ids.includes(event.event_id as string))
              : value
          )
        ) as unknown,
      });
    })
  );

const settlePaint = (page: Page) =>
  page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );

const sampleFoldFrames = (page: Page, { readerReply, answer }: Fixture) =>
  row(page, readerReply).evaluateHandle((element, answerId) => {
    const inner = element.closest('[data-thread-count]');
    let scroll = element.parentElement;
    while (scroll && !/^(auto|scroll)$/.test(getComputedStyle(scroll).overflowY))
      scroll = scroll.parentElement;
    if (!inner || !scroll) throw new Error('Missing thread scroller');
    const scroller = scroll;
    const measure = () => {
      const scrollTop = scroller.getBoundingClientRect().top;
      const reader = inner.querySelector(
        `[data-message-id=${JSON.stringify(element.getAttribute('data-message-id'))}]`
      );
      const answer = inner.querySelector(`[data-message-id=${JSON.stringify(answerId)}]`);
      const folded = !!inner.querySelector('[data-turn-break] button[aria-expanded="false"]');
      return {
        folded,
        y: reader && reader.getBoundingClientRect().top - scrollTop,
        answerBottom: answer && answer.getBoundingClientRect().bottom - scrollTop,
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
  }, answer);

const readScroll = (
  page: Page,
  target?: { eventId: string; offset: number } | { gap: number },
  rows = '[data-thread-count]'
) =>
  page.locator(rows).evaluate((inner, where) => {
    let scroll = inner.parentElement;
    while (scroll && !/^(auto|scroll)$/.test(getComputedStyle(scroll).overflowY))
      scroll = scroll.parentElement;
    if (!scroll) throw new Error('Missing thread scroller');
    if (where) {
      scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
      if ('gap' in where) scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight - where.gap;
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
  }, target);

/** Delay delivery of real thread cursor reads, not the IndexedDB operations themselves. */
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
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    window.addEventListener('release-placeholder-cache', release, { once: true });
    const openCursor = IDBIndex.prototype.openCursor;
    const completion = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, 'oncomplete')!;
    IDBIndex.prototype.openCursor = function (range, direction) {
      const transaction = this.objectStore.transaction;
      if (
        this.name === 'by_scope_ts' &&
        transaction.mode === 'readonly' &&
        range instanceof IDBKeyRange &&
        range.lower?.[1] === scope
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
      return openCursor.call(this, range, direction);
    };
  }, root);
  return () => page.evaluate(() => window.dispatchEvent(new Event('release-placeholder-cache')));
};

for (const source of ['relations', 'cache'] as const) {
  test(`staged ${source}: folding keeps the visible reply stationary @webkit`, async ({ page }) => {
    const f = await seed(source === 'cache' ? 11 : 2, source === 'relations');
    await hideOlderEvents(page, f.question, f.older);
    let releaseNetwork!: () => void;
    const heldNetwork = new Promise<void>((resolve) => {
      releaseNetwork = resolve;
    });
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
            json: { ...json, chunk: json.chunk.filter((event) => event.event_id !== f.question) },
          });
        }
      })
    );
    await login(page, f);
    const releaseCache = source === 'cache' ? await holdThreadCache(page, f) : undefined;
    await page.goto(path(f.room, f.root));
    try {
      const reply = row(page, f.readerReply);
      if (source === 'relations') {
        await expect.poll(() => held).toBe(true);
      } else {
        await expect(page.locator('html')).toHaveAttribute('data-placeholder-cache-held', 'true');
      }
      // Scroll before the staged update. Position the top inside a progress row, so the row
      // core would anchor to goes away; the reader's reply below the fold is already visible.
      await expect(page.locator('[data-thread-count]')).toBeAttached();
      await readScroll(page, { gap: 1e9 });
      await expect(row(page, f.progress[1]!)).toBeAttached();
      if (source === 'cache') await readScroll(page, { eventId: f.progress[1]!, offset: 15 });
      if (source === 'relations') {
        const chip = boundary(page);
        await expect(chip).toBeDisabled();
        expect((await readScroll(page)).top).toBe(0);
        const root = await row(page, f.root).boundingBox();
        const line = await chip.boundingBox();
        const first = await row(page, f.progress[0]!).boundingBox();
        expect(line!.y).toBeGreaterThan(root!.y);
        expect(line!.y + line!.height).toBeLessThanOrEqual(first!.y + 1);
      }
      await expect(reply).toBeInViewport({ ratio: 1 });
      await expect(row(page, f.question)).toHaveCount(0);
      if (source === 'cache') expect((await readScroll(page)).gap).toBeGreaterThan(1500);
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
      if (source === 'cache') expect((await readScroll(page)).gap).toBeGreaterThan(1500);
      await expect(boundary(page)).toHaveCount(0);
    } finally {
      releaseNetwork();
    }
  });
}

for (const mode of ['complete', 'empty', 'error', 'targeted'] as const) {
  test(`${mode} opens without a phantom older boundary @webkit`, async ({ page }) => {
    const f = await seed(0);
    const matchesRelations = threadRelations(f.root);
    if (mode === 'error' || mode === 'targeted') {
      await hideOlderEvents(page, f.question);
      await page.route(
        matchesRelations,
        teardownSafe(page, async (route) => {
          await route.fulfill({
            status: mode === 'error' ? 403 : 200,
            json:
              mode === 'error'
                ? { errcode: 'M_FORBIDDEN', error: 'Placeholder history error' }
                : { chunk: [] },
          });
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
        path(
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
    ...relation(f.empty),
    'io.mindroom.stream_status': 'streaming',
  });
  await login(page, f);
  await page.goto(path(f.room, f.root));
  await expect(row(page, f.tail.at(-1)!)).toBeVisible();
  await expect.poll(async () => (await readScroll(page)).gap).toBeLessThanOrEqual(2);
  const jump = page.getByRole('button', { name: 'Jump to Latest' });
  const typing = (value: boolean) =>
    matrixFetch(
      homeserver,
      `/rooms/${encodeURIComponent(f.room)}/typing/${encodeURIComponent(f.agent.userId)}`,
      {
        method: 'PUT',
        accessToken: f.agent.accessToken,
        body: JSON.stringify({ typing: value, timeout: 30_000 }),
      }
    );
  const edit = (id: string, text: string) =>
    f.bot({
      body: `* ${text}`,
      'm.new_content': { msgtype: 'm.text', ...tall(text) },
      'm.relates_to': { rel_type: 'm.replace', event_id: id },
    });
  let latest = await f.bot({ body: 'Placeholder live row', ...relation(f.root) });
  await expect(row(page, latest)).toBeVisible();
  for (const gap of [30, 60, 85, 140]) {
    // eslint-disable-next-line no-await-in-loop
    await readScroll(page, { gap });
    const old = latest;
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
    const sendFrame = fetch(
      `${homeserver}/_matrix/client/unstable/org.matrix.msc2477/rooms/${encodeURIComponent(f.room)}/ephemeral/io.mindroom.live/placeholder-${gap}`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${f.agent.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          v: 1,
          reply: otherReply,
          sid: '1761858000123-0a1b2c3d',
          seq: gap,
          snapshot: {
            md: 'Placeholder frame',
            reasoning: '',
            tools: [],
            status: 'streaming',
            activity: '',
          },
        }),
      }
    );
    // eslint-disable-next-line no-await-in-loop
    const [frame] = await Promise.all([sendFrame, frameReceived]);
    expect(frame.ok).toBe(true);
    // eslint-disable-next-line no-await-in-loop
    await typing(true);
    // eslint-disable-next-line no-await-in-loop
    await expect(page.getByRole('status').filter({ hasText: 'is typing' })).toBeVisible();
    // eslint-disable-next-line no-await-in-loop
    await settlePaint(page);
    // eslint-disable-next-line no-await-in-loop
    await edit(old, `Placeholder longer edit ${gap}`);
    // eslint-disable-next-line no-await-in-loop
    await expect(row(page, old)).toContainText(`Placeholder longer edit ${gap}`);
    // eslint-disable-next-line no-await-in-loop
    await settlePaint(page);
    // eslint-disable-next-line no-await-in-loop
    expect((await readScroll(page)).gap).toBeGreaterThanOrEqual(gap - 2);
    // Leave the edited answer visible: a new agent reply in the same turn would fold the
    // old answer out and physically clamp the bottom, unrelated to follow ownership.
    // eslint-disable-next-line no-await-in-loop
    await f.human({ body: `Placeholder next question ${gap}`, ...relation(f.root) });
    // eslint-disable-next-line no-await-in-loop
    latest = await f.bot({ body: `Placeholder arrival ${gap}`, ...relation(f.root) });
    // eslint-disable-next-line no-await-in-loop
    await typing(false);
    // eslint-disable-next-line no-await-in-loop
    await expect(row(page, latest)).toBeAttached();
    // eslint-disable-next-line no-await-in-loop
    await expect(page.getByRole('status').filter({ hasText: 'is typing' })).toHaveCount(0);
    // eslint-disable-next-line no-await-in-loop
    expect((await readScroll(page)).gap).toBeGreaterThanOrEqual(gap - 2);
    // eslint-disable-next-line no-await-in-loop
    await page.setViewportSize({ width: gap === 30 || gap === 85 ? 1100 : 1200, height: 760 });
    // eslint-disable-next-line no-await-in-loop
    await settlePaint(page);
    // eslint-disable-next-line no-await-in-loop
    expect((await readScroll(page)).gap).toBeGreaterThanOrEqual(gap - 2);
  }
  await jump.click();
  await expect.poll(async () => (await readScroll(page)).gap).toBeLessThanOrEqual(2);
  // End the explicit Jump to Latest ownership, then return with an ordinary scroll.
  await readScroll(page, { gap: 140 });
  await expect.poll(async () => (await readScroll(page)).gap).toBe(140);
  const column = await page.locator('[data-thread-count]').evaluate((inner) => {
    const bounds = inner.getBoundingClientRect();
    return { x: bounds.left + bounds.width / 2, y: window.innerHeight / 2 };
  });
  await page.mouse.move(column.x, column.y);
  await page.mouse.wheel(0, 600);
  await expect.poll(async () => (await readScroll(page)).gap).toBeLessThanOrEqual(2);
  await settlePaint(page);
  await f.human({
    body: 'Placeholder new question after returning to the edge',
    ...relation(f.root),
  });
  const atEdge = await f.bot({ ...tall('Placeholder latest at the edge'), ...relation(f.root) });
  await expect(row(page, atEdge)).toBeAttached();
  await expect.poll(async () => (await readScroll(page)).gap).toBeLessThanOrEqual(2);
});

test('room rows and thread-only activity do not pin a nearby reader @webkit', async ({ page }) => {
  const f = await seed(4);
  await login(page, f, 'classic');
  await page.goto(`/home/${encodeURIComponent(f.room)}`);
  const rows = '[data-testid="room-virtual-inner"]';
  const roomRows = page.locator(rows);
  const viewport = (gap?: number) =>
    readScroll(page, gap === undefined ? undefined : { gap }, rows);
  await expect(roomRows.getByText('Placeholder empty root', { exact: true })).toBeInViewport();
  await expect.poll(async () => (await viewport()).gap).toBeLessThanOrEqual(2);
  for (const gap of [60, 140]) {
    // eslint-disable-next-line no-await-in-loop
    expect((await viewport(gap)).gap).toBe(gap);
    const reply = `Placeholder thread-only activity ${gap}`;
    // eslint-disable-next-line no-await-in-loop
    await f.bot({ body: reply, ...relation(f.empty) });
    // eslint-disable-next-line no-await-in-loop
    await expect(roomRows.getByText(reply, { exact: true })).toBeAttached();
    // eslint-disable-next-line no-await-in-loop
    await settlePaint(page);
    // eslint-disable-next-line no-await-in-loop
    expect((await viewport()).gap).toBeGreaterThanOrEqual(gap - 2);
    const message = `Placeholder main room arrival ${gap}`;
    // eslint-disable-next-line no-await-in-loop
    await f.bot({ body: message });
    // eslint-disable-next-line no-await-in-loop
    await expect(roomRows.getByText(message, { exact: true })).toBeAttached();
    // eslint-disable-next-line no-await-in-loop
    await settlePaint(page);
    // eslint-disable-next-line no-await-in-loop
    expect((await viewport()).gap).toBeGreaterThanOrEqual(gap - 2);
  }
});
