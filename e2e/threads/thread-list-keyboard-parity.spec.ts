import { expect, test, type Page, type Request } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { COMPACT_VIEW, expectCompactCardCount, walkCompactCards } from '../helpers/compactCards';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { expectScrollbarBounds } from '../helpers/insetScrollbar';
import {
  addRoomToSpace,
  createPrivateRoom,
  createPrivateSpace,
  joinRoom,
  seedRoomOverviewState,
  sendThreadInRoom,
} from '../helpers/matrix';
import {
  closeFilterPopover,
  openFilterFacet,
  selectThreadLayout,
  showResolvedThreads,
  threadOverview,
} from '../helpers/threadOverview';
import { clearComposer } from './thread-keys-fixture';

const COUNT = 36;
const RUN = Date.now().toString(36);
const cardSelector = (id: string) => `[data-thread-root-id=${JSON.stringify(id)}]`;

const SCOPES = ['compact', 'all', 'space'] as const;

test.use({ launchOptions: CHROMIUM_WITH_SCROLLBARS });

async function openThreadList(
  page: Page,
  scope: (typeof SCOPES)[number],
  scenario: 'keyboard' | 'geometry' | 'entry' | 'clipped-entry' | 'search-return'
) {
  test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
  const { accessToken, userId, username, password } = await registerDisposableUser(
    `thread_parity_${scenario}_${scope}_${RUN}`,
    'thread-key-parity-e2e-password'
  );
  const agent =
    scenario !== 'keyboard'
      ? await registerDisposableUser(
          `mindroom_parity_${scenario}_${scope}_${RUN}`,
          'thread-key-parity-e2e-password'
        )
      : undefined;
  const roomId = await createPrivateRoom(HOMESERVER, accessToken, {
    name: 'Thread parity room',
    ...(agent && { invite: [agent.userId] }),
  });
  if (agent) await joinRoom(HOMESERVER, agent.accessToken, roomId);
  const spaceId = await createPrivateSpace(HOMESERVER, accessToken, {
    name: 'Thread parity space',
  });
  await addRoomToSpace(HOMESERVER, accessToken, spaceId, roomId);
  const roots: string[] = [];
  const count = scenario === 'entry' || scenario === 'search-return' ? 6 : COUNT;
  for (let index = 0; index < count; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    const thread = await sendThreadInRoom(HOMESERVER, accessToken, roomId, {
      rootBody: scenario === 'search-return' && index === 0 ? 'Blueberry' : `Review item ${index}`,
      replyBody: `A reply to item ${index}`,
    });
    roots.push(thread.rootId);
  }

  await loginWithPassword(page, { homeserver: HOMESERVER, username, password });
  await seedRoomOverviewState({ page, roomId, userId, viewMode: 'compact' });
  const paths = {
    compact: `/home/${encodeURIComponent(roomId)}/`,
    all: '/threads/',
    space: `/${encodeURIComponent(spaceId)}/threads`,
  };
  await page.goto(paths[scope]);
  const list = page.locator(scope === 'compact' ? COMPACT_VIEW : '[data-space-threads-list]');
  await expectCompactCardCount(list, count, { timeout: 25_000 });
  return { list, roomId, spaceId, roots };
}

test('Space Back leaves focus with the card or rail when search is expanded', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 780 });
  const { list, roots } = await openThreadList(page, 'space', 'search-return');
  const bar = threadOverview(page);
  const searchToggle = bar.getByRole('button', { name: 'Search threads' });
  const search = bar.getByRole('textbox', { name: 'Search threads' });
  const banner = page.locator('[data-thread-context-banner]');
  const card = list.locator(cardSelector(roots[0]!));
  await searchToggle.click();
  await expect(search).toBeFocused();
  await search.fill('Blueberry');
  // Wait for the filter to commit independently of the immediate input value.
  await expect(list.locator('[data-thread-root-id]')).toHaveCount(1);
  await expect(card).toBeVisible();

  await card.press('Enter');
  await expect(banner).toBeVisible();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(banner).toHaveCount(0);
  await expect(card).toBeFocused();
  await expect(search).toHaveValue('Blueberry');

  await searchToggle.click();
  await expect(search).toBeFocused();
  await card.press('Enter');
  await expect(banner).toBeVisible();
  const home = page.getByRole('button', { name: 'Home', exact: true });
  await home.focus();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(banner).toHaveCount(0);
  await expect(home).toBeFocused();
  await expect(search).toHaveValue('Blueberry');
});

