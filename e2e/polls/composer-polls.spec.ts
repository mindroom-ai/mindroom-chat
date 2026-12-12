import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword, waitForLoggedInShell } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { matrixFetch, sendRoomMessage } from '../helpers/matrix';

const PASSWORD = 'native-polls-e2e-password';
const RUN = Date.now().toString(36);
const VIEWPORT = { width: 1280, height: 800 };

test.use({ viewport: VIEWPORT });
test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${DISPOSABLE_HOMESERVER}`);
});

const openRoom = async (page: Page, name: string, encrypted = false) => {
  const user = await registerDisposableUser(`poll_${name}_${RUN}`, PASSWORD);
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

const fillPollEditor = async (page: Page, question: string, answers: string[]) => {
  await page.getByLabel('Question', { exact: true }).fill(question);
  for (const [index, answer] of answers.entries()) {
    await page.getByLabel(`Answer ${index + 1}`, { exact: true }).fill(answer);
  }
  await page.getByRole('button', { name: 'Create poll', exact: true }).last().click();
  const card = page.locator('[data-poll-card]').filter({ hasText: question });
  await expect(card).toBeVisible({ timeout: 15_000 });
  return card;
};

test('desktop composer creates a poll, records a vote, shows voters, and retracts the vote', async ({
  page,
}) => {
  const { composer } = await openRoom(page, 'desktop');
  await page.getByRole('button', { name: 'Create poll', exact: true }).click();
  const question = `Choose a meetup spot ${RUN}`;
  const card = await fillPollEditor(page, question, ['Riverside park', 'Corner cafe']);

  const riverside = card.getByRole('radio', { name: 'Riverside park' });
  const cafe = card.getByRole('radio', { name: 'Corner cafe' });
  await riverside.click();
  await expect(riverside).toHaveAccessibleDescription('1 vote · 100%');
  await cafe.click();
  await expect(riverside).toHaveAttribute('aria-checked', 'false');
  await expect(cafe).toHaveAttribute('aria-checked', 'true');
  await expect(cafe).toHaveAccessibleDescription('1 vote · 100%');
  await card.getByRole('button', { name: 'View voters' }).click();
  await expect(card.getByRole('region', { name: 'View voters' })).toContainText('Corner cafe');
  await card.getByRole('button', { name: 'Remove vote' }).click();
  await expect(cafe).toHaveAttribute('aria-checked', 'false');
  await expect(cafe).toHaveAccessibleDescription('0 votes · 0%');
  await expect(riverside).toHaveAttribute('aria-checked', 'false');
  await expect(composer).toBeVisible();
});

test('the phone actions menu opens the poll composer', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openRoom(page, 'phone');
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Create poll', exact: true }).click();
  await expect(page.getByRole('form', { name: 'Create poll' })).toBeVisible();
});

test('the /poll command prefills the question and creates a thread poll', async ({ page }) => {
  const { user, roomId } = await openRoom(page, 'thread');
  const composer = page.locator('[data-footer-of="thread"] [data-editable-name="RoomInput"]');
  const rootId = await sendRoomMessage(DISPOSABLE_HOMESERVER, user.accessToken, roomId, {
    msgtype: 'm.text',
    body: `Poll thread root ${RUN}`,
  });
  await page.goto(`/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(rootId)}`);
  await expect(composer).toBeVisible({ timeout: 30_000 });
  const question = `Where should we meet ${RUN}?`;
  await composer.click();
  await composer.pressSequentially('/poll');
  await expect(page.locator('[data-slash-command="poll"]')).toBeVisible();
  await page.locator('[data-slash-command="poll"]').click();
  await page.keyboard.type(question);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('form', { name: 'Create poll' })).toBeVisible();
  await expect(page.getByLabel('Question', { exact: true })).toHaveValue(question);
  const card = await fillPollEditor(page, question, ['Library', 'Market']);
  await card.getByRole('radio', { name: 'Market' }).click();
  await expect(card.getByRole('radio', { name: 'Market' })).toHaveAttribute('aria-checked', 'true');
  const startId = await card
    .locator('xpath=ancestor::*[@data-message-id][1]')
    .getAttribute('data-message-id');
  expect(startId).toMatch(/^\$/);
  const start = await matrixFetch<{ content: unknown }>(
    DISPOSABLE_HOMESERVER,
    `/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(startId ?? '')}`,
    { accessToken: user.accessToken }
  );
  expect(start.content).toMatchObject({
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
  });
  const getVotes = () =>
    matrixFetch<{ chunk: { event_id: string; content: unknown }[] }>(
      DISPOSABLE_HOMESERVER,
      `/rooms/${encodeURIComponent(roomId)}/relations/${encodeURIComponent(startId ?? '')}/m.reference`,
      { apiVersion: 'v1', accessToken: user.accessToken }
    );
  await expect
    .poll(async () => (await getVotes()).chunk)
    .toMatchObject([
      { content: { 'm.relates_to': { rel_type: 'm.reference', event_id: startId } } },
    ]);
  const { chunk } = await getVotes();
  await expect(page.locator(`[data-message-id="${chunk[0]?.event_id ?? ''}"]`)).toHaveCount(0);
});

test('undisclosed results stay out of the DOM until the author closes the poll', async ({
  page,
}) => {
  await openRoom(page, 'undisclosed');
  await page.getByRole('button', { name: 'Create poll', exact: true }).click();
  const question = `Select a workshop ${RUN}`;
  await page.getByLabel('Question', { exact: true }).fill(question);
  await page.getByLabel('Answer 1', { exact: true }).fill('Printmaking');
  await page.getByLabel('Answer 2', { exact: true }).fill('Pottery');
  await page.getByRole('radio', { name: 'Multiple choice' }).click();
  await page.getByRole('radio', { name: 'Undisclosed' }).click();
  const card = await fillPollEditor(page, question, ['Printmaking', 'Pottery']);

  await expect(card.getByText('Results hidden until poll ends.').first()).toBeVisible();
  await expect(card.locator('[aria-hidden="true"]')).toHaveCount(0);
  await expect(card.getByText(/\b0 votes?\b/)).toHaveCount(0);
  await card.getByRole('checkbox').filter({ hasText: 'Pottery' }).click();
  await card.getByRole('checkbox').filter({ hasText: 'Printmaking' }).click();
  await card.getByRole('checkbox', { name: 'Pottery' }).click();
  await expect(card.getByRole('checkbox', { name: 'Pottery' })).toHaveAttribute(
    'aria-checked',
    'false'
  );
  await expect(card.getByText(/\b1 vote\b/)).toHaveCount(0);
  await card.getByRole('button', { name: 'Close poll' }).click();
  await expect(
    page.getByText('Closing the poll is permanent. Voters will no longer be able to vote.')
  ).toBeVisible();
  const confirmation = page.getByRole('dialog', { name: 'Close this poll?' });
  await expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeFocused();
  await confirmation.getByRole('button', { name: 'Close poll', exact: true }).click();
  await expect(card.getByText('Poll closed')).toBeVisible();
  await expect(card.getByText('1 vote').first()).toBeVisible();
  await expect(card.getByRole('checkbox').filter({ hasText: 'Pottery' })).toBeDisabled();
});
