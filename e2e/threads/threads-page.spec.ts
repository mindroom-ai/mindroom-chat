import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import { expectScrollbarBounds } from '../helpers/insetScrollbar';
import { standInVisualViewport } from '../helpers/keyboardViewport';
import {
  addRoomToSpace,
  createPrivateRoom,
  createPrivateSpace,
  createThreadFixture,
  joinRoom,
  sendRoomMessage,
  sendThreadInRoom,
  setAccountData,
} from '../helpers/matrix';
import {
  closeFilterPopover,
  filterFacetTab,
  openFilterFacet,
  openFilters,
  saveCurrentThreadFilter,
  selectThreadLayout,
} from '../helpers/threadOverview';

const PASSWORD = 'all-threads-e2e-password';
const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const SPACE = 'Paper Workshop';
const SKETCH_ROOM = 'Sketch Pad';
const CUTTING_ROOM = 'Cutting Table for the Weekend Folded Paper and Envelope Exhibit';
const SKETCH = 'Draw lantern patterns';
const CUTTING = 'Cut folded paper stars';
const UNSPACED = 'Sort envelope samples';
const HUMAN_DM = 'Swap bookmark templates';
const AGENT_DM = 'Choose a paper size';
const TITLES = [SKETCH, CUTTING, UNSPACED, HUMAN_DM, AGENT_DM];
const SAVED_VIEW = 'Workshop this month: lantern patterns, paper stars and envelope samples';
const RENAMED_VIEW = 'Monthly workshop review';
const DAY_MS = 24 * 60 * 60 * 1000;

const overview = (page: Page) => page.getByRole('main').locator('[data-room-thread-overview]');
const list = (page: Page) => page.getByRole('main').locator('[data-space-threads-list]');
const filtersPopover = (page: Page) => overview(page).locator('[data-filters-popover]');
const chips = (page: Page) => filtersPopover(page).locator('[data-active-filter-chips]');
const filtersButton = (page: Page) => overview(page).locator('[data-filters-button]');
const removeChip = (page: Page, label: string) =>
  chips(page).getByRole('button', { name: `Remove filter: ${label}`, exact: true });
const chipLabel = (page: Page, name: string) =>
  chips(page).getByRole('button', { name, exact: true });
const noMatches = (page: Page) =>
  overview(page).getByText('No threads match current filters.', { exact: true });
const expectThreads = async (page: Page, titles: readonly string[]) => {
  for (const title of TITLES) {
    const thread = list(page).getByText(title, { exact: true });
    if (titles.includes(title)) await expect(thread).toBeVisible({ timeout: 20_000 });
    else await expect(thread).toBeHidden();
  }
};

const openScope = async (page: Page) => {
  const popover = await openFilterFacet(overview(page), 'Rooms');
  const panel = popover.locator('[data-room-filter-panel]');
  await expect(panel).toBeVisible();
  return panel;
};

const openViews = (page: Page) => openFilterFacet(overview(page), 'Saved');
const viewButton = (panel: Locator, name: string) =>
  panel.getByRole('tabpanel').getByRole('button', { name, exact: true });

const expectListRowActionsToFit = async (row: Locator) => {
  await expect(row).toBeVisible();
  expect(
    await row.evaluate((element) => {
      const list = element.parentElement!;
      const left = list.getBoundingClientRect().left + list.clientLeft;
      const right = left + list.clientWidth;
      const buttons = [...element.querySelectorAll('button')];
      return {
        overflow: list.scrollWidth - list.clientWidth,
        actionsFit:
          buttons.length > 0 &&
          buttons.every((button) => {
            const box = button.getBoundingClientRect();
            return box.left >= left - 1 && box.right <= right + 1;
          }),
      };
    })
  ).toEqual({ overflow: 0, actionsFit: true });
};

const applyView = async (page: Page, name: string) => {
  const panel = await openViews(page);
  await viewButton(panel, name).click();
  await expect(panel).toBeHidden();
};

const timeControl = (page: Page) => overview(page).locator('[data-time-filter-button]');

const chooseTime = async (page: Page, name: string) => {
  await timeControl(page).click();
  const popover = overview(page).locator('[data-time-filter-popover]');
  await popover.getByRole('button', { name, exact: true }).click();
  await expect(popover).toHaveCount(0);
};

test.use({ viewport: { width: 1440, height: 900 }, launchOptions: CHROMIUM_WITH_SCROLLBARS });

let person: DisposableUser;
let cuttingRoomId: string;
let agentDmId: string;
let humanDmThreadKey: string;

