import { expect, test, type Locator, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import {
  createPrivateRoom,
  loginToMatrix,
  matrixFetch,
  sendRoomMessage,
  sendStateEvent,
} from '../helpers/matrix';

const ROOM_NAME = 'Protocol design';
const SUMMARY =
  'Error model and protocol design for state preparation under correlated drive errors';

// Playwright's click scrolls the target into view first, and for a button in
// the sticky banner that scrolls the thread toward the banner's place in the
// flow. Press where the button is instead, as a finger or pointer would.
// A new session opens with the "Catching up..." pill over the top of the room;
// measure after it has gone, so it covers nothing a press aims at.
const press = async (page: Page, touch: boolean, button: Locator) => {
  await expect(page.getByText(/^Catching up/)).toHaveCount(0);
  const box = (await button.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  if (touch) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
};

const pressAndReadResolved = async (banner: Locator, resolve: Locator, touch: boolean) => {
  // Arm before the real press. Only wait for the label change, never for good geometry.
  const capture = await banner.evaluateHandle((card, checkTouch) => {
    const box = (element: Element) => {
      const { top, bottom, left, right, width, height } = element.getBoundingClientRect();
      const cx = left + width / 2;
      const cy = top + height / 2;
      return { top, bottom, left, right, width, height, cx, cy };
    };
    const read = () => {
      const resolved = card.querySelector<HTMLButtonElement>('button[aria-label="Resolved"]');
      if (!resolved) return null;
      const more = card.querySelector<HTMLButtonElement>('button[aria-label="Thread options"]')!;
      const a = box(more);
      const b = box(resolved);
      const direction = getComputedStyle(more.parentElement!).flexDirection;
      const hit = (own: HTMLButtonElement, peer: HTMLButtonElement, x: number, y: number) => {
        // The top hit can be correct even when the other button's ::after also reaches here.
        const hits = document.elementsFromPoint(x, y).map((element) => element.closest('button'));
        return { x, y, own: hits[0] === own, peer: hits.includes(peer) };
      };
      const hits = [hit(more, resolved, a.cx, a.cy), hit(resolved, more, b.cx, b.cy)];
      if (checkTouch) {
        // Just inside each facing edge: half the gap at most, or the normal touch reach.
        const stacked = direction === 'column';
        const gap = stacked ? b.top - a.bottom : b.left - a.right;
        const reach = (size: number) =>
          Math.max(0, Math.min(gap / 2, (44 - size) / 2, stacked ? Infinity : 2));
        hits.push(
          stacked
            ? hit(more, resolved, a.cx, a.bottom + reach(a.height) - 1)
            : hit(more, resolved, a.right + reach(a.width) - 1, a.cy),
          stacked
            ? hit(resolved, more, b.cx, b.top - reach(b.height) + 1)
            : hit(resolved, more, b.left - reach(b.width) + 1, b.cy)
        );
      }
      const title = card.querySelector('[data-thread-context-summary]');
      const byline = card.querySelector('[data-thread-resolution-byline]');
      return {
        title: title && box(title),
        by: byline?.checkVisibility({ checkVisibilityCSS: true }) ? box(byline) : null,
        a,
        b,
        direction,
        disabled: resolved.disabled,
        coarse: matchMedia('(pointer: coarse)').matches,
        hits,
        fills: [getComputedStyle(more).backgroundColor, getComputedStyle(resolved).backgroundColor],
      };
    };

    const ready = new Promise<ReturnType<typeof read>[]>((done) => {
      const layouts: ReturnType<typeof read>[] = [];
      let frame = requestAnimationFrame(function sample() {
        const layout = read();
        if (layout || layouts.length > 0) layouts.push(layout);
        // Read the first resolved frame and both following frames, across paints.
        if (layouts.length < 3) frame = requestAnimationFrame(sample);
        else {
          clearTimeout(timer);
          done(layouts);
        }
      });
      const timer = setTimeout(() => {
        cancelAnimationFrame(frame);
        done(layouts);
      }, 20_000);
    });
    return { ready };
  }, touch);
  try {
    await press(banner.page(), touch, resolve);
    return await capture.evaluate(({ ready }) => ready);
  } finally {
    await capture.dispose();
  }
};

const openRoute = (page: Page, url: string) =>
  page.evaluate((path) => {
    window.history.pushState(null, '', path);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, url);

// The thread banner stays above the messages while they scroll. More collapses
// it to a pill with back and Show details on every screen, and the choice
// persists.
// A tablet keeps the room list open, which leaves the banner as little room as a phone: both
// take the compact layout, which leaves the tags to More.
for (const viewport of [
  { name: 'desktop', width: 1280, height: 800, touch: false, bylineBelow: false, compact: false },
  { name: 'tablet', width: 820, height: 1180, touch: true, bylineBelow: true, compact: true },
  { name: 'phone', width: 390, height: 844, touch: true, bylineBelow: true, compact: true },
]) {
  test.describe(viewport.name, () => {
    test.use({ hasTouch: viewport.touch, isMobile: viewport.touch });

    test('collapses the thread banner to a pill and keeps it collapsed', async ({
      page,
    }, testInfo) => {
      test.skip(!hasPrimaryCredentials(), 'Local Matrix credentials required');
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      // The local Matrix fixture has no provisioning service.
      await page.route('**/v1/local-mindroom/connections', (route) =>
        route.fulfill({ json: { connections: [] } })
      );
      await page.addInitScript(() => {
        // Seed once, so a reload keeps what the page itself saved.
        if (localStorage.getItem('settings')) return;
        localStorage.setItem(
          'settings',
          JSON.stringify({ useSystemTheme: false, themeId: 'light-theme', isPeopleDrawer: false })
        );
      });
      const homeserver = getHomeserver();
      const credentials = getPrimaryCredentials();
      const session = await loginToMatrix(homeserver, credentials.username, credentials.password);
      const roomId = await createPrivateRoom(homeserver, session.accessToken, {
        name: ROOM_NAME,
      });
      try {
        const rootId = await sendRoomMessage(homeserver, session.accessToken, roomId, {
          msgtype: 'm.text',
          body: 'Can the current method handle correlated drive errors?',
        });
        const inThread = {
          rel_type: 'm.thread',
          event_id: rootId,
          is_falling_back: true,
          'm.in_reply_to': { event_id: rootId },
        };
        await sendRoomMessage(homeserver, session.accessToken, roomId, {
          msgtype: 'm.notice',
          body: SUMMARY,
          'io.mindroom.thread_summary': {
            version: 1,
            summary: SUMMARY,
            generated_at: Date.now(),
            message_count: 4,
          },
          'm.relates_to': inThread,
        });
        const tagged = { set_by: session.userId, set_at: new Date().toISOString() };
        await sendStateEvent(
          homeserver,
          session.accessToken,
          roomId,
          'com.mindroom.thread.tags',
          rootId,
          { tags: { protocol: tagged, research: tagged } }
        );
        for (let index = 1; index <= 14; index += 1) {
          // eslint-disable-next-line no-await-in-loop
          await sendRoomMessage(homeserver, session.accessToken, roomId, {
            msgtype: 'm.text',
            body: `Step ${index}: Treat the correlated errors as one shared rotation per round.\nMeasuring at the end with post-selection gives the same answer when only the accepted runs matter.`,
            'm.relates_to': inThread,
          });
        }

        await loginWithPassword(page, { homeserver, ...credentials });
        const threadPath = `/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(
          rootId
        )}`;
        await openRoute(page, threadPath);
        const banner = page.locator('[data-thread-context-banner]');
        await expect(banner.locator('[data-thread-context-summary]')).toHaveText(SUMMARY);
        const scroll = page.locator('[data-thread-count]').locator('xpath=../..');
        const bottomGap = () =>
          scroll.evaluate(
            (element) => element.scrollHeight - element.scrollTop - element.clientHeight
          );
        await expect.poll(bottomGap).toBeLessThan(2);
        const tag = banner.getByText('protocol', { exact: true }).filter({ visible: true });
        // A compact banner leaves the tags to More.
        await expect(tag).toHaveCount(viewport.compact ? 0 : 1);
        const resolve = banner.getByRole('button', { name: 'Resolve', includeHidden: true });
        await expect(resolve).toBeVisible();
        await page.screenshot({ path: testInfo.outputPath('expanded.png') });
        // The two tags share a row.
        if (!viewport.compact) {
          const research = banner.getByText('research', { exact: true }).filter({ visible: true });
          const tagTop = async (pill: Locator) => (await pill.boundingBox())!.y;
          expect(Math.abs((await tagTop(tag)) - (await tagTop(research)))).toBeLessThan(2);
        }
        // A titled thread drops the "Thread View" eyebrow.
        await expect(banner.getByText('Thread View', { exact: true })).toHaveCount(0);
        const more = banner.getByRole('button', { name: 'Thread options' });
        // Collapsing lives in More, not in the bar.
        await expect(banner.getByRole('button', { name: 'Hide thread details' })).toHaveCount(0);
        const expandedHeight = (await banner.boundingBox())!.height;

        await press(page, viewport.touch, more);
        const menu = page.getByRole('menu', { name: 'Thread options' });
        await menu.locator('[data-thread-action="hideDetails"]').click();
        await expect(menu).toBeHidden();
        const show = banner.getByRole('button', { name: 'Show thread details' });
        await expect(show).toBeFocused();
        if (!viewport.touch) {
          await page.keyboard.press('Shift+F10');
          await expect(menu).toBeVisible();
          await page.keyboard.press('Escape');
          await expect(menu).toBeHidden();
          await expect(show).toBeFocused();
        }
        await expect(banner.getByRole('button')).toHaveCount(2);
        await expect(banner.getByRole('button', { name: 'Back', exact: true })).toBeVisible();
        await expect(banner.locator('[data-thread-context-summary]')).toHaveCount(0);
        await expect(resolve).toHaveCount(0);
        await expect(tag).toHaveCount(0);
        await expect.poll(async () => (await banner.boundingBox())!.height).toBeLessThanOrEqual(44);
        // A pill at the start of the row, not a bar across the timeline.
        const collapsed = (await banner.boundingBox())!;
        expect(collapsed.width).toBeLessThanOrEqual(80);
        // The reader stays at the latest message while the banner shrinks.
        await expect.poll(bottomGap).toBeLessThan(2);
        await expect(page.getByText('Step 14:', { exact: false })).toBeInViewport();
        await page.screenshot({ path: testInfo.outputPath('collapsed.png') });
        await testInfo.attach('sizes', {
          body: JSON.stringify(
            { expandedHeight, collapsedHeight: collapsed.height, collapsedWidth: collapsed.width },
            null,
            2
          ),
          contentType: 'application/json',
        });

        // The choice holds for the next thread view, also after a reload.
        await page.reload();
        await expect(show).toBeVisible();
        await expect(banner.locator('[data-thread-context-summary]')).toHaveCount(0);
        // The pill shows before the thread loads; wait for it, as a reader would.
        await expect(page.getByText('Step 14:', { exact: false })).toBeInViewport();

        await press(page, viewport.touch, show);
        await expect(banner.locator('[data-thread-context-summary]')).toHaveText(SUMMARY);
        await expect(resolve).toBeVisible();
        await expect(tag).toHaveCount(viewport.compact ? 0 : 1);
        // Show details unmounted with the pill; More, which can hide it again, has focus.
        await expect(more).toBeFocused();

        // Who resolved the thread follows its title (below it where the title
        // has no room beside it), and the chip lines up with More.
        const layouts = await pressAndReadResolved(banner, resolve, viewport.touch);
        await testInfo.attach('resolved-layouts.json', {
          body: JSON.stringify(layouts, null, 2),
          contentType: 'application/json',
        });
        layouts.forEach((layout, index) => {
          const diagnostic = `Resolved frame ${index + 1}: ${JSON.stringify(layout)}`;
          if (!layout?.title) throw new Error(diagnostic);
          const { title, by, a, b, hits, fills } = layout;
          if (viewport.touch) expect(layout.coarse, diagnostic).toBe(true);
          const beside = Math.abs(a.cy - b.cy) < 2 && b.left >= a.right;
          const under = viewport.compact && Math.abs(a.cx - b.cx) < 2 && b.top >= a.bottom;
          expect(beside || under, diagnostic).toBe(true);
          expect(
            hits.every(({ own, peer }) => own && !peer),
            diagnostic
          ).toBe(true);
          // The byline must be visible after paint; its arrival never gates the hit checks.
          if (index === 2) expect(by && by.width > 0 && by.height > 0, diagnostic).toBe(true);
          if (by && viewport.bylineBelow) {
            expect(by.top).toBeGreaterThanOrEqual(title.bottom);
            expect(title.width).toBeGreaterThan(100);
          } else if (by) {
            expect(Math.abs(by.cy - title.cy)).toBeLessThan(2);
            // Right after the title, not at the far end of the row.
            expect(by.left - title.right).toBeLessThan(16);
          }
          // Resolve is an icon the size of More. Resolved fills green; More keeps its own surface.
          expect(Math.abs(a.width - b.width)).toBeLessThan(1);
          expect(Math.abs(a.height - b.height)).toBeLessThan(1);
          expect(fills[1]).not.toBe(fills[0]);
        });
        expect(layouts, 'First resolved frame and two post-paint frames').toHaveLength(3);
        const resolved = banner.getByRole('button', { name: 'Resolved' });
        await expect(resolved).toHaveAccessibleDescription(/^Resolved by /);
        if (!viewport.touch) {
          // The click that resolved it closed the tooltip; point at it afresh.
          const { cx, cy } = layouts[2]!.b;
          await page.mouse.move(0, 0);
          await page.mouse.move(cx, cy);
          await expect(page.getByRole('tooltip')).toContainText('Resolved by');
          await expect(page.getByRole('tooltip')).toContainText('Reopen thread');
        }
        await page.screenshot({ path: testInfo.outputPath('resolved.png') });
      } finally {
        await matrixFetch(homeserver, `/rooms/${encodeURIComponent(roomId)}/leave`, {
          method: 'POST',
          accessToken: session.accessToken,
          body: '{}',
        }).catch(() => undefined);
      }
    });
  });
}
