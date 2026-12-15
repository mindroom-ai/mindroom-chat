import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import type { CachedMetaRecord } from '../../src/app/event-store/cache/db/cacheStoreSchema';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import { replyRow, seedEncryptedThreads } from '../helpers/encryptedThreads';
import {
  createPrivateRoom,
  joinRoom,
  matrixFetch,
  registerAgentAccount,
  sendRoomMessage,
  sendStateEvent,
} from '../helpers/matrix';
import { readJoinedRoomFromSavedSync } from '../helpers/storage';

const LIST = '[data-all-threads-layer="threads"]:not([aria-hidden]) [data-space-threads-list]';
const LOCATION = '__allThreadsLocation|__allThreads';
const SHOTS = process.env.ALL_THREADS_REOPEN_SHOTS;
const PASSWORD = 'synthetic-thread-reopen';
const REPLIES = [37, 34];
const TOTAL = REPLIES.reduce((sum, size) => sum + size + 1, 0);

type Frame = {
  count: string | null;
  toolbar: string | undefined;
  keys: string[];
  cards: string[];
  previews: (string | undefined)[];
  badges: string[];
  sections: string[];
  offset: number;
  width: number;
  scrollTop: number;
};

type CountSample = { text: string; label: string; width: number };

// Record browser frames, not polling samples. A count and a card in the same frame are the
// first usable list even if later responses rapidly hide an incomplete first paint.
function recordFrames(selector: string) {
  const frames: Frame[] = [];
  const counts: CountSample[] = [];
  Object.assign(window, { reopenFrames: frames, reopenCounts: counts });

  const sample = () => {
    const count = document.querySelector<HTMLElement>(
      '[data-all-threads-layer="threads"]:not([aria-hidden]) [data-thread-count]'
    );
    const toolbar =
      count && count.getBoundingClientRect().width > 0 ? count.innerText.trim() : undefined;
    if (count && !frames.length && toolbar !== undefined) {
      counts.push({
        text: toolbar,
        label: count.getAttribute('aria-label') ?? '',
        width: count.getBoundingClientRect().width,
      });
    }
    const list = document.querySelector(selector);
    if (
      list &&
      getComputedStyle(list).opacity !== '0' &&
      getComputedStyle(list).visibility === 'visible'
    ) {
      const { top, bottom, width } = list.getBoundingClientRect();
      const cards = [...list.querySelectorAll<HTMLElement>('[data-thread-root-id]')].filter(
        (card) => {
          const rect = card.getBoundingClientRect();
          return rect.height > 0 && rect.bottom > top && rect.top < bottom;
        }
      );
      if (cards.length) {
        const frame = {
          count: list.getAttribute('data-compact-card-count'),
          toolbar,
          keys: cards.map((card) => card.dataset.threadRootId!),
          cards: cards.map((card) => card.innerText.replace(/\s+/g, ' ').trim()),
          previews: cards.map(
            (card) => card.querySelector<HTMLElement>('[data-compact-card-preview]')?.innerText
          ),
          badges: cards.map((card) =>
            [
              card.dataset.threadUnread,
              card.dataset.attentionState,
              !!card.querySelector('[data-compact-card-resolved-badge]'),
              card.querySelector('[data-space-thread-room-badge]')?.textContent,
            ].join(':')
          ),
          sections: [...list.querySelectorAll('[data-compact-section]')].map(
            (section) => `${section.getAttribute('data-compact-section')}:${section.textContent}`
          ),
          scrollTop: Math.round(list.scrollTop),
          width: Math.round(width),
          offset: Math.round(cards[0]!.getBoundingClientRect().top - top),
        };
        if (JSON.stringify(frame) !== JSON.stringify(frames.at(-1))) frames.push(frame);
      }
    }
    requestAnimationFrame(sample);
  };
  requestAnimationFrame(sample);
}

const readFrames = (page: Page) =>
  page.evaluate(() => (window as unknown as { reopenFrames: Frame[] }).reopenFrames);

const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

