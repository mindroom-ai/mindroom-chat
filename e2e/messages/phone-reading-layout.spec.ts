import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  AI_RUN,
  PASSWORD,
  PHONE,
  join,
  register,
  say,
  seedSettings,
  setLook,
} from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';

import { matrixFetch, sendRoomMessage } from '../helpers/matrix';

const HUMAN = 'Could you summarize the observations from our walk in the park this morning?';
const AGENT = 'We found three kinds of wildflowers along the path and two near the pond.';

test.use(PHONE);

const readingGeometry = async (
  row: Locator,
  width: number,
  { agent = false, timed = false, rtl = false, zoom = 1 } = {}
) => {
  await expect(row.locator('[data-message-fold]')).toBeVisible();
  const model = row.getByRole('button', { name: /Stub Large Model/ });
  await expect(model).toHaveCount(agent ? 1 : 0);
  const { avatar, sender, body, clock, badge, duration } = await row.evaluate((element) => {
    const rect = (selector: string) => {
      const box = element.querySelector(selector)?.getBoundingClientRect();
      return box && { x: box.x, y: box.y, width: box.width, height: box.height };
    };
    return {
      avatar: rect('[data-user-id]:not(button)'),
      sender: rect('button[data-find-searchable="sender"] > span'),
      body: rect('[data-message-fold]'),
      clock: rect('[data-reply-time-part="clock"]') ?? rect('[data-message-sender-line] time'),
      duration: rect('[data-reply-time-part="duration"] > span'),
      badge: rect('button[aria-label*="Stub Large Model"] > span'),
    };
  });
  if (!avatar || !sender || !body || !clock) throw new Error('Incomplete message geometry');
  const start = (box: typeof avatar) => (rtl ? width - box.x - box.width : box.x);
  const endInset = (box: typeof avatar) => (rtl ? box.x : width - box.x - box.width);
  const midpoint = (box: typeof avatar) => box.y + box.height / 2;
  expect(avatar.width).toBeCloseTo(36 * zoom, 0);
  expect(start(avatar)).toBeCloseTo(16 * zoom, 0);
  expect(start(body)).toBeCloseTo(start(avatar), 0);
  expect(body.width).toBeGreaterThan(width - 44 * zoom);
  const touchPadding = Math.max(0, (44 - 40 * zoom) / 2);
  const avatarGap = body.y - (avatar.y + avatar.height) - touchPadding;
  expect(avatarGap).toBeGreaterThanOrEqual(6 * zoom);
  expect(avatarGap).toBeLessThanOrEqual(12 * zoom);
  expect(endInset(clock)).toBeCloseTo(endInset(body), 0);
  if (agent) {
    await expect(model).toHaveText('Stub Large Model');
    if (!badge) throw new Error('No model badge');
    expect(start(badge)).toBeCloseTo(start(sender), 0);
    expect(sender.y).toBeGreaterThanOrEqual(avatar.y - 1);
    expect(badge.y).toBeGreaterThanOrEqual(sender.y + sender.height - 1);
    expect(badge.y + badge.height).toBeLessThanOrEqual(avatar.y + avatar.height + 1);
    expect(midpoint(clock)).toBeCloseTo(midpoint(sender), 0);
    expect(start(clock)).toBeGreaterThanOrEqual(start(sender) + sender.width);
  } else {
    const senderBox = await row.locator('button[data-find-searchable="sender"]').boundingBox();
    expect(senderBox?.width).toBeGreaterThanOrEqual(44);
    expect(senderBox?.height).toBeGreaterThanOrEqual(44);
    expect(midpoint(sender)).toBeCloseTo(midpoint(avatar), 0);
    if (!timed) expect(midpoint(clock)).toBeCloseTo(midpoint(sender), 0);
  }
  if (timed) {
    if (!duration) throw new Error('Missing duration');
    expect(endInset(duration)).toBeCloseTo(endInset(clock), 0);
    expect(duration.y).toBeGreaterThanOrEqual(clock.y + clock.height);
    expect(duration.y + duration.height).toBeLessThanOrEqual(avatar.y + avatar.height + 1);
    if (badge) expect(midpoint(duration)).toBeCloseTo(midpoint(badge), 0);
    await expect(row.locator('[data-message-sender-line] time')).not.toContainText('·');
  } else {
    expect(duration).toBeUndefined();
  }
};

