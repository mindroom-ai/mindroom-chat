import { setComposerFiles } from '../helpers/attachFiles';
import {
  expect,
  test,
  type BrowserContext,
  type BrowserContextOptions,
  type Locator,
  type Page,
} from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  addRoomToSpace,
  joinRoom,
  registerAgentAccount,
  sendRoomMessage,
  sendStateEvent,
  sendThreadInRoom,
  threadRelation,
} from '../helpers/matrix';
import { openRoomPins } from '../helpers/roomMenu';

// A link in a thread to another thread of the same room opens that thread, and one Back from it
// shows the room's cards and stays there, on a phone, in the iOS app and on a desktop. The room is
// in a space and both have aliases, so the link names them by alias and the room ID route
// replaces the address. The link showed the room's cards instead: a delayed alias replacement put
// the link's event route back over its redirect into the thread (shell/ClientLayout.tsx).
const PASSWORD = 'thread-link-back-spec-password';
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const TOPICS = 20;
const LINKED = 3;
const SOURCE_TITLE = 'Plan the garden shed paint colours';
const FAKE_IOS_KEY = 'thread-link-back-fake-ios';
const DESKTOP: BrowserContextOptions = { viewport: { width: 1280, height: 800 } };
const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.setTimeout(240_000);
});

const topic = (index: number) => `Sample topic ${index}: sort the placeholder items for review`;
const reply = (index: number) => `Noted sample topic ${index}; the placeholder list is ready.`;

const seed = async (label: string, { readingRows = false } = {}) => {
  const suffix = `${label}_${RUN}${test.info().repeatEachIndex}`;
  const reader = await registerDisposableUser(`tlb_reader_${suffix}`, PASSWORD);
  const agent = await registerAgentAccount(HOMESERVER, `tlb_agent_${suffix}`);
  const roomId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Sample room',
    invite: [agent.userId],
    alias: `tlb_room_${suffix}`,
  });
  const spaceId = await createRoom(HOMESERVER, reader.accessToken, {
    name: 'Sample space',
    space: true,
    alias: `tlb_space_${suffix}`,
  });
  await addRoomToSpace(HOMESERVER, reader.accessToken, spaceId, roomId);
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  const roots: string[] = [];
  const replies: string[] = [];
  const sourceRowIds: string[] = [];
  for (let index = 1; index <= TOPICS; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    const rootId = await sendRoomMessage(HOMESERVER, reader.accessToken, roomId, {
      msgtype: 'm.text',
      body: index === TOPICS ? SOURCE_TITLE : topic(index),
    });
    roots.push(rootId);
    const href = `https://matrix.to/#/${roomId}/${roots[LINKED - 1] ?? ''}?via=localhost`;
    const linking = index === TOPICS && !readingRows;
    // eslint-disable-next-line no-await-in-loop
    const replyId = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: linking ? `${reply(index)} See [the earlier one](${href}).` : reply(index),
      ...(linking
        ? {
            format: 'org.matrix.custom.html',
            formatted_body: `${reply(index)} See <a href="${href}">the earlier one</a>.`,
          }
        : {}),
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: rootId },
      },
    });
    replies.push(replyId);
  }
  if (readingRows) {
    sourceRowIds.push(roots[TOPICS - 1]!, replies[TOPICS - 1]!);
    const relation = threadRelation(roots[TOPICS - 1]!);
    const href = `https://matrix.to/#/${roomId}/${roots[LINKED - 1]}?via=localhost`;
    for (let index = 1; index <= 45; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      const rowId = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
        msgtype: 'm.text',
        body: `Sample note ${index}: ${topic(index)}. ${reply(index)} ${topic(index + 1)}. ${`More sample text for row ${index}. `.repeat(index % 7)}`,
        ...relation,
      });
      sourceRowIds.push(rowId);
      if (index !== 38) continue;
      // The reader leaves from the end of a long message, far below its start.
      const paragraphs = Array.from({ length: 50 }, (_, line) => `<p>Sample line ${line + 1}.</p>`);
      // eslint-disable-next-line no-await-in-loop
      replies[TOPICS - 1] = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
        msgtype: 'm.text',
        body: 'A long sample note. See the earlier one.',
        format: 'org.matrix.custom.html',
        formatted_body: `${paragraphs.join('')}<p>See <a href="${href}">the earlier one</a>.</p>`,
        ...relation,
      });
    }
  }
  return {
    reader,
    roomId,
    spaceId,
    sourceRootId: roots[TOPICS - 1] ?? '',
    linkedRootId: roots[LINKED - 1] ?? '',
    sourceReplyId: replies[TOPICS - 1] ?? '',
    linkedReplyId: replies[LINKED - 1] ?? '',
    sourceRowIds,
  };
};

