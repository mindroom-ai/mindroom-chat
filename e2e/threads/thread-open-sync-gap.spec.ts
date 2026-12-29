import { writeFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  joinRoom,
  registerAgentAccount,
  seedRoomOverviewState,
  sendMessageEdit,
  sendRoomMessage,
  threadRelation,
} from '../helpers/matrix';
import { threadPath } from '../helpers/threadHistory';

// A thread whose cached copy ends before a sync gap opens on a phone: the limited sync brought only
// its newest reply, and `/relations` is slower than the client holds the first paint. A loading line
// stands where the replies are missing, and the newest reply stays where it is while they arrive.
// THREAD_SYNC_GAP_SHOTS names a directory for a screenshot of the first painted replies.
const PASSWORD = 'thread-open-sync-gap-password';
const SHOTS = process.env.THREAD_SYNC_GAP_SHOTS;
/** Longer than the client holds the first paint (THREAD_FIRST_PAINT_CAP_MS). */
const DELAY_MS = SHOTS ? 10_000 : 2_000;
const SAMPLE_MS = DELAY_MS + 2_500;
const CACHED = 40;
const MISSED = 60;

test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  colorScheme: 'dark',
  serviceWorkers: 'block',
});

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

/** What one frame shows between the thread's header and the composer, from top to bottom. */
type Frame = {
  t: number;
  shown: string[];
  newestTop?: number;
  latestText?: { y: number; below: number };
  overflow?: number;
  gap?: number;
};

const sampleFrames = (sampleMs: number) => {
  const win = window as unknown as { gapFrames: Frame[] };
  win.gapFrames = [];
  let start = performance.now();
  document.addEventListener('click', () => (start = performance.now()), {
    capture: true,
    once: true,
  });
  const channel = new MessageChannel();
  const next = () => requestAnimationFrame(() => channel.port2.postMessage(0));
  channel.port1.onmessage = () => {
    const rows = document.querySelector('[data-thread-header-scroller] [data-thread-count]');
    const scroller = rows?.closest('[data-thread-header-scroller]');
    const frame: Frame = { t: Math.round(performance.now() - start), shown: [] };
    if (rows && scroller && getComputedStyle(rows).visibility !== 'hidden') {
      const box = scroller.getBoundingClientRect();
      const composer = document.querySelector('[contenteditable="true"]')?.getBoundingClientRect();
      const banner = scroller.querySelector('[data-thread-header-banner]')?.getBoundingClientRect();
      const readableTop = banner?.bottom ?? box.top;
      const readableBottom = Math.min(composer?.top ?? box.bottom, box.bottom);
      const inView = [...rows.querySelectorAll<HTMLElement>('[data-message-id], button')].flatMap(
        (element) => {
          const { top, bottom, height } = element.getBoundingClientRect();
          if (!height || bottom <= box.top + 60 || top >= (composer?.top ?? box.bottom)) return [];
          const text = element.textContent ?? '';
          const name = element.dataset.messageId
            ? /Topic|Cached \d+|Missed \d+|Newest/.exec(text)?.[0]
            : /Load Older|Loading/.exec(text) && 'line';
          return name ? [{ name, top: Math.round(top), element }] : [];
        }
      );
      frame.shown = inView.map(({ name }) => name);
      frame.overflow = scroller.scrollHeight - scroller.clientHeight;
      frame.gap = frame.overflow - scroller.scrollTop;
      const newest = inView.find(({ name }) => name === 'Newest');
      if (newest) {
        frame.newestTop = newest.top;
        const text = document.createTreeWalker(newest.element, NodeFilter.SHOW_TEXT);
        for (let node = text.nextNode(); node; node = text.nextNode()) {
          if (!node.textContent?.includes('Newest:')) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          const { top, bottom, height } = range.getBoundingClientRect();
          if (height && top >= readableTop && bottom <= readableBottom)
            frame.latestText = { y: top, below: readableBottom - bottom };
          break;
        }
      }
    }
    win.gapFrames.push(frame);
    if (performance.now() - start < sampleMs) next();
  };
  next();
};

