import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword, waitForLoggedInShell } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

const PASSWORD = 'native-polls-encrypted-e2e-password';
const RUN = Date.now().toString(36);

const openEncryptedRoom = async (page: Page) => {
  const user = await registerDisposableUser(`poll_encrypted_${RUN}`, PASSWORD);
  const roomId = await createRoom(DISPOSABLE_HOMESERVER, user.accessToken, {
    name: `Encrypted poll room ${RUN}`,
    encrypted: true,
  });
  await loginWithPassword(page, { homeserver: DISPOSABLE_HOMESERVER, ...user });
  await waitForLoggedInShell(page);
  await page.goto(`/home/${encodeURIComponent(roomId)}`);
  await expect(page.locator('[data-editable-name="RoomInput"]')).toBeVisible({ timeout: 30_000 });
  return roomId;
};

test('encrypted-room poll decrypts after send and reload', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${DISPOSABLE_HOMESERVER}`);
  const roomId = await openEncryptedRoom(page);
  const question = `Encrypted poll ${RUN}`;
  await page.getByRole('button', { name: 'Create poll', exact: true }).click();
  await page.getByLabel('Question', { exact: true }).fill(question);
  await page.getByLabel('Answer 1', { exact: true }).fill('Stored answer');
  await page.getByLabel('Answer 2', { exact: true }).fill('Another answer');
  await page.getByRole('button', { name: 'Create poll', exact: true }).last().click();

  const poll = page.locator('[data-poll-card]').filter({ hasText: question });
  await expect(poll).toBeVisible({ timeout: 30_000 });
  await poll.getByRole('radio', { name: 'Stored answer' }).click();
  await expect(poll.getByText('1 vote')).toBeVisible();
  await page.reload();
  await expect(page.locator('[data-poll-card]').filter({ hasText: question })).toBeVisible({
    timeout: 30_000,
  });
  await expect(poll.getByRole('radio', { name: 'Stored answer' })).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await expect(poll.getByText('1 vote')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(roomId)));
});