/** Capacitor as the iOS app has it, once the test sets FAKE_IOS_KEY: the iOS platform. */
function fakeIOS(key: string) {
  if (localStorage.getItem(key) !== '1') return;
  const win = window as unknown as Record<string, unknown>;
  win.CapacitorCustomPlatform = { name: 'ios', plugins: {} };
  win.Capacitor = {
    PluginHeaders: [],
    nativeCallback: () => '1',
    nativePromise: () => Promise.resolve({}),
  };
}

const enableFakeIOS = async (context: BrowserContext, page: Page) => {
  await context.addInitScript(fakeIOS, FAKE_IOS_KEY);
  await page.evaluate((key) => localStorage.setItem(key, '1'), FAKE_IOS_KEY);
};

// The same synthetic touch events as the phone interactive swipe specs' WebKit path.
const touchBack = async (page: Page, phase: 'drag' | 'finish' | 'cancel') => {
  if (phase === 'drag') await expect(page.locator('[data-swipe-over-thread]')).toHaveCount(0);
  await page.evaluate((phase) => {
    const target = document.querySelector('[data-phone-page]');
    const dispatch = (type: string, x: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const point = [{ identifier: 1, clientX: x, clientY: 420 }];
      Object.defineProperty(event, 'touches', {
        value: type === 'touchend' || type === 'touchcancel' ? [] : point,
      });
      Object.defineProperty(event, 'changedTouches', { value: point });
      target?.dispatchEvent(event);
    };
    if (phase === 'drag') {
      dispatch('touchstart', 6);
      dispatch('touchmove', 280);
    } else dispatch(phase === 'finish' ? 'touchend' : 'touchcancel', 280);
  }, phase);
};
const swipeBack = async (page: Page) => {
  await touchBack(page, 'drag');
  await touchBack(page, 'finish');
};
const preview = (page: Page) => page.locator('[data-thread-swipe-preview]');

// Foreground content on screen, not the inert live under-layer during a phone slide.
const LIVE = ':not([data-swipe-under-thread], [data-swipe-under-thread] *)';
const banner = (page: Page) =>
  page.locator(`[data-thread-context-banner]${LIVE}:not([data-testid="second-thread-panel"] *)`);
const back = (page: Page) => banner(page).getByRole('button', { name: 'Back', exact: true });
const openThread = (page: Page) => new URL(page.url()).searchParams.get('threadId');
const compactRoom = (page: Page) => page.locator(`[data-compact-room-view="true"]${LIVE}`);
const card = (page: Page, rootId: string) =>
  page.locator(`button[data-thread-root-id="${rootId}"]${LIVE}`);
const messageRow = (page: Page, eventId: string) =>
  page.locator(`[data-message-id="${eventId}"]${LIVE}`);

const expectOpenedThread = async (
  page: Page,
  rootId: string,
  what: string,
  replyInPath?: string
) => {
  await expect(page, `${what}: the address`).toHaveURL(
    (url) =>
      url.searchParams.get('threadId') === rootId &&
      (!replyInPath || decodeURIComponent(url.pathname).endsWith(`/${replyInPath}`)),
    { timeout: 30_000 }
  );
  await expect(banner(page), what).toBeVisible({ timeout: 30_000 });
};

/** Waits until the open thread is the one of `rootId`, its reply shown. */
const expectThread = async (
  page: Page,
  rootId: string,
  replyId: string,
  what: string,
  { replyInPath = false } = {}
) => {
  await expectOpenedThread(page, rootId, what, replyInPath ? replyId : undefined);
  await expect(messageRow(page, replyId), what).toBeVisible({ timeout: 30_000 });
};

/** Waits until no thread is open and the room shows its cards, and checks it stays that way. */
const expectRoom = async (page: Page, what: string) => {
  await expect(banner(page), what).toHaveCount(0, { timeout: 20_000 });
  await expect(compactRoom(page), what).toBeVisible({ timeout: 20_000 });
  await page.waitForTimeout(1_500);
  await expect(banner(page), `${what}: no thread comes back`).toHaveCount(0);
  expect(openThread(page), `${what}: the address`).toBeNull();
};

const press = (touch: boolean, target: Locator) => (touch ? target.tap() : target.click());