const openSample = async (page: Page, sticky = false) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Test homeserver is not running.');
  const id = randomUUID().slice(0, 8);
  const reader = await register(`reading_${id}`, 'Riley');
  const agent = await register(
    `mindroom_reading_${id}`,
    'Field Notes and Wildflower Identification Assistant'
  );
  const shortName = await register(`mindroom_fern_${id}`, 'Fern');
  const roomId = await createRoom(HOMESERVER, reader.token, {
    name: 'Field notes',
    invite: [agent.userId, shortName.userId],
  });
  await Promise.all([join(agent, roomId), join(shortName, roomId)]);
  await say(shortName, roomId, 'Meet at the trail map beside the main entrance before our walk.');
  const root = await say(reader, roomId, HUMAN);
  const followUp = await say(reader, roomId, 'Thanks!');
  const roomReply = await say(agent, roomId, AGENT, undefined, AI_RUN);
  const shortReply = await say(
    shortName,
    roomId,
    AGENT,
    undefined,
    sticky
      ? AI_RUN
      : {
          'io.mindroom.stream_status': 'streaming',
          'io.mindroom.ai_run': { version: 1, run_id: 'fern-run' },
        }
  );
  const threadReply = await say(
    sticky ? shortName : agent,
    roomId,
    AGENT,
    root,
    sticky ? { 'io.mindroom.stream_status': 'streaming' } : AI_RUN
  );
  if (sticky) {
    const { origin_server_ts: started } = await matrixFetch<{ origin_server_ts: number }>(
      HOMESERVER,
      `/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(threadReply)}`,
      { accessToken: shortName.token }
    );
    await sendRoomMessage(HOMESERVER, shortName.token, roomId, {
      msgtype: 'm.text',
      body: `* ${AGENT}`,
      'm.new_content': {
        msgtype: 'm.text',
        body: AGENT,
        ...AI_RUN,
        'io.mindroom.stream_status': 'completed',
        'io.mindroom.stream_status_ts': Math.floor(started / 60_000) * 60_000 + 68_000,
      },
      'm.relates_to': { rel_type: 'm.replace', event_id: threadReply },
    });
    for (let n = 1; n <= 13; n += 1) {
      // eslint-disable-next-line no-await-in-loop
      await say(reader, roomId, `Trail note ${n}: ${HUMAN}\n${AGENT}`, root);
    }
  }
  const threadHuman = await say(reader, roomId, HUMAN, root);
  await page.addInitScript((room) => {
    localStorage.setItem(`roomViewMode:${room}`, JSON.stringify('classic'));
  }, roomId);
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: reader.username,
    password: PASSWORD,
  });
  const room = `/home/${encodeURIComponent(roomId)}`;
  const row = (eventId: string) => page.locator(`[data-message-id="${eventId}"]`).last();
  const thread = `${room}?threadId=${encodeURIComponent(root)}`;
  const send = (body: string) => say(reader, roomId, body);
  return {
    room,
    thread,
    row,
    root,
    followUp,
    roomReply,
    shortReply,
    threadReply,
    threadHuman,
    send,
  };
};

test('normal phone messages give readers the full row under the header', async ({ page }) => {
  const { room, thread, row, root, followUp, roomReply, shortReply, threadReply, threadHuman } =
    await openSample(page);
  await page.goto(room);
  await readingGeometry(row(root), 390);
  const next = row(followUp);
  await expect(next.locator('[data-message-sender-line]')).toHaveCount(0);
  const followUpBody = await next.locator('[data-message-fold]').boundingBox();
  expect(followUpBody?.x).toBeCloseTo(16, 0);
  expect(followUpBody?.height).toBeLessThan(30);
  await readingGeometry(row(roomReply), 390, { agent: true });
  await test.step('a run without a model keeps the full sender target', async () => {
    const reply = row(shortReply);
    await expect(reply.getByRole('button', { name: /^Model: / })).toHaveCount(0);
    await readingGeometry(reply, 390, { timed: true });
    await reply
      .getByRole('button', { name: 'Fern', exact: true })
      .tap({ position: { x: 22, y: 42 } });
    const profile = page.getByRole('dialog', { name: 'Fern', exact: true });
    await expect(profile).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(profile).toBeHidden();
  });

  await page.goto(thread);
  await readingGeometry(row(threadHuman), 390);
  await readingGeometry(row(threadReply), 390, { agent: true });
  await page.setViewportSize({ width: 320, height: 844 });
  await readingGeometry(row(threadReply), 320, { agent: true });

  await setLook(page, 'light', 'rtl');
  await readingGeometry(row(threadReply), 320, { agent: true, rtl: true });
  await setLook(page, 'light');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.setFixedTime(Date.now() + 24 * 60 * 60 * 1000);
  await page.goto(room);
  const date = row(root).locator('[data-message-sender-line] time');
  await expect(date).toContainText('Yesterday');
  expect((await date.boundingBox())?.height).toBeLessThan(24);

  await seedSettings(page, { pageZoom: 50 });
  await page.goto(thread);
  await readingGeometry(row(threadHuman), 390, { zoom: 0.5 });
  await readingGeometry(row(threadReply), 390, { agent: true, zoom: 0.5 });
});

