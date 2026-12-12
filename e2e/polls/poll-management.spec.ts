import { expect, test, type Browser, type Page } from '@playwright/test';
import { loginWithPassword, waitForLoggedInShell } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { matrixFetch } from '../helpers/matrix';

const PASSWORD = 'native-polls-management-e2e-password';
const RUN = Date.now().toString(36);

const openRoom = async (page: Page, name: string) => {
  const user = await registerDisposableUser(`poll_manage_${name}_${RUN}`, PASSWORD);
  const roomId = await createRoom(DISPOSABLE_HOMESERVER, user.accessToken, {
    name: `Poll management ${RUN}`,
  });
  await loginWithPassword(page, { homeserver: DISPOSABLE_HOMESERVER, ...user });
  await waitForLoggedInShell(page);
  await page.goto(`/home/${encodeURIComponent(roomId)}`);
  await expect(page.locator('[data-editable-name="RoomInput"]')).toBeVisible({ timeout: 30_000 });
  return { user, roomId };
};

const createPoll = async (page: Page, question: string) => {
  await page.getByRole('button', { name: 'Create poll', exact: true }).click();
  await page.getByLabel('Question', { exact: true }).fill(question);
  await page.getByLabel('Answer 1', { exact: true }).fill('Morning');
  await page.getByLabel('Answer 2', { exact: true }).fill('Afternoon');
  await page.getByRole('button', { name: 'Create poll', exact: true }).last().click();
  const poll = page.locator('[data-poll-card]').filter({ hasText: question });
  await expect(poll).toBeVisible({ timeout: 15_000 });
  return poll;
};

const joinAsGuest = async (browser: Browser, roomId: string, ownerToken: string) => {
  const guest = await registerDisposableUser(`poll_guest_${RUN}`, PASSWORD);
  await matrixFetch(DISPOSABLE_HOMESERVER, `/rooms/${encodeURIComponent(roomId)}/invite`, {
    method: 'POST',
    accessToken: ownerToken,
    body: JSON.stringify({ user_id: guest.userId }),
  });
  await matrixFetch(DISPOSABLE_HOMESERVER, `/join/${encodeURIComponent(roomId)}`, {
    method: 'POST',
    accessToken: guest.accessToken,
    body: JSON.stringify({}),
  });
  const page = await browser.newPage();
  await loginWithPassword(page, { homeserver: DISPOSABLE_HOMESERVER, ...guest });
  await waitForLoggedInShell(page);
  await page.goto(`/home/${encodeURIComponent(roomId)}`);
  return { page, guest };
};

test('an author can edit before voting, and only authorized members can close', async ({
  page,
  browser,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${DISPOSABLE_HOMESERVER}`);
  const { user, roomId } = await openRoom(page, 'author');
  const question = `Which time works ${RUN}?`;
  const poll = await createPoll(page, question);

  await poll.getByRole('button', { name: 'Edit poll' }).click();
  await expect(page.getByRole('form', { name: 'Edit poll' })).toBeVisible();
  await page.getByLabel('Answer 2', { exact: true }).fill('Evening');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(poll.getByText('Edited')).toBeVisible();
  await expect(poll.getByText('Evening')).toBeVisible();
  await page.reload();
  const persisted = page.locator('[data-poll-card]').filter({ hasText: question });
  await expect(persisted.getByText('Edited')).toBeVisible({ timeout: 30_000 });
  await expect(persisted.getByText('Evening')).toBeVisible();

  const { page: guestPage, guest } = await joinAsGuest(browser, roomId, user.accessToken);
  try {
    const guestPoll = guestPage.locator('[data-poll-card]').filter({ hasText: question });
    await expect(guestPoll).toBeVisible({ timeout: 30_000 });
    await expect(guestPoll.getByRole('button', { name: 'Edit poll' })).toHaveCount(0);
    await expect(guestPoll.getByRole('button', { name: 'Close poll' })).toHaveCount(0);

    await guestPoll.getByRole('radio', { name: 'Morning' }).click();
    await expect(persisted.getByText('1 vote')).toBeVisible();
    await expect(persisted.getByRole('button', { name: 'Edit poll' })).toHaveCount(0);

    const powerPath = `/rooms/${encodeURIComponent(roomId)}/state/m.room.power_levels`;
    const power = await matrixFetch<{ users?: Record<string, number> }>(
      DISPOSABLE_HOMESERVER,
      powerPath,
      { accessToken: user.accessToken }
    );
    await matrixFetch(DISPOSABLE_HOMESERVER, powerPath, {
      method: 'PUT',
      accessToken: user.accessToken,
      body: JSON.stringify({ ...power, users: { ...power.users, [guest.userId]: 50 } }),
    });
    await guestPoll.getByRole('button', { name: 'Close poll' }).click();
    const confirmation = guestPage.getByRole('dialog', { name: 'Close this poll?' });
    await confirmation.getByRole('button', { name: 'Cancel' }).click();
    await expect(guestPoll.getByText('Poll closed')).toHaveCount(0);
    await guestPoll.getByRole('button', { name: 'Close poll' }).click();
    await confirmation.getByRole('button', { name: 'Close poll' }).click();
    await expect(persisted.getByText('Poll closed')).toBeVisible();
  } finally {
    await guestPage.close();
  }
});