const followLinkAndBack = async (
  context: BrowserContext,
  page: Page,
  touch: boolean,
  ios: boolean,
  label: string
) => {
  const {
    reader,
    roomId,
    spaceId,
    sourceRootId,
    linkedRootId,
    sourceReplyId,
    linkedReplyId,
    sourceRowIds,
  } = await seed(label, { readingRows: ios });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  if (ios) await enableFakeIOS(context, page);
  await page.goto(`/${encodeURIComponent(spaceId)}/${encodeURIComponent(roomId)}/`);
  await expect(compactRoom(page)).toBeVisible({ timeout: 60_000 });
  const platform = await page.evaluate(() =>
    (window as { Capacitor?: { getPlatform?: () => string } }).Capacitor?.getPlatform?.()
  );
  expect(platform, 'the platform the app runs on').toBe(ios ? 'ios' : 'web');
  await expect(card(page, sourceRootId)).toBeVisible({ timeout: 60_000 });
  const link = page.locator(`a[data-mention-event-id="${linkedRootId}"]${LIVE}`).first();
  const scrollport = page.getByTestId('thread-column').locator('[data-message-scrollport]');
  const openSource = async () => {
    await press(touch, card(page, sourceRootId));
    const what = 'the card opens its thread';
    if (!ios) {
      await expectThread(page, sourceRootId, sourceReplyId, what);
      await expect(link).toBeVisible({ timeout: 30_000 });
      return;
    }
    await expectOpenedThread(page, sourceRootId, what);
    // Expand the finished turn, then scroll until the virtualized link mounts in view.
    await scrollport.getByRole('button', { name: 'earlier messages' }).tap();
    await expect(async () => {
      await scrollport.evaluate((node) => node.scrollBy(0, 400));
      await expect(link).toBeInViewport({ timeout: 150 });
    }).toPass({ timeout: 40_000, intervals: [50] });
  };
  await openSource();
  const relativeLinkTop = () =>
    link.evaluate(
      (node) =>
        node.getBoundingClientRect().top -
        (node.closest('[data-message-scrollport]')?.getBoundingClientRect().top ?? 0)
    );
  let oldTop = 0;
  if (ios) {
    await expect(page.getByRole('button', { name: 'Jump to Latest' })).toBeVisible();
    // Save a place at the link near the end of the long message, not its start.
    await expect
      .poll(async () => {
        const delta = (await relativeLinkTop()) - 400;
        if (Math.abs(delta) >= 2)
          await scrollport.evaluate((node, by) => node.scrollBy(0, by), delta);
        return Math.abs(delta);
      })
      .toBeLessThan(2);
    oldTop = await relativeLinkTop();
  }
  await press(touch, link);
  await expectThread(page, linkedRootId, linkedReplyId, 'the link opens the linked thread');

  if (ios) {
    const composer = page.getByTestId('thread-column').locator('[data-editable-name="RoomInput"]');
    await composer.tap();
    await page.keyboard.type('Unsent sample draft');
    const oldScroll = await scrollport.evaluate((node) => node.scrollTop);
    await touchBack(page, 'drag');
    await expect(preview(page)).toContainText(SOURCE_TITLE);
    await expect(preview(page)).not.toContainText('Unsent sample draft');
    await expect(compactRoom(page)).toBeHidden();
    await expect(page.locator('[data-swipe-under-thread]')).toHaveCount(0);
    await touchBack(page, 'cancel');
    await expect(preview(page)).toHaveCount(0);
    await expect(composer).toBeFocused();
    await expect(composer).toHaveText('Unsent sample draft');
    expect(await scrollport.evaluate((node) => node.scrollTop)).toBe(oldScroll);
    await touchBack(page, 'drag');
    const during = await Promise.all(
      ['room', 'thread', 'composer'].map((part) =>
        preview(page).locator(`[data-preview-part="${part}"]`).boundingBox()
      )
    );
    const avatar = await preview(page)
      .locator('[data-preview-part="avatar"]')
      .first()
      .boundingBox();
    expect(avatar, 'the first preview avatar has a box').not.toBeNull();
    expect(Math.abs(avatar!.width - 36)).toBeLessThanOrEqual(1);
    expect(Math.abs(avatar!.height - 36)).toBeLessThanOrEqual(1);
    expect(Math.abs(avatar!.width - avatar!.height)).toBeLessThanOrEqual(1);
    const sampler = await page.evaluateHandle(
      ({ sourceRootId, linkedRootId, sourceReplyId, sourceRowIds }) => {
        const frames: (number | 'link not mounted')[] = [];
        const sourceIds = new Set(sourceRowIds);
        const target = `[data-message-id="${CSS.escape(sourceReplyId)}"]`;
        let mounted = false;
        let startedWithoutTarget = false;
        const readRows = () => {
          if (new URLSearchParams(location.search).get('threadId') !== sourceRootId) return;
          const rows = document.querySelector('[data-testid=thread-column] [data-thread-count]');
          if (rows?.querySelector(target)) mounted = true;
          else if (!mounted && !startedWithoutTarget && rows)
            startedWithoutTarget ||= [
              ...rows.querySelectorAll<HTMLElement>('[data-message-id]'),
            ].some((row) => sourceIds.has(row.dataset.messageId ?? ''));
          return rows;
        };
        // The initial window may mount without ever painting.
        const observer = new MutationObserver(readRows);
        observer.observe(document, { subtree: true, childList: true });
        const { port1, port2 } = new MessageChannel();
        // Read in a task after paint, not between the frame's callbacks.
        const next = () => requestAnimationFrame(() => port2.postMessage(0));
        const result = () => ({ frames, startedWithoutTarget });
        let finish: ((sample: ReturnType<typeof result>) => void) | undefined;
        port1.onmessage = () => {
          const rows = readRows();
          if (mounted && rows && !document.querySelector('[data-thread-swipe-preview]')) {
            const row = rows.querySelector('[data-message-id]');
            if (row && getComputedStyle(row).visibility === 'visible') {
              const port = rows.closest('[data-message-scrollport]');
              const link = rows.querySelector(`a[data-mention-event-id="${linkedRootId}"]`);
              frames.push(
                link && port
                  ? link.getBoundingClientRect().top - port.getBoundingClientRect().top
                  : 'link not mounted'
              );
            }
          }
          if (!finish) return void next();
          observer.disconnect();
          port1.close();
          port2.close();
          finish(result());
        };
        next();
        return () => new Promise<ReturnType<typeof result>>((resolve) => (finish = resolve));
      },
      { sourceRootId, linkedRootId, sourceReplyId, sourceRowIds }
    );
    const cdp = await context.newCDPSession(page);
    const stopSampling = () => sampler.evaluate((stop) => stop());
    let sample: Awaited<ReturnType<typeof stopSampling>>;
    try {
      // Make the provisional placement frame observable even on a fast test machine.
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
      await touchBack(page, 'finish');
      await expectThread(page, sourceRootId, sourceReplyId, 'the swipe returns to the source');
      await expect(preview(page)).toHaveCount(0);
      const landed = await Promise.all([
        page.getByTestId('thread-column').locator('[data-room-header]').boundingBox(),
        banner(page).boundingBox(),
        page
          .getByTestId('thread-column')
          .locator('[data-room-footer] [data-editor-layout]')
          .locator('..')
          .boundingBox(),
      ]);
      landed.forEach((rect, i) => {
        const mid = during[i];
        expect(rect && mid).toBeTruthy();
        for (const edge of ['x', 'y', 'width', 'height'] as const) {
          expect(Math.abs(rect![edge] - mid![edge]), `preview ${i}: ${edge}`).toBeLessThanOrEqual(
            1
          );
        }
      });
      await expect.poll(async () => Math.abs((await relativeLinkTop()) - oldTop)).toBeLessThan(12);
    } finally {
      sample = await stopSampling().finally(async () => {
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
        await cdp.detach();
        await sampler.dispose();
      });
    }
    expect(sample.startedWithoutTarget, 'source rows mount before the linking message').toBe(true);
    expect(sample.frames, 'painted source frames after target mount').not.toHaveLength(0);
    const misplaced = sample.frames.filter(
      (top) => typeof top !== 'number' || Math.abs(top - oldTop) > 12
    );
    expect(misplaced, `visible frames away from saved top ${oldTop}`).toEqual([]);
    await swipeBack(page);
    await expectRoom(page, 'the second swipe returns to the room');
    await openSource();
    await press(touch, link);
    await expectThread(page, linkedRootId, linkedReplyId, 'reopen the linked thread');
  }

  // Leaving a thread leads to its room, whichever page opened it (room/useRoomViewThreadState.ts).
  await press(touch, back(page));
  await expectRoom(page, 'Back from the linked thread shows the room');
  await expect(card(page, linkedRootId), 'the linked thread has its card').toBeVisible();
};

