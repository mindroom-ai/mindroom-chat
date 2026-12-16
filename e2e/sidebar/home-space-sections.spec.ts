import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  addRoomToSpace,
  joinRoom,
  listedRooms,
  sendRoomMessage,
  sendStateEvent,
  setDirectAccountData,
} from '../helpers/matrix';

// Home lists Outside spaces first, then renders a nested space tree in rail
// order. Multi-space or mixed Home starts spaces collapsed with subtree unread roll-up; a lone
// space with zero unspaced rooms opens expanded. Set HOME_SPACE_SECTIONS_SHOTS=<directory> to
// capture collapsed.png, expanded.png, single-space.png, rooms-menu.png, and after-dnd.png.
const PASSWORD = 'home-space-sections-spec-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.HOME_SPACE_SECTIONS_SHOTS;

test.use({ viewport: { width: 1280, height: 800 }, launchOptions: CHROMIUM_WITH_SCROLLBARS });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

const homeNav = (page: Page) => page.getByRole('navigation', { name: 'Home', exact: true });

const openHomeOptions = async (page: Page) => {
  await homeNav(page).getByRole('button', { name: 'Home Options', exact: true }).click();
  const menu = page.getByRole('menu', { name: 'Home Options', exact: true });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: /^Sort rooms/ })).toHaveCount(0);
  return menu.getByRole('menuitemcheckbox', { name: 'Show activity times' });
};

const expectAllSpacedOptions = async (page: Page, showTimes: boolean) => {
  await expect(homeNav(page).getByRole('button', { name: 'Outside spaces options' })).toHaveCount(
    0
  );
  await expect(await openHomeOptions(page)).toHaveAttribute('aria-checked', String(showTimes));
  await page.keyboard.press('Escape');
};

/** Rendered room rows inside a page navigation, top to bottom. */
const navRowOrder = (page: Page, navName: string) =>
  page
    .getByRole('navigation', { name: navName, exact: true })
    .locator('[data-room-id]')
    .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-room-id') ?? ''));

/** Rendered section category buttons inside Home, top to bottom. */
const homeSectionLabels = (page: Page) =>
  homeNav(page)
    .locator(
      'button[data-category-id="home|room"], button[data-category-id="home|spaces"], button[data-space-focus]'
    )
    .evaluateAll((buttons) =>
      buttons.map(
        (button) =>
          (button.querySelector('[data-own-direction]') ?? button).textContent?.trim() ?? ''
      )
    );

const captureShot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.evaluate(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();
  });
  await page.mouse.move(0, 0);
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