test.beforeAll(async () => {
  test.skip(!(await disposableHomeserverIsUp()), 'Disposable Matrix homeserver is not running');
  person = await registerDisposableUser(`home_threads_${RUN}`, PASSWORD);
  const peer = await registerDisposableUser(`home_threads_peer_${RUN}`, PASSWORD);
  const agent = await registerDisposableUser(`mindroom_paper_${RUN}`, PASSWORD);
  const token = person.accessToken;

  const spaceId = await createPrivateSpace(HOMESERVER, token, { name: SPACE });
  const subspaceId = await createPrivateSpace(HOMESERVER, token, { name: 'Pattern Studio' });
  const sketch = await createThreadFixture(HOMESERVER, token, {
    name: SKETCH_ROOM,
    rootBody: SKETCH,
    replyBody: 'Use the round stencil.',
  });
  const cutting = await createThreadFixture(HOMESERVER, token, {
    name: CUTTING_ROOM,
    rootBody: CUTTING,
    replyBody: 'Try the six-point fold.',
  });
  cuttingRoomId = cutting.roomId;
  await addRoomToSpace(HOMESERVER, token, spaceId, subspaceId);
  await addRoomToSpace(HOMESERVER, token, subspaceId, sketch.roomId);
  await addRoomToSpace(HOMESERVER, token, spaceId, cutting.roomId);
  await createThreadFixture(HOMESERVER, token, {
    name: 'Mail Bench',
    rootBody: UNSPACED,
    replyBody: 'The square samples are ready.',
  });

  const dmId = await createPrivateRoom(HOMESERVER, token, {
    name: 'Paper Pal',
    isDirect: true,
    invite: [peer.userId],
  });
  await joinRoom(HOMESERVER, peer.accessToken, dmId);
  const { rootId: humanDmRootId } = await sendThreadInRoom(HOMESERVER, peer.accessToken, dmId, {
    rootBody: HUMAN_DM,
    replyBody: 'I have a striped template to share.',
  });
  humanDmThreadKey = `${dmId}\u0000${humanDmRootId}`;

  agentDmId = await createPrivateRoom(HOMESERVER, token, {
    name: 'Paper Helper',
    isDirect: true,
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, agentDmId);
  await setAccountData(HOMESERVER, token, person.userId, 'm.direct', {
    [peer.userId]: [dmId],
    [agent.userId]: [agentDmId],
  });
  const rootId = await sendRoomMessage(HOMESERVER, token, agentDmId, {
    msgtype: 'm.text',
    body: AGENT_DM,
  });
  await sendRoomMessage(HOMESERVER, agent.accessToken, agentDmId, {
    msgtype: 'm.text',
    body: 'Which sheet size should I use?',
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId, is_falling_back: true },
    'io.mindroom.interactive': {
      creator_agent: 'paper',
      question_text: 'Which sheet size should I use?',
      options: { '📄': 'Letter', '✉️': 'A4', '1': 'Letter', '2': 'A4' },
      source_event_id: rootId,
    },
  });
});

test.beforeEach(async ({ page }) => {
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: person.username,
    password: person.password,
  });
});

test('keyboard Back restores focus to the warm All Threads Columns card', async ({ page }) => {
  await page.goto('/threads/');
  await expectThreads(page, TITLES);
  await selectThreadLayout(overview(page), 'columns');
  const card = list(page)
    .locator('[data-compact-column-body]')
    .getByRole('button', { name: `Open thread: ${SKETCH}` });
  await card.press('Enter');
  await expect(page.locator('[data-thread-context-banner]')).toBeVisible();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(page).toHaveURL(/\/threads\/$/);
  await expect(card).toBeFocused();
});