for (const [form, options, ios] of [
  ['phone', PHONE, false],
  ['iOS app', PHONE, true],
  ['desktop', DESKTOP, false],
] as const) {
  test.describe(form, () => {
    test.use(options);

    test(`a link to another thread of a space room opens it, and Back leaves it (${form})`, async ({
      context,
      page,
    }) => {
      await followLinkAndBack(context, page, options === PHONE, ios, form[0] ?? 'x');
    });
  });
}

const seedOverviews = async (form: string, withOlderReply = false) => {
  const reader = await registerDisposableUser(
    `tlb_overview_${form}_${RUN}${test.info().repeatEachIndex}`,
    PASSWORD
  );
  const token = reader.accessToken;
  const [spaceId, otherSpaceId, sourceRoomId, linkedRoomId, outsideRoomId] = await Promise.all([
    createRoom(HOMESERVER, token, { name: 'Paper Space', space: true }),
    createRoom(HOMESERVER, token, { name: 'Clay Space', space: true }),
    createRoom(HOMESERVER, token, { name: 'Sample Desk' }),
    createRoom(HOMESERVER, token, { name: 'Sample Shelf' }),
    createRoom(HOMESERVER, token, { name: 'Sample Bench' }),
  ]);
  const [, , , sameRoom, linked, outside] = await Promise.all([
    addRoomToSpace(HOMESERVER, token, spaceId, sourceRoomId),
    addRoomToSpace(HOMESERVER, token, spaceId, linkedRoomId),
    addRoomToSpace(HOMESERVER, token, otherSpaceId, outsideRoomId),
    sendThreadInRoom(HOMESERVER, token, sourceRoomId, {
      rootBody: 'Cut the sample strips',
      replyBody: 'The sample strips are ready.',
    }),
    sendThreadInRoom(HOMESERVER, token, linkedRoomId, {
      rootBody: 'Fold the sample stars',
      replyBody: 'The sample stars are ready.',
    }),
    sendThreadInRoom(HOMESERVER, token, outsideRoomId, {
      rootBody: 'Shape the sample tiles',
      replyBody: 'The sample tiles are ready.',
    }),
  ]);
  const sourceRootId = await sendRoomMessage(HOMESERVER, token, sourceRoomId, {
    msgtype: 'm.text',
    body: 'Sort the sample shapes',
  });
  const olderReplyId = withOlderReply
    ? await sendRoomMessage(HOMESERVER, token, sourceRoomId, {
        msgtype: 'm.text',
        body: 'The original sample shapes.',
        ...threadRelation(sourceRootId),
      })
    : '';
  const href = ({ roomId, replyId }: typeof linked) => `https://matrix.to/#/${roomId}/${replyId}`;
  const olderHref = href({ ...sameRoom, replyId: olderReplyId });
  const sourceReplyId = await sendRoomMessage(HOMESERVER, token, sourceRoomId, {
    msgtype: 'm.text',
    body: withOlderReply
      ? `See [the original shapes](${olderHref}).`
      : `See [paper strips](${href(sameRoom)}), [paper stars](${href(linked)}) and [clay tiles](${href(outside)}).`,
    format: 'org.matrix.custom.html',
    formatted_body: withOlderReply
      ? `See <a href="${olderHref}">the original shapes</a>.`
      : `See <a href="${href(sameRoom)}">paper strips</a>, <a href="${href(linked)}">paper stars</a> and <a href="${href(outside)}">clay tiles</a>.`,
    ...threadRelation(sourceRootId),
  });
  return {
    reader,
    spaceId,
    otherSpaceId,
    sourceRootId,
    sourceReplyId,
    sameRoom,
    linked,
    outside,
    olderReplyId,
  };
};