const readCache = (page: Page, key?: string) =>
  page.evaluate(async (metaKey) => {
    const { name } =
      (await indexedDB.databases()).find(({ name }) => name?.includes('mindroom-cache')) ?? {};
    if (!name) return undefined;
    const result = <T>(request: IDBRequest<T>) =>
      new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    const db = await result(indexedDB.open(name));
    try {
      if (metaKey?.endsWith('|__allThreads:')) {
        const range = IDBKeyRange.bound(metaKey, `${metaKey}\uffff`);
        const rows = await result<CachedMetaRecord[]>(
          db.transaction('meta').objectStore('meta').getAll(range)
        );
        return { facts: rows.flatMap((row) => row.fact ?? []) };
      }
      if (metaKey) {
        const row = await result(db.transaction('meta').objectStore('meta').get(metaKey));
        return { row: row as CachedMetaRecord | undefined };
      }
      const stores = Array.from(db.objectStoreNames);
      const tx = db.transaction(stores);
      const rows = await Promise.all(stores.map((store) => result(tx.objectStore(store).getAll())));
      return { text: JSON.stringify(rows) };
    } finally {
      db.close();
    }
  }, key);

const readCheckpointRow = async (page: Page, key: string) => (await readCache(page, key))?.row;

const holdMatrix = async (context: BrowserContext) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const gate = { release, requests: 0, responses: 0 };
  context.on('response', (response) => {
    if (new URL(response.url()).origin === HOMESERVER) gate.responses += 1;
  });
  await context.route(
    (url) => url.origin === HOMESERVER,
    async (route) => {
      gate.requests += 1;
      await held;
      await route.continue().catch(() => undefined);
    }
  );
  return gate;
};

const openCold = async (context: BrowserContext) => {
  const cold = await context.newPage();
  await cold.addInitScript(recordFrames, LIST);
  await cold.goto('/threads/');
  await expect
    .poll(async () => (await readFrames(cold)).length, { timeout: 15_000 })
    .toBeGreaterThan(0);
  return cold;
};

const tagThread = (reader: DisposableUser, roomId: string, rootId: string, name: string) =>
  sendStateEvent(
    HOMESERVER,
    reader.accessToken,
    roomId,
    'com.mindroom.thread.tags',
    JSON.stringify([rootId, name]),
    { set_by: reader.userId, set_at: new Date().toISOString() }
  );

const afterPaint = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  );

test.use({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
  reducedMotion: 'reduce',
  serviceWorkers: 'block',
});

