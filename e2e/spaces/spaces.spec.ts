import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  addRoomToSpace,
  matrixFetch,
  sendStateEvent,
  sendThreadInRoom,
  setAccountData,
  type MatrixSession,
} from '../helpers/matrix';
import { createRoom } from '../helpers/createRoom';
import { fingersOn } from '../helpers/fingers';
import { defined } from '../../src/test/utils/defined';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

// Spaces against the disposable homeserver of `just hs-up` (or a slot of scripts/e2e-slot.sh):
// creating a space and filling it from the lobby, its hierarchy as another member sees it,
// joining from a link, invites, and the rail's order. Each run registers its own accounts, so the
// lobby and the rail hold only what the run made.
const SERVER_NAME = 'matrix.localhost';
const PASSWORD = 'spaces-spec-password';
const RUN = Date.now().toString(36);

const registerAndLogin = (name: string): Promise<MatrixSession & { username: string }> =>
  registerDisposableUser(`f6_${name}_${RUN}`, PASSWORD);

const signIn = (page: Page, username: string) =>
  loginWithPassword(page, { homeserver: HOMESERVER, username, password: PASSWORD });

const createPublicRoom = (accessToken: string, name: string, space = false) =>
  createRoom(HOMESERVER, accessToken, { name, preset: 'public_chat', space });

/** The rail's visible entries, top to bottom: room IDs for spaces and `folder:<id>` for folders. */
const railEntries = (page: Page) =>
  page
    .getByRole('group', { name: 'Spaces' })
    .locator('button[data-id], button[data-folder-id]')
    .evaluateAll((buttons) =>
      buttons.map((button) => {
        const folderId = button.getAttribute('data-folder-id');
        return folderId ? `folder:${folderId}` : button.getAttribute('data-id');
      })
    );

const pinFocusedSpace = async (page: Page) => {
  const sidebar = page.getByTestId('resizable-page-nav');
  await sidebar.getByRole('button', { name: 'Space Options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Pin to Sidebar', exact: true }).click();
};

const lobbyCard = (page: Page, name: string) =>
  page.locator('[data-lobby-entry]').filter({ has: page.getByText(name, { exact: true }) });

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

