import { randomUUID } from 'node:crypto';
import { devices, expect, test, type Page } from '@playwright/test';
import { setComposerFiles } from '../helpers/attachFiles';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  addRoomToSpace,
  createPrivateRoom,
  createPrivateSpace,
  createThreadFixture,
  joinRoom,
  sendRoomMessage,
  sendStateEvent,
  setAccountData,
  setDirectAccountData,
  threadRelation,
} from '../helpers/matrix';
import { leaveCompactView } from '../helpers/roomViewSwitch';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';

const settingsHref = 'mindroom://ui/settings/appearance?setting=messageSpacing';
const usageHref = 'mindroom://ui/page/usage';
const missingHref = 'mindroom://ui/room/panel/plugin/missing-example/inspector';

test.use({ video: 'off', permissions: ['clipboard-read', 'clipboard-write'] });

test('sidebar Jump to Time restores focus to the room options button without navigating', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const password = randomUUID();
  const viewer = await registerDisposableUser(`dest_row_${randomUUID().slice(0, 8)}`, password);
  const roomId = await createRoom(HOMESERVER, viewer.accessToken, { name: 'Sidebar jump source' });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username: viewer.username, password });
  await page.goto('/home/');
  const sourceUrl = page.url();
  const row = page.getByTestId('room-nav-category').locator(`[data-room-id="${roomId}"]`);
  const options = row.getByRole('button', { name: 'More Options', exact: true });
  await row.getByRole('link', { name: 'Sidebar jump source' }).focus();
  await expect(options).toBeVisible();
  // This journey checks the dialog's focus return, not the browser's sequential tab order.
  await options.focus();
  await expect(options).toBeFocused();
  await page.keyboard.press('Enter');
  const entry = page.getByRole('menuitem', { name: 'Jump to Time', exact: true });
  await entry.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Jump to Time' });
  await expect(dialog).toBeFocused();
  await expect(entry).toHaveCount(0);
  await expect(options).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(options).toBeFocused();
  await expect(options).toBeVisible();
  await expect(page).toHaveURL(sourceUrl);
});