const overviewCard = (page: Page, rootId: string) =>
  page
    .locator('[data-space-threads-list]')
    .locator(`button[data-thread-root-id="${rootId}"]${LIVE}`);

const expectOverview = async (page: Page, path: string, sourceCard: Locator) => {
  await expect(page).toHaveURL((url) => url.pathname === path && url.search === '');
  await expect(banner(page)).toHaveCount(0);
  await expect(sourceCard).toBeVisible();
};

for (const [form, options] of [
  ['phone', PHONE],
  ['desktop', DESKTOP],
] as const) {
  test.describe(`${form} All Threads origins`, () => {
    test.use(options);

    test('Back after an in-thread link respects the overview scope', async ({ page }) => {
      const { reader, spaceId, otherSpaceId, sourceRootId, linked, outside } =
        await seedOverviews(form);
      await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
      const touch = form === 'phone';
      const spaceOverview = `/${encodeURIComponent(spaceId)}/threads/`;
      const sourceCard = overviewCard(page, sourceRootId);
      const followFromOverview = async (target: typeof linked) => {
        await expect(sourceCard).toBeVisible({ timeout: 30_000 });
        await press(touch, sourceCard);
        await expect.poll(() => openThread(page)).toBe(sourceRootId);
        const link = page.locator(`a[data-mention-event-id="${target.replyId}"]${LIVE}`);
        await press(touch, link);
        await expectThread(page, target.rootId, target.replyId, 'the link opens the linked thread');
        await press(touch, back(page));
      };

      await test.step('a link inside the Space returns to Space All Threads', async () => {
        await page.goto(spaceOverview);
        await followFromOverview(linked);
        await expectOverview(page, spaceOverview, sourceCard);
      });

      await test.step('a link outside the Space returns to the linked thread’s own room', async () => {
        await followFromOverview(outside);
        await expect(page).toHaveURL((url) => {
          const [space, room] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
          return (
            space === otherSpaceId &&
            room === outside.roomId &&
            url.searchParams.get('focusEvent') === '1' &&
            !url.searchParams.has('threadId')
          );
        });
        await expect(banner(page)).toHaveCount(0);
        await expect(messageRow(page, outside.rootId)).toBeVisible();
      });

      await test.step('a link from app-wide All Threads returns to app-wide All Threads', async () => {
        await page.goto('/threads/');
        await followFromOverview(linked);
        await expectOverview(page, '/threads/', sourceCard);
      });
    });
  });
}