test('default-collapses mixed Home spaces with unread roll-up, nests sub-spaces, persists state, and supports section menus', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const account = await registerDisposableUser(`hss_${RUN}`, PASSWORD);
  const peer = await registerDisposableUser(`hss_peer_${RUN}`, PASSWORD);

  const personalNotes = await createRoom(HOMESERVER, account.accessToken, {
    name: 'Personal Notes',
  });
  const work = await createRoom(HOMESERVER, account.accessToken, { name: 'Work', space: true });
  const designTeam = await createRoom(HOMESERVER, account.accessToken, {
    name: 'Design Team',
    space: true,
  });
  const gardenClub = await createRoom(HOMESERVER, account.accessToken, {
    name: 'Garden Club',
    space: true,
  });
  const weeklyPlanning = await createRoom(HOMESERVER, account.accessToken, {
    name: 'Weekly Planning',
  });
  const sketches = await createRoom(HOMESERVER, account.accessToken, {
    name: 'Sketches',
    invite: [peer.userId],
  });
  const plantCare = await createRoom(HOMESERVER, account.accessToken, { name: 'Plant Care' });

  await joinRoom(HOMESERVER, peer.accessToken, sketches);
  await addRoomToSpace(HOMESERVER, account.accessToken, work, weeklyPlanning);
  await addRoomToSpace(HOMESERVER, account.accessToken, work, designTeam);
  await addRoomToSpace(HOMESERVER, account.accessToken, designTeam, sketches);
  await addRoomToSpace(HOMESERVER, account.accessToken, gardenClub, plantCare);

  await sendRoomMessage(HOMESERVER, account.accessToken, personalNotes, {
    msgtype: 'm.text',
    body: 'A note',
  });
  await sendRoomMessage(HOMESERVER, account.accessToken, weeklyPlanning, {
    msgtype: 'm.text',
    body: 'Agenda ready',
  });
  await sendRoomMessage(HOMESERVER, peer.accessToken, sketches, {
    msgtype: 'm.text',
    body: 'Wireframes uploaded',
  });

  await loginWithPassword(page, { homeserver: HOMESERVER, ...account });

  const workCategory = homeNav(page).locator(`button[data-category-id="home|space|${work}"]`);
  const designCategory = homeNav(page).locator(
    `button[data-category-id="home|space|${designTeam}"]`
  );
  const gardenCategory = homeNav(page).locator(
    `button[data-category-id="home|space|${gardenClub}"]`
  );

  // 1. Mixed Home starts spaces collapsed with unread rolled up from nested Design Team -> Sketches.
  await expect
    .poll(() => homeSectionLabels(page), { timeout: 30_000 })
    .toEqual(['Outside spaces', 'Spaces', 'Work', 'Garden Club']);
  await expect.poll(() => navRowOrder(page, 'Home'), { timeout: 30_000 }).toEqual([personalNotes]);
  await expect(workCategory).toHaveAttribute('aria-expanded', 'false');
  await expect(gardenCategory).toHaveAttribute('aria-expanded', 'false');
  await expect(workCategory.locator('xpath=..').locator('[data-unread]')).toHaveCount(1);
  await expect(gardenCategory.locator('xpath=..').locator('[data-unread]')).toHaveCount(0);
  await captureShot(page, 'collapsed');

  // 2. Expanding Work reveals Weekly Planning and indented Design Team (collapsed with its unread dot).
  await workCategory.click();
  await expect
    .poll(() => homeSectionLabels(page))
    .toEqual(['Outside spaces', 'Spaces', 'Work', 'Design Team', 'Garden Club']);
  await expect.poll(() => navRowOrder(page, 'Home')).toEqual([personalNotes, weeklyPlanning]);
  await expect(workCategory.locator('xpath=..').locator('[data-unread]')).toHaveCount(0);
  await expect(designCategory).toHaveAttribute('aria-expanded', 'false');
  await expect(designCategory.locator('xpath=..').locator('[data-unread]')).toHaveCount(1);

  const workBox = await workCategory.boundingBox();
  const designBox = await designCategory.boundingBox();
  if (!workBox || !designBox) throw new Error('Expected Work and Design Team bounding boxes');
  expect(designBox.x).toBeGreaterThan(workBox.x);

  await designCategory.click();
  await expect
    .poll(() => navRowOrder(page, 'Home'))
    .toEqual([personalNotes, weeklyPlanning, sketches]);
  await captureShot(page, 'expanded');

  // 3. Reload persists expanded state, and collapsing Work hides Design Team and rolls up unread.
  await page.reload();
  await expect
    .poll(() => homeSectionLabels(page), { timeout: 30_000 })
    .toEqual(['Outside spaces', 'Spaces', 'Work', 'Design Team', 'Garden Club']);
  await expect
    .poll(() => navRowOrder(page, 'Home'), { timeout: 30_000 })
    .toEqual([personalNotes, weeklyPlanning, sketches]);

  await workCategory.click();
  await expect
    .poll(() => homeSectionLabels(page))
    .toEqual(['Outside spaces', 'Spaces', 'Work', 'Garden Club']);
  await expect.poll(() => navRowOrder(page, 'Home')).toEqual([personalNotes]);
  await expect(workCategory.locator('xpath=..').locator('[data-unread]')).toHaveCount(1);

  await page.reload();
  await expect
    .poll(() => homeSectionLabels(page), { timeout: 30_000 })
    .toEqual(['Outside spaces', 'Spaces', 'Work', 'Garden Club']);
  await expect.poll(() => navRowOrder(page, 'Home'), { timeout: 30_000 }).toEqual([personalNotes]);

  // Name focuses the space without opening its fold, and the focused header can add a rail shortcut.
  const rail = page.getByRole('group', { name: 'Spaces' });
  const workShortcut = rail.locator(`button[data-id="${work}"]`);
  const railHome = page
    .getByRole('navigation', { name: 'Main', exact: true })
    .getByRole('button', { name: 'Home', exact: true });
  const homeBadge = railHome
    .locator('xpath=ancestor::*[@data-sidebar-item][1]')
    .getByText('1', { exact: true });
  await expect(workShortcut).toHaveCount(0);
  await expect(homeBadge).toBeVisible();
  await homeNav(page).locator('[data-space-focus]').filter({ hasText: 'Work' }).click();
  const focused = page.getByRole('navigation', { name: 'Work', exact: true });
  await expect(focused.getByRole('link', { name: 'All threads in Work' })).toBeVisible();
  await expect
    .poll(() => navRowOrder(page, 'Work'), { timeout: 30_000 })
    .toEqual([weeklyPlanning, sketches]);
  await focused.getByRole('button', { name: 'Space Options' }).click();
  await page.getByRole('menuitem', { name: 'Pin to Sidebar', exact: true }).click();
  await expect(workShortcut).toBeVisible();
  await expect(homeBadge).toBeVisible();
  await focused.locator(`[data-room-id="${weeklyPlanning}"]`).click();
  const roomUrl = page.url();
  await workShortcut.click();
  await expect(page).toHaveURL(roomUrl);
  // Selecting the active rail item still toggles the resizable sidebar, not the conversation.
  await expect(focused).toHaveCount(0);
  await workShortcut.click();
  await expect(focused).toBeVisible();
  await expect(page).toHaveURL(roomUrl);
  await focused.getByRole('button', { name: 'Space Options' }).click();
  await page.getByRole('menuitem', { name: 'Unpin from Sidebar', exact: true }).click();
  await expect(workShortcut).toHaveCount(0);
  await expect(homeBadge).toBeVisible();
  await railHome.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Mark as Read', exact: true }).click();
  await expect(homeBadge).toHaveCount(0);

  // Return to Home and re-expand Work; Design Team remembers its expanded state.
  await railHome.click();
  await expect.poll(() => navRowOrder(page, 'Home')).toEqual([personalNotes]);
  await workCategory.click();
  await expect
    .poll(() => navRowOrder(page, 'Home'))
    .toEqual([personalNotes, weeklyPlanning, sketches]);

  // 4. Clicking a spaced room on Home stays under /home/<room>; Message Search opens /home/search.
  const weeklyRow = homeNav(page).locator(`[data-room-id="${weeklyPlanning}"]`);
  await weeklyRow.click();
  await expect
    .poll(() => decodeURIComponent(new URL(page.url()).pathname))
    .toBe(`/home/${weeklyPlanning}`);
  await expect(weeklyRow.locator('a[aria-current="page"]')).toBeVisible();

  await weeklyRow.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Message Search', exact: true }).click();
  await expect(page).toHaveURL(/\/home\/search/);

  const showTimesToggle = await openHomeOptions(page);
  await showTimesToggle.click();
  await expect(showTimesToggle).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');

  // 5. A top-level Space has no inherited sort, but does have shortcut and overview actions.
  await homeNav(page).locator('[data-space-focus]').filter({ hasText: 'Work' }).hover();
  await homeNav(page).getByRole('button', { name: 'Work options' }).click();
  await expect(page.getByRole('menuitem', { name: 'Pin to Sidebar', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Space overview', exact: true })).toBeVisible();

  await expect(page.getByRole('menuitemcheckbox', { name: 'Show activity times' })).toHaveCount(0);
  const sortRooms = page.getByRole('menuitem', { name: /^Sort rooms/ });
  await sortRooms.click();
  await expect(page.getByRole('menuitemradio', { name: /Match space/ })).toHaveCount(0);
  await page.getByRole('menuitemradio', { name: 'Recent activity' }).click();

  await page.mouse.move(0, 0);
  await expect(
    homeNav(page).locator(`[data-room-id="${personalNotes}"] [data-room-activity-time]`)
  ).toBeVisible();
  await expect(weeklyRow.locator('[data-room-activity-time]')).toBeVisible();
  // Mark Sketches read by opening it briefly (its unread count badge takes the trailing slot while unread).
  await homeNav(page).locator(`[data-room-id="${sketches}"]`).click();
  await page.mouse.move(0, 0);
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  await expect(
    homeNav(page).locator(`[data-room-id="${sketches}"] [data-room-activity-time]`)
  ).toBeVisible();

  // Sub-space menu DOES show Match space (Recent), Pin to Sidebar, and Space overview.
  await homeNav(page).locator('[data-space-focus]').filter({ hasText: 'Design Team' }).hover();
  await homeNav(page).getByRole('button', { name: 'Design Team options' }).click();
  await expect(page.getByRole('menuitemcheckbox', { name: 'Show activity times' })).toHaveCount(0);
  await expect(sortRooms).toHaveText(/Match space \(Recent\)/);
  await sortRooms.click();
  await expect(page.getByRole('menuitemradio', { name: 'Match space (Recent)' })).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await expect(page.getByRole('menuitem', { name: 'Pin to Sidebar', exact: true })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Space overview', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');

  // 6. With no unspaced rooms, Home keeps an empty drop target and the global toggle.
  await page.goto('/home');
  await expect(homeNav(page)).toBeVisible({ timeout: 30_000 });
  await addRoomToSpace(HOMESERVER, account.accessToken, gardenClub, personalNotes);
  await expect
    .poll(() => homeSectionLabels(page), { timeout: 30_000 })
    .toEqual(['Outside spaces', 'Spaces', 'Work', 'Design Team', 'Garden Club']);
  await expect(
    homeNav(page).getByTestId('room-nav-category').locator('[data-room-id]')
  ).toHaveCount(0);
  await expectAllSpacedOptions(page, true);
  await expect(homeNav(page).getByText('No Rooms')).toHaveCount(0);
  await gardenCategory.click();
  await expect
    .poll(() => navRowOrder(page, 'Home'))
    .toEqual([weeklyPlanning, sketches, personalNotes, plantCare]);
});

test('opens a single-space all-spaced Home expanded by default with an empty Rooms target', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const single = await registerDisposableUser(`hss_single_${RUN}`, PASSWORD);

  const studio = await createRoom(HOMESERVER, single.accessToken, {
    name: 'Studio',
    space: true,
  });
  const prototypes = await createRoom(HOMESERVER, single.accessToken, {
    name: 'Prototypes',
    space: true,
  });
  const lounge = await createRoom(HOMESERVER, single.accessToken, { name: 'Lounge' });
  const mockups = await createRoom(HOMESERVER, single.accessToken, { name: 'Mockups' });

  await addRoomToSpace(HOMESERVER, single.accessToken, studio, lounge);
  await addRoomToSpace(HOMESERVER, single.accessToken, studio, prototypes);
  await addRoomToSpace(HOMESERVER, single.accessToken, prototypes, mockups);

  await loginWithPassword(page, { homeserver: HOMESERVER, ...single });

  await expect
    .poll(() => homeSectionLabels(page), { timeout: 30_000 })
    .toEqual(['Outside spaces', 'Spaces', 'Studio', 'Prototypes']);
  await expect
    .poll(() => navRowOrder(page, 'Home'), { timeout: 30_000 })
    .toEqual([lounge, mockups]);
  await expect(
    homeNav(page).getByTestId('room-nav-category').locator('[data-room-id]')
  ).toHaveCount(0);
  await expectAllSpacedOptions(page, false);
  await expect(homeNav(page).getByText('No Rooms')).toHaveCount(0);

  const studioCategory = homeNav(page).locator(`button[data-category-id="home|space|${studio}"]`);
  const prototypesCategory = homeNav(page).locator(
    `button[data-category-id="home|space|${prototypes}"]`
  );
  const studioBox = await studioCategory.boundingBox();
  const prototypesBox = await prototypesCategory.boundingBox();
  if (!studioBox || !prototypesBox) {
    throw new Error('Expected Studio and Prototypes bounding boxes');
  }
  expect(prototypesBox.x).toBeGreaterThan(studioBox.x);
  await captureShot(page, 'single-space');
});

test.describe('narrow touch drawer', () => {
  test.use({ viewport: { width: 375, height: 800 }, hasTouch: true, isMobile: true });

  test('an unread room branch in a Home space keeps its name and toggle at 125% zoom', async ({
    page,
  }) => {
    test.slow();
    const account = await registerDisposableUser(`hss_zoom_${RUN}`, PASSWORD);
    const peer = await registerDisposableUser(`hss_zoom_peer_${RUN}`, PASSWORD);
    const space = await createRoom(HOMESERVER, account.accessToken, {
      name: 'Studio',
      space: true,
    });
    const parent = await createRoom(HOMESERVER, account.accessToken, {
      name: 'Sketchbook',
      invite: [peer.userId],
    });
    const sibling = await createRoom(HOMESERVER, account.accessToken, { name: 'Palette' });
    const child = await createRoom(HOMESERVER, account.accessToken, { name: 'Drafts' });
    await addRoomToSpace(HOMESERVER, account.accessToken, space, parent);
    await addRoomToSpace(HOMESERVER, account.accessToken, space, sibling);
    await addRoomToSpace(HOMESERVER, account.accessToken, parent, child);
    await sendStateEvent(HOMESERVER, account.accessToken, child, 'm.space.parent', parent, {
      via: [new URL(HOMESERVER).host],
      canonical: true,
    });
    await joinRoom(HOMESERVER, peer.accessToken, parent);

    await seedSettings(page, { pageZoom: 125 });
    await loginWithPassword(page, { homeserver: HOMESERVER, ...account });
    await page.goto('/home/');
    await expect(page.locator('html')).toHaveCSS('font-size', '20px');
    const row = homeNav(page).locator(`[data-room-id="${parent}"]`);
    const link = row.getByRole('link');
    const name = link.getByText('Sketchbook', { exact: true });
    const peerName = homeNav(page).getByText('Palette', { exact: true });
    const toggle = row.getByRole('button', { name: 'Toggle rooms in Sketchbook' });
    const childLink = homeNav(page).getByRole('link', { name: 'Drafts', exact: true });
    await expect(childLink).toBeVisible();
    await sendRoomMessage(HOMESERVER, peer.accessToken, parent, {
      msgtype: 'm.text',
      body: 'Hello',
    });
    const badge = link.getByText('1', { exact: true });
    await expect(badge).toBeVisible();

    const title = await name.boundingBox();
    const siblingTitle = await peerName.boundingBox();
    const unread = await badge.boundingBox();
    const roomLink = await link.boundingBox();
    const disclosure = await toggle.boundingBox();
    if (!title || !siblingTitle || !unread || !roomLink || !disclosure) {
      throw new Error('Expected room labels, unread count, link and toggle to have boxes');
    }
    expect(title.width, 'room name has room for more than an ellipsis').toBeGreaterThanOrEqual(35);
    expect(title.x).toBeCloseTo(siblingTitle.x, 0);
    expect(title.x + title.width).toBeLessThanOrEqual(unread.x);
    expect(unread.x + unread.width).toBeLessThanOrEqual(disclosure.x);
    expect(roomLink.x + roomLink.width).toBeLessThanOrEqual(disclosure.x);
    expect(disclosure.width).toBeGreaterThanOrEqual(44);

    await toggle.tap();
    await expect(childLink).toBeHidden();
    await expect(page).toHaveURL(/\/home\/?$/);
    await name.tap();
    await expect
      .poll(() => decodeURIComponent(new URL(page.url()).pathname))
      .toBe(`/home/${parent}`);
  });

  for (const location of ['Outside spaces', 'focused Space']) {
    test(`an unread nested branch with a lock keeps its name in ${location} at 125% zoom`, async ({
      page,
    }) => {
      test.slow();
      const focusedSpace = location === 'focused Space';
      const suffix = `${focusedSpace ? 'space' : 'home'}_${RUN}`;
      const account = await registerDisposableUser(`hss_branch_${suffix}`, PASSWORD);
      const peer = await registerDisposableUser(`hss_branch_peer_${suffix}`, PASSWORD);
      const token = account.accessToken;
      const root = await createRoom(HOMESERVER, token, { name: 'Workshop' });
      const branch = await createRoom(HOMESERVER, token, {
        name: 'Sketchbook',
        invite: [peer.userId],
      });
      const leaf = await createRoom(HOMESERVER, token, { name: 'Drafts' });
      for (const [parent, child] of [
        [root, branch],
        [branch, leaf],
      ] as const) {
        await addRoomToSpace(HOMESERVER, token, parent, child);
        await sendStateEvent(HOMESERVER, token, child, 'm.space.parent', parent, {
          via: [new URL(HOMESERVER).host],
          canonical: true,
        });
      }
      if (focusedSpace) {
        const space = await createRoom(HOMESERVER, token, { name: 'Studio', space: true });
        await addRoomToSpace(HOMESERVER, token, space, root);
      }
      await joinRoom(HOMESERVER, peer.accessToken, branch);

      await seedSettings(page, { pageZoom: 125 });
      await loginWithPassword(page, { homeserver: HOMESERVER, ...account });
      await page.goto('/home/');
      await expect(page.locator('html')).toHaveCSS('font-size', '20px');
      if (focusedSpace) {
        await homeNav(page).locator('[data-space-focus]').filter({ hasText: 'Studio' }).tap();
      }
      const nav = page.getByRole('navigation', {
        name: focusedSpace ? 'Studio' : 'Home',
        exact: true,
      });
      const group = nav.locator(`[data-sub-rooms-of="${root}"]`);
      const link = group.getByRole('link').filter({ hasText: 'Sketchbook' });
      const name = link.getByText('Sketchbook', { exact: true });
      const toggle = group.getByRole('button', { name: 'Toggle rooms in Sketchbook' });
      const childLink = group.getByRole('link', { name: 'Drafts', exact: true });
      await expect(childLink).toBeVisible();
      await expect(link.locator('svg')).toBeVisible();
      await sendRoomMessage(HOMESERVER, peer.accessToken, branch, {
        msgtype: 'm.text',
        body: 'New sketch',
      });
      await expect(link.getByText('1', { exact: true })).toBeVisible();

      const title = await name.boundingBox();
      const roomLink = await link.boundingBox();
      const disclosure = await toggle.boundingBox();
      if (!title || !roomLink || !disclosure) throw new Error('Expected nested branch boxes');
      expect(title.width, 'nested name fits more than an ellipsis').toBeGreaterThanOrEqual(35);
      expect(roomLink.x + roomLink.width).toBeLessThanOrEqual(disclosure.x);
      expect(disclosure.width).toBeGreaterThanOrEqual(44);

      const url = page.url();
      await toggle.tap();
      await expect(childLink).toBeHidden();
      await expect(page).toHaveURL(url);
    });
  }
});

test('creates a space without leaving Home and drags rooms across editable sections only', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const account = await registerDisposableUser(`hss_drag_${RUN}`, PASSWORD);
  const owner = await registerDisposableUser(`hss_readonly_${RUN}`, PASSWORD);
  const notes = await createRoom(HOMESERVER, account.accessToken, { name: 'Personal Notes' });
  const work = await createRoom(HOMESERVER, account.accessToken, { name: 'Work', space: true });
  const design = await createRoom(HOMESERVER, account.accessToken, { name: 'Design', space: true });
  await addRoomToSpace(HOMESERVER, account.accessToken, work, design);
  const invite = [account.userId];
  const readOnly = await createRoom(HOMESERVER, owner.accessToken, {
    name: 'Read-only Space',
    space: true,
    invite,
  });
  const bulletin = await createRoom(HOMESERVER, owner.accessToken, { name: 'Bulletin', invite });
  await addRoomToSpace(HOMESERVER, owner.accessToken, readOnly, bulletin);
  await joinRoom(HOMESERVER, account.accessToken, readOnly);
  await joinRoom(HOMESERVER, account.accessToken, bulletin);

  await loginWithPassword(page, { homeserver: HOMESERVER, ...account });
  const home = homeNav(page);
  const header = (name: string) =>
    name === 'Outside spaces' || name === 'New Space' || name === 'Add rooms'
      ? home.getByRole('button', { name, exact: true })
      : home.locator('[data-space-focus]').filter({ hasText: name });
  const disclosure = (name: string) =>
    header(name).locator('xpath=..').locator('[data-category-id]');
  const section = (name: string) => header(name).locator('xpath=../..');
  const notesRow = `[data-room-id="${notes}"]`;
  const homeUrl = page.url();
  await home.getByLabel('Add rooms', { exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'New Space', exact: true })).toBeVisible();
  await captureShot(page, 'rooms-menu');
  await page.keyboard.press('Escape');

  await header('New Space').click();
  const dialog = page.getByRole('dialog', { name: 'Create Space' });
  await dialog.getByRole('textbox', { name: 'Name' }).fill('New Studio');
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(disclosure('New Studio')).toHaveAttribute('aria-expanded', 'false');
  await expect(section('New Studio').locator('[data-room-id]')).toHaveCount(0);
  await expect(page).toHaveURL(homeUrl);

  const drag = async (from: string, to: string, allowed = true, ontoDock = false) => {
    await header(to).scrollIntoViewIfNeeded();
    await section(from).locator(notesRow).scrollIntoViewIfNeeded();
    const start = await section(from).locator(notesRow).boundingBox();
    const target = await header(to).boundingBox();
    if (!start || !target) throw new Error(`Could not drag notes from ${from} to ${to}`);
    const x = start.x + start.width / 2;
    const y = start.y + start.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 12, { steps: 4 });
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 });
    const highlight = expect(section(to));
    if (allowed) await highlight.toHaveAttribute('data-section-drop-target', 'true');
    else await expect(home.locator('[data-section-drop-target]')).toHaveCount(0);
    if (ontoDock) {
      const dock = await home.getByTestId('live-threads-dock').boundingBox();
      if (!dock) throw new Error('Live threads dock is unavailable');
      await page.mouse.move(dock.x + dock.width / 2, dock.y + dock.height / 2, { steps: 12 });
      await expect(home.locator('[data-section-drop-target]')).toHaveCount(0);
    }
    await page.mouse.up();
  };

  await drag('Outside spaces', 'New Studio');
  await expect(section('Outside spaces').locator(notesRow)).toHaveCount(0);
  await page.reload();
  await expect(disclosure('New Studio')).toHaveAttribute('aria-expanded', 'false');
  await disclosure('New Studio').click();
  await expect(section('New Studio').locator(notesRow)).toBeVisible();

  await disclosure('Work').click();
  await disclosure('Design').click();
  await drag('New Studio', 'Design', true, true);
  await expect(section('New Studio').locator(notesRow)).toBeVisible();
  await expect.poll(() => listedRooms(HOMESERVER, account.accessToken, design)).toEqual([]);
  await drag('New Studio', 'Design');
  await expect(section('Design').locator(notesRow)).toBeVisible();
  await expect(section('New Studio').locator(notesRow)).toHaveCount(0);
  await captureShot(page, 'after-dnd');

  await drag('Design', 'Read-only Space', false);
  await expect(section('Design').locator(notesRow)).toBeVisible();
  await expect
    .poll(() => listedRooms(HOMESERVER, account.accessToken, readOnly))
    .toEqual([bulletin]);

  await drag('Design', 'New Space', false);
  await drag('Design', 'Outside spaces');
  await expect(header('Outside spaces')).toBeVisible();
  await expect(section('Outside spaces').locator(notesRow)).toBeVisible();
  await expect(section('Design').locator(notesRow)).toHaveCount(0);
  await expect(page).toHaveURL(homeUrl);
  await page.reload();
  await expect(section('Outside spaces').locator(notesRow)).toBeVisible();
  await expect(section('Design').locator(notesRow)).toHaveCount(0);
});