test(
  'phone: All threads cold reopens at the last usable frame before Matrix responds',
  { tag: '@webkit' },
  async ({ page, context }) => {
    test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
    test.setTimeout(180_000);
    const reader = await registerDisposableUser(
      `reopen_reader_${Date.now().toString(36)}`,
      PASSWORD
    );
    const agent = await registerAgentAccount(HOMESERVER, 'orchard');
    await matrixFetch(HOMESERVER, `/profile/${encodeURIComponent(agent.userId)}/displayname`, {
      method: 'PUT',
      accessToken: agent.accessToken,
      body: JSON.stringify({ displayname: 'Orchard Helper' }),
    });
    const fixtures = new Map<string, { roomId: string; title: string }>();
    const send = (roomId: string, body: string, rootId?: string) =>
      sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
        msgtype: 'm.text',
        body,
        ...(rootId && {
          'm.relates_to': {
            rel_type: 'm.thread',
            event_id: rootId,
            is_falling_back: true,
            'm.in_reply_to': { event_id: rootId },
          },
        }),
      });
    const rooms = await Promise.all(
      REPLIES.map(async (size, roomIndex) => {
        const roomName = ['Orchard Workshop', 'Meadow Workshop'][roomIndex]!;
        const roomId = await createPrivateRoom(HOMESERVER, reader.accessToken, {
          name: roomName,
          invite: [agent.userId],
        });
        await joinRoom(HOMESERVER, agent.accessToken, roomId);
        await Promise.all(
          Array.from({ length: size }, async (_, index) => {
            const title = `${roomName}: seed tray ${index + 1}`;
            const rootId = await send(roomId, title);
            fixtures.set(rootId, { roomId, title });
            await send(roomId, `Label the garden stakes for row ${index + 1}.`, rootId);
            await tagThread(reader, roomId, rootId, 'planting');
            if (index < 2) await tagThread(reader, roomId, rootId, 'resolved');
          })
        );
        const title = `${roomName}: check the potting bench`;
        fixtures.set(await send(roomId, title), { roomId, title });
        return roomId;
      })
    );

    await page.addInitScript((userId) => {
      localStorage.setItem(
        `compactRoomSections:${userId}`,
        JSON.stringify({ v: 3, on: true, folded: [] })
      );
    }, reader.userId);
    await page.goto('/threads/');
    await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
    await expect(page).toHaveURL(/\/threads\//);
    const list = page.locator(LIST);
    await expect(list).toHaveAttribute('data-compact-card-count', String(TOTAL), {
      timeout: 60_000,
    });
    await expect(list.locator('[data-compact-section="done"]')).toHaveText(/Done · 4/);
    await page.evaluate(recordFrames, LIST);
    await list.evaluate((view) => {
      view.scrollTop = 2500;
    });
    await expect.poll(async () => (await readFrames(page)).at(-1)?.cards[0]).toContain('planting');
    await Promise.all(
      rooms.map((roomId) =>
        expect.poll(() => readJoinedRoomFromSavedSync(page, roomId)).toBeDefined()
      )
    );
    const warm = (await readFrames(page)).at(-1)!;
    expect(warm.keys.length).toBeGreaterThan(1);
    expect(warm.scrollTop).toBeGreaterThan(2000);
    await expect
      .poll(async () => (await readCheckpointRow(page, LOCATION))?.allThreads?.location)
      .toMatchObject({
        scrollTop: warm.scrollTop,
        anchors: warm.keys.map((rootId) => ({ rootId })),
      });
    await shot(page, 'warm');
    const savedPosition = await readCheckpointRow(page, LOCATION);
    await test.info().attach('saved-position', {
      body: JSON.stringify(savedPosition ?? null),
      contentType: 'application/json',
    });
    await page.close();

    const gate = await holdMatrix(context);
    try {
      const cold = await openCold(context);
      const first = (await readFrames(cold))[0]!;
      const counts = await cold.evaluate(
        () => (window as unknown as { reopenCounts: CountSample[] }).reopenCounts
      );
      expect(counts.at(-1)?.text).toBe(String(TOTAL));
      for (const count of counts) {
        expect(['…', String(TOTAL)]).toContain(count.text);
        expect(count.label).not.toMatch(/\b0 threads/);
        expect(count.width).toBe(counts.at(-1)?.width);
      }
      await shot(cold, 'cold');
      await test.info().attach('first-frame', {
        body: JSON.stringify({ warm, first }, null, 2),
        contentType: 'application/json',
      });
      expect(first.scrollTop, `saved offset near ${warm.scrollTop}`).toBeGreaterThan(2000);
      expect(first.count).toBe(warm.count);
      expect(first.keys).toEqual(warm.keys);
      expect(first.cards).toEqual(warm.cards);
      expect(first.badges).toEqual(warm.badges);
      expect(first.sections).toEqual(warm.sections);
      expect(Math.abs(first.offset - warm.offset)).toBeLessThanOrEqual(2);
      const target = warm.keys[3]!;
      // Touch the visible frame without Playwright's locator auto-scroll.
      const card = (await cold.locator(`${LIST} [data-thread-root-id="${target}"]`).boundingBox())!;
      await cold.touchscreen.tap(card.x + card.width / 2, card.y + card.height / 2);
      await expect(cold.locator('[data-thread-context-root-title]')).toHaveText(
        fixtures.get(target)!.title
      );
      await shot(cold, 'offline-thread');
      await cold
        .locator('[data-thread-context-banner]')
        .getByRole('button', { name: 'Back' })
        .tap();
      await expect(cold).toHaveURL(/\/threads\//);
      await expect(cold.locator(LIST)).toBeVisible();
      await afterPaint(cold);
      const beforeRefresh = await readFrames(cold);
      const returned = beforeRefresh.at(-1)!;
      await test.info().attach('offline-return', {
        body: JSON.stringify(beforeRefresh, null, 2),
        contentType: 'application/json',
      });
      expect(beforeRefresh.map(({ width }) => width)).toEqual(beforeRefresh.map(() => first.width));
      expect(returned.keys).toEqual(first.keys);
      expect(Math.abs(returned.offset - first.offset)).toBeLessThanOrEqual(2);
      expect(gate.requests).toBeGreaterThan(0);
      expect(gate.responses).toBe(0);
      const replied = Promise.all(
        rooms.map((roomId) =>
          cold.waitForResponse((response) => {
            const url = new URL(response.url());
            return (
              response.ok() &&
              url.origin === HOMESERVER &&
              url.searchParams.get('include') !== 'participated' &&
              decodeURIComponent(url.pathname).endsWith(`/rooms/${roomId}/threads`)
            );
          })
        )
      );
      gate.release();
      await replied;
      await expect(cold.locator(LIST)).toHaveAttribute('data-compact-card-count', String(TOTAL));
      await cold.waitForTimeout(2_000);
      const frames = await readFrames(cold);
      await test.info().attach('frame-transitions', {
        body: JSON.stringify({ warm, frames }, null, 2),
        contentType: 'application/json',
      });
      expect([...new Set(frames.map(({ count }) => count))]).toEqual([warm.count]);
      const refreshFrames = frames.slice(beforeRefresh.length - 1);
      expect(refreshFrames.map(({ keys }) => keys)).toEqual(refreshFrames.map(() => returned.keys));
      expect(frames.at(-1)?.sections).toEqual(returned.sections);
      expect(Math.abs(frames.at(-1)!.offset - returned.offset)).toBeLessThanOrEqual(2);
      await shot(cold, 'unchanged-refresh');
      await tagThread(reader, fixtures.get(target)!.roomId, target, 'resolved');
      await expect(cold.locator(`${LIST} [data-compact-section="done"]`)).toHaveText(/Done · 5/);
      const standalone = await send(rooms[0]!, 'New orchard notebook for tomorrow');
      await expect(cold.locator(LIST)).toHaveAttribute(
        'data-compact-card-count',
        String(TOTAL + 1)
      );
      await cold.locator(LIST).evaluate((view) => {
        view.scrollTop = 0;
      });
      await expect(
        cold.getByText('New orchard notebook for tomorrow', { exact: true })
      ).toBeVisible();
      await expect
        .poll(
          async () =>
            (await readCheckpointRow(cold, `${rooms[0]!}|__allThreads:${standalone}`))?.fact?.id
        )
        .toBe(standalone);
      await shot(cold, 'changed-refresh');
    } finally {
      gate.release();
    }
  }
);

