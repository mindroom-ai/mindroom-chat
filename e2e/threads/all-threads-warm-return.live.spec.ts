import { expect, test, type Locator, type Page, type Request } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { replyRow, seedEncryptedThreads } from '../helpers/encryptedThreads';
import {
  addRoomToSpace,
  createPrivateRoom,
  createPrivateSpace,
  sendRoomMessage,
  threadRelation,
} from '../helpers/matrix';
import { ALL_THREADS_LOCATION_KEY, readCheckpointRow } from '../helpers/storage';
import { settlePaint } from '../helpers/threadHistory';

const ALL_LIST = '[data-all-threads-layer="threads"]:not([aria-hidden]) [data-space-threads-list]';
const CARD = 'button[data-thread-root-id]';
const BACK = '[data-thread-context-banner]';
const QUERY = 'tealorchid';
const reader = () => registerDisposableUser(`warm_${crypto.randomUUID()}`, 'synthetic-warm-return');

type Point = { x: number; y: number };
type Frame = {
  cards: { id: string; point: Point; offset: number; text: string; preview?: string }[];
  hit?: string | undefined;
  count?: string | null;
  scrollTop?: number;
};
type Row = { id: string; room: string; title: string; reply?: string };
type WarmWindow = Window & { firstWarmFrame?: Frame };

