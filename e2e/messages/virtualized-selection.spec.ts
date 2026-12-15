import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, matrixFetch, sendRoomMessage } from '../helpers/matrix';
import { loadAllOlderThreadMessages } from '../helpers/threadTimeline';
import { wordPoint } from '../helpers/wordPoint';

const REPLIES = 72;
const ROOT_TITLE = 'Long thread selection';
const label = (index: number) => `SelectionMarker${String(index).padStart(3, '0')}`;
const before = 'Opening';
const after = 'Closing';
const rowsSelector = `[data-timeline-rows][data-thread-count="${REPLIES + 1}"]`;
const tiles = (rows: Locator) => rows.locator(':scope > [data-index]');
const selection = (page: Page) => page.evaluate(() => document.getSelection()?.toString() ?? '');
const scrollEnd = (scroller: Locator, end: boolean) =>
  scroller.evaluate(
    (el, bottom) => el.scrollTo({ top: bottom ? el.scrollHeight : 0, behavior: 'instant' }),
    end
  );

const seed = async () => {
  const reader = await registerDisposableUser(
    `mrc_select_${randomUUID().slice(0, 8)}`,
    randomUUID()
  );
  const follower = await registerDisposableUser(
    `follower_${randomUUID().slice(0, 8)}`,
    randomUUID()
  );
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Virtualized selection',
    invite: [follower.userId],
  });
  const rootId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
    msgtype: 'm.text',
    body: ROOT_TITLE,
  });
  let latestReplyId = rootId;
  for (let i = 1; i <= REPLIES; i += 1) {
    // Avoid timestamp ties, which the timeline breaks by event ID, not send order.
    // eslint-disable-next-line no-await-in-loop
    await delay(5);
    const lines = [
      `${before} text`,
      label(i),
      'Extra height for the virtual window',
      `${after} text`,
    ];
    // eslint-disable-next-line no-await-in-loop
    latestReplyId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
      msgtype: 'm.text',
      body: lines.join('\n'),
      format: 'org.matrix.custom.html',
      formatted_body: lines.join('<br>'),
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: rootId },
      },
    });
  }
  return { reader, follower, roomId, rootId, latestReplyId };
};

const open = async (page: Page, { reader, roomId, rootId }: Awaited<ReturnType<typeof seed>>) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await page.goto(`/home/${encodeURIComponent(roomId)}/?threadId=${encodeURIComponent(rootId)}`);
  const anyRows = page.locator('[data-timeline-rows][data-thread-count]');
  await expect(anyRows.getByText(label(REPLIES), { exact: false })).toBeVisible({
    timeout: 60_000,
  });
  await loadAllOlderThreadMessages(page);
  const rows = page.locator(rowsSelector);
  await expect(rows).toBeVisible();
  const scroller = rows.locator('xpath=ancestor::*[@data-thread-header-scroller][1]');
  await expect(scroller.locator('[data-thread-header]')).toBeVisible();
  return { rows, scroller };
};

const target = (rows: Locator, index: number) => tiles(rows).filter({ hasText: label(index) });

const hit = async (row: Locator, word: string) => {
  let point = { x: 0, y: 0 };
  await expect
    .poll(async () => {
      if (!(await row.count())) return false;
      point = await wordPoint(row, word);
      return row.evaluate((el, { x, y }) => el.contains(document.elementFromPoint(x, y)), point);
    }, `"${word}" is in view in the target row`)
    .toBe(true);
  return point;
};

const expectWholeThread = async (page: Page) => {
  const expected = Array.from({ length: REPLIES }, (_, i) => label(i + 1));
  await expect
    .poll(async () => (await selection(page)).match(/SelectionMarker\d{3}/g))
    .toEqual(expected);
};

const copiedText = async (page: Page) => {
  await page.keyboard.press('ControlOrMeta+c');
  // Paste the native clipboard into a plain textarea, rather than relying on permissions for
  // navigator.clipboard.readText(), which are not equivalent in Chromium and WebKit.
  await page.evaluate(() => {
    const input = document.createElement('textarea');
    input.id = 'selection-clipboard';
    input.style.position = 'fixed';
    document.body.append(input);
    input.focus({ preventScroll: true });
  });
  await page.keyboard.press('ControlOrMeta+v');
  return page.locator('#selection-clipboard').inputValue();
};

const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();

