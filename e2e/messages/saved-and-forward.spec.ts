import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  joinRoom,
  matrixFetch,
  sendMessageEdit,
  sendRoomMessage,
  sendThreadInRoom,
  setDirectAccountData,
} from '../helpers/matrix';
import { openMessageMenu } from '../helpers/messageMenu';

const PASSWORD = 'saved-forward-test-password';
const TOP_LEVEL = 'Keep the packing list.';
const REPLY = 'The crane arrives on Friday.';
const sourceThreadBody = 'Dispatch schedule';
const targetThreadBody = 'Destination project thread';
const savedAccountType = 'io.mindroom.saved_messages';
const encode = encodeURIComponent;
const pathFor = (room: string, thread?: string, event?: string) =>
  `/home/${encode(room)}${event ? `/${encode(event)}` : ''}${thread ? `?threadId=${encode(thread)}` : ''}`;
const rowFor = (scope: Page | Locator, event: string) =>
  scope.locator(`[data-message-id="${event}"]`).first();

async function deliverForward(
  page: Page,
  dialog: Locator,
  destination: string,
  accessToken: string,
  send: () => Promise<void>
) {
  const received = page.waitForResponse(
    (res) =>
      res.request().method() === 'PUT' &&
      decodeURIComponent(new URL(res.url()).pathname).includes(
        `/rooms/${destination}/send/m.room.message/`
      ) &&
      res.ok()
  );
  await send();
  const { event_id: eventId } = (await (await received).json()) as { event_id: string };
  await expect(dialog).toBeHidden();
  const { content } = await matrixFetch<{ content: unknown }>(
    HOMESERVER,
    `/rooms/${encode(destination)}/event/${encode(eventId)}`,
    { accessToken }
  );
  return { eventId, content };
}

async function fixture(page: Page, run: string, withDestinations = false) {
  const suffix = `${run}_${Date.now().toString(36)}`;
  const viewer = await registerDisposableUser(`sf_viewer_${suffix}`, PASSWORD);
  const peer = await registerDisposableUser(`sf_peer_${suffix}`, PASSWORD);
  const room = await createRoom(HOMESERVER, viewer.accessToken, {
    name: 'Private dispatch',
    invite: [peer.userId],
  });
  await joinRoom(HOMESERVER, peer.accessToken, room);
  const root = await sendRoomMessage(HOMESERVER, peer.accessToken, room, {
    msgtype: 'm.text',
    body: sourceThreadBody,
  });
  const reply = await sendRoomMessage(HOMESERVER, peer.accessToken, room, {
    msgtype: 'm.text',
    body: `> <${peer.userId}> Private dispatch schedule\n\n${REPLY}`,
    format: 'org.matrix.custom.html',
    formatted_body: `<mx-reply><blockquote>Private dispatch schedule</blockquote></mx-reply><p>${REPLY}</p>`,
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: root,
      is_falling_back: true,
      'm.in_reply_to': { event_id: root },
    },
    'm.mentions': { user_ids: [peer.userId] },
    'io.mindroom.test_marker': { room_id: room },
  });
  const top = await sendRoomMessage(HOMESERVER, peer.accessToken, room, {
    msgtype: 'm.text',
    body: TOP_LEVEL,
  });
  const targets = withDestinations
    ? await (async () => {
        const target = await createRoom(HOMESERVER, viewer.accessToken, {
          name: 'Warehouse projects',
          invite: [peer.userId],
        });
        const direct = await createRoom(HOMESERVER, viewer.accessToken, {
          name: 'Dispatch colleague',
          invite: [peer.userId],
        });
        await Promise.all([
          joinRoom(HOMESERVER, peer.accessToken, target),
          joinRoom(HOMESERVER, peer.accessToken, direct),
        ]);
        await setDirectAccountData(
          HOMESERVER,
          viewer.accessToken,
          viewer.userId,
          peer.userId,
          direct
        );
        const thread = await sendThreadInRoom(HOMESERVER, peer.accessToken, target, {
          rootBody: targetThreadBody,
          replyBody: 'Destination existing reply',
        });
        // Keep the destination thread out of both sync and the background /threads page (30 roots).
        await Promise.all(
          Array.from({ length: 30 }, (_, index) =>
            sendThreadInRoom(HOMESERVER, peer.accessToken, target, {
              rootBody: `Newer project ${index + 1}`,
              replyBody: 'Project update',
            })
          )
        );
        return { target, direct, thread };
      })()
    : undefined;
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: viewer.username,
    password: PASSWORD,
  });
  await page.evaluate(
    (id) => localStorage.setItem(`roomViewMode:${id}`, JSON.stringify('threaded')),
    room
  );
  return { viewer, peer, room, root, reply, top, targets };
}