for (const scope of ['all', 'space'] as const) {
  test(`${scope}: enter the thread list before a card has focus`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 780 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const { list, roomId, spaceId, roots } = await openThreadList(page, scope, 'entry');
    const bar = threadOverview(page);
    const cards = list.locator('[data-thread-root-id]');
    const banner = page.locator('[data-thread-context-banner]');
    const composer = page.locator('[data-space-composer] [contenteditable="true"]');
    const sidebarLink = page.getByRole('link', { name: 'All threads in Thread parity space' });
    const start =
      scope === 'space' ? sidebarLink : page.getByRole('button', { name: 'Home', exact: true });

    for (const layout of ['columns', 'group', 'list'] as const) {
      // eslint-disable-next-line no-await-in-loop
      await test.step(layout, async () => {
        await selectThreadLayout(bar, layout);
        await expect(list.locator('[data-compact-columns-board]')).toHaveCount(
          layout === 'columns' ? 1 : 0
        );
        if (scope === 'space' && layout === 'columns') {
          await page.goto(`/${encodeURIComponent(spaceId)}/${encodeURIComponent(roomId)}/`);
          await sidebarLink.click();
          await expect(list.locator('[data-compact-columns-board]')).toBeVisible();
          await expectCompactCardCount(list, roots.length, { timeout: 25_000 });
        } else await start.focus();
        await expect(start).toBeFocused();

        const first = cards.first();
        await page.keyboard.press('Alt+ArrowRight');
        await expect(first, 'Alt+Right enters cards without opening a thread').toBeFocused({
          timeout: 3_000,
        });
        await expect(first).toHaveAttribute('data-key-focus', '');
        await expect(banner).toHaveCount(0);
        const id = await first.getAttribute('data-thread-root-id');
        await page.keyboard.press('Alt+ArrowRight');
        await expect(banner).toBeVisible();
        expect(new URL(page.url()).searchParams.get('threadId')).toBe(id);
        await page.keyboard.press('Alt+ArrowLeft');
        await expect(first).toBeFocused();
        await page.keyboard.press('Alt+ArrowLeft');
        await expect(composer).toBeFocused();
        if (layout === 'columns') {
          await composer.fill('An unsent draft');
          await page.keyboard.press('Alt+ArrowRight');
          await expect(composer, 'Alt+Right still belongs to text editing').toBeFocused();
          await clearComposer(composer);
          await page.keyboard.press('Alt+ArrowRight');
          await expect(first).toBeFocused();
          await page.keyboard.press('Alt+ArrowLeft');
          await expect(composer).toBeFocused();
        }

        await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
        await expect(first).toBeFocused();
        await page.keyboard.press('ArrowDown');
        const second = cards.nth(1);
        await expect(second).toBeFocused();
        if (layout === 'columns') {
          const info = bar.locator('[data-info-popover]');
          await bar.locator('[data-thread-count]').click();
          await expect(info).toBeFocused();
          await page.keyboard.press('Alt+ArrowRight');
          await expect(info, 'Alt+Right stays with the inline overlay').toBeFocused();
          await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
          await expect(info, 'Mod+Alt+Down stays with the inline overlay').toBeFocused();
          await page.keyboard.press('Escape');
          await expect(info).toHaveCount(0);

          const menu = second
            .locator('xpath=ancestor::*[@data-scroll-anchor]')
            .locator('[aria-haspopup="menu"]');
          await menu.focus();
          await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
          await expect(menu, 'a card action is not a list entry point').toBeFocused();
        }
        await start.focus();
        await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
        await expect(first).toBeFocused();
      });
    }

    const nextId = (await cards.nth(1).getAttribute('data-thread-root-id'))!;
    const next = list.locator(cardSelector(nextId));
    await page.keyboard.press('ControlOrMeta+Shift+Enter');
    await expect(next, 'resolve advances after entering the list by keyboard').toBeFocused();

    await page.keyboard.press('ControlOrMeta+Enter');
    const sideComposer = page
      .getByTestId('second-thread-panel')
      .locator('[contenteditable="true"]');
    await expect(sideComposer).toBeFocused();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect(sideComposer, 'a side thread keeps its own keyboard focus').toBeFocused();

    await page.setViewportSize({ width: 790, height: 780 });
    const recovery = page.getByTestId('second-thread-recovery');
    const restore = recovery.getByRole('button', { name: /^Open side thread:/ });
    const close = recovery.getByRole('button', { name: 'Close thread' });
    await expect(restore).toBeVisible();
    await restore.focus();
    await page.keyboard.press('Alt+ArrowRight');
    await expect(restore, 'the side thread recovery button keeps focus').toBeFocused();
    await close.focus();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect(close, 'the side thread close button keeps focus in recovery').toBeFocused();

    await composer.focus();
    await page.keyboard.press('Alt+ArrowRight');
    await expect(cards.first(), 'the overview can still enter with recovery present').toBeFocused();
  });
}