const QUERY = 'tealorchid';

const threadToolbar = (page: Page) => page.getByRole('toolbar', { name: 'Thread filters' });
const threadSearch = (page: Page) => threadToolbar(page).locator('[data-search-input]');

test.describe('Encrypted All threads', () => {
  test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

  test('cold reopens a committed Megolm search before sync', async ({ page, context }) => {
    test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
    test.setTimeout(180_000);
    const reader = await registerDisposableUser(`sealed_${Date.now().toString(36)}`, PASSWORD);
    const { rows, roomId } = await seedEncryptedThreads(page, reader, QUERY);
    const hits = rows
      .filter(({ root, reply }) => root.includes(QUERY) || reply.includes(QUERY))
      .reverse();
    const total = String(hits.length);

    const list = page.locator(LIST);
    await page.evaluate(() => {
      history.pushState(null, '', '/threads/');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    const catalogue = () => readCache(page, `${roomId}|__allThreads:`);
    await expect
      .poll(async () => (await catalogue())?.facts?.filter((fact) => fact.replyId).length)
      .toBe(rows.length);
    // The next online session saves a recent sync rather than the one at login, before seeding.
    await page.reload();
    await expect(list).toHaveAttribute('data-compact-card-count', String(rows.length));
    await threadToolbar(page).getByRole('button', { name: 'Search threads', exact: true }).click();
    await threadSearch(page).fill(QUERY);
    await expect(list).toHaveAttribute('data-compact-card-count', total);
    await page.evaluate(recordFrames, LIST);
    await list.evaluate((view) => {
      view.scrollTop = ((view.scrollHeight - view.clientHeight) * 2) / 3;
    });
    const position = async () => (await readCheckpointRow(page, LOCATION))?.allThreads?.location;
    await expect.poll(async () => (await position())?.scrollTop).toBeGreaterThan(0);

    const savedSync = () => readJoinedRoomFromSavedSync(page, roomId);
    const tail = rows.at(-1)!.replyId;
    await expect.poll(async () => JSON.stringify((await savedSync())?.timeline)).toContain(tail);
    const sync = await savedSync();
    // Receipts can still name old IDs. Only the timeline can supply their encrypted messages.
    const timeline = JSON.stringify(sync?.timeline);
    const cache = (await readCache(page))?.text;
    expect(cache?.includes(rows[0]!.id)).toBe(true);
    const plaintext = /LarkspurPod|CitrineBud|tealorchid/i;
    expect(plaintext.test(`${cache}${JSON.stringify(sync)}`), 'plaintext at rest').toBe(false);
    // The search preference itself is intentionally stored, not the bodies that matched it.
    const stored = await page.evaluate((user) => {
      const key = `mindroom.roomThreadFilter:${encodeURIComponent(user)}:all-threads`;
      return {
        filter: JSON.parse(localStorage.getItem(key) ?? '{}') as unknown,
        leaked: /LarkspurPod|CitrineBud/i.test(JSON.stringify(localStorage)),
      };
    }, reader.userId);
    expect(stored).toMatchObject({ filter: { freeText: QUERY }, leaked: false });
    expect((await catalogue())?.facts?.some((fact) => fact.presentation)).toBe(false);

    const anchors = (await position())!.anchors.map(({ rootId }) => rootId);
    // Neither of the oldest hits (one of each kind) can be recovered from sync or the viewport.
    for (const { id, replyId } of rows.slice(0, 2)) {
      expect(anchors).not.toContain(id);
      expect(timeline.includes(id) || timeline.includes(replyId)).toBe(false);
    }
    await afterPaint(page);
    const warm = (await readFrames(page)).at(-1)!;
    const start = hits.findIndex(({ id }) => id === warm.keys[0]);
    expect(start).toBeGreaterThan(0);
    expect(warm.keys.length).toBeGreaterThan(2);
    const visible = hits.slice(start, start + warm.keys.length);
    const target = visible[Math.floor(visible.length / 2)]!;
    expect(anchors).toContain(target.id);
    expect(timeline.includes(target.id) || timeline.includes(target.replyId)).toBe(false);
    const checkView = (frame: Frame) => {
      expect(frame.toolbar).toBe(total);
      expect(frame.count).toBe(total);
      expect(frame.keys).toEqual(visible.map(({ id }) => id));
      expect(Math.abs(frame.offset - warm.offset)).toBeLessThanOrEqual(2);
      visible.forEach(({ root, reply }, index) => {
        expect(frame.cards[index]).toContain(root);
        expect(frame.previews[index]).toContain(reply);
      });
    };
    checkView(warm);
    await page.close();

    const gate = await holdMatrix(context);
    try {
      const cold = await openCold(context);
      checkView((await readFrames(cold))[0]!);
      await expect(threadSearch(cold)).toBeVisible();
      await expect(threadSearch(cold)).toHaveValue(QUERY);
      await expect(threadSearch(cold)).not.toBeFocused();
      const card = cold.locator(`${LIST} [data-thread-root-id="${target.id}"]`);
      await card.click();
      const banner = cold.locator('[data-thread-context-banner]');
      await expect(banner).toContainText(target.root);
      await expect(cold).toHaveURL((url) => url.searchParams.get('threadId') === target.id);
      const reply = replyRow(cold, target.replyId);
      await expect(reply).toBeVisible();
      await expect(reply).toContainText(target.reply);
      await banner.getByRole('button', { name: 'Back', exact: true }).click();
      await expect(cold).toHaveURL(/\/threads\//);
      await expect(card).toBeInViewport();
      await afterPaint(cold);
      checkView((await readFrames(cold)).at(-1)!);

      // The two oldest hits, one in each field, are outside both sync and the saved viewport.
      const view = cold.locator(LIST);
      await view.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await expect
        .poll(async () => (await readFrames(cold)).at(-1)?.keys.slice(-2))
        .toEqual([rows[1]!.id, rows[0]!.id]);
      await expect(view.locator(`[data-thread-root-id="${rows[2]!.id}"]`)).toHaveCount(0);
      await view.evaluate((el, top) => {
        el.scrollTop = top;
      }, warm.scrollTop);
      await expect.poll(async () => (await readFrames(cold)).at(-1)?.keys).toEqual(warm.keys);

      // A real change while held distinguishes convergence from just retaining the same frame.
      await tagThread(reader, roomId, target.id, 'blooming');
      await expect(card).not.toContainText('blooming');
      expect(gate.requests).toBeGreaterThan(0);
      expect(gate.responses).toBe(0);
      const synced = cold.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.origin === HOMESERVER && url.pathname.endsWith('/sync') && response.ok();
      });
      gate.release();
      await synced;
      await expect(card).toContainText('blooming');
      await afterPaint(cold);
      checkView((await readFrames(cold)).at(-1)!);
      await expect(threadSearch(cold)).toHaveValue(QUERY);
    } finally {
      gate.release();
    }
  });
});