test('All Threads cards scroll behind the filter bar and composer in List and Group', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 420 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/threads/');
  await expectThreads(page, TITLES);

  const bar = overview(page);
  const scroller = list(page);
  const composer = page.locator('[data-space-composer]');
  const firstCard = scroller.locator('[data-thread-root-id]').first();
  const glass = composer.locator('[data-composer-expanded] > :has(> [data-editor-layout])');
  const glassBox = (await glass.boundingBox())!;
  for (const surface of [bar, firstCard]) {
    const { x, width } = (await surface.boundingBox())!;
    expect(glassBox.x).toBeCloseTo(x, 0);
    expect(glassBox.x + glassBox.width).toBeCloseTo(x + width, 0);
  }
  const content = scroller.locator('[data-allow-body-swipe]');
  const expectClearOfComposer = async () => {
    const dock = (await composer.boundingBox())!;
    const viewport = (await scroller.boundingBox())!;
    expect(
      viewport.y + viewport.height,
      'the viewport extends behind the composer'
    ).toBeGreaterThan(dock.y + dock.height - 1);
    await expectScrollbarBounds(scroller, bar, composer);
    await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));
    const end = (await content.boundingBox())!;
    expect((await composer.boundingBox())!.y).toBeCloseTo(dock.y, 0);
    expect(end.y + end.height, 'the end scrolls clear of the composer').toBeLessThan(dock.y);
  };
  const checkLayout = async (layout: 'list' | 'group') => {
    await selectThreadLayout(bar, layout);
    await scroller.evaluate((el) => (el.scrollTop = 0));

    await expectScrollbarBounds(scroller, bar, composer);
    const track = scroller.getByRole('scrollbar');
    await expect(track).toHaveAttribute('aria-valuenow', '0');
    const {
      x,
      y: thumbTop,
      width,
      height: thumbHeight,
    } = (await track.locator('[data-scrollbar-thumb]').boundingBox())!;
    await page.mouse.move(x + width / 2, thumbTop + thumbHeight / 2);
    await page.mouse.down();
    await page.mouse.move(x + width / 2, thumbTop + thumbHeight / 2 + 20);
    await page.mouse.up();
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await scroller.evaluate((el) => (el.scrollTop = 0));

    const { y, height } = (await bar.boundingBox())!;
    expect(
      (await content.boundingBox())!.y,
      'content clears the bar at rest'
    ).toBeGreaterThanOrEqual(y + height - 1);
    const { y: cardTop } = (await firstCard.boundingBox())!;
    await scroller.evaluate((el, delta) => (el.scrollTop = delta), cardTop - y - height / 2);

    // The card's own rect can extend above a scroller that clips it there. Measure the
    // un-clipped intersection, which must reach into the area behind the stationary bar.
    const exposedTop = await firstCard.evaluate(
      (card) =>
        new Promise<number>((resolve) => {
          const observer = new IntersectionObserver(([entry]) => {
            observer.disconnect();
            resolve(entry?.isIntersecting ? entry.intersectionRect.top : Infinity);
          });
          observer.observe(card);
        })
    );
    expect((await bar.boundingBox())!.y).toBeCloseTo(y, 0);
    expect(exposedTop, `${layout}: card is not clipped below the bar`).toBeLessThan(y + height - 8);
    await expectClearOfComposer();
  };
  await checkLayout('list');
  const endScroll = await scroller.evaluate((el) => el.scrollTop);
  await scroller
    .getByRole('button', { name: /^Open thread:/ })
    .last()
    .click();
  const thread = page.locator('[data-thread-context-banner]');
  await thread.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page).toHaveURL(/\/threads\/$/);
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeCloseTo(endScroll, 0);

  await checkLayout('group');

  await expect(composer).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(composer).toHaveCSS('border-top-width', '0px');
  const initialHeight = (await composer.boundingBox())!.height;
  await composer.locator('[contenteditable="true"]').fill('Fold the paper.\n'.repeat(4).trimEnd());
  await expect
    .poll(async () => (await composer.boundingBox())!.height)
    .toBeGreaterThan(initialHeight);
  await expectClearOfComposer();

  await selectThreadLayout(bar, 'columns');
  const board = (await scroller.locator('[data-compact-columns-board]').boundingBox())!;
  expect(
    board.y + board.height,
    'the board and its native scrollbars clear the composer'
  ).toBeLessThan((await composer.boundingBox())!.y);
});