test('a long date does not clip the clock on a narrow, zoomed phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 844 });
  await seedSettings(page, {
    pageZoom: 150,
    dateFormatString: 'dddd, D MMMM YYYY',
    hour24Clock: true,
  });
  const { room, root, row } = await openSample(page);
  await page.clock.setFixedTime(Date.now() + 4 * 24 * 60 * 60 * 1000);
  await page.goto(room);
  const time = row(root).locator('[data-message-sender-line] time');
  await expect(time).toHaveText(/\w+, \d+ \w+ \d{4} \d{2}:\d{2}$/);
  const clock = await time.evaluate((node) => {
    // Measure the clock glyphs, not the time box: the box can look right even when
    // text-overflow hides the clock entirely.
    let text: Node = node;
    while (text.lastChild) text = text.lastChild;
    const length = text.textContent?.length ?? 0;
    const range = document.createRange();
    range.setStart(text, length - 5);
    range.setEnd(text, length);
    const glyphs = range.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    return { start: glyphs.left - box.left, end: box.right - glyphs.right };
  });
  expect(clock.start).toBeGreaterThanOrEqual(0);
  expect(clock.end).toBeCloseTo(0, 0);

  await row(root).getByText(HUMAN, { exact: true }).tap();
  await expect(row(root).locator('[data-message-toolbar]')).toHaveCount(0);
  await expect(time).toBeVisible();
  const menuTime = page.getByRole('menu').locator('time');
  await expect(menuTime).toBeVisible();
  await expect(menuTime).toHaveText(await time.innerText());
  expect(
    await menuTime.evaluate(
      (el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight
    )
  ).toBe(true);
});

test('a long agent name leaves room for the full timestamp on a zoomed phone', async ({ page }) => {
  await seedSettings(page, {
    pageZoom: 150,
    dateFormatString: 'DD MMM YYYY',
    hour24Clock: true,
  });
  const { room, roomReply, row } = await openSample(page);
  await page.clock.setFixedTime(Date.now() + 4 * 24 * 60 * 60 * 1000);
  await page.goto(room);
  const reply = row(roomReply);
  await expect(reply.getByRole('button', { name: /Stub Large Model/ })).toBeVisible();
  const time = reply.locator('[data-message-sender-line] time');
  await expect(time).toHaveText(/\d+ \w+ \d{4} \d{2}:\d{2}$/);
  const { hiddenDateWidth, clockEndInset } = await time.evaluate((node) => {
    const [date, clock] = node.querySelectorAll<HTMLElement>('span[dir="auto"]');
    if (!date || !clock) throw new Error('Incomplete timestamp');
    const header = node.closest('[data-message-sender-line]');
    if (!header) throw new Error('Missing message header');
    return {
      hiddenDateWidth: date.scrollWidth - date.clientWidth,
      clockEndInset: header.getBoundingClientRect().right - clock.getBoundingClientRect().right,
    };
  });
  expect(hiddenDateWidth).toBe(0);
  expect(clockEndInset).toBeCloseTo(0, 0);
});