test('space: entering a partly scrolled column reveals the card title', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 540 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { list } = await openThreadList(page, 'space', 'clipped-entry');
  await selectThreadLayout(threadOverview(page), 'columns');
  const first = list.locator('[data-compact-column-body] [data-thread-root-id]').first();
  const title = first.locator('[title^="Review item "]');
  await expect(title).toBeInViewport({ ratio: 0.98 });
  await title.evaluate((element) => {
    const column = element.closest<HTMLElement>('[data-compact-column-body]')!;
    column.scrollTop +=
      element.getBoundingClientRect().bottom - column.getBoundingClientRect().top + 2;
  });
  await expect(first).toBeInViewport();
  await expect(title, 'the column clips the title but not the whole card').not.toBeInViewport();

  const start = page.getByRole('link', { name: 'All threads in Thread parity space' });
  await start.focus();
  await page.keyboard.press('Alt+ArrowRight');
  await expect(first).toBeFocused();
  await expect(title, 'keyboard entry makes the focused title readable').toBeInViewport({
    ratio: 0.98,
    timeout: 3_000,
  });

  const scrollPosition = () =>
    first.evaluate((card) => ({
      top: card.closest('[data-compact-column-body]')!.scrollTop,
      left: card.closest('[data-compact-columns-board]')!.scrollLeft,
      outerTop: card.closest('[data-space-threads-list]')!.scrollTop,
    }));
  const before = await scrollPosition();
  await start.focus();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await expect(first).toBeFocused();
  expect(await scrollPosition(), 're-entering a visible card does not scroll').toEqual(before);
});

