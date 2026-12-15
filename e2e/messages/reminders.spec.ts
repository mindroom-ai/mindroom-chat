import { expect, test, type Locator, type Page } from '@playwright/test';
import type {
  ReminderCreate,
  ReminderPatch,
  ReminderPublic,
} from '../../src/app/messages/reminders/api';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, sendRoomMessage, sendThreadInRoom } from '../helpers/matrix';
import { openMessageMenu } from '../helpers/messageMenu';

const PASSWORD = 'reminders-fixture-password';
const API = 'http://127.0.0.1:29589';
const TOP = 'Review the dispatch list';
const REPLY = 'Check the inventory totals';
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type',
  'Access-Control-Allow-Methods': 'OPTIONS, GET, POST, PATCH, DELETE',
};

async function mockReminders(page: Page, userId: string, botRoom: string) {
  const items = new Map<string, ReminderPublic>();
  const writes: Array<ReminderCreate | ReminderPatch> = [];
  let probes = 0;
  let supported = true;
  await page.route('**/config.json', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as { mindroom?: { computers?: object } };
    await route.fulfill({
      response,
      json: {
        ...config,
        mindroom: {
          ...config.mindroom,
          computers: { ...config.mindroom?.computers, apiUrl: API },
        },
      },
    });
  });
  await page.route(`${API}/**`, async (route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const json = (value: object, status = 200) =>
      route.fulfill({ headers: cors, json: value, status });
    if (method === 'OPTIONS') return route.fulfill({ headers: cors, status: 204 });
    if (url.pathname === '/api/client-sessions/health')
      return json({ status: 'ok', service: 'mindroom' });
    if (url.pathname === '/api/client-sessions')
      return json({
        session_token: 'fixture-reminders-session',
        user_id: userId,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
      });
    if (url.pathname === '/api/reminders') {
      if (method === 'GET' && url.searchParams.get('limit') === '1') probes += 1;
      if (!supported) return json({ detail: 'No such route' }, 404);
      if (method === 'POST') {
        const input = request.postDataJSON() as ReminderCreate;
        if (input.room_id !== botRoom)
          return json({ detail: 'No running MindRoom bot is in this room.' }, 503);
        writes.push(input);
        const item: ReminderPublic = {
          ...input,
          reminder_id: `rem-${items.size + 1}`,
          status: 'pending',
          thread_root_id: input.thread_root_id ?? null,
          note: input.note ?? null,
        };
        items.set(item.reminder_id, item);
        return json(item, 201);
      }
      const status = url.searchParams.get('status');
      const matching = [...items.values()].filter((item) => !status || item.status === status);
      matching.sort((a, b) => Date.parse(a.due_at) - Date.parse(b.due_at));
      return json({
        items: matching.slice(0, Number(url.searchParams.get('limit') ?? 50)),
        next_cursor: null,
      });
    }
    if (url.pathname.startsWith('/api/reminders/')) {
      const id = url.pathname.split('/').at(-1) ?? '';
      const item = items.get(id);
      if (!item) return json({ detail: 'Not found' }, 404);
      if (method === 'PATCH') {
        const patch = request.postDataJSON() as ReminderPatch;
        writes.push(patch);
        const updated = { ...item, ...patch };
        items.set(id, updated);
        return json(updated);
      }
      if (method === 'DELETE') {
        items.set(id, { ...item, status: 'cancelled' });
        return route.fulfill({ headers: cors, status: 204 });
      }
    }
    return route.fulfill({ headers: cors, status: 204 });
  });
  return {
    items,
    writes,
    probes: () => probes,
    disable: () => {
      supported = false;
    },
  };
}

const pathFor = (room: string, event?: string, root?: string) =>
  `/home/${encodeURIComponent(room)}${event ? `/${encodeURIComponent(event)}` : ''}${root ? `?threadId=${encodeURIComponent(root)}` : ''}`;
const rowFor = (page: Page, id: string) => page.locator(`[data-message-id="${id}"]`).first();
const activityBell = (page: Page) => page.getByRole('button', { name: /^Activity(?:,|$)/ });

async function fixture(page: Page) {
  const run = Date.now().toString(36);
  const viewer = await registerDisposableUser(`rem_${run}`, PASSWORD);
  const bot = await registerDisposableUser(`mindroom_rem_${run}`, PASSWORD);
  const room = await createRoom(HOMESERVER, viewer.accessToken, {
    name: 'Dispatch reminders',
    invite: [bot.userId],
  });
  await joinRoom(HOMESERVER, bot.accessToken, room);
  const { rootId, replyId } = await sendThreadInRoom(HOMESERVER, viewer.accessToken, room, {
    rootBody: 'Dispatch schedule',
    replyBody: REPLY,
  });
  const top = await sendRoomMessage(HOMESERVER, viewer.accessToken, room, {
    msgtype: 'm.text',
    body: TOP,
  });
  const humanRoom = await createRoom(HOMESERVER, viewer.accessToken, { name: 'Human notes' });
  const humanMessage = 'A note without an agent';
  const humanEvent = await sendRoomMessage(HOMESERVER, viewer.accessToken, humanRoom, {
    msgtype: 'm.text',
    body: humanMessage,
  });
  const backend = await mockReminders(page, viewer.userId, room);
  // The disposable homeserver has no TURN service; keep its unrelated SDK error out of this flow.
  await page.route('**/_matrix/client/v3/voip/turnServer', (route) =>
    route.fulfill({ json: { uris: [], ttl: 3600 } })
  );
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: viewer.username,
    password: PASSWORD,
  });
  await page.evaluate(
    (id) => localStorage.setItem(`roomViewMode:${id}`, JSON.stringify('threaded')),
    room
  );
  return { room, top, rootId, replyId, humanRoom, humanEvent, humanMessage, backend };
}