test.use({ viewport: { width: 1280, height: 850 } });
test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

test('saves privately, opens exact messages and threads from Activity, and removes with one click', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const { viewer, room, root, reply, top } = await fixture(page, 'saved');
  const rail = page.getByRole('navigation', { name: 'Main', exact: true });
  const bell = rail.getByRole('button', { name: /^Activity(?:,|$)/ });
  const save = async (id: string, body: string) => {
    const row = rowFor(page, id);
    await expect(row.getByText(body, { exact: true })).toBeVisible({ timeout: 30_000 });
    const height = (await row.boundingBox())?.height;
    await openMessageMenu(page, row, body, false);
    const saved = page.waitForResponse(
      (res) =>
        res.request().method() === 'PUT' &&
        res.url().endsWith(`/account_data/${savedAccountType}`) &&
        res.ok()
    );
    await page.getByText('Save for later', { exact: true }).click();
    await saved;
    await expect(row.getByRole('img', { name: 'Saved for later' })).toBeVisible();
    expect((await row.boundingBox())?.height).toBe(height);
  };
  await page.goto(pathFor(room));
  await expect(bell).toBeVisible();
  const before = await bell.getAttribute('aria-label');
  await save(top, TOP_LEVEL);
  await expect(bell).toHaveAttribute('aria-label', before!);
  await page.goto(pathFor(room, root, reply));
  await save(reply, REPLY);
  const accountPath = `/user/${encode(viewer.userId)}/account_data/${savedAccountType}`;
  const savedData = () =>
    matrixFetch<unknown>(HOMESERVER, accountPath, { accessToken: viewer.accessToken });
  expect(await savedData()).toEqual({
    version: 1,
    items: [
      { room_id: room, event_id: reply, thread_root_id: root, saved_at: expect.any(Number) },
      { room_id: room, event_id: top, saved_at: expect.any(Number) },
    ],
  });

  await bell.click();
  const popover = page.getByRole('dialog', { name: 'Activity', exact: true });
  await popover.getByRole('tab', { name: 'Saved', exact: true }).click();
  await expect(popover.getByRole('tab', { name: 'Saved' })).toHaveText('Saved');
  await expect(popover.getByRole('switch', { name: 'Unread' })).toBeHidden();
  await expect(popover.getByRole('button', { name: 'Mark all read' })).toBeHidden();
  await popover.getByRole('button', { name: new RegExp(TOP_LEVEL) }).click();
  await expect(popover).toBeHidden();
  await expect(page).toHaveURL(
    new RegExp(`/activity/[^/]+/${encode(top).replaceAll('.', '\\.')}/?\\?focusEvent=1$`)
  );
  await expect(rowFor(page, top)).toBeVisible();

  const list = page.getByRole('navigation', { name: 'Activity', exact: true });
  await list.getByRole('tab', { name: 'All', exact: true }).click();
  await list.getByRole('button', { name: 'Mark all read', exact: true }).click();
  // Open from the Activity index, so the banner's Back goes to the room, not a prior room entry.
  await page.goto('/activity/?tab=saved');
  const savedTab = list.getByRole('tab', { name: 'Saved', exact: true });
  await expect(savedTab).toHaveAttribute('aria-selected', 'true');
  await expect(list.getByRole('listitem')).toHaveCount(2);
  await list.getByRole('button', { name: new RegExp(REPLY) }).click();
  const activityLocation = () => {
    const { pathname, searchParams } = new URL(page.url());
    return {
      segments: pathname.split('/').filter(Boolean).map(decodeURIComponent),
      params: Object.fromEntries(searchParams),
    };
  };
  await expect.poll(activityLocation).toEqual({
    segments: ['activity', room, reply],
    params: { threadId: root },
  });
  await expect(savedTab).toHaveAttribute('aria-selected', 'true');
  const replyInThread = rowFor(page.getByTestId('thread-column'), reply);
  await expect(replyInThread.getByText(REPLY, { exact: true })).toBeVisible();
  await list
    .getByRole('listitem')
    .filter({ hasText: REPLY })
    .getByRole('button', { name: 'Remove', exact: true })
    .click();
  await expect(replyInThread.getByRole('img', { name: 'Saved for later' })).toBeHidden();
  await expect(list.getByRole('listitem')).toHaveCount(1);
  await expect.poll(savedData).toEqual({
    version: 1,
    items: [{ room_id: room, event_id: top, saved_at: expect.any(Number) }],
  });

  const banner = page.locator('[data-thread-context-banner]');
  await banner.getByRole('button', { name: 'Back', exact: true }).click();
  await expect.poll(activityLocation).toEqual({
    segments: ['activity', room, root],
    params: { focusEvent: '1' },
  });
  await expect(banner).toHaveCount(0);
  await expect(savedTab).toHaveAttribute('aria-selected', 'true');

  // Open a thread from the room itself. Changing tabs must not replace its history entry.
  await page.goto(`/activity/${encode(room)}`);
  const allTab = list.getByRole('tab', { name: 'All', exact: true });
  await expect(allTab).toHaveAttribute('aria-selected', 'true');
  await rowFor(page, root)
    .getByRole('button', { name: /1 reply/i })
    .click();
  const threadUrl = { segments: ['activity', room], params: { threadId: root } };
  await expect.poll(activityLocation).toEqual(threadUrl);
  await savedTab.click();
  await expect(savedTab).toHaveAttribute('aria-selected', 'true');
  expect(activityLocation()).toEqual(threadUrl);
  await banner.getByRole('button', { name: 'Back', exact: true }).click();
  await expect.poll(activityLocation).toEqual({ segments: ['activity', room], params: {} });
  await expect(banner).toHaveCount(0);
  await expect(savedTab).toHaveAttribute('aria-selected', 'true');
});