const stableGeometry = (row: Locator) =>
  row.evaluate((node) => {
    const rect = (element?: Element | null) => {
      const box = element?.getBoundingClientRect();
      return box && [box.x, box.y, box.width, box.height];
    };
    const rows = [
      ...(node.closest('[data-timeline-rows]')?.querySelectorAll('[data-message-id]') ?? []),
    ];
    return {
      row: rect(node),
      avatar: rect(node.querySelector('[data-user-id]:not(button)')),
      header: rect(node.querySelector('[data-message-sender-line]')),
      body: rect(node.querySelector('[data-message-fold]')),
      next: rect(rows[rows.indexOf(node) + 1]),
    };
  });

const shiftHeader = (row: Locator, desired: number) =>
  row.evaluate((node, gap) => {
    let scroll = node.parentElement;
    while (scroll && !/auto|scroll/.test(getComputedStyle(scroll).overflowY)) {
      scroll = scroll.parentElement;
    }
    const header = node.querySelector('[data-message-sender-line]');
    if (!scroll || !header) throw new Error('Missing timeline scroll geometry');
    const top =
      scroll.getBoundingClientRect().top +
      parseFloat(getComputedStyle(scroll).scrollPaddingTop) -
      Number(scroll.getAttribute('data-thread-header-bottom-gap'));
    const actual = Math.round(header.getBoundingClientRect().top - top);
    if (actual !== gap) {
      scroll.dispatchEvent(new Event('pointerdown', { bubbles: true }));
      scroll.dispatchEvent(new Event('pointerup', { bubbles: true }));
      scroll.scrollTop += actual - gap;
    }
    return actual;
  }, desired);

test('a phone tap swaps the clock in place and keeps the RTL header controls usable', async ({
  page,
}) => {
  const { room, roomReply, shortReply, row } = await openSample(page, true);
  await page.goto(room);
  await setLook(page, 'light', 'rtl');
  const reply = row(roomReply);
  const message = reply.getByText(AGENT, { exact: true });
  await expect(row(shortReply)).toBeInViewport();
  await message.evaluate((node) => node.scrollIntoView({ block: 'center' }));
  const before = await stableGeometry(reply);
  const header = reply.locator('[data-message-sender-line]');
  const toolbar = header.locator('[data-message-toolbar]');
  const time = header.locator('time');
  await message.tap();
  await expect(toolbar).toBeVisible();
  await expect(time).toBeHidden();
  expect(await stableGeometry(reply)).toEqual(before);
  expect((await toolbar.boundingBox())?.x).toBeCloseTo((await header.boundingBox())!.x, 0);
  const sender = reply.locator('button[data-find-searchable="sender"]');
  const label = sender.locator('span').first();
  await expect(label).toHaveCSS('text-overflow', 'ellipsis');
  expect(await label.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
  await reply.getByRole('button', { name: /Stub Large Model/ }).tap();
  await expect(page.getByRole('tooltip')).toContainText('Stub Large Model');
  await message.tap();
  await expect(toolbar).toHaveCount(0);
  await expect(time).toBeVisible();
  expect(await stableGeometry(reply)).toEqual(before);
  await message.tap();
  await sender.tap();
  await expect(page.getByRole('dialog', { name: /Field Notes and Wildflower/ })).toBeVisible();
});

test('timed replies keep their details and require a new tap after scrolling out', async ({
  page,
}) => {
  const { thread, row, threadReply } = await openSample(page, true);
  await page.goto(thread);
  const reply = row(threadReply);
  const time = reply.locator('[data-message-sender-line] time');
  const end = time.locator('[data-reply-time-fold]').first();
  await expect(end).toContainText('–');
  await readingGeometry(reply, 390, { agent: true, timed: true });
  await time.tap();
  await expect(time).toHaveAttribute('data-open', /./);
  await expect
    .poll(() =>
      end.evaluate((node) => {
        const text = node.firstElementChild!;
        return text.clientWidth >= text.scrollWidth && text.clientWidth > 0;
      })
    )
    .toBe(true);
  expect((await time.boundingBox())?.height).toBeLessThan(56);
  await time.tap();
  await expect(time).not.toHaveAttribute('data-open');
  const message = reply.getByText(AGENT, { exact: true });
  await expect.poll(() => shiftHeader(reply, 3)).toBe(3);
  const before = await stableGeometry(reply);
  await message.tap();
  const toolbar = reply.locator('[data-message-toolbar]');
  await expect(toolbar).toBeVisible();
  await expect(time).toBeHidden();
  await expect(reply).toHaveCSS('box-shadow', 'none');
  expect(await stableGeometry(reply)).toEqual(before);

  const details = page.getByRole('dialog', { name: 'Reply details' });
  const closeDetails = async (dismiss: () => Promise<void>) => {
    await expect(details).toBeVisible();
    await expect(details.getByRole('button', { name: 'Close' })).toBeFocused();
    await dismiss();
    await expect(details).toBeHidden();
    await expect(reply).toBeFocused();
    await expect(time).toBeVisible();
    await expect(toolbar).toHaveCount(0);
  };
  await toolbar.getByRole('button', { name: 'Reply details' }).tap();
  await closeDetails(() => details.getByRole('button', { name: 'Close' }).tap());
  await message.tap();
  await expect(toolbar).toBeVisible();

  await expect.poll(() => shiftHeader(reply, -25)).toBe(-25);
  await expect(toolbar).toHaveCount(0);
  await expect(time).toBeVisible();
  await expect(reply).toHaveCSS('box-shadow', 'none');
  const menu = page.getByRole('menu');
  await expect(menu).toHaveCount(0);
  const partial = await stableGeometry(reply);
  const box = (await message.boundingBox())!;
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await expect(menu).toBeVisible();
  await expect(toolbar).toHaveCount(0);
  await expect(reply).toHaveCSS('box-shadow', 'none');
  expect(await stableGeometry(reply)).toEqual(partial);
  await menu.getByRole('menuitem', { name: 'Reply details' }).tap();
  await closeDetails(() => page.keyboard.press('Escape'));
  await expect(reply).not.toHaveCSS('box-shadow', 'none');
});

test('a headerless follow-up opens the full message menu at phone zoom', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 844 });
  await seedSettings(page, { pageZoom: 150 });
  const { room, row, followUp } = await openSample(page);
  await page.goto(room);
  const reply = row(followUp);
  await expect(reply.locator('[data-message-sender-line]')).toHaveCount(0);
  await reply.getByText('Thanks!', { exact: true }).tap();
  await expect(reply.locator('[data-message-toolbar]')).toHaveCount(0);
  const menu = page.getByRole('menu');
  await expect(menu.locator('time')).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Reply', exact: true })).toBeInViewport();
  await expect(menu.getByRole('menuitem', { name: 'Copy Text', exact: true })).toBeVisible();
});

