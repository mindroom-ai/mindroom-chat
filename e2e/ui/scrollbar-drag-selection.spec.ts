import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { touchOnly } from '../../src/app/ui/styles/pointerMedia';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { fingersOn } from '../helpers/fingers';
import {
  createDefaultThreadFilterState,
  createPrivateRoom,
  seedRoomOverviewState,
  sendThreadInRoom,
} from '../helpers/matrix';

// A drag on a page's inset scrollbar selects no text (e2e/fixtures/scrollbar-drag.tsx). The page
// scrolls with the held mouse, and the Mac app's web view selected the cards under it as it went
// although the scrollbar cancels the press's pointerdown. Desktop browsers start no selection
// there, so the spec also selects what such a gesture would (from the caret positions under the
// pointer) and checks that nothing is selected while the drag runs.

const open = async (page: Page) => {
  await page.goto('/e2e/fixtures/scrollbar-drag.html');
  const track = page.getByRole('scrollbar', { name: 'Scroll example page' });
  await expect(track).toHaveAttribute('data-overflow', 'true');
  const box = (await track.boundingBox())!;
  return { x: box.x + box.width / 2, top: box.y + 40, bottom: box.y + box.height - 40 };
};

const scrollTop = (page: Page) =>
  page.evaluate(() => {
    const track = document.querySelector('[role="scrollbar"]')!;
    return document.getElementById(track.getAttribute('aria-controls')!)!.scrollTop;
  });

const belowViewport = (page: Page) =>
  page.evaluate(() => {
    const track = document.querySelector('[role="scrollbar"]')!;
    const scroll = document.getElementById(track.getAttribute('aria-controls')!)!;
    return scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
  });

const scrollbar = (page: Page) => page.getByRole('scrollbar', { name: 'Scroll example page' });
const thumb = (page: Page) => scrollbar(page).locator('[data-scrollbar-thumb]');

const hitAt = (page: Page, x: number, y: number, { requireActive = false } = {}) =>
  scrollbar(page).evaluate(
    (bar, point) => {
      if (point.requireActive && bar.getAttribute('data-active') !== 'true') return 'inactive';
      const hit = document.elementFromPoint(point.x, point.y);
      if (hit?.matches('[data-scrollbar-thumb]')) return 'thumb';
      if (bar.contains(hit)) return 'track';
      if (document.getElementById(bar.getAttribute('aria-controls')!)?.contains(hit)) {
        return 'content';
      }
      return 'outside';
    },
    { x, y, requireActive }
  );

const expectThumbAtEnd = (page: Page) =>
  expect
    .poll(() =>
      scrollbar(page).evaluate(
        (bar) => bar.getAttribute('aria-valuenow') === bar.getAttribute('aria-valuemax')
      )
    )
    .toBe(true);