test('forwards cleanly to a cold room thread, a room timeline, and a DM', async ({
  page,
  context,
}) => {
  test.setTimeout(150_000);
  const { room, root, reply, peer, viewer, targets } = await fixture(page, 'forward', true);
  const { target, direct, thread } = targets!;
  await page.goto(pathFor(room, root, reply));
  const message = rowFor(page, reply);
  await expect(message).toContainText(REPLY, { timeout: 30_000 });
  const forward = async (
    destination: string,
    name: RegExp,
    group: string,
    threadId?: string,
    note?: string,
    includeSource?: boolean
  ) => {
    await openMessageMenu(page, message, REPLY, false);
    await page.getByText('Forward', { exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Forward message' });
    await expect(dialog).toBeVisible();
    await expect(page.getByRole('menu')).toBeHidden();
    await dialog.getByRole('button', { name, exact: false }).click();
    await expect(
      dialog.getByRole('region', { name: group }).getByRole('button', { name })
    ).toHaveAttribute('aria-pressed', 'true');
    const sameRoom = destination === room;
    const picker = dialog.getByRole('button', { name: 'Send to' });
    await expect(picker).toHaveText('Room timeline');
    if (threadId) {
      const title = sameRoom ? sourceThreadBody : targetThreadBody;
      await picker.click();
      const option = page
        .getByRole('menu', { name: 'Send to' })
        .getByRole('menuitemradio', { name: title, exact: true });
      await option.click({ timeout: 30_000 });
      await expect(picker).toHaveText(title);
    }
    const sourceLink = dialog.getByRole('switch', { name: 'Include source link' });
    await expect(sourceLink).toHaveAttribute('aria-checked', String(sameRoom));
    if (includeSource !== undefined && sameRoom !== includeSource) {
      await sourceLink.click();
    }
    if (note) await dialog.getByRole('textbox', { name: 'Add a note (optional)' }).fill(note);
    const { eventId, content } = await deliverForward(
      page,
      dialog,
      destination,
      peer.accessToken,
      () => dialog.getByRole('button', { name: 'Send', exact: true }).click()
    );
    expect(content).toEqual({
      msgtype: 'm.text',
      body: note ? `${note}\n\n> ${REPLY}` : `> ${REPLY}`,
      format: 'org.matrix.custom.html',
      formatted_body: `${note ? '<p>Delivery &amp; dispatch</p>' : ''}<blockquote><p>${REPLY}</p></blockquote>`,
      'm.mentions': {},
      'io.mindroom.exact_mentions': true,
      ...((includeSource ?? sameRoom) && {
        'io.mindroom.forward_source': { room_id: room, event_id: reply, thread_root_id: root },
      }),
      ...(threadId && {
        'm.relates_to': {
          rel_type: 'm.thread',
          event_id: threadId,
          is_falling_back: true,
          'm.in_reply_to': { event_id: threadId },
        },
      }),
    });
    return eventId;
  };
  const linkedEvent = await forward(
    target,
    /Warehouse projects/,
    'Rooms',
    thread.rootId,
    undefined,
    true
  );
  await forward(target, /Warehouse projects/, 'Rooms', undefined, 'Delivery & dispatch');
  await forward(direct, /Dispatch colleague/, 'Direct messages');
  await forward(room, /Private dispatch/, 'Rooms', root);

  await page.goto(pathFor(target, thread.rootId, linkedEvent));
  const forwarded = rowFor(page.getByTestId('thread-column'), linkedEvent);
  const link = forwarded.getByRole('button', { name: 'Forwarded from Private dispatch' });
  await expect(forwarded.getByText(REPLY, { exact: true })).toBeVisible();
  const edited = `> ${REPLY}\n\nNote after forwarding.`;
  await sendMessageEdit(HOMESERVER, viewer.accessToken, target, linkedEvent, edited);
  await expect(forwarded).toContainText('Note after forwarding.');
  await link.click();
  await expect
    .poll(() => {
      const { pathname, searchParams } = new URL(page.url());
      const [sourceRoom, event] = pathname
        .split('/')
        .filter(Boolean)
        .slice(-2)
        .map(decodeURIComponent);
      return { room: sourceRoom, event, thread: searchParams.get('threadId') };
    })
    .toEqual({ room, event: reply, thread: root });
  await expect(rowFor(page.getByTestId('thread-column'), reply)).toContainText(REPLY);

  await page.goto(pathFor(target, thread.rootId, linkedEvent));
  await expect(link).toBeVisible();
  await matrixFetch(HOMESERVER, `/rooms/${encode(room)}/leave`, {
    method: 'POST',
    accessToken: viewer.accessToken,
    body: '{}',
  });
  await expect(forwarded.getByText('Forwarded message', { exact: true })).toBeVisible();
  await expect(link).toHaveCount(0);
  await expect(forwarded).toContainText(REPLY);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await openMessageMenu(page, forwarded, 'Note after forwarding.', false);
  await page.getByRole('menuitem', { name: 'Copy Text', exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(edited);
});

test('jumps back to an already selected source after scrolling away in the thread', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const { room, root, reply, peer, viewer } = await fixture(page, 'forward_repeat');
  const relation = { rel_type: 'm.thread', event_id: root };
  await Promise.all(
    Array.from({ length: 24 }, (_, index) =>
      sendRoomMessage(HOMESERVER, peer.accessToken, room, {
        msgtype: 'm.text',
        body: `Checklist item ${index + 1}\nInspect the equipment\nRecord the result`,
        'm.relates_to': relation,
      })
    )
  );
  const forwarded = await sendRoomMessage(HOMESERVER, viewer.accessToken, room, {
    msgtype: 'm.text',
    body: `> ${REPLY}`,
    'm.relates_to': relation,
    'io.mindroom.forward_source': { room_id: room, event_id: reply, thread_root_id: root },
  });
  await page.goto(pathFor(room, root, forwarded));
  const thread = page.getByTestId('thread-column');
  const link = rowFor(thread, forwarded).getByRole('button', {
    name: 'Forwarded from Private dispatch',
  });
  const source = rowFor(thread, reply);
  const isSourceRoute = (url: URL) => {
    const [, , sourceRoom, sourceEvent] = url.pathname.split('/').map(decodeURIComponent);
    return (
      sourceRoom === room && sourceEvent === reply && url.searchParams.get('threadId') === root
    );
  };
  await link.click();
  await expect(page).toHaveURL(isSourceRoute);
  await expect(source).toBeInViewport();

  // The address still points to the source, but the reader is back at the forwarded copy.
  const scroller = thread.locator('[data-thread-header-scroller]');
  await expect(async () => {
    await scroller.evaluate((element) => element.scrollTo({ top: element.scrollHeight }));
    await expect(link).toBeInViewport({ timeout: 1_000 });
    await expect(source).not.toBeInViewport({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await expect(page).toHaveURL(isSourceRoute);
  await link.click();
  await expect(source).toBeInViewport();
  await expect(page).toHaveURL(isSourceRoute);
});

test.describe('Forward on a short touch viewport', () => {
  test.use({ viewport: { width: 667, height: 320 }, hasTouch: true });

  for (const pageZoom of [100, 125]) {
    test(`keeps destinations and agent options reachable at ${pageZoom}% Page Zoom`, async ({
      page,
    }) => {
      await seedSettings(page, { pageZoom });
      const { viewer, peer, room } = await fixture(page, 'forward_short');
      const agent = await registerDisposableUser(
        `mindroom_sf_${Date.now().toString(36)}`,
        PASSWORD
      );
      const [target] = await Promise.all([
        createRoom(HOMESERVER, viewer.accessToken, { name: 'Field notes', invite: [agent.userId] }),
        createRoom(HOMESERVER, viewer.accessToken, { name: 'Spare notebook' }),
      ]);
      await joinRoom(HOMESERVER, agent.accessToken, target);
      const body = 'Morning survey\nAfternoon walk\nEvening report';
      const event = await sendRoomMessage(HOMESERVER, peer.accessToken, room, {
        msgtype: 'm.text',
        body,
      });
      await page.goto(pathFor(room));
      await expect(page.locator('html')).toHaveCSS('font-size', `${(16 * pageZoom) / 100}px`);
      const message = rowFor(page, event);
      await expect(message).toContainText('Morning survey', { timeout: 30_000 });
      await openMessageMenu(page, message, 'Morning survey', true);
      await page.getByRole('menuitem', { name: 'Forward', exact: true }).tap();
      const dialog = page.getByRole('dialog', { name: 'Forward message' });
      const preview = dialog.getByLabel('Message to forward');
      await expect(preview).toHaveText(body);

      const selectDestination = async (name: string) => {
        const button = dialog.getByRole('button', { name, exact: true });
        await button.tap();
        await expect(button).toHaveAttribute('aria-pressed', 'true');
      };
      const selectTimeline = async () => {
        await dialog.getByRole('button', { name: 'Send to' }).tap();
        const menu = page.getByRole('menu', { name: 'Send to' });
        const timeline = menu.getByRole('menuitemradio', { name: 'Room timeline', checked: true });
        await expect(timeline).toBeInViewport({ ratio: 1 });
        await timeline.tap();
        await expect(menu).toBeHidden();
      };
      const send = dialog.getByRole('button', { name: 'Send', exact: true });
      const sourceLink = dialog.getByRole('switch', { name: 'Include source link' });
      const disclosureText =
        /shares the source room and message IDs.*even people who don't have access/;
      const disclosure = dialog.getByText(disclosureText);
      const warning = dialog.getByText('This message is too large to forward as one event.');
      const expectPinnedFooter = async ({ overflow = false, sourceLinkOn = false } = {}) => {
        await expect(send).toBeInViewport({ ratio: 1 });
        if (overflow) await expect(warning).toBeInViewport({ ratio: 1 });
        else await expect(warning).toBeHidden();
        await expect(sourceLink).toHaveAttribute('aria-checked', String(sourceLinkOn));
        if (sourceLinkOn) await expect(disclosure).toBeInViewport({ ratio: 1 });
      };
      const consentLabel = 'Allow agents in this destination to respond';
      const consent = dialog.getByRole('checkbox', { name: consentLabel });
      const consentText = dialog.getByText(consentLabel, { exact: true });
      const note = dialog.getByRole('textbox', { name: 'Add a note (optional)' });

      const rooms = dialog.getByRole('region', { name: 'Rooms' });
      await expect(rooms.getByRole('button')).toHaveCount(3);
      expect(
        await rooms.evaluate((region) => {
          const list = region.closest('[data-y-scrollbar-width]');
          return list && list.scrollHeight - list.clientHeight;
        })
      ).toBe(0);

      await selectDestination('Field notes');
      await expectPinnedFooter();
      await selectDestination('Spare notebook');
      await selectDestination('Field notes');
      await selectTimeline();
      await expect(sourceLink).toHaveAttribute('aria-checked', 'false');
      // Leave room below the switch for its disclosure inside the scrolling body.
      await sourceLink.evaluate((element) => element.scrollIntoView({ block: 'start' }));
      await expect(sourceLink).toBeInViewport({ ratio: 1 });
      await expect(disclosure).toBeInViewport({ ratio: 1 });
      const belowSwitch = sourceLink.locator('xpath=../following-sibling::*[1]');
      await expect(belowSwitch).toHaveText(disclosureText);
      await expect(sourceLink).toHaveAccessibleDescription(disclosureText);
      await expect(consent).not.toBeChecked();
      await sourceLink.tap();
      await expectPinnedFooter({ sourceLinkOn: true });
      await expect(send).toBeDisabled();
      await consentText.tap();
      await expect(consent).toBeChecked();
      await expect(send).toBeEnabled();
      await expect(preview).not.toBeInViewport();

      await note.scrollIntoViewIfNeeded();
      await expect(note).toBeInViewport({ ratio: 1 });
      await note.fill('x'.repeat(41_000));
      await expect(send).toBeDisabled();
      await expectPinnedFooter({ overflow: true, sourceLinkOn: true });
      // Change destinations in both directions while the size warning stays pinned.
      await selectDestination('Spare notebook');
      await expectPinnedFooter({ overflow: true });
      await selectDestination('Field notes');
      await selectTimeline();
      await expect(sourceLink).toHaveAttribute('aria-checked', 'false');
      await sourceLink.tap();
      await expectPinnedFooter({ overflow: true, sourceLinkOn: true });
      await expect(consent).not.toBeChecked();
      await consentText.tap();
      await expect(consent).toBeChecked();
      await expectPinnedFooter({ overflow: true, sourceLinkOn: true });
      await expect(preview).not.toBeInViewport();
      await note.tap();
      await note.clear();
      await expect(send).toBeEnabled();
      // Put the note at the bottom of the scroll area so the switch is out of view.
      await note.evaluate((element) => element.scrollIntoView({ block: 'end' }));
      await expect(sourceLink).not.toBeInViewport();
      await expectPinnedFooter({ sourceLinkOn: true });
      const { content } = await deliverForward(page, dialog, target, viewer.accessToken, () =>
        send.tap()
      );
      expect(content).toMatchObject({
        body: '> Morning survey\n> Afternoon walk\n> Evening report',
        'io.mindroom.forward_source': { room_id: room, event_id: event },
      });
    });
  }
});

test.describe('Forward with many destinations', () => {
  for (const { width, height, phone } of [
    { width: 1280, height: 800, phone: false },
    { width: 390, height: 844, phone: true },
  ]) {
    test.describe(`${width}×${height}`, () => {
      test.use({ viewport: { width, height }, hasTouch: phone });

      test('keeps options in view without scrolling through 30 destinations', async ({ page }) => {
        test.setTimeout(90_000);
        const { viewer, room, top } = await fixture(page, 'forward_many');
        await Promise.all(
          Array.from({ length: 29 }, (_, index) =>
            createRoom(HOMESERVER, viewer.accessToken, { name: `Project ${index + 1}` })
          )
        );
        await page.goto(pathFor(room));
        const message = rowFor(page, top);
        await expect(message).toContainText(TOP_LEVEL, { timeout: 30_000 });
        await openMessageMenu(page, message, TOP_LEVEL, phone);
        await page.getByRole('menuitem', { name: 'Forward', exact: true }).click();
        const dialog = page.getByRole('dialog', { name: 'Forward message' });
        const destinations = dialog.getByRole('region', { name: 'Rooms' }).getByRole('button');
        const picker = dialog.getByRole('button', { name: 'Send to' });
        const note = dialog.getByRole('textbox', { name: 'Add a note (optional)' });
        await expect(destinations).toHaveCount(30);
        await destinations.first().click();
        await expect(destinations.last()).not.toBeInViewport();
        await expect(picker).toBeInViewport({ ratio: 1 });
        await expect(note).toBeInViewport({ ratio: 1 });
        await destinations.last().click();
        await expect(destinations.last()).toHaveAttribute('aria-pressed', 'true');
        await expect(note).toBeInViewport({ ratio: 1 });
      });
    });
  }
});
