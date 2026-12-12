import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword, waitForLoggedInShell } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { matrixFetch } from '../helpers/matrix';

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
  return { roomId, accessToken: user.accessToken };
};

test('encrypted-room poll decrypts after send and reload', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${DISPOSABLE_HOMESERVER}`);
  const { roomId, accessToken } = await openEncryptedRoom(page);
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
  const startId = await poll
    .locator('xpath=ancestor::*[@data-message-id][1]')
    .getAttribute('data-message-id');
  expect(startId).toMatch(/^\$/);
  const roomPath = `/rooms/${encodeURIComponent(roomId)}`;
  const wireEvent = { type: 'm.room.encrypted', content: { ciphertext: expect.any(String) } };
  expect(
    await matrixFetch(
      DISPOSABLE_HOMESERVER,
      `${roomPath}/event/${encodeURIComponent(startId ?? '')}`,
      { accessToken }
    )
  ).toMatchObject(wireEvent);
  await expect
    .poll(async () => {
      const { chunk } = await matrixFetch<{ chunk: unknown[] }>(
        DISPOSABLE_HOMESERVER,
        `${roomPath}/relations/${encodeURIComponent(startId ?? '')}/m.reference`,
        { apiVersion: 'v1', accessToken }
      );
      return chunk;
    })
    .toMatchObject([wireEvent]);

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