test('Home opens Welcome and links to the full-width All Threads view', async ({
  page,
}, testInfo) => {
  await page.goto('/home/');
  const homeNav = page.getByRole('navigation', { name: 'Home', exact: true });
  const searchField = homeNav.getByRole('button', { name: 'Find anything', exact: true });
  const allThreads = homeNav.getByRole('link', { name: 'All threads', exact: true });
  await expect(searchField).toBeVisible();
  await expect(allThreads).toHaveAttribute('href', '/threads/');
  await expect(allThreads).not.toHaveAttribute('aria-current', 'page');
  const welcome = page.getByRole('main').getByRole('heading', { level: 1 });
  await expect(welcome).toBeVisible();
  await expect(list(page)).toHaveCount(0);
  const searchBox = (await searchField.boundingBox())!;
  const allThreadsBox = (await allThreads.boundingBox())!;
  expect(allThreadsBox.y - (searchBox.y + searchBox.height)).toBeGreaterThanOrEqual(6);
  const homeNavBox = (await homeNav.boundingBox())!;
  await allThreads.click();
  await expect(page).toHaveURL(/\/threads\/$/);
  await expectThreads(page, TITLES);
  await expect(page.getByRole('button', { name: 'Views', exact: true })).toHaveCount(0);
  await expect(homeNav).toBeHidden();
  await expect(page.getByRole('navigation', { name: 'Threads', exact: true })).toBeHidden();
  expect((await list(page).boundingBox())!.x).toBeLessThan(homeNavBox.x + homeNavBox.width);
  const roomBadges = list(page).locator('[data-space-thread-room-badge]');
  await expect(roomBadges.getByText('DM · Paper Pal', { exact: true })).toBeVisible();
  await expect(roomBadges.getByText('Agent · Paper Helper', { exact: true })).toBeVisible();
  // Both kinds of DM are discoverable here, but neither can consume a personal Live dock pin.
  const options = page.getByRole('menu', { name: 'Thread options' });
  const expectNoDockPin = async (title: string) => {
    await list(page)
      .getByRole('button', { name: `Open thread: ${title}` })
      .click({ button: 'right' });
    await expect(options).toBeVisible();
    await expect(
      options.getByRole('menuitem', { name: 'Pin to Sidebar', exact: true })
    ).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(options).toBeHidden();
  };
  await expectNoDockPin(HUMAN_DM);
  await expectNoDockPin(AGENT_DM);
  if (process.env.CAPTURE_SHOTS === '1') {
    await page.screenshot({ path: testInfo.outputPath('all-threads.png') });
  }

  await list(page).getByText(SKETCH, { exact: true }).click();
  const banner = page.locator('[data-thread-context-banner="true"]');
  await expect(banner).toBeVisible({ timeout: 20_000 });
  await banner.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page).toHaveURL(/\/threads\/$/);
  await expectThreads(page, TITLES);

  const home = page.getByRole('button', { name: 'Home', exact: true });
  await home.click();
  await expect(page).toHaveURL(/\/home\/$/);
  await expect(welcome).toBeVisible();

  // A recent thread on Welcome returns to its room, not to the Home index.
  const recent = page.getByRole('region', { name: 'Recent threads' });
  await recent.getByRole('button', { name: new RegExp(`^Open thread: ${UNSPACED}`) }).click();
  await expect(page).toHaveURL(/threadId=/);
  const roomPath = new URL(page.url()).pathname;
  await banner.getByRole('button', { name: 'Back', exact: true }).click();
  expect(roomPath).toMatch(/^\/home\/[^/]+\/?$/);
  await expect(page).toHaveURL(
    (url) => url.pathname.startsWith(roomPath) && !url.searchParams.has('threadId')
  );

  await home.click();
  await expect(page).toHaveURL(/\/home\/$/);
  await expect(welcome).toBeVisible();
  await expect(homeNav).toBeVisible();
  await home.click();
  await expect(homeNav).toBeHidden();
  await expect(welcome).toBeVisible();
  await home.click();
  await expect(homeNav).toBeVisible();
  await expect(page).toHaveURL(/\/home\/$/);
});

test('All threads can remove a saved DM sidebar pin without offering to add it again', async ({
  page,
}) => {
  const key = `threadSidebarPreferences:${person.userId}`;
  await page.evaluate(
    ({ key, pin }) => localStorage.setItem(key, JSON.stringify({ v: 1, pinnedThreadKeys: [pin] })),
    { key, pin: humanDmThreadKey }
  );
  await page.goto('/threads/');
  await list(page)
    .getByRole('button', { name: `Open thread: ${HUMAN_DM}` })
    .click({ button: 'right' });
  const options = page.getByRole('menu', { name: 'Thread options' });
  const unpin = options.getByRole('menuitem', { name: 'Unpin from Sidebar', exact: true });
  await expect(unpin).toBeVisible();
  await unpin.click();
  await expect(unpin).toHaveCount(0);
  await expect(options.getByRole('menuitem', { name: 'Pin to Sidebar', exact: true })).toHaveCount(
    0
  );
  await expect
    .poll(() => page.evaluate((id) => localStorage.getItem(id), key))
    .toContain('"pinnedThreadKeys":[]');
});

