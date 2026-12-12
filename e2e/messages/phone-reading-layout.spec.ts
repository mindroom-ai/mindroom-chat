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
  // Leave room above the follow-up for the toolbar, even under the taller zoomed room header.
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
  return { room, thread, row, root, followUp, roomReply, shortReply, threadReply, threadHuman };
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
  await row(root).getByRole('button', { name: 'More Options', exact: true }).tap();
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

const checkToolbar = async (row: Locator, text: string, label: string, stickyGap?: number) => {
  const message = row.getByText(text, { exact: true });
  await message.evaluate((node) => node.scrollIntoView({ block: 'center' }));
  const headerGap = (target?: number) =>
    row.evaluate((node, desired) => {
      let scroll = node.parentElement;
      while (scroll && !/auto|scroll/.test(getComputedStyle(scroll).overflowY)) {
        scroll = scroll.parentElement;
      }
      if (!scroll) throw new Error('Missing timeline scroller');
      const boundary =
        scroll.getBoundingClientRect().top +
        parseFloat(getComputedStyle(scroll).scrollPaddingTop) -
        Number(scroll.getAttribute('data-thread-header-bottom-gap'));
      const gap = Math.floor(node.getBoundingClientRect().top - boundary);
      if (desired !== undefined && gap !== desired) {
        scroll.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        scroll.dispatchEvent(new Event('pointerup', { bubbles: true }));
        scroll.scrollTop += gap - desired;
      }
      return gap;
    }, target);
  if (stickyGap !== undefined) await expect.poll(() => headerGap(stickyGap)).toBe(stickyGap);
  await message.tap();
  await expect(row.locator('[data-message-toolbar]')).toBeVisible();
  if (stickyGap !== undefined && stickyGap < 0) expect(await headerGap()).toBe(stickyGap);
  const placement = await row.evaluate((node) => {
    const origin = node.getBoundingClientRect();
    const box = (selector: string) => node.querySelector(selector)?.getBoundingClientRect();
    const pill = box('[data-message-toolbar]');
    const body = box('[data-message-fold]');
    const time = box('[data-message-sender-line] time');
    if (!pill || !body) throw new Error('Incomplete toolbar geometry');
    return {
      pillTop: pill.top - origin.top,
      pillBottom: pill.bottom - origin.top,
      senderBottom: box('[data-message-sender-line]')?.bottom,
      rowTop: origin.top,
      bodyTop: body.top - origin.top,
      timeTop: time && time.top - origin.top,
      pillLeft: pill.left - origin.left,
      pillRight: pill.right - origin.right,
    };
  });
  expect
    .soft(placement.pillBottom, label)
    .toBeLessThanOrEqual(
      Math.min(
        stickyGap !== undefined ? Infinity : (placement.timeTop ?? Infinity),
        placement.bodyTop
      ) + 2
    );
  if (stickyGap === 0 && placement.senderBottom !== undefined) {
    expect
      .soft(placement.pillTop, label)
      .toBeGreaterThanOrEqual(placement.senderBottom - placement.rowTop);
  }
  expect.soft(placement.pillLeft, label).toBeGreaterThanOrEqual(0);
  expect.soft(placement.pillRight, label).toBeLessThanOrEqual(0);
};

test('a phone tap keeps the message toolbar above its text and in the viewport', async ({
  page,
}) => {
  const { room, thread, row, followUp, roomReply, shortReply, threadReply } = await openSample(
    page,
    true
  );
  await page.goto(room);
  await checkToolbar(row(roomReply), AGENT, 'room-long-name');
  await checkToolbar(row(shortReply), AGENT, 'room-short-name');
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
  await checkToolbar(reply, AGENT, 'thread-flush-with-sticky-header', 0);
  await reply.getByRole('button', { name: 'Reply details' }).tap();
  await expect(page.getByRole('dialog', { name: 'Reply details' })).toBeVisible();

  await page.setViewportSize({ width: 360, height: 844 });
  await page.evaluate(() => {
    const stored = JSON.parse(localStorage.getItem('settings') ?? '{}') as object;
    localStorage.setItem('settings', JSON.stringify({ ...stored, pageZoom: 150 }));
  });
  await page.goto(room);
  await readingGeometry(row(roomReply), 360, { agent: true, zoom: 1.5 });
  const followUpRow = row(followUp);
  // At this zoom the sticky room header can clip the row; only check horizontal fit here.
  await followUpRow.getByText('Thanks!', { exact: true }).tap();
  const toolbar = followUpRow.locator('[data-message-toolbar]');
  await expect(toolbar.locator('button')).toHaveCount(6);
  await expect(toolbar.locator('time')).toHaveCount(0);
  const bounds = await toolbar.boundingBox();
  if (!bounds) throw new Error('Missing zoomed follow-up toolbar');
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(360);
  await followUpRow.getByRole('button', { name: 'More Options', exact: true }).tap();
  await expect(page.getByRole('menu').locator('time')).toBeVisible();
});

test('a phone toolbar clears a short-name sender just under the room header', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), 'Test homeserver is not running.');
  await seedSettings(page, { hour24Clock: true });
  const author = await register(`sticky_${randomUUID().slice(0, 8)}`, 'Riley');
  const room = await createRoom(HOMESERVER, author.token, { name: 'Field notes' });
  const target = await say(author, room, HUMAN);
  for (let i = 0; i < 18; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await say(author, room, `Trail note ${i}: ${HUMAN}`);
  }
  await page.addInitScript((id) => {
    localStorage.setItem(`roomViewMode:${id}`, JSON.stringify('classic'));
  }, room);
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: author.username,
    password: PASSWORD,
  });
  await page.goto(`/home/${encodeURIComponent(room)}`);
  const row = page.locator(`[data-message-id="${target}"]`).last();
  await checkToolbar(row, HUMAN, 'room-partly-under-header', -6);
});
