import { expect, type Page, test } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as homeserver,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  addRoomToSpace,
  createDefaultThreadFilterState,
  createPrivateRoom,
  createPrivateSpace,
  seedRoomOverviewState,
  sendRoomMessage,
  sendStateEvent,
  setAccountData,
  setDirectAccountData,
} from '../helpers/matrix';
import { openPaletteHistory, paletteHistoryThread } from '../helpers/paletteShortcut';
import { openThreadsCategory } from '../helpers/threadsCategory';

const FILLER_ROOM_COUNT = 25;

type ThreadSeed = { roomId: string; rootId: string; body: string };

const navScrollTop = (page: Page) =>
  page.evaluate(() => {
    const list = document.querySelector('[data-testid="room-nav-category"]');
    let node = list?.parentElement ?? null;
    while (node && node.scrollHeight <= node.clientHeight) node = node.parentElement;
    return node?.scrollTop ?? -1;
  });

// Scrolling a row into view lets the virtualizer measure rows and correct the
// offset over the next frames, so compare against the settled position.
const settledNavScrollTop = (page: Page) =>
  page.evaluate(async () => {
    const list = document.querySelector('[data-testid="room-nav-category"]');
    let node = list?.parentElement ?? null;
    while (node && node.scrollHeight <= node.clientHeight) node = node.parentElement;
    if (!node) return -1;
    let previous = node.scrollTop;
    for (let stableFrames = 0, frames = 0; stableFrames < 5 && frames < 120; frames += 1) {
      await new Promise((resolve) => {
        requestAnimationFrame(resolve);
      });
      stableFrames = node.scrollTop === previous ? stableFrames + 1 : 0;
      previous = node.scrollTop;
    }
    return previous;
  });

const expectNavScrollRestored = async (page: Page, before: number) => {
  const distanceFromSavedOffset = async () => Math.abs((await navScrollTop(page)) - before);
  await expect.poll(distanceFromSavedOffset).toBeLessThanOrEqual(1);
  // A late reset after the first restored frame is the reported failure.
  await page.waitForTimeout(500);
  expect(await distanceFromSavedOffset()).toBeLessThanOrEqual(1);
};