test('ordinary agent and human destination links open only on activation and preserve drafts', async ({
  page,
  context,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const suffix = randomUUID().slice(0, 12).replaceAll('-', '');
  const password = randomUUID();
  const [viewer, agent] = await Promise.all([
    registerDisposableUser(`dest_viewer_${suffix}`, password),
    registerDisposableUser(`mindroom_dest_agent_${suffix}`, password),
  ]);
  const roomId = await createRoom(HOMESERVER, viewer.accessToken, {
    name: 'Destination link test',
    invite: [agent.userId],
  });
  await joinRoom(HOMESERVER, agent.accessToken, roomId);
  const links = [
    ['Open Message spacing', settingsHref],
    ['Open Server in use', 'mindroom://ui/settings/mindroom?setting=computerServerInUse'],
    ['Open unavailable inspector', missingHref],
    [usageHref, 'https://untrusted.invalid/ui/page/usage'],
  ];
  const eventId = await sendRoomMessage(HOMESERVER, agent.accessToken, roomId, {
    msgtype: 'm.text',
    body: links.map(([label, href]) => `[${label}](${href})`).join('\n'),
    format: 'org.matrix.custom.html',
    formatted_body: links.map(([label, href]) => `<p><a href="${href}">${label}</a></p>`).join(''),
  });
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username: viewer.username, password });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  const roomPath = page.url();
  await leaveCompactView(page);
  const composer = page.locator('[data-editable-name="RoomInput"]');
  const message = page.locator(`[data-message-id="${eventId}"]`);
  const settings = page.getByRole('dialog', { name: 'Settings' });
  const settingsLink = message.getByRole('link', { name: 'Open Message spacing' });
  await expect(settingsLink).toBeVisible();
  await expect(settings).toHaveCount(0);
  await composer.fill(`[Read Usage](${usageHref})`);
  await page.keyboard.press('Enter');
  const humanLink = page.getByRole('link', { name: 'Read Usage', exact: true });
  await expect(humanLink).toHaveAttribute('href', usageHref);
  await page.reload();
  await expect(humanLink).toBeVisible();
  await composer.fill('Keep my unsent draft');

  await settingsLink.click({ button: 'right' });
  await page.getByRole('button', { name: 'Copy Link', exact: false }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(settingsHref);
  await settingsLink.click();
  const setting = settings.locator('[data-setting-id="messageSpacing"][data-settings-highlight]');
  await expect(setting).toBeVisible();
  await expect(setting.getByRole('button')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(composer).toContainText('Keep my unsent draft');
  await expect(page).toHaveURL(roomPath);

  await message.getByRole('link', { name: 'Open Server in use' }).focus();
  await expect(settings).toHaveCount(0);
  await page.keyboard.press('Enter');
  const server = settings.locator('[data-setting-id="computerServerInUse"]');
  await expect(server).toHaveAttribute('data-settings-highlight', '');
  await expect(server).toContainText('None set, so computers are off on this device.');
  await expect(server.getByRole('button')).toHaveCount(0);
  await expect(server).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(composer).toContainText('Keep my unsent draft');
  await expect(page).toHaveURL(roomPath);

  await message.getByRole('link', { name: 'Open unavailable inspector' }).click();
  await expect(
    page.getByText('This destination is not offered by an enabled plugin.')
  ).toBeVisible();
  await expect(page).toHaveURL(roomPath);
  await message.getByRole('link', { name: usageHref, exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: 'Open this link?' });
  await expect(confirmation).toContainText('untrusted.invalid');
  await expect(confirmation).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(confirmation).toHaveCount(0);
  await expect(page).toHaveURL(roomPath);

  await page.setViewportSize({ width: 390, height: 844 });
  await humanLink.click();
  await expect(page).toHaveURL(/\/usage\/$/);
  await page
    .locator('[data-phone-top-bar]')
    .getByRole('button', { name: 'Back', exact: true })
    .click();
  await expect(page).toHaveURL(roomPath);
  await expect(composer).toContainText('Keep my unsent draft');
  expect(context.pages()).toHaveLength(1);
});

for (const scope of ['room', 'All Threads', 'Space Threads'] as const) {
  const title = 'a Usage link preserves an active message edit until canceled';
  test(scope === 'room' ? title : `${title} in the ${scope} second column`, async ({ page }) => {
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
    const password = randomUUID();
    const viewer = await registerDisposableUser(`dest_edit_${randomUUID().slice(0, 8)}`, password);
    const { roomId, rootId, replyId, replyBody } = await createThreadFixture(
      HOMESERVER,
      viewer.accessToken,
      { name: 'Edit before Usage', rootBody: 'A conversation', replyBody: 'The original message' }
    );
    const usageId = await sendRoomMessage(HOMESERVER, viewer.accessToken, roomId, {
      msgtype: 'm.text',
      body: `[Read Usage](${usageHref}) [Open settings](${settingsHref})`,
      format: 'org.matrix.custom.html',
      formatted_body:
        `<a href="${usageHref}">Read Usage</a> <a href="${settingsHref}">Open settings</a>`,
      ...threadRelation(rootId),
    });
    let source = '/threads/';
    if (scope === 'room') {
      source = `/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(rootId)}`;
    } else if (scope === 'Space Threads') {
      const spaceId = await createPrivateSpace(HOMESERVER, viewer.accessToken, {
        name: 'Drafting club',
      });
      await addRoomToSpace(HOMESERVER, viewer.accessToken, spaceId, roomId);
      source = `/${encodeURIComponent(spaceId)}/threads/`;
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 1600, height: 1000 });
    await loginWithPassword(page, { homeserver: HOMESERVER, username: viewer.username, password });
    await page.goto(source);
    const secondPane = page.getByTestId('second-thread-panel');
    const pane = scope === 'room' ? page : secondPane;
    if (scope !== 'room') {
      const card = page.locator(`[data-space-threads-list] [data-thread-root-id="${rootId}"]`);
      await expect(card).toBeVisible();
      const overviewUrl = page.url();
      await card.click({ button: 'right' });
      await page.getByRole('menuitem', { name: 'Open in second column', exact: true }).click();
      await expect(secondPane).toBeVisible();
      await expect(page).toHaveURL(overviewUrl);
    }
    const destinations = pane.locator(`[data-message-id="${usageId}"]`);
    const link = destinations.getByRole('link', { name: 'Read Usage', exact: true });
    const reply = pane.locator(`[data-message-id="${replyId}"]`);
    await expect(link).toBeVisible();
    const sourceUrl = page.url();
    await reply.hover();
    await reply.getByRole('button', { name: 'Edit Message', exact: true }).click();
    const editor = reply.getByRole('textbox', { name: 'Edit Message', exact: true });
    await editor.fill('Keep this unsaved edit');

    await link.click();
    await expect(
      page.getByText('Finish or cancel your current work, then try again.')
    ).toBeVisible();
    await expect(editor).toHaveText('Keep this unsaved edit');
    await expect(page).toHaveURL(sourceUrl);
    const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
    await destinations.getByRole('link', { name: 'Open settings', exact: true }).click();
    await expect(settings).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(settings).toHaveCount(0);
    await expect(editor).toHaveText('Keep this unsaved edit');
    await reply.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect(reply).toContainText(replyBody);
    await link.click();
    await expect(page).toHaveURL(/\/usage\/$/);
  });
}