test('moves keyboard focus to the first Space when the empty Home opener disappears', async ({
  page,
}) => {
  const account = await registerDisposableUser(`hss_first_${RUN}`, PASSWORD);
  await loginWithPassword(page, { homeserver: HOMESERVER, ...account });

  const home = homeNav(page);
  const createSpace = home.getByRole('button', { name: 'Create Space', exact: true });
  await createSpace.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Create Space' });
  await dialog.getByRole('textbox', { name: 'Name' }).fill('First Studio');
  await dialog.getByRole('button', { name: 'Create', exact: true }).press('Enter');

  await expect(dialog).toBeHidden();
  await expect(createSpace).toHaveCount(0);
  await expect(home.getByRole('button', { name: 'First Studio', exact: true })).toBeFocused();
  await expect(page).toHaveURL(/\/home\/?$/);

  // Cancelling on populated Home still gives focus back to the surviving opener.
  const newSpace = home.getByRole('button', { name: 'New Space', exact: true });
  await newSpace.press('Enter');
  await dialog.getByRole('button', { name: 'Close', exact: true }).press('Escape');
  await expect(newSpace).toBeFocused();
});

test('returns keyboard focus to New Space after creating the first Space on DM-only Home', async ({
  page,
}) => {
  const account = await registerDisposableUser(`hss_dm_${RUN}`, PASSWORD);
  const dm = await createRoom(HOMESERVER, account.accessToken, { name: 'Notes to myself' });
  await setDirectAccountData(HOMESERVER, account.accessToken, account.userId, account.userId, dm);
  await loginWithPassword(page, { homeserver: HOMESERVER, ...account });

  const home = homeNav(page);
  await home.getByRole('tab', { name: /^DMs/ }).click();
  await expect(
    home
      .getByTestId('home-direct-section')
      .locator(`a[href*="${encodeURIComponent(dm)}"], a[href*="${dm}"]`)
  ).toBeVisible();
  await home.getByRole('tab', { name: /^Rooms/ }).click();
  await expect.poll(() => homeSectionLabels(page)).toEqual(['Outside spaces', 'Spaces']);
  const opener = home.getByRole('button', { name: 'New Space', exact: true });
  await opener.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Create Space' });
  await dialog.getByRole('textbox', { name: 'Name' }).fill('First Studio');
  await dialog.getByRole('button', { name: 'Create', exact: true }).press('Enter');

  await expect(dialog).toBeHidden();
  await expect(home.getByRole('button', { name: 'First Studio', exact: true })).toBeVisible();
  await expect(opener).toBeFocused();
  await expect(page).toHaveURL(/\/home\/?$/);
});

