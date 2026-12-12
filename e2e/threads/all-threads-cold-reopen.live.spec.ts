import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createPrivateRoom,
  joinRoom,
  matrixFetch,
  registerAgentAccount,
  sendRoomMessage,
  sendStateEvent,
} from '../helpers/matrix';

const LIST = '[data-all-threads-layer="threads"]:not([aria-hidden]) [data-space-threads-list]';
const SHOTS = process.env.ALL_THREADS_REOPEN_SHOTS;
const PASSWORD = 'synthetic-thread-reopen';
const REPLIES = [37, 34];
const TOTAL = REPLIES.reduce((sum, size) => sum + size + 1, 0);

type Frame = {
  count: string | null;
  keys: string[];
  cards: string[];
  badges: string[];
  sections: string[];
  offset: number;
  geometry: [top: number, bottom: number, width: number];
  ancestors?: unknown[];
  scrollTop: number;
};

// Record browser frames, not polling samples. A count and a card in the same frame are the
// first usable list even if later responses rapidly hide an incomplete first paint.
function recordFrames(selector: string) {
  const frames: Frame[] = [];
  const counts: { text: string; label: string; width: number }[] = [];
  Object.assign(window, { reopenFrames: frames, reopenCounts: counts });

  const writes: unknown[] = [];
  Object.assign(window, { reopenWrites: writes });
  const native = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  if (native?.set && native.get)
    Object.defineProperty(Element.prototype, 'scrollTop', {
      ...native,
      set(this: Element, to: number) {
        const from: unknown = native.get!.call(this);
        native.set!.call(this, to);
        if (from !== to && this.matches('[data-space-threads-list]')) {
          const { top, bottom, width } = this.getBoundingClientRect();
          writes.push({
            from,
            to,
            actual: this.scrollTop,
            top,
            bottom,
            width,
            height: this.scrollHeight,
            active: !this.closest('[aria-hidden="true"]'),
            time: performance.now(),
            stack: new Error().stack?.split('\n').slice(0, 4),
          });
        }
      },
    });
  const sample = () => {
    const count = document.querySelector<HTMLElement>(
      '[data-all-threads-layer="threads"]:not([aria-hidden]) [data-thread-count]'
    );
    if (count && !frames.length && count.getBoundingClientRect().width > 0) {
      counts.push({
        text: count.innerText.trim(),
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
        const ancestors = [];
        if (width < 100) {
          for (let el: Element | null = list; el && el !== document.body; el = el.parentElement) {
            const style = getComputedStyle(el);
            ancestors.push({
              tag: el.tagName,
              cls: el.className,
              w: el.getBoundingClientRect().width,
              flex: style.flex,
              display: style.display,
              padding: style.paddingInline,
              position: style.position,
              siblings: [...(el.parentElement?.children ?? [])].map((sibling) => [
                sibling.className,
                sibling.getBoundingClientRect().width,
                getComputedStyle(sibling).display,
              ]),
            });
          }
        }
        const frame = {
          ...(ancestors.length && { ancestors }),
          geometry: [top, bottom, width] as Frame['geometry'],
          count: list.getAttribute('data-compact-card-count'),
          keys: cards.map((card) => card.dataset.threadRootId!),
          cards: cards.map((card) => card.innerText.replace(/\s+/g, ' ').trim()),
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

const readCheckpointRow = (page: Page, key: string) =>
  page.evaluate(async (metaKey) => {
    const { name } =
      (await indexedDB.databases()).find(({ name }) => name?.includes('mindroom-cache')) ?? {};
    if (!name) return undefined;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const read = db.transaction('meta').objectStore('meta').get(metaKey);
        read.onsuccess = () => resolve(read.result as unknown);
        read.onerror = () => reject(read.error);
      });
    } finally {
      db.close();
    }
  }, key);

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
    const tag = (roomId: string, rootId: string, name: string) =>
      sendStateEvent(
        HOMESERVER,
        reader.accessToken,
        roomId,
        'com.mindroom.thread.tags',
        JSON.stringify([rootId, name]),
        { set_by: reader.userId, set_at: new Date().toISOString() }
      );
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
            await tag(roomId, rootId, 'planting');
            if (index < 2) await tag(roomId, rootId, 'resolved');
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
    // Includes SDK sync-store's normal save delay and the continuous viewport checkpoint.
    await page.waitForTimeout(2_000);
    const warm = (await readFrames(page)).at(-1)!;
    expect(warm.keys.length).toBeGreaterThan(1);
    expect(warm.scrollTop).toBeGreaterThan(2000);
    await shot(page, 'warm');
    const savedPosition = await readCheckpointRow(page, '__allThreadsLocation|__allThreads');
    await test.info().attach('saved-position', {
      body: JSON.stringify(savedPosition ?? null),
      contentType: 'application/json',
    });
    await page.close();

    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await context.route(
      (url) => url.origin === HOMESERVER && url.pathname.startsWith('/_matrix/'),
      async (route) => {
        await held;
        await route.continue().catch(() => undefined);
      }
    );
    try {
      const cold = await context.newPage();
      await cold.addInitScript(recordFrames, LIST);
      await cold.goto('/threads/');
      await expect
        .poll(async () => (await readFrames(cold)).length, { timeout: 15_000 })
        .toBeGreaterThan(0);
      const first = (await readFrames(cold))[0]!;
      const counts = await cold.evaluate(
        () =>
          (window as unknown as { reopenCounts: { text: string; label: string; width: number }[] })
            .reopenCounts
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
      const targetCard = cold.locator(`${LIST} [data-thread-root-id="${target}"]`);
      const tap = (await targetCard.boundingBox())!;
      await cold.touchscreen.tap(tap.x + tap.width / 2, tap.y + tap.height / 2);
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
      await cold.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done()))
          )
      );
      const beforeRefresh = await readFrames(cold);
      const returned = beforeRefresh.at(-1)!;
      await test.info().attach('offline-return', {
        body: JSON.stringify(
          {
            returned,
            beforeRefresh,
            writes: await cold.evaluate(
              () => (window as unknown as { reopenWrites: unknown[] }).reopenWrites
            ),
          },
          null,
          2
        ),
        contentType: 'application/json',
      });
      expect(returned.keys).toEqual(first.keys);
      expect(Math.abs(returned.offset - first.offset)).toBeLessThanOrEqual(2);
      const replied = cold.waitForResponse(
        (response) => response.url().includes('/threads?') && response.ok()
      );
      release();
      await replied;
      await expect(cold.locator(LIST)).toHaveAttribute('data-compact-card-count', String(TOTAL));
      await cold.waitForTimeout(2_000);
      const frames = await readFrames(cold);
      await test.info().attach('frame-transitions', {
        body: JSON.stringify({ warm, frames }, null, 2),
        contentType: 'application/json',
      });
      expect([...new Set(frames.map(({ count }) => count))]).toEqual([warm.count]);
      expect(frames.slice(beforeRefresh.length - 1).map(({ keys }) => keys)).toEqual(
        frames.slice(beforeRefresh.length - 1).map(() => returned.keys)
      );
      expect(frames.at(-1)?.sections).toEqual(returned.sections);
      expect(Math.abs(frames.at(-1)!.offset - returned.offset)).toBeLessThanOrEqual(2);
      await shot(cold, 'unchanged-refresh');
      await tag(fixtures.get(target)!.roomId, target, 'resolved');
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
        .poll(async () =>
          JSON.stringify(await readCheckpointRow(cold, `${rooms[0]!}|__allThreads`))
        )
        .toContain(standalone);
      await shot(cold, 'changed-refresh');
    } finally {
      release();
    }
  }
);
