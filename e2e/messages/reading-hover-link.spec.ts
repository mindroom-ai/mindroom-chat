import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { expect, test, type Locator, type Page } from '@playwright/test';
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
const wideLabel = 'Review the updated print proof and the final captions before the press run';
const intro = "Review the print team's notes in the ";
const href = 'https://print-studio.test/proof';

const openProof = async (
  page: Page,
  width: number,
  height: number,
  { threeLines = false, nextIsLatest = false, wideLink = false } = {}
) => {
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
  const reply = async (body: string, extra?: Record<string, unknown>) => {
    // The timeline breaks timestamp ties by event ID, not send order. Leave one full
    // timestamp tick after the preceding send completed, regardless of clock alignment.
    const nextTick = performance.now() + 1;
    while (performance.now() < nextTick) {
      // eslint-disable-next-line no-await-in-loop -- yield until the clock advances
      await setImmediate();
    }
    return say(writer, room, body, thread, extra);
  };
  await reply('The proofs are ready.');
  if (nextIsLatest) {
    for (let index = 1; index <= 20; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- keep the replies in order
      await reply(`Previous proof note ${index}.`);
    }
  }
  const lead = await reply('A short checklist for the print team.');
  const linkLabel = wideLink ? wideLabel : label;
  const prefix = wideLink ? '' : intro;
  const plain = `${prefix}${linkLabel}.`;
  const linked = `${prefix}<a href="${href}">${linkLabel}</a>.`;
  const lines = (text: string) =>
    threeLines ? ['The editor finished the notes.', text, 'Print one copy for the desk.'] : [text];
  const sendLink = () =>
    reply(lines(plain).join('\n'), {
      format: 'org.matrix.custom.html',
      formatted_body: `<p>${lines(linked).join('<br>')}</p>`,
    });
  const event = await sendLink();
  const next = nextIsLatest
    ? await sendLink()
    : await reply('Leave final wording in the linked conversation.');
  if (!nextIsLatest) {
    await reply('Keep one copy of the final proof at the desk.');
    await reply('We will check the translated labels in the morning.');
  }

  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: reader.username,
    password: PASSWORD,
  });
  await seedRoomOverviewState({ page, roomId: room, userId: reader.userId, viewMode: 'compact' });
  await page.goto(`/home/${encodeURIComponent(room)}/?threadId=${encodeURIComponent(thread)}`);
  const message = (id: string) => page.locator(`[data-message-id="${id}"]`);
  const row = message(event);
  const link = row.getByRole('link', { name: linkLabel, exact: true });
  await expect(link).toBeVisible();
  await page.mouse.move(2, 2);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  return { row, link, lead: message(lead), next: message(next) };
};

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
      visibleBottom:
        scroller.getBoundingClientRect().bottom -
        (Number.parseFloat(getComputedStyle(scroller).scrollPaddingBottom) || 0),
      point,
      hits: [point.y, line.top + 0.25].map((y) =>
        anchor.contains(document.elementFromPoint(point.x, y))
      ),
    };
  });

const openLink = async (page: Page, { x, y }: { x: number; y: number }) => {
  await page.context().route(href, (route) => route.fulfill({ body: 'Print proof' }));
  const [opened] = await Promise.all([page.context().waitForEvent('page'), page.mouse.click(x, y)]);
  await expect(opened).toHaveURL(href);
  await opened.close();
};

const reactWithFullPill = async (toolbar: Locator) => {
  const quick = toolbar.getByRole('button');
  const reaction = quick.filter({ hasText: '👍' });
  await expect(quick.filter({ hasText: '❤️' })).toBeVisible();
  await expect(quick.filter({ hasText: '😂' })).toBeVisible();
  await reaction.click();
  await expect(reaction).toHaveAttribute('aria-pressed', 'true');
  await expect(toolbar.getByRole('button', { name: 'Add Reaction' })).toBeVisible();
  await expect(toolbar.getByRole('button', { name: 'Reply', exact: true })).toBeVisible();
  await expect(toolbar.getByRole('button', { name: 'More Options' })).toBeVisible();
};