test('a Members link does not collapse a beside room timeline with an active edit', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const password = randomUUID();
  const viewer = await registerDisposableUser(`dest_beside_${randomUUID().slice(0, 8)}`, password);
  const { roomId, rootId } = await createThreadFixture(HOMESERVER, viewer.accessToken, {
    name: 'Edit beside a thread',
    rootBody: 'A thread beside the messages',
    replyBody: 'A first reply',
  });
  const href = 'mindroom://ui/room/panel/members';
  await sendRoomMessage(HOMESERVER, viewer.accessToken, roomId, {
    msgtype: 'm.text',
    body: `[Show Members here](${href})`,
    format: 'org.matrix.custom.html',
    formatted_body: `<a href="${href}">Show Members here</a>`,
    ...threadRelation(rootId),
  });
  const original = 'An editable message in the room timeline';
  const messageId = await sendRoomMessage(HOMESERVER, viewer.accessToken, roomId, {
    msgtype: 'm.text',
    body: original,
  });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username: viewer.username, password });
  await page.evaluate(() => localStorage.setItem('mindroom.threadColumn.layout', '"beside"'));
  await page.goto(`/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(rootId)}`);
  await leaveCompactView(page);
  const thread = page.getByTestId('thread-column');
  const link = thread.getByRole('link', { name: 'Show Members here', exact: true });
  const members = page.getByTestId('resizable-members-panel');
  const row = page.locator(`[data-message-id="${messageId}"]`);
  await expect(link).toBeVisible();
  await expect(thread).not.toHaveAttribute('data-filled', 'true');
  await expect(members).toHaveCount(0);
  await row.hover();
  await row.getByRole('button', { name: 'Edit Message', exact: true }).click();
  const editor = row.getByRole('textbox', { name: 'Edit Message', exact: true });
  const unsaved = 'Keep this unsaved room edit';
  await editor.fill(unsaved);
  await expect(editor).toHaveText(unsaved);

  await link.click();
  await expect(page.getByText('Finish or cancel your current work, then try again.')).toBeVisible();
  await expect(editor).toBeVisible();
  await expect(editor).toHaveText(unsaved);
  await expect(members).toHaveCount(0);
  await expect(thread).not.toHaveAttribute('data-filled', 'true');
  await row.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(row).toContainText(original);
  await link.click();
  await expect(members).toBeVisible();
  await expect(thread).toHaveAttribute('data-filled', 'true');
});