test('the first mouse click opens or switches destinations in a collapsed phone-width composer', async ({
  page,
}) => {
  await page.setViewportSize({ width: 440, height: 844 });
  await page.goto('/threads/');
  await expectThreads(page, TITLES);

  const composer = page.locator('[data-space-composer] [data-composer-expanded="false"]');
  await expect(composer).toHaveCSS('margin-inline-start', '16px');
  await expect(composer).toHaveCSS('margin-inline-end', '16px');
  const picker = composer.locator('[data-space-composer-picker] button');
  await picker.click();
  await expect(page.getByRole('menuitemradio', { name: CUTTING_ROOM, exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(picker).toHaveAttribute('aria-expanded', 'false');

  const shortcut = composer.getByRole('group', { name: 'Recent' }).getByRole('button').first();
  const destination = (await shortcut.getAttribute('aria-label'))!;
  await shortcut.click();
  await expect(picker).toHaveAccessibleName(destination);
});

test.describe('on phones', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: 'reduce',
  });

  test('a wide touch viewport keeps the composer gutters', async ({ page }) => {
    await page.setViewportSize({ width: 1180, height: 820 });
    await page.goto('/threads/');
    await expectThreads(page, TITLES);
    expect(await page.evaluate(() => window.innerWidth)).toBe(1180);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const composer = page.locator('[data-space-composer] [data-composer-expanded]');
    await expect(composer).toHaveCSS('margin-inline-start', '16px');
    await expect(composer).toHaveCSS('margin-inline-end', '16px');
  });

  test('Send and the destination picker stay reachable on a short screen', async ({ page }) => {
    await page.goto('/threads/');
    await expectThreads(page, TITLES);

    const composer = page.locator('[data-space-composer]');
    const editor = composer.locator('[contenteditable="true"]');
    await editor.fill('Fold the paper.');
    for (let line = 0; line < 9; line += 1) {
      await editor.press('Shift+Enter');
      await page.keyboard.insertText('Press the crease.');
    }
    const recent = composer.getByRole('group', { name: 'Recent' });
    await expect(recent).toBeVisible();
    await page.setViewportSize({ width: 390, height: 270 });
    const send = composer.getByRole('button', { name: 'Send message', exact: true });
    await expect
      .poll(() =>
        send.evaluate((button) => {
          const { left, width, top, bottom } = button.getBoundingClientRect();
          return [top + 1, (top + bottom) / 2, bottom - 1].every((y) =>
            button.contains(document.elementFromPoint(left + width / 2, y))
          );
        })
      )
      .toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(recent).toBeVisible();

    const bar = overview(page);
    await bar.getByRole('button', { name: 'Search threads', exact: true }).tap();
    await expect(bar.getByRole('textbox', { name: 'Search threads', exact: true })).toBeVisible();
    await page.setViewportSize({ width: 390, height: 270 });

    await expect
      .poll(
        async () => {
          const { y, height } = (await bar.boundingBox())!;
          return (await composer.boundingBox())!.y - (y + height);
        },
        { message: 'the composer starts below the expanded toolbar' }
      )
      .toBeGreaterThanOrEqual(-1);
    await composer.locator('[data-space-composer-picker] button').tap({ timeout: 5_000 });
    await expect(
      page.getByRole('menuitemradio', { name: CUTTING_ROOM, exact: true })
    ).toBeVisible();
  });

  test('a multiline draft scrolls without hiding Send or room shortcuts above the keyboard', async ({
    page,
  }) => {
    await standInVisualViewport(page.context());
    await page.goto('/threads/');
    const composer = page.locator('[data-space-composer]');
    const editor = composer.locator('[contenteditable="true"]');
    await editor.fill('Fold the paper.');
    for (let line = 0; line < 9; line += 1) {
      await editor.press('Shift+Enter');
      await page.keyboard.insertText('Press the crease.');
    }
    const scrollport = composer.locator('[data-composer-editor-scrollport]');
    const expectDraftAtHeight = async (height: number) => {
      await page.evaluate((height) => window.__setKeyboardViewport?.(height, 0, 'resize'), height);
      await expect(page.locator('html')).toHaveCSS('--app-height', `${height}px`);
      await expect(editor).toBeFocused();
      await expect
        .poll(
          () =>
            scrollport.evaluate((el) => {
              const text = el.querySelector('[contenteditable="true"]')!;
              const lineHeight = Number.parseFloat(getComputedStyle(text).lineHeight);
              const { left, top, width } = el.getBoundingClientRect();
              return (
                el.clientHeight >= lineHeight &&
                el.scrollHeight > el.clientHeight &&
                el.contains(document.elementFromPoint(left + width / 2, top + lineHeight - 1))
              );
            }),
          { message: `a full line fits inside the scrollport with ${height}px visible` }
        )
        .toBe(true);
    };
    await expectDraftAtHeight(310);
    await expectDraftAtHeight(508);
    // Tap can scroll a clipped ancestor into view, so check the initial geometry first.
    const send = composer.getByRole('button', { name: 'Send message', exact: true });
    expect(
      await send.evaluate((el) => {
        const clip = el.closest('[data-space-composer]')!.parentElement!;
        return el.getBoundingClientRect().bottom - clip.getBoundingClientRect().bottom;
      })
    ).toBeLessThanOrEqual(1);
    await send.tap({ trial: true });
    await composer
      .getByRole('group', { name: 'Recent' })
      .getByRole('button')
      .first()
      .tap({ trial: true });
    const picker = composer.locator('[data-space-composer-picker] button');
    await picker.tap();
    const sheet = page.getByRole('dialog', { name: 'Choose room to post to' });
    const search = sheet.getByRole('searchbox', { name: 'Search destinations' });
    await search.fill(CUTTING_ROOM);
    await page.evaluate(() => window.__setKeyboardViewport?.(508, 0, 'resize'));
    await expect(page.locator('html')).toHaveCSS('--app-height', '508px');
    const result = sheet.getByRole('menuitemradio', { name: CUTTING_ROOM, exact: true });
    await expect(sheet.getByRole('menuitemradio')).toHaveCount(1);
    expect(
      await result.evaluate((el) => {
        const { x, y, width, height } = el.getBoundingClientRect();
        return (
          y + height <= 508 && el.contains(document.elementFromPoint(x + width / 2, y + height / 2))
        );
      })
    ).toBe(true);
    await result.tap();
    await expect(picker).toHaveAccessibleName(`Post to ${CUTTING_ROOM}`);
    await expect(picker).toBeFocused();
    await expect(editor).toContainText('Fold the paper.');

    await picker.press('Enter');
    await search.fill(CUTTING_ROOM);
    await search.press('ArrowDown');
    await expect(result).toBeFocused();
    await result.press('Escape');
    await expect(sheet).toBeHidden();
    await expect(picker).toBeFocused();

    await overview(page).getByRole('button', { name: 'Search threads', exact: true }).tap();
    await overview(page).locator('[data-search-input]').fill('Unmatched paper sample');
    await expect(noMatches(page)).toBeVisible();
    await editor.focus();
    await expectDraftAtHeight(380);
  });

  test('All threads opens from the drawer and Back works at /threads without a trailing slash', async ({
    page,
  }) => {
    await page.goto('/home/');
    const drawer = page.locator('#phone-nav-drawer');
    await drawer.getByRole('link', { name: 'All threads', exact: true }).tap();
    await expect(page).toHaveURL(/\/threads\/$/);
    await expect(drawer).toBeHidden();

    // The drawer uses the canonical URL; open the same page from a slashless deep link.
    await page.goto('/threads');
    const card = list(page).getByText(SKETCH, { exact: true });
    await card.tap();
    const banner = page.locator('[data-thread-context-banner="true"]');
    await banner.getByRole('button', { name: 'Back', exact: true }).tap();
    await expect(page).toHaveURL(/\/threads$/);
    await expect(card).toBeVisible();

    await page.getByRole('main').getByRole('button', { name: 'Back', exact: true }).tap();
    await expect(page).toHaveURL(/\/home\/$/);
    await expect(drawer).toBeVisible();
    await page.locator('#phone-nav-menu-button').tap();
    await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toBeVisible();
  });
});