for (const scope of SCOPES) {
  test(`${scope}: keyboard return, step, resolve and reopen a focused thread card`, async ({
    page,
  }) => {
    const { list, roomId, roots } = await openThreadList(page, scope, 'keyboard');
    await showResolvedThreads(page);
    const banner = page.locator('[data-thread-context-banner]');
    await expect.poll(() => list.locator('[data-thread-root-id]').count()).toBeLessThan(COUNT);
    const order = await walkCompactCards(list, roots);
    expect(order).toHaveLength(COUNT);
    const id = order[16]!;
    const card = list.locator(cardSelector(id));
    const next = list.locator(cardSelector(order[17]!));
    await walkCompactCards(list, cardSelector(id));
    await card.evaluate((element) => element.scrollIntoView({ block: 'center' }));
    await card.focus();
    const position = () =>
      card.evaluate((element) => ({
        top: element.closest('[data-compact-card-count]')?.scrollTop,
        y: element.getBoundingClientRect().y,
      }));
    const before = await position();
    expect(before.top).toBeGreaterThan(0);

    await page.keyboard.press('Enter');
    await expect(banner).toBeVisible();
    expect(new URL(page.url()).searchParams.get('threadId')).toBe(id);
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(banner).toHaveCount(0);
    await expect.poll(position).toEqual(before);
    await expect
      .soft(card, 'keyboard exit restores the originating card')
      .toBeFocused({ timeout: 3_000 });

    // Re-focus for an independent assertion of the commands, even if the return regresses.
    await card.focus();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect.soft(next, 'step down from a focused card').toBeFocused({ timeout: 3_000 });
    await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
    await expect.soft(card, 'step back to the original card').toBeFocused({ timeout: 3_000 });

    const isResolveWrite = (request: Request) =>
      request.method() === 'PUT' &&
      decodeURIComponent(request.url()).includes(
        `/rooms/${roomId}/state/com.mindroom.thread.tags/${JSON.stringify([id, 'resolved'])}`
      );
    let writes = 0;
    page.on('request', (request) => {
      if (isResolveWrite(request)) writes += 1;
    });
    // Scroll while the primary button keeps focus. Part of its rect is still inside the
    // scrollport, but nothing is visible on the content side of the floating chrome.
    const atBottom = scope === 'all';
    const cover = atBottom ? page.locator('[data-space-composer]') : threadOverview(page);
    const view = (await list.boundingBox())!;
    const chrome = (await cover.boundingBox())!;
    const edge = atBottom ? chrome.y : chrome.y + chrome.height;
    const boundary = atBottom ? view.y + view.height : view.y;
    const cardEdge = async () => {
      const { y, height } = (await card.boundingBox())!;
      return atBottom ? y : y + height;
    };
    await page.mouse.move(view.x + view.width / 2, view.y + view.height / 2);
    await page.mouse.wheel(0, (await cardEdge()) - (edge + boundary) / 2);
    await expect
      .poll(async () => (atBottom ? 1 : -1) * ((await cardEdge()) - edge))
      .toBeGreaterThan(0);
    await expect(card).toBeInViewport();
    await expect(card).toBeFocused();
    await page.keyboard.press('ControlOrMeta+Shift+Enter');
    await expect(card, 'resolve ignores a card covered by floating chrome').toBeFocused();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect(card, 'step ignores a card covered by floating chrome').toBeFocused();

    await page.mouse.wheel(0, (await cardEdge()) - boundary + (atBottom ? -2 : 2));
    await expect(card).not.toBeInViewport();
    await expect(card).toBeFocused();
    const offscreen = await position();
    await page.keyboard.press('ControlOrMeta+Shift+Enter');
    await expect(card).toBeFocused();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect(card).toBeFocused();
    expect(await position()).toEqual(offscreen);
    await card.evaluate((element) => element.scrollIntoView({ block: 'center' }));

    const badge = card.locator('[data-compact-card-resolved-badge]');
    const toggle = async () => {
      const saved = page.waitForResponse(
        (response) => response.ok() && isResolveWrite(response.request()),
        { timeout: 8_000 }
      );
      await page.keyboard.press('ControlOrMeta+Shift+Enter');
      await saved;
      await expect(next).toBeFocused();
    };
    await card.focus();
    await toggle();
    await expect(badge).toBeVisible();
    await expect(
      card.locator('xpath=ancestor::*[@data-scroll-anchor]').locator('[data-compact-thread-pin]')
    ).toBeEnabled();
    await card.focus();
    await toggle();
    await expect(badge).toHaveCount(0);
    expect(writes).toBe(2); // Only the two chords from a visible card wrote.

    await card.click();
    await banner.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(card).toBeVisible();
    await expect(card, 'pointer Back does not take focus to a card').not.toBeFocused();

    if (scope !== 'compact') {
      await card.press('Enter');
      await expect(banner).toBeVisible();
      const home = page.getByRole('button', { name: 'Home', exact: true });
      await home.focus();
      await page.keyboard.press('Alt+ArrowLeft');
      await expect(banner).toHaveCount(0);
      await expect(home, 'keyboard return leaves claimed focus alone').toBeFocused();
    }
  });

  test(`${scope}: floating glass leaves the list end, filters and scrollbars usable`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 420 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const { list, roots } = await openThreadList(page, scope, 'geometry');
    const bar = threadOverview(page);
    const composer = page.locator(
      scope === 'compact' ? '[data-room-footer]' : '[data-space-composer]'
    );
    const glass = composer.locator('[data-composer-expanded] > :has(> [data-editor-layout])');
    const content = list.locator('[data-allow-body-swipe]');
    await selectThreadLayout(bar, 'list');
    const order = await walkCompactCards(list, roots);
    expect(order).toHaveLength(COUNT);
    const last = list.locator(cardSelector(order.at(-1)!));
    const scrollTo = (end: boolean) =>
      list.evaluate((el, atEnd) => {
        el.scrollTop = atEnd ? el.scrollHeight : 0;
      }, end);
    const expectClearOfComposer = async () => {
      const dock = (await composer.boundingBox())!;
      const viewport = (await list.boundingBox())!;
      expect(
        viewport.y + viewport.height,
        'the viewport extends behind the composer'
      ).toBeGreaterThan(dock.y + dock.height - 1);
      await expectScrollbarBounds(list, bar, composer);
      await scrollTo(true);
      await expect(last).toBeVisible();
      await expect
        .poll(
          async () => {
            const end = (await content.boundingBox())!;
            return end.y + end.height;
          },
          { message: 'the end scrolls clear of the composer' }
        )
        .toBeLessThan(dock.y);
      await last.click({ trial: true });
    };

    const checkLayout = async (layout: 'list' | 'group') => {
      await selectThreadLayout(bar, layout);
      await scrollTo(false);
      await expectScrollbarBounds(list, bar, composer);
      const track = list.getByRole('scrollbar');
      await expect(track).toHaveAttribute('aria-valuenow', '0');
      const thumb = (await track.locator('[data-scrollbar-thumb]').boundingBox())!;
      await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2);
      await page.mouse.down();
      await page.mouse.move(thumb.x + thumb.width / 2, thumb.y + thumb.height / 2 + 20);
      await page.mouse.up();
      await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
      await scrollTo(false);

      const first = list.locator('[data-thread-root-id]').first();
      await expect(first).toBeVisible();
      const { y, height } = (await bar.boundingBox())!;
      if (layout === 'list') {
        const dock = (await glass.boundingBox())!;
        for (const surface of [bar, first]) {
          const box = (await surface.boundingBox())!;
          expect(dock.x).toBeCloseTo(box.x, 0);
          expect(dock.x + dock.width).toBeCloseTo(box.x + box.width, 0);
        }
      }
      expect(
        (await content.boundingBox())!.y,
        'content clears the bar at rest'
      ).toBeGreaterThanOrEqual(y + height - 1);
      const dockY = (await composer.boundingBox())!.y;
      const { y: cardTop } = (await first.boundingBox())!;
      await list.evaluate((el, delta) => (el.scrollTop = delta), cardTop - y - height / 2);

      // A card's rect can extend above a scrollport that clips it there. Its visible
      // intersection, not its own rect, must reach behind the stationary filter bar.
      const exposedTop = await first.evaluate(
        (card) =>
          new Promise<number>((resolve) => {
            const observer = new IntersectionObserver(([entry]) => {
              observer.disconnect();
              resolve(entry?.isIntersecting ? entry.intersectionRect.top : Infinity);
            });
            observer.observe(card);
          })
      );
      expect((await bar.boundingBox())!.y).toBeCloseTo(y, 0);
      expect(exposedTop, `${layout}: card is not clipped below the bar`).toBeLessThan(
        y + height - 8
      );
      expect((await composer.boundingBox())!.y).toBeCloseTo(dockY, 0);
      await expectClearOfComposer();
    };
    await checkLayout('list');
    if (scope === 'all') {
      const endScroll = await list.evaluate((el) => el.scrollTop);
      await last.click();
      await page
        .locator('[data-thread-context-banner]')
        .getByRole('button', { name: 'Back', exact: true })
        .click();
      await expect(page).toHaveURL(/\/threads\/$/);
      await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeCloseTo(endScroll, 0);
    }
    await checkLayout('group');

    await expect(composer).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect(composer).toHaveCSS('border-top-width', '0px');
    const initialHeight = (await composer.boundingBox())!.height;
    await composer
      .locator('[contenteditable="true"]')
      .fill('Fold the paper.\n'.repeat(4).trimEnd());
    await expect
      .poll(async () => (await composer.boundingBox())!.height)
      .toBeGreaterThan(initialHeight);
    await expectClearOfComposer();
    const filters = await openFilterFacet(bar, 'Visibility');
    const includeIgnored = filters.locator('[data-visibility-option="ignored:any"]');
    await includeIgnored.click({ timeout: 5_000 });
    await expect(includeIgnored).toHaveAttribute('aria-pressed', 'true');
    await closeFilterPopover(bar);

    await selectThreadLayout(bar, 'columns');
    const columns = list.locator('[data-compact-columns-board]');
    await expect(columns).toBeVisible();
    await expect(list.getByRole('scrollbar')).toHaveCount(0);
    const board = (await columns.boundingBox())!;
    expect(
      board.y + board.height,
      'the board and its native scrollbars clear the composer'
    ).toBeLessThan((await composer.boundingBox())!.y);
  });
}
