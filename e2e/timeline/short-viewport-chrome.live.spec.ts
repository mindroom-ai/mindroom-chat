import { expect, test, type Page } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import {
  createPrivateRoom,
  loginToMatrix,
  matrixFetch,
  sendRoomMessage,
  sendStateEvent,
} from '../helpers/matrix';

const ROOM_NAME = 'Study notes';
const ROOM_TOPIC = 'Private room for questions and study notes';
const SUMMARY = 'Explaining eigenvalue problems across modal analysis and numerical methods';
const WRAPPED_SUMMARY =
  'How to use eigenvalues and eigenvectors to find the modes of vibration and natural frequencies of a structure';

/** Where the room's chrome starts: below a phone's top bar, or at the top without one. */
const chromeTop = (page: Page) =>
  page.evaluate(
    () => document.querySelector('[data-phone-top-bar]')?.getBoundingClientRect().bottom ?? 0
  );

const openRoute = (page: Page, url: string) =>
  page.evaluate((path) => {
    window.history.pushState(null, '', path);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, url);

// Thread chrome stacks the room header, the thread banner, the composer and
// the receipt row. On a landscape phone that left about a third of the
// viewport for messages; short touch screens now keep a single bar at the top.
// `shortChrome`: the screen is short, so the room chrome keeps a single bar. `compactBanner`: the
// thread banner is a phone's or narrow, so it leaves the tags to its menu.
for (const viewport of [
  {
    name: 'landscape phone',
    width: 667,
    height: 375,
    touch: true,
    shortChrome: true,
    compactBanner: true,
    summary: 'Eigenvalue problems',
  },
  {
    name: 'landscape phone with a wrapped title',
    width: 667,
    height: 375,
    touch: true,
    shortChrome: true,
    compactBanner: true,
    summary: WRAPPED_SUMMARY,
  },
  {
    name: 'large landscape phone',
    width: 844,
    height: 390,
    touch: true,
    shortChrome: true,
    compactBanner: true,
  },
  {
    name: 'portrait phone',
    width: 390,
    height: 844,
    touch: true,
    shortChrome: false,
    compactBanner: true,
  },
  {
    name: 'short desktop window',
    width: 1280,
    height: 400,
    touch: false,
    shortChrome: false,
    compactBanner: false,
  },
]) {
  test.describe(viewport.name, () => {
    test.use({ hasTouch: viewport.touch, isMobile: viewport.touch });

    test(`${viewport.width}x${viewport.height} ${
      viewport.shortChrome ? 'compacts' : 'keeps'
    } the room chrome`, async ({ page }, testInfo) => {
      test.skip(!hasPrimaryCredentials(), 'Local Matrix credentials required');
      const summary = viewport.summary ?? SUMMARY;
      await page.setViewportSize({ width: viewport.width, height: viewport.height });
      // The local Matrix fixture has no provisioning service.
      await page.route('**/v1/local-mindroom/connections', (route) =>
        route.fulfill({ json: { connections: [] } })
      );
      await page.addInitScript(() => {
        localStorage.setItem(
          'settings',
          JSON.stringify({ useSystemTheme: false, themeId: 'dark-theme', isPeopleDrawer: false })
        );
      });
      const homeserver = getHomeserver();
      const credentials = getPrimaryCredentials();
      const session = await loginToMatrix(homeserver, credentials.username, credentials.password);
      const roomId = await createPrivateRoom(homeserver, session.accessToken, {
        name: ROOM_NAME,
        topic: ROOM_TOPIC,
      });
      try {
        const rootId = await sendRoomMessage(homeserver, session.accessToken, roomId, {
          msgtype: 'm.text',
          body: 'Can you explain eigenvalue problems in structural analysis?',
        });
        const inThread = {
          rel_type: 'm.thread',
          event_id: rootId,
          is_falling_back: true,
          'm.in_reply_to': { event_id: rootId },
        };
        await sendRoomMessage(homeserver, session.accessToken, roomId, {
          msgtype: 'm.notice',
          body: summary,
          'io.mindroom.thread_summary': {
            version: 1,
            summary,
            generated_at: Date.now(),
            message_count: 4,
          },
          'm.relates_to': inThread,
        });
        await sendStateEvent(
          homeserver,
          session.accessToken,
          roomId,
          'com.mindroom.thread.tags',
          rootId,
          { tags: { fea: { set_by: session.userId, set_at: new Date().toISOString() } } }
        );
        for (let index = 1; index <= 8; index += 1) {
          // eslint-disable-next-line no-await-in-loop
          await sendRoomMessage(homeserver, session.accessToken, roomId, {
            msgtype: 'm.text',
            body: `Step ${index}: An eigenvalue problem asks which vectors keep their direction under a linear map.\nIn modal analysis each eigenvector is a mode shape and each eigenvalue a squared natural frequency.`,
            'm.relates_to': inThread,
          });
        }

        await loginWithPassword(page, { homeserver, ...credentials });
        await openRoute(page, `/home/${encodeURIComponent(roomId)}`);
        const header = '[data-room-header] > header';
        const roomHeader = page
          .locator(`${header}:not([data-testid="thread-column"] *)`)
          .filter({ hasText: ROOM_NAME });
        await expect(roomHeader).toBeVisible();
        const topic = roomHeader.getByRole('button', { name: ROOM_TOPIC, includeHidden: true });
        // Phone widths (up to 750 px) leave the topic out of the room header.
        const phone = viewport.width <= 750;
        if (phone) await expect(topic, 'phones leave the topic out').toHaveCount(0);
        else await expect(topic).toBeAttached();
        await page.screenshot({ path: testInfo.outputPath('room.png') });
        if (viewport.shortChrome) {
          await expect(topic, 'short viewports drop the topic line').toBeHidden();
          expect((await roomHeader.boundingBox())!.height).toBeLessThanOrEqual(44);
        } else if (!phone) {
          await expect(topic).toBeVisible();
        }

        await openRoute(
          page,
          `/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(rootId)}`
        );
        // A filling thread has its own copy of the room header, above its banner.
        const column = page.getByTestId('thread-column');
        const threadHeader = column.locator(header).filter({ hasText: ROOM_NAME });
        const banner = column.locator('[data-thread-context-banner]');
        const footer = column.locator('[data-footer-of="thread"]');
        const following = '[data-room-following]';
        const title = banner.locator('[data-thread-context-summary]');
        await expect(title).toHaveText(summary);
        await expect(column.getByText('Step 8:', { exact: false })).toBeInViewport();
        const more = banner.getByRole('button', { name: 'Thread options' });
        await expect(more).toBeVisible();
        const scroll = column.locator('[data-thread-count]').locator('xpath=../..');
        await expect
          .poll(() =>
            scroll.evaluate(
              (element) => element.scrollHeight - element.scrollTop - element.clientHeight
            )
          )
          .toBeLessThan(2);
        await page.screenshot({ path: testInfo.outputPath('thread.png') });

        const bannerBox = (await banner.boundingBox())!;
        const composerBox = (await footer.boundingBox())!;
        const visibleMessages = composerBox.y - (bannerBox.y + bannerBox.height);
        await testInfo.attach('geometry', {
          body: JSON.stringify({ bannerBox, composerBox, visibleMessages }, null, 2),
          contentType: 'application/json',
        });

        if (viewport.shortChrome) {
          await expect(threadHeader).toBeAttached();
          await expect(threadHeader, 'the thread banner replaces the room header').toBeHidden();
          // Right below the app's top bar where a phone has one (667 wide), else at the top.
          expect(bannerBox.y - (await chromeTop(page))).toBeLessThan(12);
          if (summary !== WRAPPED_SUMMARY) {
            expect(bannerBox.height, 'the thread banner is a single row').toBeLessThanOrEqual(48);
          }
          // A titled thread has no eyebrow on any screen.
          await expect(banner.getByText('Thread View', { exact: true })).toHaveCount(0);
          const resolve = banner.getByRole('button', { name: 'Resolve', includeHidden: true });
          await expect(resolve).toBeAttached();
          await expect(resolve).toBeHidden();
          await expect(
            banner.getByText('fea', { exact: true }).filter({ visible: true })
          ).toHaveCount(0);
          // Who has read the latest message gives its line to the messages too.
          await expect(column.locator(following)).toBeHidden();
          expect(visibleMessages / viewport.height).toBeGreaterThan(0.55);

          // Tags, pinning and resolving stay reachable from the actions menu. The banner is
          // narrow here too, so the menu lists the tags at its top instead of a Tags item.
          await more.click();
          const menu = page.getByRole('menu', { name: 'Thread options' });
          await expect(menu.locator('[data-thread-menu-tags]')).toBeVisible();
          await expect(menu.locator('[data-thread-action="tags"]')).toHaveCount(0);
          await expect(menu.locator('[data-thread-action="resolve"]')).toBeVisible();
          await expect(menu.locator('[data-thread-action="pin"]')).toBeVisible();
          await menu.locator('[data-thread-action="resolve"]').click();
          // A resolved thread keeps its status alongside the title, even when the title wraps.
          const resolved = banner.getByRole('button', { name: 'Resolved' });
          await expect(resolved).toBeVisible();
          // The row hides the byline, but the button still says who resolved it.
          const byline = banner.locator('[data-thread-resolution-byline]');
          await expect(byline).toBeAttached();
          await expect(byline).toBeHidden();
          await expect(resolved).toHaveAccessibleDescription(/^Resolved by /);
          // The menu ignores Escape while the change is saving.
          await expect(menu.locator('[data-thread-action="resolve"]')).toBeEnabled();
          await page.keyboard.press('Escape');
          await expect(menu).toBeHidden();
          const back = banner.getByRole('button', { name: 'Back', exact: true });
          const resolvedBanner = (await banner.boundingBox())!;
          if (summary === WRAPPED_SUMMARY) {
            await expect(title).toHaveText(summary);
            const { lineHeight, clipped } = await title.evaluate((element) => {
              const style = getComputedStyle(element);
              return {
                lineHeight: parseFloat(style.lineHeight),
                clipped:
                  element.scrollHeight > element.clientHeight + 1 ||
                  element.scrollWidth > element.clientWidth + 1 ||
                  style.textOverflow === 'ellipsis',
              };
            });
            const titleBox = (await title.boundingBox())!;
            expect(titleBox.height / lineHeight).toBeCloseTo(2);
            expect(clipped, 'the whole two-line title fits').toBe(false);
            // One banner row: the whole title fits, with only vertical padding adding height.
            const bannerBottom = resolvedBanner.y + resolvedBanner.height;
            expect(titleBox.y).toBeGreaterThanOrEqual(resolvedBanner.y);
            expect(titleBox.y + titleBox.height).toBeLessThanOrEqual(bannerBottom);
            expect(resolvedBanner.height).toBeLessThanOrEqual(titleBox.height + 16);
            const backBox = (await back.boundingBox())!;
            const moreBox = (await more.boundingBox())!;
            const resolvedBox = (await resolved.boundingBox())!;
            expect(backBox.x + backBox.width).toBeLessThanOrEqual(titleBox.x);
            expect(titleBox.x + titleBox.width).toBeLessThanOrEqual(moreBox.x);
            expect(moreBox.x + moreBox.width).toBeLessThanOrEqual(resolvedBox.x);
            for (const button of [backBox, moreBox, resolvedBox]) {
              expect(button.y + button.height / 2).toBeCloseTo(titleBox.y + titleBox.height / 2, 0);
            }
            const messageHeight = (await footer.boundingBox())!.y - bannerBottom;
            expect(messageHeight / viewport.height).toBeGreaterThan(0.55);
          } else {
            expect(resolvedBanner.height).toBeLessThanOrEqual(48);
          }

          // Rotating re-measures the header inset the sticky banner sits under.
          await page.setViewportSize({ width: viewport.height, height: viewport.width });
          await expect(threadHeader).toBeVisible();
          await expect
            .poll(async () => {
              const headerBox = (await threadHeader.boundingBox())!;
              return (await banner.boundingBox())!.y - (headerBox.y + headerBox.height);
            })
            .toBeGreaterThanOrEqual(0);
          await page.setViewportSize({ width: viewport.width, height: viewport.height });
          await expect(threadHeader).toBeAttached();
          await expect(threadHeader).toBeHidden();
          await expect
            .poll(async () => (await banner.boundingBox())!.y - (await chromeTop(page)))
            .toBeLessThan(12);

          // Leaving the thread brings the room header back.
          await back.click();
          await expect(column).toBeHidden();
          await expect(roomHeader).toBeVisible();
        } else {
          await expect(threadHeader).toBeVisible();
          await expect(banner.getByText('Thread View', { exact: true })).toHaveCount(0);
          await expect(banner.getByRole('button', { name: 'Resolve' })).toBeVisible();
          // A compact banner leaves the tags to its menu.
          await expect(
            banner.getByText('fea', { exact: true }).filter({ visible: true })
          ).toHaveCount(viewport.compactBanner ? 0 : 1);
          // No strip under the composer keeps room for the names any more.
          await expect(footer.locator(following)).toHaveCount(0);
        }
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