test.describe('touch scrollbar', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('a revealed Compact scrollbar leaves the edge of a card menu tappable @webkit', async ({
    page,
  }) => {
    test.skip(!(await disposableHomeserverIsUp()), 'Requires the disposable homeserver');
    const { username, password, accessToken, userId } = await registerDisposableUser(
      `compact_scrollbar_${randomUUID()}`,
      'compact-scrollbar-spec-password'
    );
    const roomId = await createPrivateRoom(HOMESERVER, accessToken, { name: 'Garden plans' });
    for (let index = 1; index <= 12; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- seed the cards in order.
      await sendThreadInRoom(HOMESERVER, accessToken, roomId, {
        rootBody: `Garden plot ${index}`,
        replyBody: 'The seedlings are ready to plant.',
      });
    }
    await loginWithPassword(page, { homeserver: HOMESERVER, username, password });
    await seedRoomOverviewState({
      page,
      roomId,
      userId,
      viewMode: 'compact',
      filterState: createDefaultThreadFilterState(),
    });
    await page.goto(`/home/${encodeURIComponent(roomId)}/`);
    const view = page.locator('[data-compact-room-view="true"]');
    const track = view.getByRole('scrollbar', { name: 'Messages' });
    await expect(track).toHaveAttribute('data-overflow', 'true');
    await view.evaluate((scroll) => {
      scroll.scrollTop = 120;
    });
    await expect(track).toHaveAttribute('aria-valuenow', '120');
    await expect(track).toHaveAttribute('data-active', 'true');
    const point = await view.evaluate((scroll) => {
      const thumb = scroll.querySelector('[data-scrollbar-thumb]')!;
      const thumbBox = thumb.getBoundingClientRect();
      const thumbX = thumbBox.left + thumbBox.width / 2;
      for (const button of scroll.querySelectorAll('[data-compact-thread-more]')) {
        const { top, right, height } = button.getBoundingClientRect();
        const y = top + height / 2;
        if (y > thumbBox.top + 1 && y < thumbBox.bottom - 1) {
          const x = right - 6;
          return {
            x,
            y,
            menuHit: button.contains(document.elementFromPoint(x, y)),
            thumbHit: document.elementFromPoint(thumbX, y) === thumb,
          };
        }
      }
      return null;
    });
    expect(point, 'the thumb and the aligned card menu both take hits').toMatchObject({
      menuHit: true,
      thumbHit: true,
    });
    await page.touchscreen.tap(point!.x, point!.y);
    await expect(page.getByRole('menu', { name: 'Thread options' })).toBeVisible();
  });

  test('the inset track leaves the scrollport tappable but still responds to the keyboard @webkit', async ({
    page,
  }) => {
    const { x, top } = await open(page);
    const track = page.getByRole('scrollbar', { name: 'Scroll example page' });
    expect(await page.evaluate((query) => matchMedia(query).matches, touchOnly)).toBe(true);
    expect(await hitAt(page, x, top)).toBe('content');

    await track.press('End');
    await expect(track).toBeFocused();
    await expect.poll(() => belowViewport(page)).toBeLessThan(1);
    await expectThumbAtEnd(page);
    expect(await hitAt(page, x, top, { requireActive: true })).toBe('content');

    // Keyboard focus still shows a usable thumb after the scroll reveal ends.
    await expect(track).toHaveAttribute('data-active', 'false');
    const box = (await thumb(page).boundingBox())!;
    expect(await hitAt(page, x, box.y + box.height / 2)).toBe('thumb');
  });

  test('the scroll-revealed thumb becomes invisible as soon as it stops taking touches @webkit', async ({
    page,
  }) => {
    await open(page);
    const idle = await scrollbar(page).evaluate((bar) => {
      const scroll = document.getElementById(bar.getAttribute('aria-controls')!)!;
      return new Promise<{ opacity: string; hitsThumb: boolean }>((resolve) => {
        const observer = new MutationObserver(() => {
          if (bar.getAttribute('data-active') !== 'false') return;
          observer.disconnect();
          const thumb = bar.querySelector('[data-scrollbar-thumb]')!;
          const { x, y, width, height } = thumb.getBoundingClientRect();
          resolve({
            opacity: getComputedStyle(bar).opacity,
            hitsThumb: document.elementFromPoint(x + width / 2, y + height / 2) === thumb,
          });
        });
        observer.observe(bar, { attributeFilter: ['data-active'] });
        scroll.scrollTop = 120;
      });
    });
    expect(idle).toEqual({ opacity: '0', hitsThumb: false });
  });

  for (const direction of ['ltr', 'rtl'] as const) {
    test(`only the revealed thumb's edge gutter intercepts touch (${direction}) @webkit`, async ({
      page,
    }) => {
      const { x: trackX, top } = await open(page);
      await page.evaluate((dir) => {
        document.documentElement.dir = dir;
      }, direction);
      const track = scrollbar(page);
      const edge = direction === 'ltr' ? page.viewportSize()!.width - 1 : 1;
      const inwardX = edge + (direction === 'ltr' ? -11 : 11);
      const hiddenThumb = (await thumb(page).boundingBox())!;
      expect(await hitAt(page, edge, hiddenThumb.y + hiddenThumb.height / 2)).toBe('content');

      await track.press('End');
      await expectThumbAtEnd(page);
      const revealedThumb = (await thumb(page).boundingBox())!;
      const y = revealedThumb.y + revealedThumb.height / 2;
      expect(await hitAt(page, revealedThumb.x + revealedThumb.width / 2, y)).toBe('thumb');
      expect(await hitAt(page, edge, y, { requireActive: true })).toBe('thumb');
      expect(await hitAt(page, inwardX, y)).toBe('content');
      expect(await hitAt(page, edge, revealedThumb.y - 2)).toBe('content');
      expect(
        await hitAt(page, direction === 'ltr' ? trackX : page.viewportSize()!.width - trackX, top, {
          requireActive: true,
        })
      ).toBe('content');

      // A stationary touch can leave :hover set until the next tap on some touch browsers.
      await page.getByRole('textbox', { name: 'Example draft' }).focus();
      await page.touchscreen.tap(edge, y);
      await expect(track).toHaveAttribute('data-active', 'false');
      await expect(track).toHaveCSS('opacity', '0');
      expect(await hitAt(page, edge, y)).toBe('content');
    });
  }

  test('a finger drags the thumb in both directions off the track without blurring a draft', async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'Raw finger moves use CDP');
    await open(page);
    const track = scrollbar(page);
    const draft = page.getByRole('textbox', { name: 'Example draft' });
    await draft.focus();
    await track.evaluate((bar) => {
      document.getElementById(bar.getAttribute('aria-controls')!)!.scrollTop = 120;
    });
    await expect(track).toHaveAttribute('aria-valuenow', '120');
    const box = (await thumb(page).boundingBox())!;
    const x = page.viewportSize()!.width - 2;
    const y = box.y + box.height * 0.75;
    expect(await hitAt(page, x, y)).toBe('thumb');

    const touch = await fingersOn(page);
    await touch('touchStart', [[0, x, y]]);
    const root = page.locator('html');
    await expect(root).toHaveAttribute('data-drag-no-select', '');
    expect(await scrollTop(page)).toBe(120);
    for (const step of [1, 2, 3, 4, 5]) {
      await touch('touchMove', [[0, x - step * 16, y + step * 32]]);
    }
    await expect.poll(() => scrollTop(page)).toBeGreaterThan(300);
    const down = await scrollTop(page);
    await touch('touchMove', [[0, x - 80, y + 40]]);
    await expect.poll(() => scrollTop(page)).toBeLessThan(down);
    await expect(draft).toBeFocused();
    await touch('touchEnd', []);
    await expect(root).not.toHaveAttribute('data-drag-no-select');
    await expect(draft).toBeFocused();
  });
});