test('scope includes a Space subtree, excludes individual rooms, and exposes removable filters', async ({
  page,
}, testInfo) => {
  await page.goto('/threads/');
  await expectThreads(page, TITLES);
  const panel = await openScope(page);
  const includeSpace = panel.getByRole('checkbox', { name: `Include: ${SPACE}`, exact: true });
  await includeSpace.click();
  await expect(includeSpace).toBeChecked();
  await expectThreads(page, [SKETCH, CUTTING]);

  const excludeCutting = panel.getByRole('button', {
    name: `Exclude: ${CUTTING_ROOM}`,
    exact: true,
  });
  await expectListRowActionsToFit(excludeCutting.locator('..'));
  await excludeCutting.click();
  await expect(excludeCutting).toHaveAttribute('aria-pressed', 'true');
  await expect(includeSpace).toBeChecked();
  await expectThreads(page, [SKETCH]);
  if (process.env.CAPTURE_SHOTS === '1') {
    await page.screenshot({ path: testInfo.outputPath('all-threads-scope-include-exclude.png') });
  }

  await panel.getByRole('button', { name: `Exclude: ${SKETCH_ROOM}`, exact: true }).click();
  await closeFilterPopover(overview(page));
  await expect(noMatches(page)).toBeVisible();
  await openFilters(overview(page));
  await removeChip(page, 'Rooms (3)').click();
  await expect(chips(page)).toBeHidden();
  await expectThreads(page, TITLES);

  await openScope(page);
  const sketchRoom = panel.getByRole('checkbox', { name: `Include: ${SKETCH_ROOM}`, exact: true });
  await sketchRoom.click();
  await panel.getByRole('checkbox', { name: `Include: ${CUTTING_ROOM}`, exact: true }).click();
  await expectThreads(page, [SKETCH, CUTTING]);
  const popover = await openFilterFacet(overview(page), 'Visibility');
  await expect(removeChip(page, 'Rooms (2)')).toBeVisible();
  await chipLabel(page, 'Rooms (2)').click();
  await expect(filterFacetTab(popover, 'Rooms')).toHaveAttribute('aria-selected', 'true');
  await expect(sketchRoom).toBeChecked();
});

test('cross-room search works with Space, DM, and waiting tokens', async ({ page }) => {
  await page.goto('/threads/');
  await expectThreads(page, TITLES);
  await overview(page).locator('[data-search-toggle]').click();
  const search = overview(page).locator('[data-search-input]');
  await search.fill(`in:"${SPACE}"`);
  await expectThreads(page, [SKETCH, CUTTING]);
  await search.fill('is:dm');
  await expectThreads(page, [HUMAN_DM, AGENT_DM]);
  await search.fill('is:dm from:me');
  await expectThreads(page, [AGENT_DM]);
  await search.fill('is:dm -is:waiting');
  await expectThreads(page, [HUMAN_DM]);
  await search.fill('is:waiting');
  await expectThreads(page, [AGENT_DM]);
  await openFilters(overview(page));
  await filtersPopover(page).getByRole('button', { name: 'Clear', exact: true }).click();
  await expect(search).toHaveValue('');
  await expectThreads(page, TITLES);
});