test('a space is created from the rail and filled from its lobby', async ({ page }, testInfo) => {
  test.setTimeout(240_000);
  const owner = await registerAndLogin('owner');
  const compostId = await createRoom(HOMESERVER, owner.accessToken, { name: 'Compost' });
  // The rail's Create Space button is off until the account turns it on in Settings > Sidebar.
  await setAccountData(HOMESERVER, owner.accessToken, owner.userId, 'io.mindroom.settings', {
    showCreateSpaceInSidebar: true,
  });
  await signIn(page, owner.username);

  // The rail's Create Space button opens the dialog; a new space opens on its lobby.
  await page.getByRole('button', { name: 'Create Space' }).click();
  const createDialog = page.getByRole('dialog', { name: 'Create Space' });
  await createDialog.getByRole('textbox', { name: 'Name' }).fill('Garden club');
  await createDialog.getByRole('textbox', { name: 'Topic (Optional)' }).fill('Plots and seeds');
  await createDialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(createDialog).toBeHidden();
  await expect(page).toHaveURL(/\/lobby\/?$/, { timeout: 30_000 });
  const hero = page.getByRole('heading', { name: /Garden club/ }).last();
  await expect(hero).toBeVisible();
  await expect(page.getByText('No Rooms', { exact: true })).toBeVisible();
  const spaceId = decodeURIComponent(
    defined(new URL(page.url()).pathname.split('/')[1], 'a space ID in the URL')
  );
  expect(spaceId.startsWith('!')).toBe(true);
  const railTile = page.getByRole('group', { name: 'Spaces' }).locator(`[data-id="${spaceId}"]`);
  await expect(railTile).toHaveCount(0);
  await pinFocusedSpace(page);
  await expect(railTile).toBeVisible();
  // Without a picture the rail shows the first two characters of the space's name; the button
  // itself is named by the whole name.
  await expect(railTile.getByText('Ga', { exact: true })).toBeVisible();
  await expect(railTile).toHaveAccessibleName('Garden club');
  await page.screenshot({ path: testInfo.outputPath('lobby-empty.png') });

  // Add -> New Room: the new room opens inside the space.
  await page.getByRole('button', { name: 'Add', exact: true }).first().click();
  await page.getByRole('menuitem', { name: 'New Room', exact: true }).click();
  const roomDialog = page.getByRole('dialog', { name: 'Create Room' });
  await roomDialog.locator('input[name="nameInput"]').fill('Seedlings');
  await roomDialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(roomDialog).toBeHidden();
  await expect(page).toHaveURL(
    new RegExp(`/${encodeURIComponent(spaceId).replace(/[.!]/g, '\\$&')}/`)
  );
  const nav = page.getByTestId('resizable-page-nav');
  await expect(nav.getByRole('link', { name: 'Seedlings', exact: true })).toBeVisible({
    timeout: 30_000,
  });

  // Add -> Add Existing Room: pick one of the user's rooms.
  await nav.getByRole('link', { name: 'Overview of Garden club', exact: true }).click();
  await expect(lobbyCard(page, 'Seedlings')).toBeVisible();
  await page.getByRole('button', { name: 'Add', exact: true }).first().click();
  await page.getByRole('menuitem', { name: 'Add Existing Room', exact: true }).click();
  const picker = page.getByRole('dialog', { name: 'Add Existing' });
  await expect(picker.getByText('Seedlings', { exact: true })).toHaveCount(0);
  await picker.getByRole('textbox', { name: 'Search' }).fill('comp');
  await picker.getByRole('checkbox', { name: 'Compost' }).click();
  await expect(picker.getByText('Apply when ready. (1 Selected)')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('add-existing.png') });
  await picker.getByRole('button', { name: 'Apply Changes' }).click();
  await expect(picker).toBeHidden();
  await expect(lobbyCard(page, 'Compost')).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Compost', exact: true })).toBeVisible();

  // Add -> New Sub-space: a subspace heading appears in the lobby.
  await page.getByRole('button', { name: 'Add', exact: true }).first().click();
  await page.getByRole('menuitem', { name: 'New Sub-space', exact: true }).click();
  const subspaceDialog = page.getByRole('dialog', { name: 'New Space' });
  await subspaceDialog.getByRole('textbox', { name: 'Name' }).fill('Orchard');
  await subspaceDialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(subspaceDialog).toBeHidden();
  await expect(lobbyCard(page, 'Orchard')).toBeVisible({ timeout: 30_000 });

  // A joined subspace can be pinned to the rail from its menu, and unpinned there again.
  await lobbyCard(page, 'Orchard').getByRole('button', { name: 'More Options' }).click();
  await expect(page.getByRole('menuitem', { name: 'Mark as Read' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Space overview' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Pin to Sidebar' }).click();
  const rail = page.getByRole('group', { name: 'Spaces' });
  await expect(rail.locator('button[data-id]')).toHaveCount(2);
  await rail.locator('button[data-id]').last().click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Unpin from Sidebar', exact: true }).click();
  await expect(rail.locator('button[data-id]')).toHaveCount(1);

  // A room's menu marks it suggested, then takes it out of the space.
  const compost = lobbyCard(page, 'Compost');
  await compost.getByRole('button', { name: 'More Options' }).click();
  await expect(page.getByRole('menuitem', { name: 'Room Settings' })).toBeVisible();
  await expect(page.getByRole('menuitem', { name: 'Mark as Read' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'Set Suggested' }).click();
  await expect(compost.getByText('Suggested', { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('lobby-filled.png') });
  await compost.getByRole('button', { name: 'More Options' }).click();
  await page.getByRole('menuitem', { name: 'Remove from Garden club', exact: true }).click();
  await expect(lobbyCard(page, 'Compost')).toHaveCount(0);
  await expect(nav.getByRole('link', { name: 'Compost', exact: true })).toHaveCount(0);
  const children = await matrixFetch<{ content: Record<string, unknown> }[]>(
    HOMESERVER,
    `/rooms/${encodeURIComponent(spaceId)}/state`,
    { accessToken: owner.accessToken }
  );
  const compostLink = (
    children as unknown as { type: string; state_key: string; content: object }[]
  ).find((event) => event.type === 'm.space.child' && event.state_key === compostId);
  expect(compostLink?.content).toEqual({});
});

test('a member opens a shared space from a link and joins its rooms from the lobby', async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  const owner = await registerAndLogin('host');
  const guest = await registerAndLogin('guest');
  const spaceId = await createPublicRoom(owner.accessToken, 'Book circle', true);
  const roomId = await createPublicRoom(owner.accessToken, 'Reading list');
  const subspaceId = await createPublicRoom(owner.accessToken, 'Poetry corner', true);
  const poemsId = await createPublicRoom(owner.accessToken, 'Haiku');
  await addRoomToSpace(HOMESERVER, owner.accessToken, spaceId, roomId);
  await addRoomToSpace(HOMESERVER, owner.accessToken, spaceId, subspaceId);
  await addRoomToSpace(HOMESERVER, owner.accessToken, subspaceId, poemsId);

  await signIn(page, guest.username);
  await page.goto(`/${encodeURIComponent(spaceId)}/?via=${SERVER_NAME}`);
  await expect(page.getByText('Book circle', { exact: true }).first()).toBeVisible({
    timeout: 30_000,
  });
  await page.screenshot({ path: testInfo.outputPath('join-from-link.png') });
  await page.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(page).toHaveURL(/\/lobby\/?$/, { timeout: 30_000 });

  // Rooms the guest is not in come from the server's hierarchy, nested subspaces included.
  const reading = lobbyCard(page, 'Reading list');
  await expect(reading.getByRole('button', { name: 'Join', exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(lobbyCard(page, 'Poetry corner')).toBeVisible();
  await expect(lobbyCard(page, 'Haiku')).toBeVisible();
  await expect(reading.getByRole('button', { name: 'More Options' })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('lobby-hierarchy.png') });
  await reading.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(reading.getByRole('button', { name: 'Open Room' })).toBeVisible({
    timeout: 30_000,
  });
  await reading.getByRole('button', { name: 'More Options' }).press('Shift+F10');
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: 'Mark as Read' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: /^(Set Suggested|Remove from)/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(reading.getByRole('button', { name: 'More Options' })).toBeFocused();
  const shortcut = page.getByRole('group', { name: 'Spaces' }).locator(`[data-id="${spaceId}"]`);
  await expect(shortcut).toHaveCount(0);
  await pinFocusedSpace(page);
  await expect(shortcut).toBeVisible();
});

test('lobby menus edit only the exact listing and offer no room actions before joining', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const owner = await registerAndLogin('listings');
  const parent = await createPublicRoom(owner.accessToken, 'North', true);
  const child = await createPublicRoom(owner.accessToken, 'South', true);
  const shared = await createPublicRoom(owner.accessToken, 'Shared notebook');
  const other = await registerAndLogin('other');
  const unjoined = await createPublicRoom(other.accessToken, 'Open notebook');
  const inaccessible = await createRoom(HOMESERVER, other.accessToken, {
    name: 'Private notebook',
  });
  await addRoomToSpace(HOMESERVER, owner.accessToken, parent, child);
  await addRoomToSpace(HOMESERVER, owner.accessToken, parent, shared);
  await addRoomToSpace(HOMESERVER, owner.accessToken, child, shared);
  await sendStateEvent(HOMESERVER, owner.accessToken, parent, 'm.space.child', unjoined, {
    via: [SERVER_NAME],
  });
  await sendStateEvent(HOMESERVER, owner.accessToken, parent, 'm.space.child', inaccessible, {
    via: [SERVER_NAME],
  });
  await signIn(page, owner.username);
  await page.goto(`/${encodeURIComponent(parent)}/lobby/`);
  const privateEntry = page.locator(`[data-lobby-entry="${inaccessible}"]`);
  await expect(privateEntry).toBeAttached();
  // An empty entry must not consume a gap in the card grid.
  await expect.soft(privateEntry).toHaveCSS('display', 'none');
  const sharedCards = lobbyCard(page, 'Shared notebook');
  await expect(sharedCards).toHaveCount(2);
  await sharedCards.last().getByRole('button', { name: 'More Options' }).click();
  const menu = page.getByRole('menu');
  const expectSeparateRemoval = async () => {
    const suggested = menu.getByRole('menuitem', { name: 'Set Suggested', exact: true });
    await expect(suggested).toBeVisible();
    await expect
      .soft(suggested.locator('..').getByRole('menuitem', { name: /^Remove from/ }))
      .toHaveCount(0);
  };
  await expectSeparateRemoval();
  await expect(menu.getByRole('menuitem', { name: /^Remove from/ })).toHaveText(
    'Remove from South'
  );
  await menu.getByRole('menuitem', { name: 'Remove from South' }).click();
  await expect(sharedCards).toHaveCount(1);
  await expect(sharedCards.getByRole('button', { name: 'Open Room' })).toBeVisible();

  await lobbyCard(page, 'Open notebook').getByRole('button', { name: 'More Options' }).click();
  await expect(menu.getByRole('menuitem')).toHaveText(['Set Suggested', 'Remove from North']);
  await expectSeparateRemoval();
  await page.keyboard.press('Escape');
  await lobbyCard(page, 'South').getByRole('button', { name: 'More Options' }).click();
  await expect(menu.getByRole('menuitem', { name: 'Remove from North' })).toBeVisible();
  await expectSeparateRemoval();
});

test('context gestures reach phone Overview cards and the tablet room title', async ({
  browser,
  browserName,
  baseURL,
}) => {
  test.skip(browserName !== 'chromium', 'Raw touch events use Chromium CDP');
  const owner = await registerAndLogin('room_title_touch');
  const roomName = 'Orchard notes';
  const spaceId = await createPublicRoom(owner.accessToken, 'Orchard group', true);
  const roomId = await createPublicRoom(owner.accessToken, roomName);
  const subspaceName = 'Orchard planning';
  const subspaceId = await createPublicRoom(owner.accessToken, subspaceName, true);
  await addRoomToSpace(HOMESERVER, owner.accessToken, spaceId, subspaceId);
  await addRoomToSpace(HOMESERVER, owner.accessToken, spaceId, roomId);
  const { rootId } = await sendThreadInRoom(HOMESERVER, owner.accessToken, roomId, {
    rootBody: 'Order the garden supplies',
    replyBody: 'The list is ready.',
  });
  const spacePath = `/${encodeURIComponent(spaceId)}`;
  const roomPath = `${spacePath}/${encodeURIComponent(roomId)}`;
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 360, height: 740 },
    hasTouch: true,
    isMobile: true,
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    await signIn(page, owner.username);
    const fingers = await fingersOn(page);
    const settings = page.getByRole('menuitem', { name: 'Room Settings', exact: true });
    const holdTitle = async (title: Locator, menuItem = settings) => {
      await expect(title).toBeVisible();
      const { x, y, width, height } = defined(await title.boundingBox(), 'room name bounds');
      const url = page.url();
      await fingers('touchStart', [[1, x + width / 2, y + height / 2]]);
      try {
        await expect(menuItem).toBeVisible();
      } finally {
        await fingers('touchEnd', []);
      }
      expect(page.url()).toBe(url);
      await page.keyboard.press('Escape');
      await expect(menuItem).toHaveCount(0);
    };
    await page.goto(`${spacePath}/lobby/`);
    const subspaceTitle = lobbyCard(page, subspaceName).getByRole('button', { name: subspaceName });
    const overview = page.getByRole('menuitem', { name: 'Space overview', exact: true });
    await subspaceTitle.click({ button: 'right' });
    await expect(overview).toBeVisible();
    await page.keyboard.press('Escape');
    await subspaceTitle.press('Shift+F10');
    await expect(overview).toBeVisible();
    await page.keyboard.press('Shift+F10');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');
    await expect(overview).toHaveCount(0);
    await expect(subspaceTitle).toBeFocused();
    await holdTitle(subspaceTitle, overview);
    const cardTitle = lobbyCard(page, roomName).getByRole('button', {
      name: roomName,
      exact: true,
    });
    await cardTitle.press('Shift+F10');
    await expect(settings).toBeVisible();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');
    await expect(cardTitle).toBeFocused();
    await holdTitle(cardTitle);
    await cardTitle.tap();
    await expect
      .poll(() => decodeURIComponent(new URL(page.url()).pathname).replace(/\/$/, ''))
      .toBe(decodeURIComponent(roomPath));

    await page.setViewportSize({ width: 800, height: 950 });
    await page.goto(`${roomPath}/?threadId=${encodeURIComponent(rootId)}`);
    const headerTitle = page
      .getByRole('heading', { name: roomName, exact: true })
      .getByRole('link');
    await holdTitle(headerTitle);
    await headerTitle.press('Shift+F10');
    await expect(settings).toBeVisible();
    await page.keyboard.press('Shift+F10');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Escape');
    await expect(settings).toHaveCount(0);
    await expect(headerTitle).toBeFocused();
  } finally {
    await context.close();
  }
});