async function openReminder(page: Page, id: string, body: string) {
  const row = rowFor(page, id);
  await expect(row.getByText(body, { exact: true })).toBeVisible({ timeout: 30_000 });
  await openMessageMenu(page, row, body, false);
  await page.getByText('Remind me', { exact: true }).click();
  return page.getByRole('dialog', { name: 'Remind me' });
}

async function expectJump(page: Page, id: string, param: string, value: string) {
  await expect
    .poll(() => {
      const url = new URL(page.url());
      return [
        decodeURIComponent(url.pathname.split('/').filter(Boolean).at(-1) ?? ''),
        url.searchParams.get(param),
      ];
    })
    .toEqual([id, value]);
  await expect(rowFor(page, id)).toBeVisible();
}

const customTime = async (page: Page, days: number) =>
  page.evaluate((daysAhead) => {
    const date = new Date();
    date.setDate(date.getDate() + daysAhead);
    date.setHours(10, 15, 0, 0);
    return {
      day: new Intl.DateTimeFormat('en', { dateStyle: 'long' }).format(date),
      iso: date.toISOString(),
    };
  }, days);

const setReminderTime = async (dialog: Locator, day: string) => {
  await dialog.getByRole('button', { name: 'Reminder time' }).click();
  const picker = dialog.getByRole('dialog', { name: 'Reminder time' });
  await picker.getByRole('button', { name: day }).click();
  const time = picker.getByRole('textbox', { name: 'Time' });
  await time.fill('1015');
  await time.press('Enter');
  await expect(picker).toBeHidden();
  await expect(dialog.getByRole('button', { name: 'Reminder time' })).toBeFocused();
};

test.use({ viewport: { width: 1280, height: 850 }, serviceWorkers: 'block' });
test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