test('built-in views replace the current filters', async ({ page }) => {
  await page.goto('/threads/');
  await expectThreads(page, TITLES);
  await applyView(page, 'Waiting on me');
  await expectThreads(page, [AGENT_DM]);
  await applyView(page, 'Unread');
  await expectThreads(page, [HUMAN_DM, AGENT_DM]);
  await applyView(page, 'Agents only');
  await expectThreads(page, [AGENT_DM]);
  await applyView(page, 'Humans only');
  await expectThreads(page, [SKETCH, CUTTING, UNSPACED, HUMAN_DM]);
  await applyView(page, 'Everything');
  await expectThreads(page, TITLES);
  const saved = await openViews(page);
  await expect(chips(page)).toHaveCount(0);
  await expect(viewButton(saved, 'Everything')).toHaveAttribute('aria-pressed', 'true');
  await expect(viewButton(saved, 'Unread')).toHaveAttribute('aria-pressed', 'false');
});

test('time filters seeded events and named views persist across devices and reload', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  // Age the fixture without sleeps or homeserver timestamp overrides.
  await page.clock.setFixedTime(Date.now() + 8 * DAY_MS);
  await page.goto('/threads/');
  await expectThreads(page, TITLES);

  await chooseTime(page, 'Today (24h)');
  await expect(noMatches(page)).toBeVisible();
  await chooseTime(page, 'Any time');
  await expectThreads(page, TITLES);
  await chooseTime(page, 'Last 7 days');
  await expect(noMatches(page)).toBeVisible();
  await chooseTime(page, 'Last 30 days');
  await expectThreads(page, TITLES);

  const panel = await openScope(page);
  await panel.getByRole('checkbox', { name: `Include: ${SPACE}`, exact: true }).click();
  await closeFilterPopover(overview(page));
  await expectThreads(page, [SKETCH, CUTTING]);

  const secondContext = await browser.newContext({ baseURL, viewport: page.viewportSize()! });
  try {
    const second = await secondContext.newPage();
    await loginWithPassword(second, { homeserver: HOMESERVER, ...person });
    await second.goto('/threads/');
    await expectThreads(second, TITLES);
    const secondViews = await openViews(second);
    await expect(viewButton(secondViews, SAVED_VIEW)).toHaveCount(0);

    const views = await saveCurrentThreadFilter(overview(page), SAVED_VIEW);
    await expectListRowActionsToFit(viewButton(views, SAVED_VIEW).locator('..'));
    await expect(views.getByText('Saved views', { exact: true })).toBeVisible();
    await expect(chipLabel(page, SAVED_VIEW)).toBeVisible();
    await expect(removeChip(page, `Include: ${SPACE}`)).toHaveCount(0);
    await expect(removeChip(page, 'Time: Last 30 days')).toHaveCount(0);
    // This context was already signed in. Its open panel can only learn the view from Matrix.
    await viewButton(secondViews, SAVED_VIEW).click({ timeout: 30_000 });
    await expectThreads(second, [SKETCH, CUTTING]);
    await expect(timeControl(second)).toHaveAccessibleName('Time: Last 30 days');

    await expect(filtersButton(page)).toHaveAccessibleName(`Filters ${SAVED_VIEW}`);
    const clear = overview(page).locator('[data-filters-clear]');
    await expect(views.getByRole('button', { name: 'Clear facet filters' })).toHaveCount(0);
    await expect(clear).toHaveAccessibleName(`Remove filter: ${SAVED_VIEW}`);
    await clear.press('Enter');
    await expect(views).toHaveCount(0);
    await expect(filtersButton(page)).toBeFocused();
    await expect(timeControl(page)).toHaveAccessibleName('Time');
    await expectThreads(page, TITLES);
    await page.reload();
    await expectThreads(page, TITLES);
    await expect(timeControl(page)).toHaveAccessibleName('Time');
    await applyView(page, SAVED_VIEW);
    await expectThreads(page, [SKETCH, CUTTING]);
    await expect(timeControl(page)).toHaveAccessibleName('Time: Last 30 days');

    await overview(page).locator('[data-search-toggle]').click();
    const search = overview(page).locator('[data-search-input]');
    await search.fill('lantern');
    await expect(filtersButton(page)).toHaveAccessibleName('Filters 1');
    await expectThreads(page, [SKETCH]);
    await openFilters(overview(page));
    await expect(removeChip(page, `Include: ${SPACE}`)).toBeVisible();
    await closeFilterPopover(overview(page));
    await search.fill('');
    await expect(filtersButton(page)).toHaveAccessibleName(`Filters ${SAVED_VIEW}`);
    await openFilters(overview(page));

    await chipLabel(page, SAVED_VIEW).click();
    await expect(filterFacetTab(views, 'Saved')).toHaveAttribute('aria-selected', 'true');
    await viewButton(views, `Rename ${SAVED_VIEW}`).click();
    const rename = views.getByRole('textbox', { name: `Rename ${SAVED_VIEW}`, exact: true });
    await expect(rename).toBeFocused();
    await expect(rename).toHaveValue(SAVED_VIEW);
    await rename.fill(RENAMED_VIEW);
    await rename.press('Enter');
    await expect(viewButton(views, RENAMED_VIEW)).toBeVisible();
    await expect(chipLabel(page, RENAMED_VIEW)).toBeVisible();
    await expect(filtersButton(second)).toHaveAccessibleName(`Filters ${RENAMED_VIEW}`, {
      timeout: 30_000,
    });
    if (process.env.CAPTURE_SHOTS === '1') {
      await page.screenshot({ path: test.info().outputPath('all-threads-saved-views.png') });
    }

    await viewButton(views, `Delete ${RENAMED_VIEW}`).click();
    await expect(filterFacetTab(views, 'Saved')).toHaveAttribute('aria-selected', 'true');
    await expect(viewButton(views, RENAMED_VIEW)).toHaveCount(0);
    await expect(chipLabel(page, RENAMED_VIEW)).toHaveCount(0);
    await expect(filtersButton(second)).toHaveAccessibleName('Filters 1', { timeout: 30_000 });
    await openFilters(overview(second));
    await expect(removeChip(second, `Include: ${SPACE}`)).toBeVisible();
    await expect(removeChip(page, `Include: ${SPACE}`)).toBeVisible();
    await expect(removeChip(page, 'Time: Last 30 days')).toBeVisible();
    await expectThreads(page, [SKETCH, CUTTING]);
  } finally {
    await secondContext.close();
  }
});