test('a coarse-primary hybrid supports an edge swipe on the faded thumb and mouse dragging', async ({
  playwright,
  browserName,
  launchOptions,
  baseURL,
}) => {
  test.skip(browserName !== 'chromium', 'Requires Chromium pointer settings');
  const browser = await playwright.chromium.launch({
    ...launchOptions,
    // Blink's pointer values are flags: coarse = 2, fine = 4. Set both in the renderer so
    // actual CSS media queries match a hybrid, without translating the mouse into touch events.
    args: [
      ...(launchOptions.args ?? []),
      '--blink-settings=primaryPointerType=2,availablePointerTypes=6',
    ],
  });
  try {
    const page = await browser.newPage({ baseURL });
    const { x, top, bottom } = await open(page);
    expect(
      await page.evaluate(() => matchMedia('(pointer: coarse) and (any-pointer: fine)').matches)
    ).toBe(true);
    const track = page.getByRole('scrollbar', { name: 'Scroll example page' });
    await expect(track).toHaveCSS('pointer-events', 'auto');
    await expect(track).toHaveCSS('opacity', '0');
    const box = (await thumb(page).boundingBox())!;
    const y = box.y + box.height / 2;
    expect(await hitAt(page, x, y)).toBe('thumb');
    const touch = await fingersOn(page);
    await touch('touchStart', [[0, x, y]]);
    for (const distance of [30, 60, 90, 120, 150]) {
      await touch('touchMove', [[0, x - distance, y]]);
    }
    await touch('touchEnd', []);
    await expect(page.locator('html')).toHaveAttribute('data-end-edge-swiped', 'true');

    const beforeMouseDrag = await scrollTop(page);
    await page.mouse.move(x, top);
    await page.mouse.down();
    await page.mouse.move(x, bottom, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => scrollTop(page)).toBeGreaterThan(beforeMouseDrag);
    await expect(track).toBeFocused();
  } finally {
    await browser.close();
  }
});

const selected = (page: Page) => page.evaluate(() => window.getSelection()!.toString());

/**
 * Selects the text between the caret positions at two points, as a text gesture would, and returns
 * what it selected after dropping it again, so the page holds only what the drag itself selects.
 */
const selectBetween = (page: Page, from: [number, number], to: [number, number]) =>
  page.evaluate(
    ([[x1, y1], [x2, y2]]) => {
      const start = document.caretRangeFromPoint(x1, y1);
      const end = document.caretRangeFromPoint(x2, y2);
      const selection = window.getSelection()!;
      if (start && end) {
        selection.setBaseAndExtent(
          start.startContainer,
          start.startOffset,
          end.endContainer,
          end.endOffset
        );
      }
      const text = selection.toString();
      selection.removeAllRanges();
      return text;
    },
    [from, to] as const
  );