const openFromOverview = async (
  page: Page,
  seeded: Awaited<ReturnType<typeof seedOverviews>>,
  { global = false, followLink = true, keptRootId = '' } = {}
) => {
  const { reader, spaceId, sourceRootId, sourceReplyId, sameRoom } = seeded;
  await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
  const overview = global ? '/threads/' : `/${encodeURIComponent(spaceId)}/threads/`;
  await page.goto(overview);
  if (keptRootId) {
    await overviewCard(page, keptRootId).click({ button: 'right', timeout: 30_000 });
    await page.getByRole('menuitem', { name: 'Open in second column' }).click();
  }
  const sourceCard = overviewCard(page, sourceRootId);
  await sourceCard.click({ timeout: 30_000 });
  await expectThread(page, sourceRootId, sourceReplyId, 'the overview opens the first thread');
  if (followLink) {
    const { rootId, replyId } = sameRoom;
    await page.locator(`a[data-mention-event-id="${replyId}"]${LIVE}`).click();
    await expectThread(page, rootId, replyId, 'the permalink opens its reply', {
      replyInPath: true,
    });
  }
  return { overview, sourceCard };
};

test.describe('native iOS All Threads swipe history', () => {
  test.use(PHONE);
  for (const global of [false, true]) {
    test(`swipes unwind cross-room links from ${global ? 'All Threads across Spaces' : 'Space All Threads'}`, async ({
      context,
      page,
    }) => {
      const { reader, spaceId, sourceRootId, sourceReplyId, sameRoom, linked, outside } =
        await seedOverviews(global ? 'ios_global' : 'ios_space');
      const destination = global ? outside : sameRoom;
      const href = `https://matrix.to/#/${destination.roomId}/${destination.replyId}`;
      await sendRoomMessage(HOMESERVER, reader.accessToken, linked.roomId, {
        msgtype: 'm.text',
        body: `See [the next sample](${href}).`,
        format: 'org.matrix.custom.html',
        formatted_body: `See <a href="${href}">the next sample</a>.`,
        ...threadRelation(linked.rootId),
      });
      await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
      await enableFakeIOS(context, page);
      const overview = global ? '/threads/' : `/${encodeURIComponent(spaceId)}/threads/`;
      await page.goto(overview);
      const sourceCard = overviewCard(page, sourceRootId);
      const tapLink = (id: string) => page.locator(`a[data-mention-event-id="${id}"]${LIVE}`).tap();
      const openChain = async () => {
        await sourceCard.tap({ timeout: 30_000 });
        await expectThread(page, sourceRootId, sourceReplyId, 'the first overview thread');
        await tapLink(linked.replyId);
        await expectThread(page, linked.rootId, linked.replyId, 'the thread in another room');
        await tapLink(destination.replyId);
        await expectThread(page, destination.rootId, destination.replyId, 'the third thread');
      };
      await openChain();
      await touchBack(page, 'drag');
      await expect(preview(page)).toContainText('Fold the sample stars');
      await expect(preview(page)).toContainText('Sample Shelf');
      await expect(page.locator('[data-space-threads-list]')).toBeHidden();
      await touchBack(page, 'finish');
      await expectThread(page, linked.rootId, linked.replyId, 'swipe returns to the second thread');
      await expect(preview(page)).toHaveCount(0);
      await swipeBack(page);
      await expectThread(page, sourceRootId, sourceReplyId, 'swipe returns to the first thread');
      await swipeBack(page);
      await expectOverview(page, overview, sourceCard);
      await openChain();
      await back(page).tap();
      await expectOverview(page, overview, sourceCard);
    });
  }
});