/** Opens the thread from its card and returns the frames from the first that shows a reply. */
const openAcrossGap = async (
  page: Page,
  reload: boolean,
  cached = CACHED,
  missed = MISSED
): Promise<Frame[]> => {
  test.setTimeout(120_000);
  const run = Date.now().toString(36);
  const reader = await registerDisposableUser(`tosg_reader_${run}`, PASSWORD);
  const peer = await registerDisposableUser(`tosg_peer_${run}`, PASSWORD);
  const agent = await registerAgentAccount(HOMESERVER, 'helper');
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Garden Room',
    invite: [peer.userId, agent.userId],
  });
  await joinRoom(HOMESERVER, peer.accessToken, roomId);
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  const say = (token: string, body: string, extra = {}) =>
    sendRoomMessage(HOMESERVER, token, roomId, { msgtype: 'm.text', body, ...extra });
  const rootId = await say(reader.accessToken, 'Topic: what do we plant this spring?');
  const inThread = threadRelation(rootId);
  /* eslint-disable no-await-in-loop -- The replies keep their order. */
  const reply = async (name: string, count: number) => {
    for (let index = 1; index <= count; index += 1) {
      // Not the newest reply's author last, whose name that reply would then leave out.
      const { accessToken } = index % 2 ? agent : peer;
      await say(accessToken, `${name} ${index}: the seeds are sorted by month.`, inThread);
    }
  };
  // The limited sync holds 20 events: the room's last notes, the newest reply and its edits.
  const goOn = async () => {
    await reply('Missed', missed);
    for (let index = 1; index <= 12; index += 1) await say(peer.accessToken, `Note ${index}`);
    const newestId = await say(agent.accessToken, 'Newest: planning.', inThread);
    for (let step = 1; step <= 7; step += 1) {
      const body = `Newest: step ${step} of the planting plan is done.`;
      await sendMessageEdit(HOMESERVER, agent.accessToken, roomId, newestId, body);
    }
  };
  /* eslint-enable no-await-in-loop */
  await reply('Cached', cached);

  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  await seedRoomOverviewState({ page, roomId, userId: reader.userId, viewMode: 'compact' });
  await page.goto(threadPath(roomId, rootId));
  await expect(page.getByText(`Cached ${cached}:`).first()).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(3_000);
  await page.goto('about:blank');

  // The room's own fill of the gap also carries the replies; it is still under way.
  await page.route(
    (url) => url.pathname.endsWith('/messages') && url.searchParams.get('limit') === '200',
    () => new Promise<void>(() => undefined)
  );
  let slow = reload;
  await page.route(
    (url) => url.pathname.includes('/relations/'),
    async (route) => {
      if (slow) await new Promise((resolve) => setTimeout(resolve, DELAY_MS));
      await route.continue().catch(() => undefined);
    }
  );
  if (reload) await goOn();
  const firstPage = page.waitForResponse((response) => response.url().includes('/relations/'));
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  const card = page.locator(`button[data-thread-root-id="${rootId}"]`).first();
  if (!reload) {
    // The card on screen loads the thread's first page. Then the connection drops for a while.
    await firstPage;
    let reconnect = (): void => undefined;
    const offline = new Promise<void>((resolve) => {
      reconnect = resolve;
    });
    await page.route(
      (url) => url.pathname.endsWith('/v3/sync'),
      async (route) => {
        await offline;
        await route.continue().catch(() => undefined);
      }
    );
    await say(peer.accessToken, 'Note 0');
    await page.waitForTimeout(500);
    await goOn();
    slow = true;
    reconnect();
  }
  await expect(card).toContainText('step 7', { timeout: 60_000 });
  await page.evaluate(sampleFrames, SAMPLE_MS);
  await card.click();
  if (SHOTS) {
    const painted = page.locator('[data-thread-count] [data-message-id]', { hasText: 'Newest' });
    await painted.waitFor();
    await page.waitForTimeout(100);
    await page.screenshot({
      path: `${SHOTS}/${reload ? 'reload' : 'reconnect'}-first-paint.png`,
    });
  }
  await page.waitForTimeout(SAMPLE_MS);
  const frames = await page.evaluate(() => (window as unknown as { gapFrames: Frame[] }).gapFrames);
  writeFileSync(test.info().outputPath('frames.json'), JSON.stringify(frames));
  const first = frames.findIndex(({ shown }) => shown.some((name) => name !== 'line'));
  expect(first, 'a frame shows rows').toBeGreaterThanOrEqual(0);
  const painted = frames.slice(first);
  expect(painted.at(-1)?.shown.slice(-2), 'the open ends whole').toEqual([
    missed ? `Missed ${missed}` : `Cached ${cached}`,
    'Newest',
  ]);
  return painted;
};