for (const [width, height] of [
  [600, 300],
  [440, 850],
] as const) {
  test(`hover keeps the Modern link still and the full pill usable at ${width}×${height}`, async ({
    page,
  }) => {
    const { row, link } = await openProof(page, width, height);
    const toolbar = row.locator('[data-message-toolbar]');
    await link.evaluate((anchor) => {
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

    await openLink(page, before.point);
    await page.mouse.move(before.point.x, before.point.y);

    await reactWithFullPill(toolbar);
  });
}

const placeByBanner = async (row: Locator, gap: number) => {
  await expect(row.locator('[data-message-sender-line]')).toHaveCount(0);
  await expect
    .poll(() =>
      row.evaluate(async (element, offset) => {
        const scroller = element.closest('[data-thread-header-scroller]')!;
        const banner = scroller.querySelector('[data-thread-header-banner]')!;
        scroller.scrollBy({
          top: element.getBoundingClientRect().top - banner.getBoundingClientRect().bottom - offset,
          behavior: 'instant',
        });
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        );
        return Math.round(
          element.getBoundingClientRect().top - banner.getBoundingClientRect().bottom
        );
      }, gap)
    )
    .toBe(gap);
};

for (const direction of ['up', 'down'] as const) {
  test(`moving ${direction} from a hovered row still reaches the adjacent reply's link`, async ({
    page,
  }) => {
    const { lead, link, next } = await openProof(page, 600, 300);
    const hovered = direction === 'up' ? next : lead;
    await placeByBanner(hovered, direction === 'up' ? 42 : 10);
    const before = await readGeometry(link);
    const row = (await hovered.boundingBox())!;
    await page.mouse.move(before.point.x, row.y + row.height / 2);
    const toolbar = hovered.locator('[data-message-toolbar]');
    await expect(toolbar).toBeVisible();
    const pill = (await toolbar.boundingBox())!;
    const body = (await hovered.locator('[data-reading-body]').boundingBox())!;
    const edge = direction === 'up' ? body.y - pill.height : row.y + row.height;
    // An unchecked placement at this edge would take the link's click.
    expect(before.point.x).toBeGreaterThan(pill.x);
    expect(before.point.x).toBeLessThan(pill.x + pill.width);
    expect(before.point.y).toBeGreaterThan(edge);
    expect(before.point.y).toBeLessThan(edge + pill.height);
    expect(edge + pill.height).toBeLessThanOrEqual(before.visibleBottom);
    expect(before.hits).toEqual([true, true]);
    expect(await readGeometry(link)).toEqual(before);
    await page.mouse.move(before.point.x, before.point.y);
    await openLink(page, before.point);
  });
}

test('the full pill stays clickable between the banner, link and composer', async ({ page }) => {
  const { row, link } = await openProof(page, 600, 300, { threeLines: true });
  await placeByBanner(row, -16);
  const before = await readGeometry(link);
  const firstFrames = await link.evaluateHandle((anchor, { x, y }) => {
    let hit = true;
    let frame = requestAnimationFrame(function sample() {
      hit &&= anchor.contains(document.elementFromPoint(x, y));
      frame = requestAnimationFrame(sample);
    });
    return () => {
      cancelAnimationFrame(frame);
      return hit;
    };
  }, before.point);
  await page.mouse.move(before.point.x, before.point.y);
  const toolbar = row.locator('[data-message-toolbar]');
  await expect(toolbar).toBeVisible();
  expect(before.hits).toEqual([true, true]);
  expect(await readGeometry(link)).toEqual(before);
  expect(await firstFrames.evaluate((stop) => stop())).toBe(true);
  await firstFrames.dispose();
  const pill = (await toolbar.boundingBox())!;
  expect(before.row.y + before.row.height + pill.height).toBeGreaterThan(before.visibleBottom);
  expect(pill.y).toBeGreaterThanOrEqual(before.link.y + before.link.height);
  expect(pill.y + pill.height).toBeLessThanOrEqual(before.visibleBottom);
  await reactWithFullPill(toolbar);
});

test('the newest reply keeps its quick reaction within mouse reach of the row', async ({
  page,
}) => {
  const { link, next } = await openProof(page, 600, 850, { nextIsLatest: true });
  await expect(next.locator('[data-message-sender-line]')).toHaveCount(0);
  await next.evaluate((reply) => {
    const scroller = reply.closest('[data-thread-header-scroller]')!;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'instant' });
  });
  const newestLink = next.getByRole('link', { name: label, exact: true });
  const previous = await readGeometry(link);
  const newest = await readGeometry(newestLink);
  const { row, body, visibleBottom } = newest;
  await page.mouse.move(newest.point.x, row.y + row.height - 2);
  const toolbar = next.locator('[data-message-toolbar]');
  const quick = toolbar.getByRole('button').filter({ hasText: '👍' });
  await expect(quick).toBeVisible();
  const pill = (await toolbar.boundingBox())!;
  // Both links reach the usual inline-end edge and leave no vertical slot there.
  const endLeft = body.x + body.width - pill.width;
  expect(previous.point.x).toBeGreaterThan(endLeft);
  expect(newest.point.x).toBeGreaterThan(endLeft);
  expect(previous.link.y + previous.link.height).toBeGreaterThan(row.y - pill.height);
  expect(newest.link.y - (previous.link.y + previous.link.height)).toBeLessThan(pill.height);
  expect(newest.link.y + newest.link.height + pill.height).toBeGreaterThan(visibleBottom);
  expect(pill.y + pill.height).toBeGreaterThanOrEqual(row.y);
  expect(pill.y + pill.height).toBeLessThanOrEqual(visibleBottom);
  expect(pill.x + pill.width).toBeLessThanOrEqual(Math.min(previous.link.x, newest.link.x));
  expect(previous.hits).toEqual([true, true]);
  expect(newest.hits).toEqual([true, true]);
  expect(await readGeometry(link)).toEqual(previous);
  expect(await readGeometry(newestLink)).toEqual(newest);

  const button = (await quick.boundingBox())!;
  const x = button.x + button.width / 2;
  const y = button.y + button.height / 2;
  await page.mouse.move(x, y, { steps: 8 });
  await page.mouse.click(x, y);
  await expect(next.locator('[data-reaction-chip]').filter({ hasText: '👍' })).toHaveAttribute(
    'aria-pressed',
    'true'
  );
});