test('closing Read by with touch returns focus without showing message actions', async ({
  page,
}) => {
  const { room, row, followUp } = await openSample(page);
  await page.goto(room);
  const message = row(followUp);
  await expect(message.locator('[data-message-sender-line]')).toHaveCount(0);
  await message.getByText('Thanks!', { exact: true }).tap();
  const menu = page.getByRole('menu');
  await menu.getByRole('menuitem', { name: 'Read by', exact: true }).tap();
  const dialog = page.getByRole('dialog', { name: 'Read by', exact: true });
  await dialog.getByRole('button', { name: 'Close', exact: true }).tap();
  await expect(dialog).toBeHidden();
  await expect(menu).toHaveCount(0);
  await expect(message).toBeFocused();
  await expect(message.locator('[data-message-toolbar]')).toHaveCount(0);
  await expect(message).toHaveCSS('box-shadow', 'none');
});

test('tapping the faded lines of a folded follow-up only expands it', async ({ page }) => {
  const { room, row, send } = await openSample(page);
  await send('Notes from the walk:');
  const folded = row(
    await send(Array.from({ length: 24 }, (_, n) => `Trail note ${n + 1}`).join('\n'))
  );
  await page.goto(room);
  const expand = folded.getByRole('button', { name: 'Show full message', exact: true });
  await expect(expand).toHaveAttribute('aria-expanded', 'false');
  await expect(folded.locator('[data-message-sender-line]')).toHaveCount(0);
  await expand.scrollIntoViewIfNeeded();
  const point = await expand.evaluate((button) => {
    const content = document.getElementById(button.getAttribute('aria-controls') ?? '');
    if (!content) throw new Error('Missing folded content');
    const box = content.getBoundingClientRect();
    const x = box.left + 16;
    const y = box.bottom - parseFloat(getComputedStyle(content).fontSize) * 2;
    const hit = document.elementFromPoint(x, y);
    if (!hit || !content.contains(hit) || !hit.closest('[data-reading-body]')) {
      throw new Error('Expected a tap on the faded reading body');
    }
    return { x, y };
  });
  await page.touchscreen.tap(point.x, point.y);
  await expect(folded.getByRole('button', { name: 'Show less', exact: true })).toBeVisible();
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test(
  'touch focus return from a profile sheet leaves message actions closed',
  { tag: '@webkit' },
  async ({ page }) => {
    const { room, row, roomReply } = await openSample(page);
    await page.goto(room);
    const reply = row(roomReply);
    const sender = reply.locator('button[data-find-searchable="sender"]');
    // WebKit can leave tapped buttons unfocused. Establish the same touch focus origin in both
    // engines so closing the real profile sheet must return focus to this nested control.
    await sender.evaluate((button) => {
      button.addEventListener('pointerup', () => button.focus({ preventScroll: true }), {
        once: true,
      });
    });
    await sender.tap();
    const profile = page.getByRole('dialog', { name: /Field Notes and Wildflower/ });
    await profile.getByRole('button', { name: 'Close', exact: true }).tap();
    await expect(profile).toBeHidden();
    await expect(sender.and(page.locator(':focus:not(:focus-visible)'))).toBeFocused();
    await expect(reply.locator('[data-message-toolbar]')).toHaveCount(0);
  }
);

test(
  'keyboard message actions leave the bottom-pinned thread geometry unchanged',
  { tag: '@webkit' },
  async ({ page }) => {
    const { thread, row, threadHuman } = await openSample(page, true);
    await page.goto(thread);
    await expect(row(threadHuman)).toBeInViewport();
    const scroller = page.locator('[data-thread-header-scroller]');
    const distanceFromEnd = () =>
      scroller.evaluate((el) => Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop));
    await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
    const { eventId, gap } = await scroller.evaluate((el) => {
      const banner = el.querySelector('[data-thread-header-banner]');
      if (!banner) throw new Error('Missing sticky thread banner');
      const edge = banner.getBoundingClientRect().bottom;
      const candidate = [...el.querySelectorAll('[data-timeline-rows] [data-message-id]')].find(
        (node) =>
          node.getBoundingClientRect().top >= edge && node.querySelector('[data-reading-body]')
      );
      const eventId = candidate?.getAttribute('data-message-id');
      if (!candidate || !eventId) throw new Error('Missing row just below the sticky banner');
      return { eventId, gap: candidate.getBoundingClientRect().top - edge };
    });
    // Place the row just below the banner without scrolling, so the thread keeps its bottom pin.
    const viewport = page.viewportSize()!;
    await page.setViewportSize({ ...viewport, height: viewport.height + 4 - Math.round(gap) });
    await expect.poll(distanceFromEnd).toBeLessThanOrEqual(1);
    // Switch to keyboard focus without Tab scrolling to the first focusable row in WebKit.
    await page.keyboard.press('F8');
    const target = row(eventId);
    const samples = await target.evaluate(async (node) => {
      const scroll = node.closest<HTMLElement>('[data-thread-header-scroller]');
      const banner = scroll?.querySelector('[data-thread-header-banner]');
      const body = node.querySelector<HTMLElement>('[data-reading-body]');
      if (!scroll || !banner || !body) throw new Error('Missing reading timeline geometry');
      const gap = node.getBoundingClientRect().top - banner.getBoundingClientRect().bottom;
      const geometry = () => ({
        scrollTop: scroll.scrollTop,
        rowHeight: node.getBoundingClientRect().height,
        bodyTop: body.getBoundingClientRect().top,
        paddingBlockStart: body.style.paddingBlockStart,
      });
      const before = geometry();
      node.focus({ preventScroll: true });
      const frames = [];
      for (let n = 0; n < 12; n += 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise(requestAnimationFrame);
        frames.push(geometry());
      }
      return { gap, before, frames };
    });
    await expect(target.and(page.locator(':focus-visible'))).toBeFocused();
    await expect(target.locator('[data-message-toolbar]')).toBeVisible();
    expect(samples.gap).toBeGreaterThanOrEqual(0);
    expect(samples.gap).toBeLessThan(12);
    expect(samples.before.paddingBlockStart).toBe('');
    expect(samples.frames).toEqual(Array.from({ length: 12 }, () => samples.before));
  }
);