/** The changes from frame to frame, for a failure to tell what the reader saw. */
const changes = (frames: Frame[]) =>
  frames
    .map(({ t, shown, newestTop }) => ({ t, view: `${newestTop}: ${shown.join(', ')}` }))
    .filter(({ view }, index, all) => view !== all[index - 1]?.view)
    .map(({ t, view }) => `${t} ms ${view}`);

const missesReplies = ({ shown }: Frame) =>
  shown.some((name, index) => /Topic|Cached/.test(name) && shown[index + 1] === 'Newest');
const showsLine = ({ shown }: Frame) =>
  /Cached/.test(shown.at(-3) ?? '') && shown.slice(-2).join() === 'line,Newest';

for (const reload of [true, false]) {
  const when = reload ? 'reloading' : 'its card loaded it and the sync reconnected';
  test(`a thread opened after ${when} shows a line where replies are still missing`, async ({
    page,
  }) => {
    const frames = await openAcrossGap(page, reload);
    const seen = changes(frames);
    const view = seen.join('\n');
    expect(frames[0]!.t, view).toBeLessThan(DELAY_MS);
    expect(frames.some(showsLine), view).toBe(true);
    expect(frames.filter(missesReplies).length, view).toBe(0);
    expect(new Set(frames.map(({ newestTop }) => newestTop)).size, view).toBe(1);
    expect(seen.length, view).toBeLessThanOrEqual(2);
  });
}

for (const { mode, missed } of [
  { mode: 'complete', missed: 0 },
  { mode: 'still fits', missed: 2 },
  { mode: 'overflows', missed: 12 },
]) {
  test(`short Latest stays in place as history ${mode} @webkit`, async ({ page }) => {
    if (mode === 'still fits') await page.setViewportSize({ width: 390, height: 944 });
    const frames = await openAcrossGap(page, true, 2, missed);
    const first = frames[0]!;
    const last = frames.at(-1)!;
    const missing = frames.filter(({ latestText }) => !latestText).length;
    const shift = Math.max(
      ...frames.map(({ latestText }) => Math.abs((latestText?.y ?? 0) - (last.latestText?.y ?? 0)))
    );
    const geometry = JSON.stringify({ first, last, missing, shift });
    console.info(`${mode}: ${geometry}`);
    expect(first.t, geometry).toBeLessThan(DELAY_MS);
    expect(first.overflow, geometry).toBeLessThanOrEqual(2);
    expect(first.shown.includes('line'), geometry).toBe(missed > 0);
    expect(last.shown, geometry).not.toContain('line');
    if (mode === 'overflows') expect(last.overflow, geometry).toBeGreaterThan(200);
    else expect(last.overflow, geometry).toBe(0);
    expect(missing, geometry).toBe(0);
    expect(shift, geometry).toBeLessThanOrEqual(2);
    // The complete control should still start near the header, leaving slack below the rows.
    if (missed) expect(last.latestText!.below, geometry).toBeLessThan(100);
    else expect(last.latestText!.below, geometry).toBeGreaterThan(100);
  });
}