test('an invited member accepts a space invite and lands in its lobby', async ({ page }) => {
  test.setTimeout(240_000);
  const owner = await registerAndLogin('inviter');
  const guest = await registerAndLogin('invitee');
  const spaceId = await createRoom(HOMESERVER, owner.accessToken, {
    name: 'Night owls',
    invite: [guest.userId],
    space: true,
  });

  await signIn(page, guest.username);
  await page.goto('/activity/invites/');
  const invite = page.locator('[data-invite-room-id]').filter({ hasText: 'Night owls' });
  const card = (await invite.count()) > 0 ? invite : page.getByText('Night owls').first();
  await expect(card).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Accept', exact: true }).first().click();
  await expect(page).toHaveURL(new RegExp(`/${encodeURIComponent(spaceId)}/lobby/?$`), {
    timeout: 30_000,
  });
  const shortcut = page.getByRole('group', { name: 'Spaces' }).locator(`[data-id="${spaceId}"]`);
  await expect(shortcut).toHaveCount(0);
  await pinFocusedSpace(page);
  await expect(shortcut).toBeVisible();
});

/** Drags `from` with the mouse onto the upper or lower edge, or the middle, of `to`. */
const dragOnto = async (
  page: Page,
  from: Locator,
  to: Locator,
  where: 'above' | 'middle' | 'below'
) => {
  const start = (await from.boundingBox())!;
  const target = (await to.boundingBox())!;
  const share = { above: 0.15, middle: 0.5, below: 0.85 }[where];
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2 + 12, { steps: 4 });
  await page.mouse.move(target.x + target.width / 2, target.y + target.height * share, {
    steps: 12,
  });
  await page.mouse.up();
};

