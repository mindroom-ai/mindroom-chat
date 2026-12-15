import { expect, test, type Locator } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import { expectInsetScrollbar, expectScrollbarBounds } from '../helpers/insetScrollbar';
import {
  createPrivateRoom,
  leaveAndForgetRoom,
  loginToMatrix,
  sendRoomMessage,
  threadRelation,
} from '../helpers/matrix';
import { threadPath } from '../helpers/threadHistory';

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1280, height: 900 },
]) {
  test(`thread messages scroll behind the pinned summary at ${viewport.width}px`, async ({
    page,
  }, testInfo) => {
    test.skip(!hasPrimaryCredentials(), 'Local Matrix credentials required');
    await page.setViewportSize(viewport);
    // The local Matrix fixture has no provisioning service.
    await page.route('**/v1/local-mindroom/connections', (route) =>
      route.fulfill({ json: { connections: [] } })
    );
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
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
      name: 'Design review',
      topic: 'Local glass layout fixture',
    });
    try {
      const rootId = await sendRoomMessage(homeserver, session.accessToken, roomId, {
        msgtype: 'm.text',
        body: 'Review the floating thread summary',
      });
      await sendRoomMessage(homeserver, session.accessToken, roomId, {
        msgtype: 'm.notice',
        body: 'Keep the conversation visible beneath the thread controls',
        'io.mindroom.thread_summary': {
          version: 1,
          summary: 'Keep the conversation visible beneath the thread controls',
          generated_at: Date.now(),
          message_count: 1,
        },
        ...threadRelation(rootId),
      });
      for (let index = 1; index <= 16; index += 1) {
        // eslint-disable-next-line no-await-in-loop
        await sendRoomMessage(homeserver, session.accessToken, roomId, {
          msgtype: 'm.text',
          body: `Design note ${index}: Messages should flow underneath the translucent summary.\nKeep the controls clear and easy to reach while reading the conversation.`,
          ...threadRelation(rootId),
        });
      }
      await loginWithPassword(page, { homeserver, ...credentials });
      await page.evaluate(
        (url) => {
          window.history.pushState(null, '', url);
          window.dispatchEvent(new PopStateEvent('popstate'));
        },
        threadPath(roomId, rootId)
      );
      const thread = page.getByTestId('thread-column');
      const banner = thread.locator('[data-thread-context-banner]');
      const summary = banner.locator('[data-thread-context-summary]');
      const scroll = thread.locator('[data-thread-header-scroller]');
      const footer = thread.locator('[data-footer-of="thread"]');
      const composer = footer.locator('[data-editable-name="RoomInput"]');
      const lastMessage = thread.getByText('Design note 16:', { exact: false });
      const distanceFromBottom = () =>
        scroll.evaluate(
          (element) => element.scrollHeight - element.scrollTop - element.clientHeight
        );
      const clearanceBelowBanner = async (message: Locator) => {
        const headerBox = (await banner.boundingBox())!;
        const messageBox = (await message.boundingBox())!;
        return messageBox.y - headerBox.y - headerBox.height;
      };
      await expect(banner).toBeVisible();
      await expect(summary).toBeVisible();
      await expect(lastMessage).toBeInViewport();
      await expect.poll(distanceFromBottom).toBeLessThan(2);
      const initialBanner = await banner.boundingBox();
      const viewportBox = await scroll.boundingBox();
      const roomHeader = page.locator('header').filter({ hasText: 'Design review' });
      // The element around the row draws the header's surface; the row shows it.
      const roomHeaderSurface = roomHeader.locator('xpath=..');
      await expect(roomHeaderSurface).toHaveCSS('box-shadow', 'none');
      await expect(roomHeaderSurface).toHaveCSS('backdrop-filter', /^blur\(12px\)/);
      const roomHeaderBox = (await roomHeader.boundingBox())!;
      const composerBox = (await composer.boundingBox())!;
      expect(initialBanner).not.toBeNull();
      expect(viewportBox).not.toBeNull();
      expect(viewportBox!.y, 'messages extend behind the room header').toBeLessThanOrEqual(
        roomHeaderBox.y
      );
      expect(
        viewportBox!.y + viewportBox!.height,
        'messages extend behind the composer and receipt footer'
      ).toBeGreaterThan(composerBox.y + composerBox.height);
      expect(viewportBox!.y, 'the message viewport extends behind the summary').toBeLessThan(
        initialBanner!.y
      );
      await expect
        .poll(() =>
          scroll.evaluate((element) =>
            Number.parseFloat(getComputedStyle(element).scrollPaddingTop)
          )
        )
        .toBeGreaterThan(initialBanner!.height);

      await expectInsetScrollbar(page, scroll, banner, footer);

      const centerX = viewportBox!.x + viewportBox!.width / 2;
      const belowBannerY = initialBanner!.y + initialBanner!.height + 60;
      await page.mouse.move(centerX, belowBannerY);
      await page.mouse.wheel(0, -10000);
      await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeLessThan(2);
      const firstMessage = thread.locator('[data-message-item="0"]');
      await expect(firstMessage).toBeVisible();
      const firstBox = await firstMessage.boundingBox();
      expect(firstBox!.y, 'the first message can be read below the summary').toBeGreaterThanOrEqual(
        initialBanner!.y + initialBanner!.height
      );
      await scroll.getByRole('scrollbar').hover();
      await page.screenshot({ path: testInfo.outputPath('scrollbar-top.png') });
      await page.mouse.move(centerX, belowBannerY);

      const historyTarget = await scroll.evaluate((element) =>
        Math.min(380, (element.scrollHeight - element.clientHeight) / 2)
      );
      await page.mouse.wheel(0, historyTarget);
      await expect
        .poll(() => scroll.evaluate((element) => element.scrollTop))
        .toBeGreaterThan(historyTarget - 2);
      await expect.poll(distanceFromBottom).toBeGreaterThan(100);
      await expect
        .poll(async () => (await banner.boundingBox())!.y)
        .toBeCloseTo(initialBanner!.y, 0);
      const rowsBehindBanner = await thread.locator('[data-message-item]').evaluateAll(
        (rows, box) =>
          rows.filter((row) => {
            const rect = row.getBoundingClientRect();
            return rect.top < box.y + box.height && rect.bottom > box.y;
          }).length,
        initialBanner!
      );
      expect(rowsBehindBanner, 'rendered messages continue behind the glass').toBeGreaterThan(0);
      // A thread has no [+all] line over its rows (live-test L8-F002: it used to float over
      // their text, then took a line of its own; now only the room has it).
      await expect(
        page.getByRole('button', { name: /^(Expand|Collapse) all long messages$/ })
      ).toHaveCount(0);
      const emptyFooterHeight = (await footer.boundingBox())!.height;
      const draft = 'Draft line one\nDraft line two\nDraft line three\nDraft line four';
      const clearComposer = async () => {
        // Wait for the browser to deliver the full editor selection before deleting it.
        const handoff = await composer.evaluateHandle(
          (editor, expected) => {
            const doc = editor.ownerDocument;
            const watch = new AbortController();
            const onSelection = () => {
              const range = doc.getSelection();
              if (doc.activeElement !== editor || !range || range.isCollapsed) return;
              if (!editor.contains(range.anchorNode) || !editor.contains(range.focusNode)) return;
              if (range.toString().replace(/\s+/g, '') === expected) watch.abort();
            };
            doc.addEventListener('selectionchange', onSelection, { signal: watch.signal });
            return watch;
          },
          draft.replace(/\s+/g, '')
        );
        try {
          await composer.press('ControlOrMeta+a');
          await expect.poll(() => handoff.evaluate((watch) => watch.signal.aborted)).toBe(true);
          await composer.press('Backspace');
        } finally {
          await handoff.evaluate((watch) => watch.abort());
          await handoff.dispose();
        }
        // Slate's placeholder is not draft text. Check deletion before leaving the editor.
        await expect
          .poll(async () =>
            (await composer.locator('[data-slate-string]').allTextContents()).join('')
          )
          .toBe('');
        await composer.blur();
        await expect
          .poll(async () => (await footer.boundingBox())!.height)
          .toBeCloseTo(emptyFooterHeight, 0);
      };
      const growComposer = async () => {
        const previousHeight = (await footer.boundingBox())!.height;
        await composer.fill(draft);
        await expect(composer).toContainText('Draft line four');
        await expect
          .poll(async () => (await footer.boundingBox())!.height)
          .toBeGreaterThan(previousHeight);
        await expect
          .poll(async () => {
            const padding = await scroll.evaluate((element) =>
              Number.parseFloat(getComputedStyle(element).scrollPaddingBottom)
            );
            return padding - (await footer.boundingBox())!.height;
          })
          .toBeCloseTo(0, 0);
      };
      const historyTop = await scroll.evaluate((element) => element.scrollTop);
      await growComposer();
      await expectScrollbarBounds(scroll, banner, footer);
      await expect
        .poll(() => scroll.evaluate((element) => element.scrollTop))
        .toBeCloseTo(historyTop, 0);
      await clearComposer();
      await expectScrollbarBounds(scroll, banner, footer);
      await expect
        .poll(() => scroll.evaluate((element) => element.scrollTop))
        .toBeCloseTo(historyTop, 0);
      await page.mouse.move(viewport.width - 2, viewport.height - 2);
      await scroll.getByRole('scrollbar').hover();
      await page.screenshot({ path: testInfo.outputPath('thread-overlay.png') });

      await page.getByRole('button', { name: 'Jump to Latest', exact: true }).click();
      await expect.poll(distanceFromBottom).toBeLessThan(2);
      await growComposer();
      await expect.poll(distanceFromBottom).toBeLessThan(2);
      const lastBox = (await lastMessage.boundingBox())!;
      expect(lastBox.y + lastBox.height).toBeLessThanOrEqual((await footer.boundingBox())!.y);
      await clearComposer();
      await expect.poll(distanceFromBottom).toBeLessThan(2);

      await scroll.getByRole('scrollbar').hover();
      await page.screenshot({ path: testInfo.outputPath('scrollbar-bottom.png') });
      await banner.getByRole('button', { name: 'Resolve', exact: true }).click();
      const resolved = banner.getByRole('button', { name: 'Resolved', exact: true });
      await expect(resolved).toBeVisible();
      await expect(resolved).toBeEnabled();
      if (viewport.width === 390) {
        await page.setViewportSize({ width: 390, height: 568 });
        await expect(resolved).toBeInViewport();
        await expectScrollbarBounds(scroll, banner, footer);
      }
      await page.mouse.move(centerX, 300);
      await page.mouse.wheel(0, -10000);
      await expect.poll(() => scroll.evaluate((element) => element.scrollTop)).toBeLessThan(2);
      await expect.poll(() => clearanceBelowBanner(firstMessage)).toBeGreaterThanOrEqual(0);
      const targetMessage = thread.locator('[data-message-item="4"]');
      await targetMessage.evaluate((element) => element.scrollIntoView({ block: 'start' }));
      await expect.poll(() => clearanceBelowBanner(targetMessage)).toBeGreaterThanOrEqual(0);
      await banner.getByRole('button', { name: 'Back', exact: true }).click();
      await expect(thread).toBeHidden();
      await expect(page.locator('[data-thread-context-summary]')).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally {
      try {
        await leaveAndForgetRoom(homeserver, session.accessToken, roomId);
      } catch (error) {
        expect.soft(error, 'Local fixture cleanup').toBeUndefined();
      }
    }
  });
}
