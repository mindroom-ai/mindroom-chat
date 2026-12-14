import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { DISPOSABLE_HOMESERVER as HS, registerDisposableUser } from '../helpers/disposableAccounts';
import {
  joinRoom,
  seedRoomOverviewState,
  sendRoomMessage,
  threadRelation,
} from '../helpers/matrix';

const href = 'https://example.invalid/maintenance-guide';
const guide = 'revised installation instructions and maintenance checklist';
const LATEST_MARGIN = 96;

for (const viewport of [
  { width: 600, height: 300 },
  { width: 1280, height: 800 },
]) {
  test(`Jump to Latest preserves a stationary link click at ${viewport.width}px`, async ({
    page,
    context,
  }) => {
    await page.setViewportSize(viewport);
    await context.route(href, (route) =>
      route.fulfill({ contentType: 'text/html', body: 'Maintenance guide' })
    );
    const reader = await registerDisposableUser(`reader_${randomUUID()}`, randomUUID());
    const writer = await registerDisposableUser(`writer_${randomUUID()}`, randomUUID());
    const roomId = await createRoom(HS, writer.accessToken, {
      name: 'Install review',
      invite: [reader.userId],
    });
    await joinRoom(HS, reader.accessToken, roomId);
    const send = (body: string, extra = {}, token = writer.accessToken) =>
      sendRoomMessage(HS, token, roomId, { msgtype: 'm.text', body, ...extra });
    const root = await send('Review the updated installation guide');
    const reply = threadRelation(root);
    for (let i = 1; i <= (viewport.width === 600 ? 4 : 27); i += 1) {
      // eslint-disable-next-line no-await-in-loop
      await send(`Step ${i}: check the label.`, reply);
    }
    await send('Which document should I use?', reply, reader.accessToken);
    await send(`See the ${guide}.`, {
      ...reply,
      format: 'org.matrix.custom.html',
      formatted_body: `See the <a href="${href}">${guide}</a>.`,
    });
    for (const body of [
      'Check the diagram.',
      'Confirm the sizes.',
      'Verify the units.',
      'Send the draft.',
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await send(body, reply);
    }
    await loginWithPassword(page, { homeserver: HS, ...reader });
    await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'compact' });
    await page.goto(`/home/${encodeURIComponent(roomId)}/?threadId=${encodeURIComponent(root)}`);

    const scroll = page.locator('[data-thread-header-scroller]');
    const link = scroll.getByRole('link', { name: guide });
    const jump = page.getByRole('button', { name: 'Jump to Latest' });
    const distance = () =>
      scroll.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
    await expect(scroll.getByText('Send the draft.')).toBeInViewport();
    await expect.poll(distance).toBeLessThan(2);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));

    // Learn the actual dock position from an unobstructed appearance, then return to live end.
    const pane = (await scroll.boundingBox())!;
    const clear = { x: pane.x + 24, y: pane.y + pane.height * 0.6 };
    await page.mouse.move(clear.x, clear.y);
    await page.mouse.wheel(0, -145);
    await expect(jump).toBeVisible();
    const dock = (await jump.boundingBox())!;
    await jump.click();
    await expect(jump).toHaveCount(0);
    await expect.poll(distance).toBeLessThan(2);

    const y = Math.round(dock.y + dock.height / 2);
    const line = await link.evaluate((el) => {
      const { left, right } = el.getClientRects()[0]!;
      return { left, right };
    });
    const left = Math.max(dock.x, line.left);
    const right = Math.min(dock.x + dock.width, line.right);
    expect(right - left).toBeGreaterThan(8);
    const x = Math.round((left + right) / 2);
    const lateAim = viewport.width === 1280;
    if (lateAim) await page.mouse.move(clear.x, clear.y);
    else await page.mouse.move(x, y);
    const dy = await link.evaluate((el, y) => {
      const { top, height } = el.getClientRects()[0]!;
      return Math.round(top + height / 2 - y);
    }, y);
    expect(dy).toBeLessThan(-LATEST_MARGIN);
    const scrollEnd = await scroll.evaluateHandle(
      (el, { x, y, margin }) => ({
        link: new Promise((resolve) => {
          const onScrollEnd = () => {
            // The calibration jump can report scrollend after we've read the live position.
            if (el.scrollHeight - el.clientHeight - el.scrollTop <= margin) return;
            el.removeEventListener('scrollend', onScrollEnd);
            resolve(document.elementFromPoint(x, y)?.closest('a')?.href);
          };
          el.addEventListener('scrollend', onScrollEnd);
        }),
      }),
      { x, y, margin: LATEST_MARGIN }
    );
    await page.mouse.wheel(0, dy);
    expect(await scrollEnd.evaluate((result) => result.link)).toBe(href);
    if (lateAim) await page.mouse.move(x, y);
    await scrollEnd.dispose();
    await expect(jump).toBeAttached(); // The intentional scroll-away debounce has elapsed.
    await expect(jump).toHaveCSS('opacity', '0');
    const hit = await page.evaluate(
      ({ x, y }) => {
        const target = document.elementFromPoint(x, y);
        return target?.closest('a')?.href ?? target?.closest('button')?.title;
      },
      { x, y }
    );
    expect.soft(hit).toBe(href);

    // Do not use a locator click: it would re-aim or retry instead of clicking at the parked point.
    const popup = page.waitForEvent('popup', { timeout: 5000 });
    await page.mouse.down();
    await page.mouse.up();
    const destination = await popup;
    await expect(destination).toHaveURL(href);
    await destination.close();
    await expect.poll(distance).toBeGreaterThan(LATEST_MARGIN);

    await page.mouse.move(clear.x, clear.y);
    await expect(jump).toHaveCSS('opacity', '1');
    await jump.click();
    await expect(jump).toHaveCount(0);
    await expect.poll(distance).toBeLessThan(2);
  });
}