test('groups spaces by bridge metadata, not names, and remembers independent folds', async ({
  page,
}) => {
  const account = await registerDisposableUser(`hss_bridges_${RUN}`, PASSWORD);
  const bridge = await createRoom(HOMESERVER, account.accessToken, {
    name: 'Sync source',
    space: true,
  });
  await sendStateEvent(HOMESERVER, account.accessToken, bridge, 'm.bridge', 'example', {
    bridgebot: account.userId,
    protocol: { id: 'example', displayname: 'Example' },
  });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...account });
  const home = homeNav(page);
  const group = (name: string) => home.getByRole('button', { name, exact: true });
  const space = (id: string) => home.locator(`button[data-category-id="home|space|${id}"]`);
  await expect(space(bridge)).toBeVisible();
  await expect(group('New Space')).toBeVisible();
  const ordinary = await createRoom(HOMESERVER, account.accessToken, {
    name: 'Signal',
    space: true,
  });
  await group('Chat bridges').click();
  await expect(space(bridge)).toHaveCount(0);
  await expect(space(ordinary)).toBeVisible();
  await page.reload();
  await expect(group('Chat bridges')).toHaveAttribute('aria-expanded', 'false');
  await group('Spaces').click();
  await expect(space(ordinary)).toHaveCount(0);
  await group('Chat bridges').click();
  await expect(space(bridge)).toBeVisible();
  await expect(space(ordinary)).toHaveCount(0);
});