// Arm before Back, and don't wait for the intended card (a wrong first frame must fail).
function listFrame(args: { selector: string; path?: string; point?: Point }) {
  const state = window as WarmWindow;
  const hitAt = ({ x, y }: Point) =>
    document.elementFromPoint(x, y)?.closest<HTMLButtonElement>('button[data-thread-root-id]');
  const read = (): Frame => {
    const list = document.querySelector(args.selector);
    const cards: Frame['cards'] = [];
    if (!list) return { cards };
    const bounds = list.getBoundingClientRect();
    for (const card of list.querySelectorAll<HTMLButtonElement>('button[data-thread-root-id]')) {
      const rect = card.getBoundingClientRect();
      const point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      if (point.y >= bounds.top && point.y < bounds.bottom && hitAt(point) === card) {
        const preview = card.querySelector<HTMLElement>('[data-compact-card-preview]');
        cards.push({
          id: card.dataset.threadRootId!,
          point,
          offset: rect.top - bounds.top,
          text: card.innerText,
          ...(preview && { preview: preview.innerText }),
        });
      }
    }
    return {
      cards,
      count: list.getAttribute('data-compact-card-count'),
      scrollTop: Math.round(list.scrollTop),
      ...(args.point && { hit: hitAt(args.point)?.dataset.threadRootId }),
    };
  };
  if (args.path === undefined) return read();
  delete state.firstWarmFrame;
  const tick = () => {
    if (location.pathname === args.path) {
      const frame = read();
      if (frame.cards.length) {
        state.firstWarmFrame = frame;
        return;
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return undefined;
}

const frame = async (page: Page, selector: string, point?: Point) =>
  (await page.evaluate(listFrame, { selector, ...(point && { point }) }))!;
const activate = (locator: Locator, touch: boolean) => (touch ? locator.tap() : locator.click());
const at = (page: Page, point: Point, touch: boolean) =>
  touch ? page.touchscreen.tap(point.x, point.y) : page.mouse.click(point.x, point.y);
const byId = (list: Locator, id: string) =>
  list.locator(`${CARD}[data-thread-root-id=${JSON.stringify(id)}]`);
const keys = ({ cards }: Frame) => cards.map(({ id }) => id);

const landed = async (page: Page, row: Row) => {
  await expect(page).toHaveURL((url) => url.searchParams.get('threadId') === row.id);
  await expect(page.locator(`${BACK} [data-thread-context-root-title]`)).toHaveText(row.title);
};

const back = async (page: Page, selector: string, path: string, point: Point, touch: boolean) => {
  await page.evaluate(listFrame, { selector, path, point });
  await activate(page.locator(BACK).getByRole('button', { name: 'Back', exact: true }), touch);
  const first = await page.waitForFunction(() => (window as WarmWindow).firstWarmFrame);
  return (await first.jsonValue())!;
};

const expectReturn = (before: Frame, first: Frame, id: string) => {
  expect(first.hit, 'first actionable frame: card at the original press point').toBe(id);
  expect(keys(first), 'first actionable frame: visible order').toEqual(keys(before));
  expect(
    Math.abs(first.cards[0]!.offset - before.cards[0]!.offset),
    'first actionable frame: anchor'
  ).toBeLessThanOrEqual(2);
};

const waitForCount = async (list: Locator, count: number) => {
  await expect(list).toHaveAttribute('data-compact-card-count', String(count));
  await expect(list).not.toHaveAttribute('data-cards-pending');
};

// Read the rendered order and previews, including virtualized rows beyond the first viewport.
const expectOrder = async (page: Page, selector: string, ordered: readonly Omit<Row, 'room'>[]) => {
  const list = page.locator(selector);
  await waitForCount(list, ordered.length);
  const seen = new Map<string, Frame['cards'][number]>();
  for (let step = 0; step < ordered.length; step++) {
    const atEnd = await list.evaluate((el, index) => {
      el.scrollTop = (index * el.clientHeight) / 2;
      return el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    }, step);
    if (step === 0) {
      await expect
        .poll(async () => (await frame(page, selector)).cards[0]?.id, {
          message: 'the expected first root is rendered at the top of the list',
        })
        .toBe(ordered[0]!.id);
    }
    await settlePaint(page);
    for (const card of (await frame(page, selector)).cards) seen.set(card.id, card);
    if (atEnd) break;
  }
  expect([...seen.keys()], 'rendered ordered roots').toEqual(ordered.map(({ id }) => id));
  for (const { id, title, reply } of ordered) {
    expect(seen.get(id)?.text).toContain(title);
    if (reply) expect(seen.get(id)?.preview).toContain(reply);
  }
};

// A deep link starts the visit; the open, Back and immediate reopen are in-app navigation.
const openAll = (page: Page) => page.goto('/threads/');

const seed = async (page: Page, space = false) => {
  const user = await reader();
  const send = (room: string, body: string, root?: string) =>
    sendRoomMessage(HOMESERVER, user.accessToken, room, {
      msgtype: 'm.text',
      body,
      ...(root && threadRelation(root)),
    });
  const rooms = await Promise.all(
    ['Herbs', 'Seeds', 'Empty'].map((name) =>
      createPrivateRoom(HOMESERVER, user.accessToken, { name })
    )
  );
  const spaceId = space
    ? await createPrivateSpace(HOMESERVER, user.accessToken, { name: 'Garden' })
    : undefined;
  if (spaceId) {
    for (const room of rooms.slice(0, 2))
      await addRoomToSpace(HOMESERVER, user.accessToken, spaceId, room);
  }
  const rows: Row[] = [];
  for (let i = 0; i < 20; i++) {
    const room = rooms[i % 2]!;
    const title = `Seed tray ${i + 1}`;
    rows.unshift({ id: await send(room, title), room, title });
  }
  await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
  return { rows, emptyRoom: rooms[2]!, send, spaceId };
};

const position = async (page: Page, selector: string, rows: readonly Row[]) => {
  await page.locator(selector).evaluate((el) => {
    el.scrollTop = 300;
  });
  await settlePaint(page);
  const before = await frame(page, selector);
  expect(before.cards.length).toBeGreaterThan(2);
  const target = before.cards[Math.floor(before.cards.length / 2)]!;
  return { before, target, selected: rows.find(({ id }) => id === target.id)! };
};

const syncUrl = (rawUrl: string) => {
  const url = new URL(rawUrl);
  return url.origin === HOMESERVER && url.pathname.endsWith('/sync') ? url : undefined;
};

const appliedThroughSync = async (page: Page, roomId: string, body: string) => {
  // The SDK continues from next_batch only after processing that sync, not on HTTP delivery.
  const seenSince = new Set<string>();
  const rememberSince = (request: Request) => {
    const since = syncUrl(request.url())?.searchParams.get('since');
    if (since) seenSince.add(since);
  };
  page.on('request', rememberSince);
  try {
    let nextBatch: string | undefined;
    await page.waitForResponse(async (response) => {
      if (!syncUrl(response.url()) || !response.ok()) return false;
      const sync = (await response.json()) as {
        next_batch: string;
        rooms?: {
          join?: Record<string, { timeline?: { events: { content?: { body?: string } }[] } }>;
        };
      };
      if (
        !sync.rooms?.join?.[roomId]?.timeline?.events.some((event) => event.content?.body === body)
      )
        return false;
      nextBatch = sync.next_batch;
      return true;
    });
    await expect
      .poll(() => nextBatch !== undefined && seenSince.has(nextBatch), {
        message: 'browser sync continued from the batch containing the fixture event',
      })
      .toBe(true);
  } finally {
    page.off('request', rememberSince);
  }
};

test.use({
  viewport: { width: 1280, height: 864 },
  reducedMotion: 'reduce',
  serviceWorkers: 'block',
  screenshot: 'off',
  trace: 'off',
  video: 'off',
});

for (const [label, touch, reducedMotion] of [
  ['1280 × 864 desktop', false, 'reduce'],
  ['402 × 864 touch', true, 'reduce'],
  ['402 × 864 touch with normal motion', true, 'no-preference'],
] as const) {
  test.describe(label, () => {
    test.use({
      viewport: { width: touch ? 402 : 1280, height: 864 },
      reducedMotion,
      isMobile: touch,
      hasTouch: touch,
    });

    test('returns to the correct target on clean and changed warm openings', async ({ page }) => {
      test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
      const { rows, emptyRoom, send } = await seed(page);
      await openAll(page);
      await waitForCount(page.locator(ALL_LIST), rows.length);
      const { before, target, selected } = await position(page, ALL_LIST, rows);
      await at(page, target.point, touch);
      await landed(page, selected);
      const clean = await back(page, ALL_LIST, '/threads/', target.point, touch);
      expectReturn(before, clean, target.id);

      // Reopen without waiting for the clean return to drain its durable work.
      await at(page, target.point, touch);
      await landed(page, selected);
      const title = 'First root in the empty room';
      const [id] = await Promise.all([
        send(emptyRoom, title),
        appliedThroughSync(page, emptyRoom, title),
      ]);
      const changed = await back(page, ALL_LIST, '/threads/', target.point, touch);
      expectReturn(before, changed, target.id);
      await at(page, target.point, touch);
      await landed(page, selected);
      await back(page, ALL_LIST, '/threads/', target.point, touch);
      await waitForCount(page.locator(ALL_LIST), rows.length + 1);
      await expectOrder(page, ALL_LIST, [{ id, title }, ...rows]);
    });
  });
}

test('a changing room does not move a pressed card', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
  const { rows, send } = await seed(page);
  await openAll(page);
  const list = page.locator(ALL_LIST);
  await waitForCount(list, rows.length);
  const { before, target, selected } = await position(page, ALL_LIST, rows);
  const bumped = rows
    .slice(1)
    .find(({ id, room }) => keys(before).includes(id) && room !== selected.room)!;
  const preview = byId(list, bumped.id).locator('[data-compact-card-preview]');
  const reply = 'Latest notes from the other room';
  const held = list.locator('[data-order-held="true"]');
  await page.mouse.move(target.point.x, target.point.y);
  await expect(held).toHaveCount(1);
  await expect(held).toHaveCount(0);
  await page.mouse.down();
  await expect(held).toHaveCount(1);
  await send(bumped.room, reply, bumped.id);
  // Observe the accepted change while the real pointer is still down.
  await expect(preview).toContainText(reply);
  await expect(held).toHaveCount(1);
  expectReturn(before, await frame(page, ALL_LIST, target.point), target.id);
  await page.mouse.up();
  await landed(page, selected);

  const returned = await back(page, ALL_LIST, '/threads/', target.point, false);
  // A real wheel gesture overrides the restored position; wait for the user's position to persist.
  const from = returned.cards[2]!.point;
  await page.mouse.move(from.x, from.y);
  const delta = 280;
  const { start, chosenTop } = await list.evaluate(
    (el, dy) => ({
      start: Math.round(el.scrollTop),
      chosenTop: Math.round(Math.min(el.scrollTop + dy, el.scrollHeight - el.clientHeight)),
    }),
    delta
  );
  expect(chosenTop).toBeGreaterThan(start);
  await page.mouse.wheel(0, delta);
  await page.mouse.move(5, 5);
  await expect.poll(async () => (await frame(page, ALL_LIST)).scrollTop).toBe(chosenTop);
  const chosen = await frame(page, ALL_LIST);
  expect(chosen.scrollTop).toBe(chosenTop);
  const anchor = chosen.cards[0]!;
  await expect
    .poll(
      async () => (await readCheckpointRow(page, ALL_THREADS_LOCATION_KEY))?.allThreads?.location
    )
    .toMatchObject({
      scrollTop: chosenTop,
      anchors: expect.arrayContaining([expect.objectContaining({ rootId: anchor.id })]),
    });
  const persisted = await frame(page, ALL_LIST);
  expect(persisted.scrollTop).toBe(chosenTop);
  expect(persisted.cards[0]?.id, 'user-chosen anchor is still visible after its save').toBe(
    anchor.id
  );
  expect(Math.abs(persisted.cards[0]!.offset - anchor.offset)).toBeLessThanOrEqual(2);
  await expectOrder(page, ALL_LIST, [
    { ...bumped, reply },
    ...rows.filter(({ id }) => id !== bumped.id),
  ]);
});

test('returns to the Space list without including another joined room', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
  const { rows, emptyRoom, send, spaceId } = await seed(page, true);
  const path = `/${encodeURIComponent(spaceId!)}/threads`;
  await page.goto(path);
  const selector = `[data-space-threads-page=${JSON.stringify(spaceId)}] [data-space-threads-list]`;
  await waitForCount(page.locator(selector), rows.length);
  const { before, target, selected } = await position(page, selector, rows);
  await at(page, target.point, false);
  await landed(page, selected);
  const outside = 'Seed trays outside the Space';
  await Promise.all([send(emptyRoom, outside), appliedThroughSync(page, emptyRoom, outside)]);
  expectReturn(before, await back(page, selector, path, target.point, false), target.id);
  await expectOrder(page, selector, rows);
});

test('warm All threads retains encrypted reply-only matches', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
  test.setTimeout(90_000);
  const { hits } = await seedEncryptedThreads(page, await reader(), QUERY, 9);
  await openAll(page);
  const toolbar = page.getByRole('toolbar', { name: 'Thread filters' });
  await toolbar.getByRole('button', { name: 'Search threads', exact: true }).click();
  const search = toolbar.locator('[data-search-input]');
  await search.fill(QUERY);
  const list = page.locator(ALL_LIST);
  await waitForCount(list, hits.length);
  const target = hits.find(({ reply }) => reply.includes(QUERY))!;
  await expect(byId(list, target.id).locator('[data-compact-card-preview]')).toContainText(
    target.reply
  );
  await settlePaint(page);
  const before = await frame(page, ALL_LIST);
  const point = before.cards.find(({ id }) => id === target.id)!.point;
  await at(page, point, false);
  await expect(replyRow(page, target.replyId)).toContainText(target.reply);
  const first = await back(page, ALL_LIST, '/threads/', point, false);
  expectReturn(before, first, target.id);
  expect(first.cards.find(({ id }) => id === target.id)?.preview).toContain(target.reply);
  await expect(search).toHaveValue(QUERY);
  await expectOrder(
    page,
    ALL_LIST,
    hits.map(({ id, root, reply }) => ({ id, title: root, reply }))
  );
});
