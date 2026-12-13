import { expect, test } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials, hasPrimaryCredentials } from '../env';
import { activeAccountButton, loginWithPassword } from '../helpers/auth';
import { createPrivateRoom, loginToMatrix, sendRoomMessage } from '../helpers/matrix';

// Boot on each link so the test also exercises session restore and initial sync.
test('opens a joined room link and recovers from invalid deep links', async ({ page }) => {
  test.skip(!hasPrimaryCredentials(), 'E2E_USERNAME / E2E_PASSWORD not set');
  const errors: Error[] = [];
  page.on('pageerror', (error) => errors.push(error));
  const homeserver = getHomeserver();
  const { username, password } = getPrimaryCredentials();
  const { accessToken, userId } = await loginToMatrix(homeserver, username, password);
  const roomId = await createPrivateRoom(homeserver, accessToken, { name: 'Deep link room' });
  await sendRoomMessage(homeserver, accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Message in the linked room',
  });
  await loginWithPassword(page, { homeserver, username, password });

  await page.goto(`/room/${encodeURIComponent(roomId)}`);
  await expect(page).toHaveURL((url) => decodeURIComponent(url.pathname) === `/home/${roomId}`);
  await expect(page.getByText('Message in the linked room', { exact: true })).toBeVisible();

  await page.goto('/room/!nonexistent:localhost');
  await expect(page.getByRole('button', { name: 'Retry room info' })).toBeVisible();

  await page.goto('/unknown-space/unknown-room');
  await expect(page).toHaveURL(/\/home\/$/);
  await expect(activeAccountButton(page)).toBeVisible();

  const missingSpace = `!missing-space:${userId.slice(userId.indexOf(':') + 1)}`;
  await page.goto(`/${encodeURIComponent(missingSpace)}/!nonexistent:localhost`);
  await expect(page.getByRole('button', { name: 'Retry room info' })).toBeVisible();
  expect(errors).toEqual([]);
});