test('the rail lists spaces in their saved order and reorders them by drag and drop', async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  const owner = await registerAndLogin('order');
  const first = await createRoom(HOMESERVER, owner.accessToken, { name: 'Alpha', space: true });
  const second = await createRoom(HOMESERVER, owner.accessToken, {
    name: 'Bravo',
    space: true,
  });
  const third = await createRoom(HOMESERVER, owner.accessToken, {
    name: 'Charlie',
    space: true,
  });
  await setAccountData(HOMESERVER, owner.accessToken, owner.userId, 'io.mindroom.spaces', {
    sidebar: [third, first, second],
  });

  const readSavedSidebar = async () => {
    const content = await matrixFetch<{ sidebar?: unknown[] }>(
      HOMESERVER,
      `/user/${encodeURIComponent(owner.userId)}/account_data/io.mindroom.spaces`,
      { accessToken: owner.accessToken }
    );
    return content.sidebar;
  };

  await signIn(page, owner.username);
  await expect.poll(() => railEntries(page), { timeout: 30_000 }).toEqual([third, first, second]);
  const rail = page.getByRole('group', { name: 'Spaces' });
  const button = (spaceId: string) => rail.locator(`button[data-id="${spaceId}"]`);

  // Plain space reorders sync across devices in io.mindroom.spaces account data.
  await dragOnto(page, button(second), button(third), 'above');
  await expect.poll(() => railEntries(page)).toEqual([second, third, first]);
  await expect.poll(readSavedSidebar).toEqual([second, third, first]);

  // Ctrl (Command on a Mac) with Shift and an arrow key moves the focused space.
  await button(first).focus();
  await page.keyboard.press('ControlOrMeta+Shift+ArrowUp');
  await expect.poll(() => railEntries(page)).toEqual([second, first, third]);
  await expect.poll(readSavedSidebar).toEqual([second, first, third]);

  // Dropping a space on another groups both in a folder, which every device sees.
  await dragOnto(page, button(third), button(second), 'middle');
  const folder = rail.locator('button[data-folder-id]');
  await expect(folder).toBeVisible();
  const folderId = defined(await folder.getAttribute('data-folder-id'), 'a folder ID');
  const folderKey = `folder:${folderId}`;
  const expectedFolder = { id: folderId, content: [second, third] };
  await expect.poll(() => railEntries(page)).toEqual([folderKey, first]);
  await expect.poll(readSavedSidebar).toEqual([expectedFolder, first]);
  await page.screenshot({ path: testInfo.outputPath('rail-folder-closed.png') });
  await folder.click();
  await expect(button(second)).toBeVisible();
  await expect(button(third)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('rail-folder-open.png') });

  // Close the folder, then drag it below the lowest space.
  await folder.click();
  await expect(button(second)).toBeHidden();
  await dragOnto(page, folder, button(first), 'below');
  await expect.poll(() => railEntries(page)).toEqual([first, folderKey]);
  await expect.poll(readSavedSidebar).toEqual([first, expectedFolder]);
  await page.screenshot({ path: testInfo.outputPath('rail-folder-below-space.png') });

  // Move the folder back above the space, then drag the lowest space above the folder.
  await dragOnto(page, folder, button(first), 'above');
  await expect.poll(() => railEntries(page)).toEqual([folderKey, first]);
  await expect.poll(readSavedSidebar).toEqual([expectedFolder, first]);

  await dragOnto(page, button(first), folder, 'above');
  await expect.poll(() => railEntries(page)).toEqual([first, folderKey]);
  await expect.poll(readSavedSidebar).toEqual([first, expectedFolder]);

  // Reloading keeps the synced order from io.mindroom.spaces.
  await page.reload();
  await expect.poll(() => railEntries(page), { timeout: 30_000 }).toEqual([first, folderKey]);
});