test('the navigation panel keeps its scroll position across thread and room opens', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${homeserver}`);
  const runTag = Date.now().toString(36);
  const session = await registerDisposableUser(`nav_scroll_${runTag}`, 'sidebar-scroll-spec');
  const roomName = (index: number) =>
    `Zz nav scroll ${runTag} room ${String(index).padStart(2, '0')}`;
  const roomIds: string[] = [];
  for (let index = 0; index < FILLER_ROOM_COUNT; index += 1) {
    roomIds.push(
      await createPrivateRoom(homeserver, session.accessToken, { name: roomName(index) })
    );
  }
  const subRoomName = `Sidebar reveal target ${runTag}`;
  const subRoomId = await createPrivateRoom(homeserver, session.accessToken, { name: subRoomName });
  const via = [new URL(homeserver).host];
  await sendStateEvent(homeserver, session.accessToken, roomIds[0]!, 'm.space.child', subRoomId, {
    via,
  });
  await sendStateEvent(homeserver, session.accessToken, subRoomId, 'm.space.parent', roomIds[0]!, {
    canonical: true,
    via,
  });
  const spaceId = await createPrivateSpace(homeserver, session.accessToken, {
    name: `Zz nav scroll ${runTag} space`,
  });
  const spaceRoomId = await createPrivateRoom(homeserver, session.accessToken, {
    name: `Zz nav scroll ${runTag} space room`,
  });
  await addRoomToSpace(homeserver, session.accessToken, spaceId, spaceRoomId);
  await setAccountData(homeserver, session.accessToken, session.userId, 'io.mindroom.spaces', {
    sidebar: [spaceId],
  });
  const threads: ThreadSeed[] = [];
  for (const [index, roomId] of [roomIds[0]!, roomIds[1]!].entries()) {
    const body = `Zz nav scroll ${runTag} thread ${index}`;
    const rootId = await sendRoomMessage(homeserver, session.accessToken, roomId, {
      msgtype: 'm.text',
      body,
    });
    await sendRoomMessage(homeserver, session.accessToken, roomId, {
      msgtype: 'm.text',
      body: `Reply to ${body}`,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: rootId },
      },
    });
    threads.push({ roomId, rootId, body });
  }

  await loginWithPassword(page, { homeserver, ...session });
  await openThreadsCategory(page);
  const panel = page.getByTestId('resizable-page-nav');
  const threadButton = (thread: ThreadSeed) =>
    panel
      .getByTestId('thread-nav-list')
      .getByRole('button', { name: new RegExp(`^Open thread: ${thread.body}\\.`) });
  const roomLink = (index: number) =>
    panel.getByRole('link', { name: roomName(index), exact: true });
  const parkRoomsAtEnd = async () => {
    // Wait until the sync status has gone, so nothing floats over the list while it scrolls.
    await expect(page.getByTestId('client-sync-status')).toHaveCount(0, { timeout: 45_000 });
    await panel.getByTestId('room-nav-category').evaluate((list) => {
      const viewport = list.closest<HTMLElement>('[data-y-scrollbar-width]');
      if (viewport) viewport.scrollTop = viewport.scrollHeight;
    });
    const before = await settledNavScrollTop(page);
    expect(before).toBeGreaterThan(100);
    return before;
  };
  const openThreadFromNav = async (thread: ThreadSeed) => {
    await expect(threadButton(thread)).toBeAttached();
    await threadButton(thread).scrollIntoViewIfNeeded();
    const before = await parkRoomsAtEnd();
    await threadButton(thread).click();
    await expect(page).toHaveURL(new RegExp(`threadId=${encodeURIComponent(thread.rootId)}`));
    await expect(page.getByText(`Reply to ${thread.body}`, { exact: true })).toBeVisible();
    return before;
  };

  await page.setViewportSize({ width: 1280, height: 720 });
  const current = threads[0]!;
  await seedRoomOverviewState({
    page,
    roomId: current.roomId,
    userId: session.userId,
    viewMode: 'compact',
    filterState: createDefaultThreadFilterState(),
  });
  await page.goto(`/home/${encodeURIComponent(current.roomId)}`);

  await test.step('a main-pane thread open preserves Rooms, while a palette reopen reveals it', async () => {
    const card = page.locator(
      `[data-compact-room-view="true"] button[data-thread-root-id="${current.rootId}"]`
    );
    await expect(card).toBeVisible();
    const before = await parkRoomsAtEnd();
    await card.click();
    await expect(page).toHaveURL(new RegExp(`threadId=${encodeURIComponent(current.rootId)}`));
    await expect(page.getByText(`Reply to ${current.body}`, { exact: true })).toBeVisible();
    await expectNavScrollRestored(page, before);

    await openPaletteHistory(page);
    expect(await navScrollTop(page)).toBe(before);
    await paletteHistoryThread(page, current.roomId, current.rootId).click();
    await expect.poll(() => navScrollTop(page)).toBeLessThan(before);
    await expect(roomLink(0)).toBeInViewport();
  });

  await test.step('desktop thread opens keep the shared navigation panel in place', async () => {
    for (const thread of threads) {
      const before = await openThreadFromNav(thread);
      await expectNavScrollRestored(page, before);
    }
  });

  await test.step('desktop space switches return Home to its previous position', async () => {
    const before = await settledNavScrollTop(page);
    await page.locator(`button[data-id="${spaceId}"]`).click();
    await expect(
      panel.getByRole('link', { name: `Zz nav scroll ${runTag} space room`, exact: true })
    ).toBeVisible();
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await expect(threadButton(threads[0]!)).toBeAttached();
    await expectNavScrollRestored(page, before);
  });

  await test.step('Home tabs share the sticky controls, not their scroll offsets', async () => {
    const before = await settledNavScrollTop(page);
    await panel.getByRole('tab', { name: 'DMs' }).click();
    await panel.getByRole('tab', { name: 'Rooms' }).click();
    await expectNavScrollRestored(page, before);
  });

  await test.step('Home restores Rooms after remounting with DMs selected', async () => {
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await expect(page).toHaveURL(/\/home\/$/);
    const before = await parkRoomsAtEnd();
    const dmsTab = panel.getByRole('tab', { name: 'DMs' });
    await dmsTab.click();
    await page.locator(`button[data-id="${spaceId}"]`).click();
    await expect(
      panel.getByRole('link', { name: `Zz nav scroll ${runTag} space room`, exact: true })
    ).toBeVisible();
    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await expect(dmsTab).toHaveAttribute('aria-selected', 'true');
    await panel.getByRole('tab', { name: 'Rooms' }).click();
    await expectNavScrollRestored(page, before);
  });

  await test.step('a palette jump reveals the sub-room inside an offscreen tile', async () => {
    await parkRoomsAtEnd();
    const link = panel.getByRole('link', { name: subRoomName, exact: true });
    await expect(link).toHaveCount(0);
    const palette = await openPaletteHistory(page, 'Rooms');
    await palette.getByRole('combobox').fill(subRoomName);
    await palette.getByRole('option', { name: new RegExp(subRoomName) }).click();
    await expect(link).toBeInViewport();
  });

  await test.step('palette history opens a Classic room at the event, not in Threads', async () => {
    const classic = threads[1]!;
    await seedRoomOverviewState({
      page,
      roomId: classic.roomId,
      userId: session.userId,
      viewMode: 'classic',
    });
    await openPaletteHistory(page);
    await paletteHistoryThread(page, classic.roomId, classic.rootId).click();
    await expect(page).toHaveURL(new RegExp(`/${encodeURIComponent(classic.rootId)}/?$`));
    const eventBody = page
      .locator('[data-find-searchable="body"]')
      .and(page.getByText(classic.body, { exact: true }));
    await expect(eventBody).toBeVisible();
    // The mobile steps below exercise the same Live thread navigation in Threads again.
    await seedRoomOverviewState({ page, roomId: classic.roomId, userId: session.userId });
  });

  await test.step('the Home rail reveals its saved room after a reload in another space', async () => {
    await parkRoomsAtEnd();
    const index = FILLER_ROOM_COUNT - 5;
    const link = roomLink(index);
    await expect(link).toBeInViewport();
    await link.click();
    await expect(page).toHaveURL(new RegExp(`/home/${encodeURIComponent(roomIds[index]!)}/?$`));
    const savedHomeUrl = page.url();

    const spaceRoom = panel.getByRole('link', {
      name: `Zz nav scroll ${runTag} space room`,
      exact: true,
    });
    await page.locator(`button[data-id="${spaceId}"]`).click();
    await expect(spaceRoom).toBeVisible();
    await page.reload();
    await expect(spaceRoom).toBeVisible();

    await page.getByRole('button', { name: 'Home', exact: true }).click();
    await expect(page).toHaveURL(savedHomeUrl);
    await expect(link).toBeInViewport();
  });

  await test.step('mobile thread opens return to the same navigation position', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/home/');
    for (const thread of threads) {
      const before = await openThreadFromNav(thread);
      await page.goBack();
      await expect(threadButton(thread)).toBeAttached();
      await expectNavScrollRestored(page, before);
    }
  });

  await test.step('mobile room opens return to the same navigation position', async () => {
    const link = roomLink(FILLER_ROOM_COUNT - 5);
    await link.scrollIntoViewIfNeeded();
    const before = await settledNavScrollTop(page);
    expect(before).toBeGreaterThan(100);
    await link.click();
    await expect(page).toHaveURL(new RegExp(encodeURIComponent(roomIds[FILLER_ROOM_COUNT - 5]!)));
    await page.goBack();
    await expect(link).toBeAttached();
    await expectNavScrollRestored(page, before);
  });
});

test('a palette jump from Home reveals the selected room below a focused space header', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${homeserver}`);
  const runTag = Date.now().toString(36);
  const session = await registerDisposableUser(`space_scroll_${runTag}`, 'sidebar-scroll-spec');
  const spaceName = `Space reveal ${runTag}`;
  const spaceId = await createPrivateSpace(homeserver, session.accessToken, { name: spaceName });
  const roomName = (index: number) => `${String(index).padStart(2, '0')} Space reveal ${runTag}`;
  const roomIds: string[] = [];
  for (let index = 0; index < FILLER_ROOM_COUNT; index += 1) {
    const roomId = await createPrivateRoom(homeserver, session.accessToken, {
      name: roomName(index),
    });
    roomIds.push(roomId);
    await addRoomToSpace(homeserver, session.accessToken, spaceId, roomId);
  }
  await setAccountData(homeserver, session.accessToken, session.userId, 'io.mindroom.spaces', {
    sidebar: [spaceId],
  });
  await page.setViewportSize({ width: 1280, height: 720 });
  await loginWithPassword(page, { homeserver, ...session });
  const home = page.getByRole('button', { name: 'Home', exact: true });
  const space = page.locator(`button[data-id="${spaceId}"]`);
  const nav = page.getByRole('navigation', { name: spaceName, exact: true });
  const scroller = nav.locator('[data-y-scrollbar-width]').first();
  const first = nav.getByRole('link', { name: roomName(0), exact: true });
  await space.click();
  await expect(first).toBeInViewport();
  await scroller.evaluate((viewport) => {
    viewport.scrollTop = viewport.scrollHeight;
  });
  await expect(first).not.toBeInViewport();
  await home.click();
  // An ordinary rail visit still restores the position that the palette should override.
  await space.click();
  await expect.poll(() => scroller.evaluate((viewport) => viewport.scrollTop)).toBeGreaterThan(100);
  await expect(first).not.toBeInViewport();
  await home.click();
  const revealFromPalette = async () => {
    const palette = await openPaletteHistory(page, 'Rooms');
    await palette.getByRole('combobox').fill(roomName(0));
    await palette.getByRole('option', { name: new RegExp(roomName(0)) }).click();
    await expect(page).toHaveURL(
      new RegExp(`${encodeURIComponent(spaceId)}/${encodeURIComponent(roomIds[0]!)}`)
    );
  };
  await revealFromPalette();
  await expect(first).toHaveAttribute('aria-current', 'page');
  await expect(first).toBeInViewport();
  await expect
    .poll(() =>
      first.evaluate((link) => {
        const viewport = link.closest('[data-y-scrollbar-width]')!;
        const stickyBottom =
          viewport.getBoundingClientRect().top +
          parseFloat(getComputedStyle(viewport).scrollPaddingTop);
        return link.getBoundingClientRect().top - stickyBottom;
      })
    )
    .toBeGreaterThanOrEqual(-1);

  await test.step('reopening the phone drawer does not repeat the palette reveal', async () => {
    await page.setViewportSize({ width: 390, height: 640 });
    await page.goto('/home/');
    await revealFromPalette();
    const drawer = page.locator('#phone-nav-drawer');
    const openDrawer = async () => {
      if ((await drawer.getAttribute('data-open')) === null) {
        await page.locator('#phone-nav-menu-button').click();
      }
      await expect(drawer).toHaveAttribute('data-open', 'true');
    };
    await openDrawer();
    await expect(first).toHaveAttribute('aria-current', 'page');
    await expect(first).toBeInViewport();
    const parked = await scroller.evaluate((viewport) => {
      viewport.scrollTop = viewport.scrollHeight;
      return viewport.scrollTop;
    });
    expect(parked).toBeGreaterThan(100);
    await expect(first).not.toBeInViewport();
    const route = page.url();
    await page.keyboard.press('Escape');
    await expect(drawer.locator(`nav[aria-label="${spaceName}"]`)).toHaveCount(0);
    await openDrawer();
    await expect(first).toHaveAttribute('aria-current', 'page');
    expect(page.url()).toBe(route);
    await expect.poll(() => scroller.evaluate((viewport) => viewport.scrollTop)).toBe(parked);
  });
});