test('a Members link in destination-opened Pins closes the modal only on activation', async ({
  page,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const password = randomUUID();
  const viewer = await registerDisposableUser(`dest_pins_${randomUUID().slice(0, 8)}`, password);
  const roomId = await createRoom(HOMESERVER, viewer.accessToken, { name: 'Pinned destinations' });
  const membersHref = 'mindroom://ui/room/panel/members';
  const misleading = 'https://example.invalid/members';
  const pinnedId = await sendRoomMessage(HOMESERVER, viewer.accessToken, roomId, {
    msgtype: 'm.text',
    body: `[Show room members](${membersHref}) [${misleading}](${membersHref})`,
    format: 'org.matrix.custom.html',
    formatted_body: `<a href="${membersHref}">Show room members</a> <a href="${membersHref}">${misleading}</a>`,
  });
  await sendStateEvent(HOMESERVER, viewer.accessToken, roomId, 'm.room.pinned_events', '', {
    pinned: [pinnedId],
  });
  const pinsHref = 'mindroom://ui/room/dialog/pins';
  const openerId = await sendRoomMessage(HOMESERVER, viewer.accessToken, roomId, {
    msgtype: 'm.text',
    body: `[Show room pins](${pinsHref})`,
    format: 'org.matrix.custom.html',
    formatted_body: `<a href="${pinsHref}">Show room pins</a>`,
  });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username: viewer.username, password });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  await leaveCompactView(page);
  const sourceUrl = page.url();
  const openPins = page
    .locator(`[data-message-id="${openerId}"]`)
    .getByRole('link', { name: 'Show room pins', exact: true });
  const pins = page.getByRole('dialog', {
    name: 'Pinned Messages',
    exact: true,
    includeHidden: true,
  });
  const members = page.getByTestId('resizable-members-panel');
  const hideMembers = page.getByRole('button', { name: 'Hide Members', exact: true });
  const showMembers = page.getByRole('button', { name: 'Show Members', exact: true });
  const checkedLink = pins.getByRole('link', { name: misleading, exact: true });
  const confirmation = page.getByRole('dialog', { name: 'Open this link?', exact: true });

  // Wide rooms can start with Members already open.
  await expect(hideMembers.or(showMembers)).toBeVisible();
  if (await hideMembers.isVisible()) await hideMembers.click();
  await expect(showMembers).toBeVisible();
  await expect(members).toHaveCount(0);

  await openPins.click();
  await expect(pins).toHaveAttribute('aria-modal', 'true');
  await expect(members).toHaveCount(0);
  await checkedLink.click();
  await expect(confirmation).toContainText(membersHref);
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(pins).toBeVisible();
  await expect(members).toHaveCount(0);

  await pins.getByRole('link', { name: 'Show room members', exact: true }).click();
  await expect(pins).toHaveCount(0);
  await expect(members).toBeVisible();
  await hideMembers.click();
  await expect(members).toHaveCount(0);

  await openPins.click();
  await checkedLink.click();
  await confirmation.getByRole('button', { name: 'Open link', exact: true }).click();
  await expect(pins).toHaveCount(0);
  await expect(members).toBeVisible();
  await expect(page).toHaveURL(sourceUrl);
});

test('a Usage link keeps the room timeline reply and staged file on Back', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const password = randomUUID();
  const viewer = await registerDisposableUser(`dest_staged_${randomUUID().slice(0, 8)}`, password);
  const roomId = await createRoom(HOMESERVER, viewer.accessToken, { name: 'Room draft' });
  const target = 'Reply to this room message';
  const targetId = await sendRoomMessage(HOMESERVER, viewer.accessToken, roomId, {
    msgtype: 'm.text',
    body: target,
  });
  const linkId = await sendRoomMessage(HOMESERVER, viewer.accessToken, roomId, {
    msgtype: 'm.text',
    body: `[Read Usage](${usageHref})`,
    format: 'org.matrix.custom.html',
    formatted_body: `<a href="${usageHref}">Read Usage</a>`,
  });
  const sends: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'PUT' && request.url().includes('/send/m.room.message/'))
      sends.push(request.url());
  });

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1280, height: 900 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username: viewer.username, password });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  await leaveCompactView(page);
  const row = page.locator(`[data-message-id="${targetId}"]`);
  const link = page
    .locator(`[data-message-id="${linkId}"]`)
    .getByRole('link', { name: 'Read Usage', exact: true });
  await expect(link).toBeVisible();
  const sourceUrl = page.url();
  expect(new URL(sourceUrl).searchParams.has('threadId')).toBe(false);
  await row.hover();
  await row.getByRole('button', { name: 'Reply', exact: true }).click();
  const footer = page.locator('[data-footer-of="room"]');
  const quote = footer.getByText(target, { exact: true });
  const cancelReply = footer.getByRole('button', { name: 'Cancel reply', exact: true });
  await expect(cancelReply).toBeVisible();
  await expect(quote).toBeVisible();
  const filename = 'room-draft-notes.txt';
  await setComposerFiles(
    page,
    { name: filename, mimeType: 'text/plain', buffer: Buffer.from('Notes to keep') },
    footer
  );
  const file = footer.getByTitle(filename, { exact: true });
  await expect(file).toBeVisible();

  await link.click();
  await expect(page).toHaveURL(new URL('/usage/', sourceUrl).href);
  await page.goBack();
  await expect(page).toHaveURL(sourceUrl);
  await expect(cancelReply).toBeVisible();
  await expect(quote).toBeVisible();
  await expect(file).toBeVisible();
  expect(sends).toEqual([]);
});