test('creates private reminders, edits over Activity, jumps to both sources, and cancels', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const { room, top, rootId, replyId, humanRoom, humanEvent, humanMessage, backend } =
    await fixture(page);
  await page.goto(pathFor(room));
  const preset = await openReminder(page, top, TOP);
  await preset.getByRole('button', { name: 'In 20 min' }).click();
  await preset.getByRole('textbox', { name: 'Note (optional)' }).fill('Pack the list');
  await preset.getByRole('button', { name: 'Save reminder' }).click();
  await expect(preset.getByRole('status')).toHaveText('Reminder set.');
  expect(backend.writes[0]).toMatchObject({ room_id: room, event_id: top, note: 'Pack the list' });
  await preset.getByRole('button', { name: 'Close' }).click();

  await page.goto(pathFor(room, replyId, rootId));
  const custom = await openReminder(page, replyId, REPLY);
  const time = await customTime(page, 2);
  const trigger = custom.getByRole('button', { name: 'Reminder time' });
  const picker = custom.getByRole('dialog', { name: 'Reminder time' });
  for (const outside of [false, true]) {
    await trigger.click();
    const input = picker.getByRole('textbox', { name: 'Time' });
    await input.fill('18');
    if (outside) await page.mouse.click(4, 4);
    else await input.press('Escape');
    await expect(picker).toBeHidden();
    await expect(custom).toBeVisible();
    await expect(trigger).toBeFocused();
  }
  await setReminderTime(custom, time.day);
  expect(backend.writes).toHaveLength(1);
  await custom.getByRole('textbox', { name: 'Note (optional)' }).fill('Bring the totals');
  await custom.getByRole('button', { name: 'Save reminder' }).click();
  await expect(custom.getByRole('status')).toHaveText('Reminder set.');
  expect(backend.writes[1]).toEqual({
    room_id: room,
    event_id: replyId,
    thread_root_id: rootId,
    note: 'Bring the totals',
    due_at: time.iso,
  });
  await custom.getByRole('button', { name: 'Close' }).click();

  await activityBell(page).click();
  const popover = page.getByRole('dialog', { name: 'Activity', exact: true });
  await popover.getByRole('tab', { name: 'Reminders, 2 pending' }).click();
  await expect(popover.getByRole('listitem')).toHaveCount(2);
  await expect(popover.getByRole('switch', { name: 'Unread' })).toBeHidden();
  const editOpener = popover
    .getByRole('listitem')
    .filter({ hasText: TOP })
    .getByRole('button', { name: 'Edit', exact: true });
  await editOpener.click();
  const edit = page.getByRole('dialog', { name: 'Edit reminder' });
  await expect(edit.getByRole('button', { name: 'Save reminder' })).toBeDisabled();
  await edit.getByRole('textbox', { name: 'Note (optional)' }).fill('');
  const rescheduled = await customTime(page, 3);
  await setReminderTime(edit, rescheduled.day);
  await edit.getByRole('button', { name: 'Save reminder' }).click();
  await expect(edit.getByRole('status')).toHaveText('Reminder updated.');
  expect(backend.writes[2]).toEqual({ note: null, due_at: rescheduled.iso });
  await edit.getByRole('button', { name: 'Close' }).click();
  await expect(editOpener).toBeFocused();
  await expect(popover.getByText('Pack the list')).toBeHidden();
  await popover.getByRole('button', { name: new RegExp(TOP) }).click();
  await expect(popover).toBeHidden();
  await expectJump(page, top, 'focusEvent', '1');

  const activity = page.getByRole('navigation', { name: 'Activity', exact: true });
  await activity.getByRole('tab', { name: 'Reminders, 2 pending' }).click();
  await activity.getByRole('button', { name: new RegExp(REPLY) }).click();
  await expectJump(page, replyId, 'threadId', rootId);
  const reply = activity.getByRole('listitem').filter({ hasText: REPLY });
  await reply.getByRole('button', { name: 'Cancel reminder' }).click();
  await expect(activity.getByRole('tab', { name: 'Reminders, 1 pending' })).toBeVisible();
  await expect(reply).toBeHidden();
  await activity.getByRole('button', { name: 'Cancelled', exact: true }).click();
  await expect(reply.getByText('Bring the totals')).toBeVisible();
  expect(backend.items.get('rem-2')?.status).toBe('cancelled');

  // On a phone the edit dialog is nested over a react-aria BottomSheet instead of a popover.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(pathFor(room));
  await activityBell(page).click();
  const sheet = page.getByRole('dialog', { name: 'Activity', exact: true });
  await sheet.getByRole('tab', { name: 'Reminders, 1 pending' }).click();
  await sheet.getByRole('button', { name: 'Edit', exact: true }).click();
  await edit.getByRole('button', { name: 'Reminder time' }).click();
  const phonePicker = edit.getByRole('dialog', { name: 'Reminder time' });
  await phonePicker.getByRole('textbox', { name: 'Time' }).press('Escape');
  await expect(phonePicker).toBeHidden();
  await expect(edit).toBeVisible();
  await edit.getByRole('textbox', { name: 'Note (optional)' }).fill('Phone follow-up');
  await edit.getByRole('button', { name: 'Save reminder' }).click();
  await expect(edit.getByRole('status')).toHaveText('Reminder updated.');
  await edit.getByRole('button', { name: 'Close' }).click();
  await expect(sheet.getByText('Phone follow-up')).toBeVisible();

  await test.step('human-only rooms can manage reminders but do not offer to create one', async () => {
    await page.setViewportSize({ width: 1280, height: 850 });
    await page.goto(pathFor(humanRoom));
    const row = rowFor(page, humanEvent);
    await expect(row.getByText(humanMessage, { exact: true })).toBeVisible({ timeout: 30_000 });
    await activityBell(page).click();
    const popover = page.getByRole('dialog', { name: 'Activity', exact: true });
    await popover.getByRole('tab', { name: 'Reminders, 1 pending' }).click();
    await expect(popover.getByText('Phone follow-up')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();

    const probes = backend.probes();
    await openMessageMenu(page, row, humanMessage, false);
    await expect(page.getByText('Save for later', { exact: true })).toBeVisible();
    await expect(page.getByText('Remind me', { exact: true })).toBeHidden();
    expect(backend.probes()).toBe(probes);
    await page.keyboard.press('Escape');
  });

  await test.step('a 404 probe hides reminders without application console errors', async () => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      // Native network diagnostics include the expected 404 and are not console.error calls.
      const browserNetworkLog =
        message.args().length === 0 && message.text().startsWith('Failed to load resource:');
      if (message.type() === 'error' && !browserNetworkLog) errors.push(message.text());
    });
    const previousProbes = backend.probes();
    backend.disable();
    await page.setViewportSize({ width: 1280, height: 850 });
    await page.goto(pathFor(room));
    const row = rowFor(page, top);
    await expect(row.getByText(TOP, { exact: true })).toBeVisible({ timeout: 30_000 });
    const probed = page.waitForResponse(
      (response) => response.url() === `${API}/api/reminders?limit=1` && response.status() === 404
    );
    await openMessageMenu(page, row, TOP, false);
    await probed;
    await expect(page.getByText('Save for later', { exact: true })).toBeVisible();
    await expect(page.getByText('Remind me', { exact: true })).toBeHidden();
    await page.keyboard.press('Escape');
    await activityBell(page).click();
    const popover = page.getByRole('dialog', { name: 'Activity', exact: true });
    await expect(popover.getByRole('tab', { name: 'Saved' })).toBeVisible();
    await expect(popover.getByRole('tab', { name: /^Reminders/ })).toBeHidden();
    expect(backend.probes()).toBe(previousProbes + 1);
    expect(errors).toEqual([]);
  });
});