/** A real mouse drag over the cards, as a reader selects them. */
const dragOverCards = async (page: Page) => {
  await page.mouse.move(40, 60);
  await page.mouse.down();
  await page.mouse.move(400, 200, { steps: 5 });
  await page.mouse.up();
  return selected(page);
};

test('a drag on the scrollbar scrolls the page and selects no text @webkit', async ({ page }) => {
  const { x, top, bottom } = await open(page);
  await page.mouse.move(x, top);
  await page.mouse.down();
  // Down the track, then back up, drifting off it over the cards as a hand does.
  await page.mouse.move(x - 20, bottom, { steps: 10 });
  const down = await scrollTop(page);
  expect(down).toBeGreaterThan(0);
  expect(await selected(page)).toBe('');
  expect(await selectBetween(page, [40, 60], [x - 200, bottom])).toBe('');
  await page.mouse.move(x - 40, top + 20, { steps: 10 });
  expect(await scrollTop(page)).toBeLessThan(down);
  expect(await selected(page)).toBe('');
  expect(await selectBetween(page, [40, 60], [x - 200, top + 20])).toBe('');
  await page.mouse.up();
  expect(await selected(page)).toBe('');
  // Once released, the page selects again.
  expect(await dragOverCards(page)).not.toBe('');
});

test('a cancelled drag on the scrollbar lets the page select again @webkit', async ({ page }) => {
  const { x, top, bottom } = await open(page);
  await page.evaluate(() => {
    document.addEventListener('pointerdown', (event) => {
      document.body.dataset.pointerId = String(event.pointerId);
    });
  });
  await page.mouse.move(x, top);
  await page.mouse.down();
  await page.mouse.move(x, bottom, { steps: 5 });
  expect(await selectBetween(page, [40, 60], [x - 200, bottom])).toBe('');
  await page
    .getByRole('scrollbar', { name: 'Scroll example page' })
    .dispatchEvent('pointercancel', {
      pointerId: Number(await page.locator('body').getAttribute('data-pointer-id')),
      isPrimary: true,
    });
  await page.mouse.up();
  expect(await dragOverCards(page)).not.toBe('');
});

/** The selection's text and its ends in the order the reader made them (anchor, then focus). */
const selectionEnds = (page: Page) =>
  page.evaluate(() => {
    const { anchorOffset, focusOffset } = window.getSelection()!;
    return { text: window.getSelection()!.toString(), anchorOffset, focusOffset };
  });

test('a drag on the scrollbar keeps what was selected before it @webkit', async ({ page }) => {
  const { x, top, bottom } = await open(page);
  // Selected backwards, from the 20th character to the 2nd, as a drag to the left does.
  await page.evaluate(() => {
    const text = document.querySelector('.selectable')!.firstChild!;
    window.getSelection()!.setBaseAndExtent(text, 20, text, 2);
  });
  const before = await selectionEnds(page);
  expect(before).toEqual({ text: 'ample room 1. The ', anchorOffset: 20, focusOffset: 2 });
  await page.mouse.move(x, top);
  await page.mouse.down();
  await page.mouse.move(x, bottom, { steps: 5 });
  await page.mouse.move(x, top, { steps: 5 });
  await page.mouse.up();
  expect(await selectionEnds(page)).toEqual(before);
});

test('a drag on the scrollbar beside a draft keeps the keys on the scrollbar @webkit', async ({
  page,
}) => {
  const { x, top, bottom } = await open(page);
  // The draft has the focus and a selection, as a composer does while its text is selected.
  const draft = page.getByRole('textbox', { name: 'Example draft' });
  await draft.focus();
  await draft.evaluate((editor) => {
    const text = editor.firstChild!;
    window.getSelection()!.setBaseAndExtent(text, 0, text, 5);
  });
  await page.mouse.move(x, top);
  await page.mouse.down();
  await page.mouse.move(x, bottom, { steps: 5 });
  await page.mouse.move(x, top, { steps: 5 });
  await page.mouse.up();
  const track = page.getByRole('scrollbar', { name: 'Scroll example page' });
  await expect(track).toBeFocused();
  await page.keyboard.press('End');
  // At the bottom: nothing left below the viewport.
  await expect.poll(() => belowViewport(page)).toBeLessThan(1);
  expect(await scrollTop(page)).toBeGreaterThan(0);
});