const RECENT_THREAD_COUNT = 10;
const RECENT_LIST = '[data-testid="recently-opened-nav-list"]';

// Each fully visible Recently Opened row's top relative to the list's
// viewport, by its title, once the list has stopped moving.
const settledRecentRowOffsets = (page: Page) =>
  page.evaluate(async (selector) => {
    const list = document.querySelector<HTMLElement>(selector);
    if (!list) return {};
    let previous = list.scrollTop;
    for (let stableFrames = 0, frames = 0; stableFrames < 5 && frames < 120; frames += 1) {
      await new Promise((resolve) => {
        requestAnimationFrame(resolve);
      });
      stableFrames = list.scrollTop === previous ? stableFrames + 1 : 0;
      previous = list.scrollTop;
    }
    const { top, bottom } = list.getBoundingClientRect();
    const offsets: Record<string, number> = {};
    list.querySelectorAll<HTMLButtonElement>('button[title]').forEach((row) => {
      const rect = row.getBoundingClientRect();
      if (rect.top >= top && rect.bottom <= bottom) offsets[row.title] = rect.top - top;
    });
    return offsets;
  }, RECENT_LIST);

// Playwright retries a click on a row that is still moving with its own scroll alignments
// (end, center, start), which scroll the list away from the position read before it. The sync
// bar moves the panel when it goes, and a phone's drawer slides in after the page opens.
const expectRecentListAtRest = async (page: Page) => {
  await expect(page.getByTestId('client-sync-status')).toHaveCount(0, { timeout: 45_000 });
  await expect
    .poll(() =>
      page.evaluate((selector) => {
        const list = document.querySelector(selector);
        return document.getAnimations().filter((animation) => {
          const target = (animation.effect as KeyframeEffect | null)?.target;
          return !!list && !!target && target.contains(list);
        }).length;
      }, RECENT_LIST)
    )
    .toBe(0);
};

