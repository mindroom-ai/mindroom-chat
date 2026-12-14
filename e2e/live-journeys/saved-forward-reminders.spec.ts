import type { Page } from '@playwright/test';
import {
  createAgentRoom,
  expect,
  scrollHomeToRoom,
  sendFromComposer,
  test,
  uniqueWord,
} from '../helpers/agentStack';
import { createRoom } from '../helpers/createRoom';
import {
  assertReloadPersists,
  attachDisposableJourneyGuards,
  captureJourneyShot,
} from '../helpers/liveJourney';
import { openMessageMenu } from '../helpers/messageMenu';

test.use({
  agentStackArgs: ['--client-sessions'],
  clientApiUrl: true,
  viewport: { width: 1280, height: 850 },
  serviceWorkers: 'block',
});
test.describe.configure({ timeout: 180_000 });

const openRoom = (page: Page, roomId: string) => page.goto(`/home/${encodeURIComponent(roomId)}`);
const messageRow = (page: Page, body: string) =>
  page.locator('[data-message-id^="$"]').filter({ has: page.getByText(body, { exact: true }) });
const post = async (page: Page, body: string) => {
  await sendFromComposer(page, body);
  const row = messageRow(page, body);
  await expect(row).toBeVisible({ timeout: 30_000 });
  return row;
};
const activity = (page: Page) => page.getByRole('navigation', { name: 'Activity', exact: true });
const selectActivityTab = (page: Page, name: string | RegExp) =>
  activity(page)
    .getByRole('tab', { name, exact: typeof name === 'string' })
    .click();
const openActivityPage = async (page: Page) => {
  await page
    .getByRole('navigation', { name: 'Main', exact: true })
    .getByRole('button', { name: /^Activity(?:,|$)/ })
    .click();
  const popover = page.getByRole('dialog', { name: 'Activity', exact: true });
  await popover.getByRole('button', { name: 'Open as page', exact: true }).click();
  await expect(page).toHaveURL(/\/activity\/$/);
};
const savedWrite = (page: Page) =>
  page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' &&
      response.ok() &&
      new URL(response.url()).pathname.endsWith('/account_data/io.mindroom.saved_messages')
  );

test('saves a sent message and removes it from Saved', async ({ page, stack }, testInfo) => {
  const { assertNoJourneyErrors } = attachDisposableJourneyGuards(page, stack.homeserver);
  const room = await createRoom(stack.homeserver, stack.tester.accessToken, {
    name: `Desk notes ${uniqueWord('saved')}`,
  });
  const body = `Set aside the sample swatches. ${uniqueWord('swatches')}`;
  await openRoom(page, room);
  const row = await post(page, body);
  await openMessageMenu(page, row, 'sample swatches', false);
  const saved = savedWrite(page);
  await page.getByText('Save for later', { exact: true }).click();
  await saved;
  await expect(row.getByRole('img', { name: 'Saved for later' })).toBeVisible();

  await openActivityPage(page);
  const item = activity(page).getByRole('listitem').filter({ hasText: body });
  const checkSaved = async () => {
    await selectActivityTab(page, 'Saved');
    await expect(item).toBeVisible();
  };
  await checkSaved();
  await assertReloadPersists(page, checkSaved);
  await captureJourneyShot(page, testInfo, 'saved-message');
  const removed = savedWrite(page);
  await item.getByRole('button', { name: 'Remove', exact: true }).click();
  await removed;
  await expect(item).toHaveCount(0);
  assertNoJourneyErrors();
});

test('forwards a message and a note to another room', async ({ page, stack }, testInfo) => {
  const { assertNoJourneyErrors } = attachDisposableJourneyGuards(page, stack.homeserver);
  const destinationName = `Print workshop ${uniqueWord('forward')}`;
  const [source, destination] = await Promise.all([
    createRoom(stack.homeserver, stack.tester.accessToken, { name: 'Workshop notes' }),
    createRoom(stack.homeserver, stack.tester.accessToken, { name: destinationName }),
  ]);
  const body = 'The blank posters are in the blue cabinet.';
  const note = 'For the next workshop session.';
  await openRoom(page, source);
  const row = await post(page, body);
  await openMessageMenu(page, row, 'blue cabinet', false);
  await page.getByText('Forward', { exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Forward message' });
  const target = dialog
    .getByRole('region', { name: 'Rooms', exact: true })
    .getByRole('button', { name: destinationName });
  await target.click();
  await expect(target).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('textbox', { name: 'Add a note (optional)' }).fill(note);
  await dialog.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dialog).toBeHidden();

  const nav = page.getByRole('navigation', { name: 'Home', exact: true });
  await scrollHomeToRoom(page, destination);
  await nav.getByRole('link', { name: destinationName }).click();
  await expect
    .poll(() => decodeURIComponent(new URL(page.url()).pathname))
    .toBe(`/home/${destination}`);
  const forwarded = page.locator('[data-message-id^="$"]').filter({ hasText: note });
  const checkForward = async () => {
    await expect(forwarded).toBeVisible();
    await expect(forwarded).toContainText(body);
  };
  await checkForward();
  await assertReloadPersists(page, checkForward);
  await captureJourneyShot(page, testInfo, 'forwarded-message');
  assertNoJourneyErrors();
});

test('schedules a private reminder and cancels it from Activity', async ({
  page,
  stack,
}, testInfo) => {
  const { assertNoJourneyErrors } = attachDisposableJourneyGuards(page, stack.homeserver);
  const room = await createAgentRoom(stack, `Studio follow-ups ${uniqueWord('remind')}`, false);
  const body = `Check the sample labels. ${uniqueWord('labels')}`;
  const note = 'Match the colors to the printed guide.';
  await openRoom(page, room);
  const row = await post(page, body);
  await openMessageMenu(page, row, 'sample labels', false);
  await page.getByText('Remind me', { exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Remind me', exact: true });
  await dialog.getByRole('button', { name: 'In 1 hour', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Note (optional)' }).fill(note);
  await dialog.getByRole('button', { name: 'Save reminder', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('Reminder set.');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();

  await openActivityPage(page);
  const item = activity(page).getByRole('listitem').filter({ hasText: body });
  const checkPending = async () => {
    await selectActivityTab(page, /^Reminders, \d+ pending reminders?$/);
    await expect(item).toContainText(note);
  };
  await checkPending();
  await assertReloadPersists(page, checkPending);
  await captureJourneyShot(page, testInfo, 'pending-reminder');
  await item.getByRole('button', { name: 'Cancel reminder', exact: true }).click();
  await expect(item).toHaveCount(0);
  await activity(page).getByRole('button', { name: 'Cancelled', exact: true }).click();
  await expect(item).toContainText(note);
  await expect(item.getByRole('button', { name: 'Cancel reminder', exact: true })).toHaveCount(0);
  assertNoJourneyErrors();
});
