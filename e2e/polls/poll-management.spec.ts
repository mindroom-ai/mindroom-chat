import { expect, test, type Browser } from '@playwright/test';
import { loginWithPassword, waitForLoggedInShell } from '../helpers/auth';
import { DISPOSABLE_HOMESERVER, registerDisposableUser } from '../helpers/disposableAccounts';
import { joinRoom, matrixFetch } from '../helpers/matrix';
import {
  fillPollEditor,
  openPollRoom,
  POLL_PASSWORD,
  skipIfNoDisposableHomeserver,
  submitPollEditor,
} from '../helpers/polls';

const RUN = Date.now().toString(36);

const joinAsGuest = async (browser: Browser, roomId: string, ownerToken: string) => {
  const guest = await registerDisposableUser(`poll_guest_${RUN}`, POLL_PASSWORD);
  await matrixFetch(DISPOSABLE_HOMESERVER, `/rooms/${encodeURIComponent(roomId)}/invite`, {
    method: 'POST',
    accessToken: ownerToken,
    body: JSON.stringify({ user_id: guest.userId }),
  });
  await joinRoom(DISPOSABLE_HOMESERVER, guest.accessToken, roomId);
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
  await skipIfNoDisposableHomeserver();
  const { user, roomId } = await openPollRoom(page, 'author');
  const question = `Which time works ${RUN}?`;
  await page.getByRole('button', { name: 'Create poll', exact: true }).click();
  await fillPollEditor(page, question, ['Morning', 'Afternoon']);
  const poll = await submitPollEditor(page, question);

  await poll.getByRole('button', { name: 'Edit poll' }).click();
  await expect(page.getByRole('form', { name: 'Edit poll' })).toBeVisible();
  await page.getByLabel('Answer 2', { exact: true }).fill('Evening');
  await page.getByRole('button', { name: 'Save changes', exact: true }).click();
  await expect(page.getByRole('form', { name: 'Edit poll' })).toHaveCount(0);
  await expect(poll.getByText('Edited')).toBeVisible();
  await expect(poll.getByText('Evening')).toBeVisible();
  await page.reload();
  await expect(poll.getByText('Edited')).toBeVisible({ timeout: 30_000 });
  await expect(poll.getByText('Evening')).toBeVisible();

  const { page: guestPage, guest } = await joinAsGuest(browser, roomId, user.accessToken);
  try {
    const guestPoll = guestPage.locator('[data-poll-card]').filter({ hasText: question });
    await expect(guestPoll).toBeVisible({ timeout: 30_000 });
    await expect(guestPoll.getByRole('button', { name: 'Edit poll' })).toHaveCount(0);
    await expect(guestPoll.getByRole('button', { name: 'Close poll' })).toHaveCount(0);

    await guestPoll.getByRole('radio', { name: 'Morning' }).click();
    await expect(poll.getByText('1 vote')).toBeVisible();
    await expect(poll.getByRole('button', { name: 'Edit poll' })).toHaveCount(0);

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
    await expect(poll.getByText('Poll closed')).toBeVisible();
  } finally {
    await guestPage.close();
  }
});
