import { randomUUID } from 'node:crypto';
import { expect, test, type Locator } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { join, PASSWORD, register, say } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';
import { seedRoomOverviewState } from '../helpers/matrix';

test.use({ reducedMotion: 'reduce' });

const label = 'caption proof thread';
const intro = "Review the print team's notes in the ";
const href = 'https://print-studio.test/proof';

const readGeometry = (link: Locator) =>
  link.evaluate(async (anchor) => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    );
    const body = anchor.closest('[data-reading-body]')!;
    const row = body.closest('[data-message-id]')!;
    const scroller = row.closest('[data-thread-header-scroller]')!;
    const line = anchor.getClientRects()[0]!;
    const point = { x: line.right - 2, y: line.top + line.height / 2 };
    const box = (node: Element) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y, width, height };
    };
    return {
      link: box(anchor),
      body: box(body),
      row: box(row),
      scrollTop: scroller.scrollTop,
      point,
      hits: [point.y, line.top + 0.25].map((y) =>
        anchor.contains(document.elementFromPoint(point.x, y))
      ),
    };
  });

for (const [width, height] of [
  [600, 300],
  [440, 850],
] as const) {
  test(`hover keeps the Modern link still and the full pill usable at ${width}×${height}`, async ({
    page,
  }) => {
    test.skip(!(await disposableHomeserverIsUp()), 'Test homeserver is not running.');
    test.setTimeout(120_000);
    await page.setViewportSize({ width, height });
    const id = randomUUID().slice(0, 8);
    const reader = await register(`link_reader_${id}`, 'Alex');
    const writer = await register(`link_writer_${id}`, 'Sam');
    const room = await createRoom(HOMESERVER, writer.token, {
      name: 'Print studio',
      invite: [reader.userId],
    });
    await join(reader, room);
    const thread = await say(writer, room, 'Print proof handoff');
    await say(writer, room, 'A short checklist for the print team.', thread);
    const event = await say(writer, room, `${intro}${label}.`, thread, {
      format: 'org.matrix.custom.html',
      formatted_body: `<p>${intro}<a href="${href}">${label}</a>.</p>`,
    });
    await say(writer, room, 'Leave final wording in the linked conversation.', thread);
    await say(writer, room, 'Keep one copy of the final proof at the desk.', thread);
    await say(writer, room, 'We will check the translated labels in the morning.', thread);

    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: reader.username,
      password: PASSWORD,
    });
    await seedRoomOverviewState({ page, roomId: room, userId: reader.userId, viewMode: 'compact' });
    await page.goto(`/home/${encodeURIComponent(room)}/?threadId=${encodeURIComponent(thread)}`);
    const row = page.locator(`[data-message-id="${event}"]`);
    const toolbar = row.locator('[data-message-toolbar]');
    const link = row.getByRole('link', { name: label, exact: true });
    await expect(link).toBeVisible();
    await page.mouse.move(2, 2);
    await link.evaluate(async (anchor) => {
      await document.fonts.ready;
      anchor.scrollIntoView({ block: 'center', behavior: 'instant' });
    });
    await expect(row.locator('[data-message-sender-line]')).toHaveCount(0);
    await expect(toolbar).toHaveCount(0);
    const before = await readGeometry(link);
    expect(before.hits).toEqual([true, true]);
    const stayed = await link.evaluateHandle((anchor) => {
      let outside = false;
      anchor.addEventListener(
        'pointerleave',
        () => {
          outside = true;
        },
        { once: true }
      );
      return () => !outside;
    });
    await page.mouse.move(before.point.x, before.point.y);
    await expect(toolbar).toBeVisible();
    expect(await readGeometry(link)).toEqual(before);
    expect(await stayed.evaluate((check) => check())).toBe(true);
    await stayed.dispose();
    expect((await toolbar.boundingBox())!.y).toBeLessThan(before.row.y);

    await page.context().route(href, (route) => route.fulfill({ body: 'Print proof' }));
    const [opened] = await Promise.all([
      page.context().waitForEvent('page'),
      page.mouse.click(before.point.x, before.point.y),
    ]);
    await expect(opened).toHaveURL(href);
    await opened.close();
    await page.mouse.move(before.point.x, before.point.y);

    const quick = toolbar.getByRole('button');
    const reaction = quick.filter({ hasText: '👍' });
    await expect(quick.filter({ hasText: '❤️' })).toBeVisible();
    await expect(quick.filter({ hasText: '😂' })).toBeVisible();
    await reaction.click();
    await expect(reaction).toHaveAttribute('aria-pressed', 'true');
    await expect(toolbar.getByRole('button', { name: 'Add Reaction' })).toBeVisible();
    await expect(toolbar.getByRole('button', { name: 'Reply', exact: true })).toBeVisible();
    await expect(toolbar.getByRole('button', { name: 'More Options' })).toBeVisible();
  });
}
