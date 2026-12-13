import { expect, test } from '@playwright/test';
import { DISPOSABLE_HOMESERVER } from '../helpers/disposableAccounts';
import { matrixFetch } from '../helpers/matrix';
import {
  fillPollEditor,
  openPollRoom,
  pollEventId,
  pollReferences,
  skipIfNoDisposableHomeserver,
  submitPollEditor,
} from '../helpers/polls';

const RUN = Date.now().toString(36);

test('encrypted-room poll decrypts after send and reload', async ({ page }) => {
  await skipIfNoDisposableHomeserver();
  const { roomId, user } = await openPollRoom(page, 'encrypted', { encrypted: true });
  const { accessToken } = user;
  const question = `Encrypted poll ${RUN}`;
  await page.getByRole('button', { name: 'Create poll', exact: true }).click();
  await fillPollEditor(page, question, ['Stored answer', 'Another answer']);
  const poll = await submitPollEditor(page, question, 30_000);
  await poll.getByRole('radio', { name: 'Stored answer' }).click();
  await expect(poll.getByText('1 vote')).toBeVisible();
  const startId = await pollEventId(poll);
  const roomPath = `/rooms/${encodeURIComponent(roomId)}`;
  const wireEvent = { type: 'm.room.encrypted', content: { ciphertext: expect.any(String) } };
  expect(
    await matrixFetch(DISPOSABLE_HOMESERVER, `${roomPath}/event/${encodeURIComponent(startId)}`, {
      accessToken,
    })
  ).toMatchObject(wireEvent);
  await expect.poll(() => pollReferences(roomId, startId, accessToken)).toMatchObject([wireEvent]);

  await page.reload();
  await expect(poll).toBeVisible({ timeout: 30_000 });
  await expect(poll.getByRole('radio', { name: 'Stored answer' })).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await expect(poll.getByText('1 vote')).toBeVisible();
  await expect(page).toHaveURL(new RegExp(encodeURIComponent(roomId)));
});