test.describe('phone section destinations', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('reselecting Threads closes the phone drawer on the same URL', async ({ page }) => {
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
    const password = randomUUID();
    const viewer = await registerDisposableUser(`dest_threads_${randomUUID().slice(0, 8)}`, password);
    await setAccountData(HOMESERVER, viewer.accessToken, viewer.userId, 'io.mindroom.settings', {
      showThreadsInSidebar: true,
      tourOffered: true,
    });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await loginWithPassword(page, { homeserver: HOMESERVER, username: viewer.username, password });
    await page.goto('/home/');

    const menu = page.locator('[data-phone-top-bar]').getByRole('button', { name: 'Navigation' });
    const drawer = page.locator('#phone-nav-drawer');
    const threads = drawer
      .getByRole('navigation', { name: 'Main', exact: true })
      .getByRole('button', { name: 'Threads', exact: true });
    await threads.tap();
    await expect(page).toHaveURL(/\/threads\/$/);
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
    const threadsUrl = page.url();

    await menu.tap();
    await expect(menu).toHaveAttribute('aria-expanded', 'true');
    await threads.tap();
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
    await expect(drawer).not.toHaveAttribute('data-open');
    await expect(page).toHaveURL(threadsUrl);
  });

  test('Connections overview keeps one Back to chat and the phone navigation menu', async ({
    page,
  }) => {
    test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
    const password = randomUUID();
    const viewer = await registerDisposableUser(`dest_conn_${randomUUID().slice(0, 8)}`, password);
    const { roomId, rootId } = await createThreadFixture(HOMESERVER, viewer.accessToken, {
      name: 'Connections link source',
      rootBody: 'Return to this thread',
      replyBody: 'The conversation to return to',
    });
    const href = 'mindroom://ui/connections/overview';
    const linkText = 'Open Connections here';
    const eventId = await sendRoomMessage(HOMESERVER, viewer.accessToken, roomId, {
      msgtype: 'm.text',
      body: `[${linkText}](${href})`,
      format: 'org.matrix.custom.html',
      formatted_body: `<a href="${href}">${linkText}</a>`,
      ...threadRelation(rootId),
    });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await loginWithPassword(page, { homeserver: HOMESERVER, username: viewer.username, password });
    await page.goto(`/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(rootId)}`);
    const link = page.locator(`[data-message-id="${eventId}"]`).getByRole('link', { name: linkText });
    await expect(link).toBeVisible();
    const sourceUrl = page.url();

    await link.tap();
    await expect(page).toHaveURL(/\/manage-connections\/\?view=overview$/);
    const overviewUrl = page.url();
    await expect(page.getByText(/Choose and save a trusted MindRoom server/)).toBeVisible();
    const back = page.getByRole('button', { name: 'Back to chat', exact: true });
    const topBar = page.locator('[data-phone-top-bar]');
    const menu = topBar.getByRole('button', { name: 'Navigation', exact: true });
    await expect(back).toHaveCount(1);
    await expect(back).toBeVisible();
    await expect(topBar.getByRole('button', { name: 'Back', exact: true })).toHaveCount(0);
    await expect(menu).toBeVisible();
    await menu.tap();
    await expect(menu).toHaveAttribute('aria-expanded', 'true');
    await menu.tap();
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#phone-nav-drawer')).not.toHaveAttribute('data-open');
    await expect(page).toHaveURL(overviewUrl);
    await back.tap();
    await expect(page).toHaveURL(sourceUrl);
    await expect(link).toBeVisible();
  });

  for (const [destination, listName] of [
    ['home', 'Home'],
    ['direct', 'Direct Messages'],
  ] as const) {
    test(`opens ${listName} inline from a message or cold link, not on ordinary entry`, async ({
      page,
    }) => {
      test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
      const password = randomUUID();
      const suffix = randomUUID().slice(0, 8);
      const viewer = await registerDisposableUser(`dest_section_${suffix}`, password);
      const sourceName = 'Section link source';
      const sourceId = await createRoom(HOMESERVER, viewer.accessToken, { name: sourceName });
      let targetRoomId = sourceId;
      if (destination === 'direct') {
        const other = await registerDisposableUser(`dest_contact_${suffix}`, password);
        const dmId = await createPrivateRoom(HOMESERVER, viewer.accessToken, {
          name: 'Section destination DM',
          invite: [other.userId],
          isDirect: true,
        });
        await joinRoom(HOMESERVER, other.accessToken, dmId);
        await setDirectAccountData(HOMESERVER, viewer.accessToken, viewer.userId, other.userId, dmId);
        targetRoomId = dmId;
      }
      const href = `mindroom://ui/page/${destination}`;
      const linkText = `Open ${listName} here`;
      const eventId = await sendRoomMessage(HOMESERVER, viewer.accessToken, sourceId, {
        msgtype: 'm.text',
        body: `[${linkText}](${href})`,
        format: 'org.matrix.custom.html',
        formatted_body: `<a href="${href}">${linkText}</a>`,
      });
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await loginWithPassword(page, { homeserver: HOMESERVER, username: viewer.username, password });
      await page.goto('/home/');
      const drawer = page.locator('#phone-nav-drawer');
      await drawer.getByRole('link', { name: sourceName, exact: true }).tap();
      const message = page.locator(`[data-message-id="${eventId}"]`);
      await expect(message).toBeVisible();
      const sourceUrl = page.url();
      const composer = page.locator('[data-editable-name="RoomInput"]');
      const draft = 'Unsent in the source room';
      await composer.fill(draft);

      const topBar = page.locator('[data-phone-top-bar]');
      const back = topBar.getByRole('button', { name: 'Back', exact: true });
      const menu = topBar.getByRole('button', { name: 'Navigation', exact: true });
      const inline = page.getByRole('main').getByRole('navigation', { name: listName, exact: true });
      const targetRow = (list: typeof inline) =>
        list.getByRole('link').and(
          page.locator(`a[href*="${encodeURIComponent(targetRoomId)}"], a[href*="${targetRoomId}"]`)
        );
      const expectInlineList = async () => {
        await expect(page).toHaveURL((url) => url.pathname === `/${destination}/`);
        await expect(targetRow(inline)).toBeVisible();
        await expect
          .poll(() =>
            inline.evaluate((nav) => {
              const main = nav.closest('main');
              return main
                ? Math.abs(main.getBoundingClientRect().width - nav.getBoundingClientRect().width)
                : Infinity;
            })
          )
          .toBeLessThan(1);
        await expect(page.locator(`nav[aria-label="${listName}"]`)).toHaveCount(1);
        await expect(drawer).not.toHaveAttribute('data-open');
      };

      await message.getByRole('link', { name: linkText }).tap();
      await expectInlineList();
      await back.tap();
      await expect(page).toHaveURL(sourceUrl);
      await expect(composer).toContainText(draft);

      await page.goto(`/ui/page/${destination}`);
      await expectInlineList();
      await expect(back).toHaveCount(0);
      await expect(menu).toHaveAttribute('aria-expanded', 'false');
      // Opening the menu on a cold visit still offers the rail, with no second copy of the list.
      await menu.tap();
      await expect(menu).toHaveAttribute('aria-expanded', 'true');
      await expect(drawer.getByRole('navigation', { name: listName, exact: true })).toHaveCount(0);

      // Drive ordinary navigation from another page, not a reload of the cold history entry.
      await page.goto(sourceUrl);
      await expect(message).toBeVisible();
      await menu.tap();
      await drawer
        .getByRole('navigation', { name: 'Main', exact: true })
        .getByRole('button', { name: listName, exact: true })
        .tap();
      await expect(page).toHaveURL((url) => url.pathname === `/${destination}/`);
      await expect(menu).toHaveAttribute('aria-expanded', 'true');
      await expect(inline).toHaveCount(0);
      await expect(
        targetRow(drawer.getByRole('navigation', { name: listName, exact: true }))
      ).toBeVisible();
    });
  }
});