test('space shortcuts use the opening page chosen in either space menu', async ({ page }) => {
  const { accessToken, userId, username } = await registerAndLogin('opening-page');
  const [garden, meadow, notes] = await Promise.all([
    createPublicRoom(accessToken, 'Garden', true),
    createPublicRoom(accessToken, 'Meadow', true),
    createPublicRoom(accessToken, 'Garden notes'),
  ]);
  await Promise.all([
    addRoomToSpace(HOMESERVER, accessToken, garden, notes),
    setAccountData(HOMESERVER, accessToken, userId, 'io.mindroom.spaces', {
      sidebar: [garden, meadow],
    }),
  ]);
  await signIn(page, username);

  const tab = (id: string) => page.locator(`button[data-id="${id}"]`);
  const home = page.getByRole('button', { name: 'Home', exact: true });
  const path = (id: string, next: string) => `/${encodeURIComponent(id)}${next}`;
  const choose = async (name: string, current: string) => {
    const menu = page.getByRole('menu').filter({ hasText: 'Open space to' });
    const openingPage = menu.getByRole('menuitem', { name: /^Open space to/ });
    await openingPage.click();
    await openingPage.press('ArrowDown');
    await expect(
      menu.getByRole('menuitemradio', { name: 'Resume where I left off' })
    ).toBeFocused();
    await expect(menu.getByRole('menuitemradio', { name: current, checked: true })).toBeVisible();
    const choice = menu.getByRole('menuitemradio', { name, exact: true });
    const before = page.url();
    await choice.press('Enter');
    await expect(choice).toBeFocused();
    await expect(choice).toHaveAttribute('aria-checked', 'true');
    await expect(page).toHaveURL(before);
    // Arrow keys leave the open choices in menu order. Expanding Sort keeps focus on that row.
    const openingChoices = ['Resume where I left off', 'All threads', 'Overview'];
    for (const next of openingChoices.slice(openingChoices.indexOf(name) + 1)) {
      await page.keyboard.press('ArrowDown');
      await expect(menu.getByRole('menuitemradio', { name: next, exact: true })).toBeFocused();
    }
    await page.keyboard.press('ArrowDown');
    const sort = menu.getByRole('menuitem', { name: /^Sort rooms/ });
    await expect(sort).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(sort).toBeFocused();
    await expect(openingPage).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('ArrowDown');
    await expect(menu.getByRole('menuitemradio', { name: 'Recent activity' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
  };
  await tab(garden).click({ button: 'right' });
  await choose('All threads', 'Resume where I left off');
  await tab(garden).click();
  await expect(page).toHaveURL(path(garden, '/threads'));
  await tab(meadow).click();
  await expect(page).toHaveURL(path(meadow, '/lobby'));
  await tab(garden).click();
  await expect(page).toHaveURL(path(garden, '/threads'));

  const nav = page.getByRole('navigation', { name: 'Garden', exact: true });
  const options = nav.getByRole('button', { name: 'Space Options', exact: true });
  await options.click();
  await choose('Overview', 'All threads');
  await expect(options).toBeFocused();
  await nav.getByRole('link', { name: 'Garden notes', exact: true }).click();
  const roomUrl = page.url();
  await tab(garden).click();
  await expect(nav).toHaveCount(0);
  await expect(page).toHaveURL(roomUrl);
  await tab(garden).click();
  await expect(nav).toBeVisible();

  await home.click();
  await page.reload();
  await tab(garden).click();
  await expect(page).toHaveURL(path(garden, '/lobby'));
  await options.click();
  await choose('Resume where I left off', 'Overview');
  await nav.getByRole('link', { name: 'Garden notes', exact: true }).click();
  await home.click();
  await tab(garden).click();
  await expect(page).toHaveURL(roomUrl);
});