test('applying a saved visibility filter restores Done status', async ({ page }) => {
  await page.goto('/threads/');
  await expectThreads(page, TITLES);
  const toolbar = overview(page);
  const visibility = await openFilterFacet(toolbar, 'Visibility');
  await visibility.locator('[data-visibility-option="resolved:include"]').click();
  await closeFilterPopover(toolbar);
  await expect(noMatches(page)).toBeVisible();

  await saveCurrentThreadFilter(overview(page), 'Completed sketches');
  await applyView(page, 'Everything');
  await expectThreads(page, TITLES);

  await applyView(page, 'Completed sketches');
  await expect(filtersButton(page)).toHaveAccessibleName('Filters Completed sketches');
  await expect(noMatches(page)).toBeVisible();
});

test('typing from the All Threads page starts a message but leaves search alone', async ({
  page,
}) => {
  await page.goto('/threads/');
  await expectThreads(page, TITLES);
  const editor = page.locator('[data-space-composer] [contenteditable="true"]');
  await editor.focus();
  await editor.blur();
  await expect(editor).not.toBeFocused();

  const message = 'Fold a paper sample 2';
  await page.keyboard.type(message);
  await expect(editor).toBeFocused();
  await expect(editor).toHaveText(message);

  await overview(page).locator('[data-search-toggle]').click();
  const search = overview(page).locator('[data-search-input]');
  await expect(search).toBeFocused();
  await page.keyboard.type('lantern');
  await expect(search).toHaveValue('lantern');
  await expect(search).toBeFocused();
  await expect(editor).toHaveText(message);
});

test('composer follows the audience and keeps the last post ahead of a more recent visit', async ({
  page,
}) => {
  await page.goto('/threads/');
  await expectThreads(page, TITLES);
  const composer = page.locator('[data-space-composer="true"]');
  const target = 'data-space-composer-active-target';
  await applyView(page, 'Agents only');
  await expect(composer).toHaveAttribute(target, agentDmId);
  await applyView(page, 'Humans only');
  await expect(composer).not.toHaveAttribute(target, agentDmId);

  const note = 'Fold a paper sample';
  const editor = composer.locator('[contenteditable="true"]');
  await editor.fill(note);
  const picker = composer.locator('[data-space-composer-picker] button');
  await picker.click();
  await page.getByRole('searchbox', { name: 'Search destinations' }).fill('cutting');
  await expect(page.getByRole('menuitemradio')).toHaveCount(1);
  await page.getByRole('menuitemradio', { name: CUTTING_ROOM, exact: true }).click();
  await expect(picker).toHaveAccessibleName(`Post to ${CUTTING_ROOM}`);
  await expect(editor).toHaveText(note);
  await editor.press('Enter');
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(cuttingRoomId)), { timeout: 20_000 });
  await expect(page.getByText(note, { exact: true }).first()).toBeVisible();

  await page.goto('/threads/');
  await applyView(page, 'Everything');
  await list(page).getByText(AGENT_DM, { exact: true }).click();
  await page.locator('[data-thread-context-banner]').getByRole('button', { name: 'Back' }).click();
  await expect(page).toHaveURL(/\/threads\/$/);
  await page.reload();
  await expect(composer).toHaveAttribute(target, cuttingRoomId);
});