test('Recently Opened keeps its rows in place across thread opens', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${homeserver}`);
  const runTag = Date.now().toString(36);
  const session = await registerDisposableUser(`recent_scroll_${runTag}`, 'sidebar-scroll-spec');
  const roomId = await createPrivateRoom(homeserver, session.accessToken, {
    name: `Recent scroll ${runTag}`,
    isDirect: true,
  });
  await setDirectAccountData(
    homeserver,
    session.accessToken,
    session.userId,
    '@recent-scroll:example.org',
    roomId
  );
  const threads: ThreadSeed[] = [];
  for (let index = 0; index < RECENT_THREAD_COUNT; index += 1) {
    const body = `Recent scroll ${runTag} thread ${index}`;
    const rootId = await sendRoomMessage(homeserver, session.accessToken, roomId, {
      msgtype: 'm.text',
      body,
    });
    threads.push({ roomId, rootId, body });
  }

  await loginWithPassword(page, { homeserver, ...session });
  await page.evaluate(
    ({ userId, entries }) => {
      localStorage.setItem(`recentThreads:${userId}`, JSON.stringify({ v: 1, entries }));
    },
    {
      userId: session.userId,
      entries: threads.map((thread, index) => ({
        roomId: thread.roomId,
        threadId: thread.rootId,
        openedAt: Date.now() - index * 1000,
        summaryText: thread.body,
      })),
    }
  );
  const categoryButton = page.locator('button[data-category-id="mindroom|recently-opened"]');
  const rows = page.locator(`${RECENT_LIST} button[title]`);
  const showRecentlyOpened = async () => {
    await expect(categoryButton).toBeVisible();
    if ((await page.locator(RECENT_LIST).count()) === 0) await categoryButton.click();
    await expect(rows).toHaveCount(RECENT_THREAD_COUNT);
  };

  // Opens the second row in view, which moves to the top of the list; after
  // `returnToList`, the rows below it must be exactly where they were.
  const openRowAndReturn = async (returnToList: () => Promise<void>) => {
    await expectRecentListAtRest(page);
    await page.evaluate((selector) => {
      document.querySelector<HTMLElement>(selector)!.scrollTop = 90;
    }, RECENT_LIST);
    const before = await settledRecentRowOffsets(page);
    const inView = Object.keys(before);
    const below = inView.slice(2);
    expect(below.length).toBeGreaterThan(2);
    const opened = threads.find((thread) => inView[1]!.endsWith(thread.body))!;
    await rows.filter({ hasText: opened.body }).click();
    await expect(page).toHaveURL(new RegExp(`threadId=${encodeURIComponent(opened.rootId)}`));
    await expect(page.getByText(opened.body).last()).toBeVisible();

    await returnToList();
    await expect(rows.first()).toHaveAttribute('title', new RegExp(`${opened.body}$`));
    const after = await settledRecentRowOffsets(page);
    for (const title of below) {
      expect(
        Math.abs(after[title]! - before[title]!),
        `${title} moved from ${before[title]} to ${after[title]}`
      ).toBeLessThanOrEqual(1);
    }
  };

  await test.step('desktop collapse and expand', async () => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/direct/');
    await showRecentlyOpened();
    await openRowAndReturn(async () => {
      await categoryButton.click();
      await expect(page.locator(RECENT_LIST)).toHaveCount(0);
      await categoryButton.click();
    });
  });

  await test.step('mobile thread open and back', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/direct/');
    await showRecentlyOpened();
    await openRowAndReturn(async () => {
      // The thread puts the drawer away, which drops the list once it has slid out.
      await expect(page.locator(RECENT_LIST)).toHaveCount(0);
      await page.goBack();
    });
  });
});