const swipeBack = async (page: Page) => {
  await page.locator('[data-phone-page]').evaluate((target) => {
    const dispatch = (type: string, x: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const point = [{ identifier: 1, clientX: x, clientY: 420 }];
      Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : point });
      Object.defineProperty(event, 'changedTouches', { value: point });
      target.dispatchEvent(event);
    };
    dispatch('touchstart', 6);
    dispatch('touchmove', 280);
    dispatch('touchend', 280);
  });
};

test('iOS WebKit returns from a destination to the exact thread and keeps the drawer closed', async ({
  baseURL,
}) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  const password = randomUUID();
  const viewer = await registerDisposableUser(`dest_ios_${randomUUID().slice(0, 8)}`, password);
  const thread = await createThreadFixture(HOMESERVER, viewer.accessToken, {
    name: 'Destination return on iOS',
    rootBody: 'Read at another page',
    replyBody: 'Keep a draft in this thread',
  });
  const links = [
    ['Read Activity', 'mindroom://ui/page/activity'],
    ['Open Create room', 'mindroom://ui/page/create-room'],
  ];
  const eventId = await sendRoomMessage(HOMESERVER, viewer.accessToken, thread.roomId, {
    msgtype: 'm.text',
    body: links.map(([label, href]) => `[${label}](${href})`).join('\n'),
    format: 'org.matrix.custom.html',
    formatted_body: links.map(([label, href]) => `<p><a href="${href}">${label}</a></p>`).join(''),
    ...threadRelation(thread.rootId),
  });
  await onWebKitPage(
    { ...devices['iPhone 13'], baseURL, permissions: [], reducedMotion: 'reduce' },
    async (page) => {
      await loginWithPassword(page, { homeserver: HOMESERVER, username: viewer.username, password });
      // Exercise Capacitor's iOS navigation path inside WebKit, not just a narrow web viewport.
      await page.addInitScript(() => {
        const win = window as unknown as Record<string, unknown>;
        win.CapacitorCustomPlatform = { name: 'ios', plugins: {} };
        win.Capacitor = {
          PluginHeaders: [],
          nativeCallback: () => '1',
          nativePromise: () => Promise.resolve({}),
        };
      });
      await page.goto(
        `/home/${encodeURIComponent(thread.roomId)}?threadId=${encodeURIComponent(thread.rootId)}`
      );
      expect(
        await page.evaluate(
          () => (window as { Capacitor?: { getPlatform?: () => string } }).Capacitor?.getPlatform?.()
        )
      ).toBe('ios');
      const message = page.locator(`[data-message-id="${eventId}"]`);
      await expect(message).toBeVisible();
      const threadUrl = page.url();
      const draft = 'Unsent in the original thread';
      const composer = page.getByTestId('thread-column').locator('[data-editable-name="RoomInput"]');
      await composer.fill(draft);
      const back = page.getByRole('button', { name: 'Back', exact: true });
      const drawer = page.locator('#phone-nav-drawer');
      const expectSource = async () => {
        await expect(page).toHaveURL(threadUrl);
        await expect(drawer).not.toHaveAttribute('data-open');
        await expect(composer).toContainText(draft);
      };

      await message.getByRole('link', { name: 'Open Create room' }).tap();
      await expect(page).toHaveURL(/\/home\/create\/$/);
      await expect(back).toHaveCount(1);
      await back.tap();
      await expectSource();

      await message.getByRole('link', { name: 'Read Activity' }).tap();
      await expect(page).toHaveURL(/\/activity\/$/);
      await expect(drawer).not.toHaveAttribute('data-open');
      const saved = page.getByRole('tab', { name: 'Saved', exact: true });
      await expect(saved).toBeVisible();
      await saved.tap();
      await expect(page).toHaveURL(/\/activity\/\?tab=saved$/);
      await expect(saved).toHaveAttribute('aria-selected', 'true');
      await expect(drawer).not.toHaveAttribute('data-open');
      await swipeBack(page);
      await expectSource();

      await page.goForward();
      await expect(page).toHaveURL(/\/activity\/\?tab=saved$/);
      await expect(saved).toHaveAttribute('aria-selected', 'true');
      await expect(drawer).not.toHaveAttribute('data-open');
      await expect(back).toHaveCount(1);
      await back.tap();
      await expectSource();
    }
  );
});