test.describe('native selection across virtualized thread rows', { tag: '@webkit' }, () => {
  let fixture: Awaited<ReturnType<typeof seed>>;
  test.beforeAll(async () => {
    test.setTimeout(180_000);
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
    fixture = await seed();
  });

  test('released selection stays sparse, then clearing releases the pinned row', async ({
    page,
  }) => {
    const { rows, scroller } = await open(page, fixture);
    await scrollEnd(scroller, true);
    const last = target(rows, REPLIES);
    const point = await hit(last, label(REPLIES));
    await page.mouse.dblclick(point.x, point.y);
    await expect.poll(() => selection(page)).toContain(label(REPLIES));
    const selected = await selection(page);
    await scrollEnd(scroller, false);
    await hit(target(rows, 1), before);
    await expect.poll(() => selection(page)).toBe(selected);
    await expect(last).toHaveCount(1);
    await expect(target(rows, REPLIES / 2)).toHaveCount(0);
    expect(await tiles(rows).count()).toBeLessThan(REPLIES / 2);
    await page.evaluate(() => document.getSelection()?.removeAllRanges());
    await expect(last).toHaveCount(0);
  });

  test('scrolling above a selection at list boundaries does not change native copy', async ({
    page,
  }) => {
    const { rows, scroller } = await open(page, fixture);
    await scrollEnd(scroller, true);
    const last = target(rows, REPLIES);
    await expect(target(rows, 1)).toHaveCount(0);
    const selected = await last.evaluate((tile) => {
      const list = tile.parentNode!;
      const offset = Array.from(list.childNodes).indexOf(tile);
      const nativeSelection = document.getSelection()!;
      nativeSelection.setBaseAndExtent(list, offset - 1, list, offset + 1);
      return nativeSelection.toString();
    });
    expect(selected.match(/SelectionMarker\d{3}/g)).toEqual([label(REPLIES - 1), label(REPLIES)]);

    await scrollEnd(scroller, false);
    await hit(target(rows, 1), before);
    await expect(last).toHaveCount(1);
    await expect.poll(() => selection(page)).toBe(selected);
    expect(normalize(await copiedText(page))).toBe(normalize(selected));
  });

  test('Shift-click extends a collapsed caret from an offscreen message', async ({ page }) => {
    const { rows, scroller } = await open(page, fixture);
    await scrollEnd(scroller, true);
    const last = target(rows, REPLIES);
    const start = await hit(last, after);
    await page.mouse.click(start.x, start.y);
    expect(await page.evaluate(() => document.getSelection()?.isCollapsed)).toBe(true);
    await scrollEnd(scroller, false);
    const end = await hit(target(rows, 1), before);
    await expect(last).toHaveCount(1);
    await expect(target(rows, REPLIES / 2)).toHaveCount(0);
    await page.mouse.move(end.x, end.y);
    await page.keyboard.down('Shift');
    await page.mouse.down();
    await page.mouse.up();
    await page.keyboard.up('Shift');
    await expectWholeThread(page);
  });

  test('releasing a drag over the sticky banner keeps the selected rows copyable', async ({
    page,
  }) => {
    const { rows, scroller } = await open(page, fixture);
    const last = target(rows, REPLIES);
    await scrollEnd(scroller, true);
    await expect(target(rows, 1)).toHaveCount(0);
    const start = await hit(last, after);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x, start.y - 30, { steps: 4 });
    await scrollEnd(scroller, false);

    const first = await hit(target(rows, 1), before);
    await page.mouse.move(first.x, first.y);
    const banner = scroller.locator('[data-thread-context-root-title]');
    await expect(banner).toHaveText(ROOT_TITLE);
    const end = await banner.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      const rect = range.getBoundingClientRect();
      return { x: rect.left + 1, y: rect.top + rect.height / 2 };
    });
    await page.mouse.move(end.x, end.y);
    await expect
      .poll(() => banner.evaluate((el) => el.contains(document.getSelection()?.focusNode ?? null)))
      .toBe(true);
    await expectWholeThread(page);
    const text = await selection(page);
    expect(text).toContain(ROOT_TITLE);
    await page.mouse.up();

    await expect(last).toHaveCount(1);
    await expect.poll(() => selection(page)).toBe(text);
    expect(normalize(await copiedText(page))).toBe(normalize(text));
  });

  test('releasing over the sticky banner mid-thread does not copy unseen messages', async ({
    page,
  }) => {
    const { rows, scroller } = await open(page, fixture);
    const middle = REPLIES / 2;
    const row = target(rows, middle);
    const first = target(rows, 1);
    await scroller.evaluate((el) => {
      el.scrollTo({ top: (el.scrollHeight - el.clientHeight) / 2, behavior: 'instant' });
    });
    await row.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    const start = await hit(row, after);
    const banner = scroller.locator('[data-thread-context-root-title]');
    const end = await hit(banner, ROOT_TITLE);
    await expect(first).toHaveCount(0);

    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x, start.y - 30, { steps: 4 });
    await page.mouse.move(end.x, end.y);
    await expect
      .poll(() => banner.evaluate((el) => el.contains(document.getSelection()?.focusNode ?? null)))
      .toBe(true);
    await page.mouse.up();

    await expect(first).toHaveCount(0);
    const selected = await selection(page);
    await scrollEnd(scroller, false);
    await hit(first, before);
    await expect.poll(() => selection(page)).toBe(selected);
    expect(selected).toContain(label(middle));
    expect(selected).not.toContain(label(1));
    expect(normalize(await copiedText(page))).toBe(normalize(selected));
  });

  for (const down of [false, true]) {
    test(`hold at the ${down ? 'bottom' : 'top'} edge to select and copy the whole thread`, async ({
      page,
    }) => {
      const { rows, scroller } = await open(page, fixture);
      const first = target(rows, 1);
      const last = target(rows, REPLIES);
      await scrollEnd(scroller, !down);
      const start = await hit(down ? first : last, down ? before : after);
      await expect(down ? last : first).toHaveCount(0);
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      const { y, edge, initialTop } = await scroller.evaluate((el, towardsEnd) => {
        const rect = el.getBoundingClientRect();
        const edge = towardsEnd
          ? rect.bottom - parseFloat(getComputedStyle(el).scrollPaddingBottom)
          : el.querySelector('[data-thread-header-banner]')!.getBoundingClientRect().bottom;
        return {
          y: edge + (towardsEnd ? 24 : -24),
          edge,
          initialTop: el.scrollTop,
        };
      }, down);
      await page.mouse.move(start.x, y, { steps: 8 });
      await test.step('holding past the readable edge scrolls the timeline', async () => {
        await expect
          .poll(
            () =>
              scroller
                .evaluate((el) => el.scrollTop)
                .then((top) => (top - initialTop) * (down ? 1 : -1)),
            {
              timeout: 4_000,
            }
          )
          .toBeGreaterThan(120);
      });
      // Hold at the edge through multiple virtual windows, until the end of the selectable
      // rows or the scroll limit is reached. No mouse move is sent before release.
      await expect
        .poll(
          () =>
            scroller.evaluate(
              (el, { towardsEnd, readableEdge }) => {
                const list = el.querySelector('[data-timeline-rows]')!.getBoundingClientRect();
                const fromBottom = el.scrollHeight - el.clientHeight - el.scrollTop;
                return towardsEnd
                  ? Math.min(fromBottom, list.bottom - readableEdge)
                  : Math.min(el.scrollTop, readableEdge - list.top);
              },
              { towardsEnd: down, readableEdge: edge }
            ),
          { timeout: 30_000 }
        )
        .toBeLessThanOrEqual(3);
      await expectWholeThread(page);
      await page.mouse.up();
      await expectWholeThread(page);
      const startRow = down ? first : last;
      expect(
        await startRow.evaluate((row) => row.contains(document.getSelection()?.anchorNode ?? null))
      ).toBe(true);
      const text = await selection(page);
      expect(normalize(await copiedText(page))).toBe(normalize(text));
    });
  }

  for (const gap of [
    'below the banner',
    'beside the collapsed banner',
    'beside the read receipt pill',
  ]) {
    const besideDock = gap === 'beside the read receipt pill';
    const besideBanner = gap === 'beside the collapsed banner';
    test(`holding a horizontal drag in the visible gap ${gap} does not scroll`, async ({
      page,
    }) => {
      const { rows, scroller } = await open(page, fixture);
      if (besideBanner) {
        const banner = scroller.locator('[data-thread-header-banner]');
        await banner.getByRole('button', { name: 'Thread options' }).click();
        await page
          .getByRole('menu', { name: 'Thread options' })
          .locator('[data-thread-action="hideDetails"]')
          .click();
        const showDetails = banner.getByRole('button', { name: 'Show thread details' });
        await expect(showDetails).toBeFocused();
        // The focus rule already removes the banner from native padding. Test the unfocused pill.
        await showDetails.blur();
      }
      if (besideDock) {
        const { follower, roomId, rootId, latestReplyId } = fixture;
        await joinRoom(HOMESERVER, follower.accessToken, roomId);
        await matrixFetch(
          HOMESERVER,
          `/rooms/${encodeURIComponent(roomId)}/receipt/m.read/${encodeURIComponent(latestReplyId)}`,
          {
            method: 'POST',
            accessToken: follower.accessToken,
            body: JSON.stringify({ thread_id: rootId }),
          }
        );
        await expect(page.locator('[data-room-following]')).toBeVisible();
      }
      // The last words on the longer line sit clear of the collapsed banner's buttons.
      const marker = besideBanner ? 'the virtual window' : label(REPLIES / 2);
      const row = target(rows, REPLIES / 2);
      await scroller.evaluate((el) => {
        el.scrollTo({ top: (el.scrollHeight - el.clientHeight) / 2, behavior: 'instant' });
      });
      await row.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      const line = (align: boolean) =>
        row.evaluate(
          (el, { align, besideBanner, besideDock, marker }) => {
            const scroll = el.closest('[data-thread-header-scroller]')!;
            const overlay = besideDock
              ? scroll.closest('[data-page-panel-sibling]')!.querySelector('[data-room-following]')!
              : scroll.querySelector('[data-thread-header-banner]')!;
            const edge = overlay.getBoundingClientRect();
            const targetY = besideDock
              ? edge.top + 12
              : besideBanner
                ? edge.bottom - 12
                : edge.bottom + 11;
            const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
              const offset = node.textContent?.indexOf(marker) ?? -1;
              if (offset < 0) continue;
              const range = document.createRange();
              range.setStart(node, offset);
              range.setEnd(node, offset + marker.length);
              const rect = range.getBoundingClientRect();
              const y = Math.round(rect.top + rect.height / 2);
              const x1 = Math.ceil(rect.left);
              const x2 = Math.floor(rect.right);
              const onRow =
                (!besideBanner || x1 > edge.right) &&
                [x1, x2].every((x) => el.contains(document.elementFromPoint(x, y)));
              const port = scroll.getBoundingClientRect();
              const style = getComputedStyle(scroll);
              const inPadding = besideDock
                ? y > port.bottom - parseFloat(style.scrollPaddingBottom) &&
                  y < port.bottom - parseFloat(style.getPropertyValue('--room-composer-height'))
                : y < port.top + parseFloat(style.scrollPaddingTop);
              if (align) scroll.scrollTop += y - targetY;
              return { x1, x2, y, onRow, inPadding, targetY };
            }
            throw new Error(`Cannot measure ${marker}`);
          },
          { align, besideBanner, besideDock, marker }
        );
      await expect
        .poll(async () => {
          const { y, targetY } = await line(true);
          return Math.abs(y - targetY);
        })
        .toBeLessThanOrEqual(1);
      const { x1, x2, y, onRow, inPadding } = await line(false);
      expect(onRow).toBe(true);
      expect(inPadding).toBe(true);

      const snapshot = () =>
        scroller.evaluate((el, besideDock) => {
          const style = getComputedStyle(el);
          return {
            top: el.scrollTop,
            remaining: besideDock ? el.scrollHeight - el.clientHeight - el.scrollTop : el.scrollTop,
            text: document.getSelection()?.toString(),
            padding: besideDock ? style.scrollPaddingBottom : style.scrollPaddingTop,
          };
        }, besideDock);
      await page.mouse.move(x1, y);
      const initial = await snapshot();
      expect(initial.remaining).toBeGreaterThan(1000); // Room to scroll if autoscroll kicks in.
      await page.mouse.down();
      await page.mouse.move(x2, y);
      await delay(1050); // Leave the mouse stationary with the left button held.
      const held = await snapshot();
      await page.mouse.up();
      expect.soft(held.top).toBe(initial.top);
      expect.soft(held.text).toBe(marker);
      expect(await snapshot()).toEqual({ ...initial, text: marker });
    });
  }
});