test.describe('desktop All Threads browser history', () => {
  test.use(DESKTOP);

  for (const form of ['space', 'global', 'narrow Electron'] as const) {
    test(`Back and Forward restore both threads (${form})`, async ({ page }) => {
      const electron = form === 'narrow Electron';
      const narrow = { width: 700, height: 800 };
      if (electron) {
        await page.setViewportSize(narrow);
        // Use the Electron preload surface with the app's actual title-bar controls.
        await page.addInitScript(() => {
          Object.defineProperty(window, 'mindroomDesktop', {
            value: {
              customTitlebar: true,
              onShellEvent: () => () => undefined,
              isWindowFocused: () => true,
              setBadge: () => undefined,
            },
          });
        });
      }
      const titlebar = page.locator('[data-titlebar-controls]');
      const goBack = () =>
        electron
          ? titlebar.getByRole('button', { name: 'Back', exact: true }).click()
          : page.goBack();
      const goForward = () =>
        electron
          ? titlebar.getByRole('button', { name: 'Forward', exact: true }).click()
          : page.goForward();
      const seeded = await seedOverviews(electron ? 'narrow' : form);
      const { sourceRootId, sourceReplyId, sameRoom } = seeded;
      const { overview, sourceCard } = await openFromOverview(page, seeded, {
        global: form === 'global',
      });

      await goBack();
      await expectThread(
        page,
        sourceRootId,
        sourceReplyId,
        'one browser Back restores the first thread'
      );
      await goBack();
      await expectOverview(page, overview, sourceCard);
      await goForward();
      await expectThread(
        page,
        sourceRootId,
        sourceReplyId,
        'one browser Forward restores the first thread'
      );
      await goForward();
      await expectThread(
        page,
        sameRoom.rootId,
        sameRoom.replyId,
        'two browser Forwards restore the linked reply',
        { replyInPath: true }
      );

      if (form === 'space') {
        await page.setViewportSize(narrow);
        await expect(page.locator('[data-phone-page]')).toBeVisible();
      }
      await back(page).click();
      await expectOverview(page, overview, sourceCard);

      if (electron) {
        await page.setViewportSize({ width: 400, height: 800 });
        await page.evaluate(() => {
          document.documentElement.dir = 'rtl';
          document.documentElement.style.fontSize = '150%';
        });
        const search = titlebar.getByRole('button', { name: 'Find anything' });
        await expect(page.getByRole('button', { name: 'Find anything', exact: true })).toHaveCount(
          1
        );
        await expect(search).toBeInViewport({ ratio: 1 });
        const recent = titlebar.getByRole('button', { name: 'Recently opened' });
        await recent.click();
        const menu = page.getByRole('menu', { name: 'Recently opened' });
        await expect(menu).toBeInViewport({ ratio: 1 });
        // The only previous destinations are the two actual threads, not their room.
        await expect(menu.getByRole('menuitem')).toHaveCount(2);
        await menu.getByRole('menuitem', { name: /Cut the sample strips/ }).click();
        await expectThread(
          page,
          sameRoom.rootId,
          sameRoom.replyId,
          'Recents opens the linked thread'
        );
        await goBack();
        await expectOverview(page, overview, sourceCard);
      }
    });
  }

  for (const hop of ['direct', 'linked'] as const) {
    test(`contextual Back after reload returns to the overview (${hop})`, async ({ page }) => {
      const seeded = await seedOverviews(`reload_${hop}`);
      const { sourceRootId, sourceReplyId, sameRoom } = seeded;
      const { overview, sourceCard } = await openFromOverview(page, seeded, {
        followLink: hop === 'linked',
      });
      if (hop === 'linked') await page.setViewportSize({ width: 700, height: 800 });
      await page.reload();
      const { rootId, replyId } =
        hop === 'linked' ? sameRoom : { rootId: sourceRootId, replyId: sourceReplyId };
      await expectThread(page, rootId, replyId, 'the thread is restored after reload', {
        replyInPath: hop === 'linked',
      });

      await back(page).click();
      await expectOverview(page, overview, sourceCard);
      await page.goForward();
      await expectThread(page, sourceRootId, sourceReplyId, 'Forward restores the first thread');
      if (hop === 'linked') {
        await page.goForward();
        await expectThread(page, rootId, replyId, 'a second Forward restores the linked reply', {
          replyInPath: true,
        });
      }
    });
  }

  test('contextual Back returns to Space All Threads after opening a pinned reply in the linked thread', async ({
    page,
  }) => {
    const seeded = await seedOverviews('pin');
    const { reader, sourceRootId, sourceReplyId, sameRoom, linked } = seeded;
    const pinnedReply = await sendRoomMessage(HOMESERVER, reader.accessToken, sameRoom.roomId, {
      msgtype: 'm.text',
      body: 'The pinned sample strips.',
      ...threadRelation(sameRoom.rootId),
    });
    await sendStateEvent(
      HOMESERVER,
      reader.accessToken,
      sameRoom.roomId,
      'm.room.pinned_events',
      '',
      {
        pinned: [pinnedReply],
      }
    );
    await page.setViewportSize({ width: 1600, height: 900 });
    const { overview, sourceCard } = await openFromOverview(page, seeded, {
      keptRootId: linked.rootId,
    });
    const kept = page.getByTestId('second-thread-panel');
    const keptReply = kept.locator(`[data-message-id="${linked.replyId}"]`);
    await expect(keptReply).toBeVisible();
    await setComposerFiles(
      page,
      {
        name: 'paper-notes.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Paper notes'),
      },
      kept
    );
    const stagedFile = kept.getByText('paper-notes.txt', { exact: true });
    await expect(stagedFile).toBeVisible();

    for (const jump of ['first', 'repeat']) {
      await openRoomPins(page);
      await page
        .getByRole('dialog', { name: 'Pinned Messages', exact: true })
        .locator(`[data-pinned-event-id="${pinnedReply}"]`)
        .getByText('The pinned sample strips.')
        .click();
      await expectThread(
        page,
        sameRoom.rootId,
        pinnedReply,
        `${jump} jump opens the pinned reply`,
        {
          replyInPath: true,
        }
      );
      await expect(stagedFile).toBeVisible();
    }
    await back(page).press('Alt+ArrowLeft');
    await expectOverview(page, overview, sourceCard);
    await expect(sourceCard).toBeFocused();
    await expect(stagedFile).toBeVisible();
    await page.goForward();
    await expectThread(page, sourceRootId, sourceReplyId, 'Forward restores the first thread');
  });

  test('Back after following an unloaded reply in the same thread returns to the overview', async ({
    page,
  }) => {
    const { reader, sourceRootId, sourceReplyId, olderReplyId } = await seedOverviews(
      'older',
      true
    );
    // Keep this reply out of sync and pagination until the permalink asks for the event itself.
    const isOlderReply = (url: URL) =>
      decodeURIComponent(url.pathname).endsWith(`/event/${olderReplyId}`);
    let requested = false;
    page.on('request', (request) => {
      if (isOlderReply(new URL(request.url()))) requested = true;
    });
    await page.route(
      /\/_matrix\/client\/[^/]+\/(?:sync\b|rooms\/[^/]+\/(?:messages|relations|context|threads)\b)/,
      async (route) => {
        const response = await route.fetch({ timeout: 45_000 });
        if (requested || !response.ok()) {
          await route.fulfill({ response });
          return;
        }
        const json: unknown = JSON.parse(await response.text(), (_key, value: unknown) =>
          Array.isArray(value)
            ? value.filter(
                (event: { event_id?: string } | null) => event?.event_id !== olderReplyId
              )
            : value
        );
        await route.fulfill({ response, json });
      }
    );
    try {
      await loginWithPassword(page, { homeserver: HOMESERVER, ...reader });
      await page.goto('/threads/');
      const sourceCard = overviewCard(page, sourceRootId);
      await sourceCard.click({ timeout: 30_000 });
      await expectThread(
        page,
        sourceRootId,
        sourceReplyId,
        'the overview opens the thread at its tail'
      );
      expect(requested).toBe(false);
      await Promise.all([
        page.waitForRequest((request) => isOlderReply(new URL(request.url())), { timeout: 30_000 }),
        page.locator(`a[data-mention-event-id="${olderReplyId}"]${LIVE}`).click(),
      ]);
      await expectThread(
        page,
        sourceRootId,
        olderReplyId,
        'the permalink jumps to the older reply'
      );
      await page.goBack();
      await expectOverview(page, '/threads/', sourceCard);
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });
});
