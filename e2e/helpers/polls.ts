import { expect, test, type Locator, type Page } from '@playwright/test';
import { openComposerMenu } from './attachFiles';
import { loginWithPassword, waitForLoggedInShell } from './auth';
import { createRoom } from './createRoom';
import {
  DISPOSABLE_HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from './disposableAccounts';
import { matrixFetch } from './matrix';

export const POLL_PASSWORD = 'native-polls-e2e-password';
const RUN = Date.now().toString(36);

export const skipIfNoDisposableHomeserver = async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${DISPOSABLE_HOMESERVER}`);
};

export const openPollRoom = async (page: Page, name: string, { encrypted = false } = {}) => {
  const user = await registerDisposableUser(`poll_${name}_${RUN}`, POLL_PASSWORD);
  const roomId = await createRoom(DISPOSABLE_HOMESERVER, user.accessToken, {
    name: `Poll room ${name}`,
    encrypted,
  });
  await loginWithPassword(page, { homeserver: DISPOSABLE_HOMESERVER, ...user });
  await waitForLoggedInShell(page);
  await page.goto(`/home/${encodeURIComponent(roomId)}`);
  const composer = page.locator('[data-editable-name="RoomInput"]');
  await expect(composer).toBeVisible({ timeout: 30_000 });
  return { user, roomId, composer };
};

export const openComposerPoll = async (page: Page, composer?: Locator) => {
  const menu = await openComposerMenu(page, composer);
  await menu.getByRole('menuitem', { name: 'Create poll', exact: true }).click();
};

const editor = (page: Page) => page.getByRole('dialog', { name: 'Create poll' });

export const fillPollEditor = async (page: Page, question: string, answers: string[]) => {
  const dialog = editor(page);
  await dialog.getByLabel('Question', { exact: true }).fill(question);
  for (const [index, answer] of answers.entries()) {
    await dialog.getByLabel(`Answer ${index + 1}`, { exact: true }).fill(answer);
  }
};

export const submitPollEditor = async (page: Page, question: string, timeout = 15_000) => {
  await editor(page).getByRole('button', { name: 'Create poll', exact: true }).click();
  const poll = page.locator('[data-poll-card]').filter({ hasText: question });
  await expect(editor(page)).toHaveCount(0, { timeout });
  await expect(poll).toBeVisible({ timeout });
  await pollEventId(poll);
  await expect(poll.locator('[role="radio"], [role="checkbox"]').first()).toBeEnabled({ timeout });
  return poll;
};

export const pollEventId = async (poll: Locator) => {
  const row = poll.locator('xpath=ancestor::*[@data-message-id][1]');
  await expect(row).toHaveAttribute('data-message-id', /^\$/);
  return (await row.getAttribute('data-message-id')) ?? '';
};

export const pollReferences = async (roomId: string, pollId: string, accessToken: string) => {
  const { chunk } = await matrixFetch<{ chunk: { event_id: string; content: unknown }[] }>(
    DISPOSABLE_HOMESERVER,
    `/rooms/${encodeURIComponent(roomId)}/relations/${encodeURIComponent(pollId)}/m.reference`,
    { apiVersion: 'v1', accessToken }
  );
  return chunk;
};