test('Tab reaches the full pill when neither edge can clear the links', async ({ page }) => {
  const { link, next } = await openProof(page, 600, 850, { nextIsLatest: true, wideLink: true });
  await next.evaluate((reply) => {
    const scroller = reply.closest('[data-thread-header-scroller]')!;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'instant' });
  });
  const newestLink = next.getByRole('link', { name: wideLabel, exact: true });
  expect(await newestLink.evaluate((anchor) => anchor.getClientRects().length)).toBe(1);
  const previous = await readGeometry(link);
  const newest = await readGeometry(newestLink);
  const toolbar = next.locator('[data-message-toolbar]');
  await page.mouse.move(newest.point.x, newest.point.y);
  await expect(toolbar).toHaveCount(1);
  await expect(toolbar).toBeHidden();
  await page.mouse.move(2, 2);

  await page.keyboard.press('F8');
  await next.evaluate((reply) => reply.focus({ preventScroll: true }));
  await expect(next.and(page.locator(':focus-visible'))).toBeFocused();
  await page.keyboard.press('Tab');
  const firstAction = toolbar.getByRole('button').first();
  await expect(firstAction).toBeFocused();
  await expect(toolbar.getByRole('button').filter({ hasText: '👍' })).toBeVisible();
  expect(
    await firstAction.evaluate((button) => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })
  ).toBe(true);
  await page.mouse.move(newest.point.x, newest.point.y);
  expect(await readGeometry(link)).toEqual(previous);
  expect(await readGeometry(newestLink)).toEqual(newest);

  await newestLink.focus();
  await page.keyboard.press('Shift+Tab');
  const more = toolbar.getByRole('button', { name: 'More Options', exact: true });
  await expect(more).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem').first()).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(newestLink).toBeFocused();
});
