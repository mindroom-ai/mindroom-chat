import { expect, test } from '@playwright/test';
import { DISPOSABLE_HOMESERVER } from '../helpers/disposableAccounts';
import { setInlinePageZoom } from '../helpers/hitAreas';
import { matrixFetch, sendRoomMessage } from '../helpers/matrix';
import {
  fillPollEditor,
  openComposerPoll,
  openPollRoom,
  pollEventId,
  pollReferences,
  skipIfNoDisposableHomeserver,
  submitPollEditor,
} from '../helpers/polls';

const RUN = Date.now().toString(36);
test.use({ viewport: { width: 1280, height: 800 } });
test.beforeEach(skipIfNoDisposableHomeserver);

test('desktop composer creates a poll, records a vote, shows voters, and retracts the vote', async ({
  page,
}) => {
  const { composer } = await openPollRoom(page, 'desktop');
  await openComposerPoll(page);
  const question = `Choose a meetup spot ${RUN}`;
  await fillPollEditor(page, question, ['Riverside park', 'Corner cafe']);
  const card = await submitPollEditor(page, question);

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

  await cafe.click();
  await expect(cafe).toHaveAccessibleDescription('1 vote · 100%');
  await expect(card.getByRole('button', { name: 'Remove vote' })).toBeEnabled();
  await page.evaluate(() => localStorage.setItem('i18nextLng', 'ru'));
  await page.reload();
  const viewVoters = card.getByRole('button', { name: 'Показать участников голосования' });
  await expect(viewVoters).toBeVisible({ timeout: 30_000 });
  await setInlinePageZoom(page, 150);
  // Constrain the real poll to the width it has in a narrow desktop conversation.
  await card.evaluate((element) => {
    element.style.maxInlineSize = '200px';
  });
  const overflow = await viewVoters.evaluate((button) => {
    const footer = button.closest('footer')?.getBoundingClientRect();
    if (!footer) throw new Error('View voters is not in the poll footer');
    const label = document.createRange();
    label.selectNodeContents(button);
    const labelRight = label.getBoundingClientRect().right;
    return Math.max(button.getBoundingClientRect().right, labelRight) - footer.right;
  });
  expect(overflow, 'View voters and its label must fit the poll footer').toBeLessThanOrEqual(1);
});

test('the phone actions menu opens the poll composer', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openPollRoom(page, 'phone');
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Create poll', exact: true }).click();
  await expect(page.getByRole('form', { name: 'Create poll' })).toBeVisible();
});

test('the /poll command prefills the question and creates a thread poll', async ({ page }) => {
  const { user, roomId } = await openPollRoom(page, 'thread');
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
  await fillPollEditor(page, question, ['Library', 'Market']);
  const card = await submitPollEditor(page, question);
  await card.getByRole('radio', { name: 'Market' }).click();
  await expect(card.getByRole('radio', { name: 'Market' })).toHaveAttribute('aria-checked', 'true');
  const startId = await pollEventId(card);
  const start = await matrixFetch<{ content: unknown }>(
    DISPOSABLE_HOMESERVER,
    `/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(startId)}`,
    { accessToken: user.accessToken }
  );
  expect(start.content).toMatchObject({
    'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
  });
  const getVotes = () => pollReferences(roomId, startId, user.accessToken);
  await expect
    .poll(getVotes)
    .toMatchObject([
      { content: { 'm.relates_to': { rel_type: 'm.reference', event_id: startId } } },
    ]);
  const chunk = await getVotes();
  await expect(page.locator(`[data-message-id="${chunk[0]?.event_id ?? ''}"]`)).toHaveCount(0);
});

test('undisclosed results stay out of the DOM until the author closes the poll', async ({
  page,
}) => {
  await openPollRoom(page, 'undisclosed');
  await openComposerPoll(page);
  const question = `Select a workshop ${RUN}`;
  await fillPollEditor(page, question, ['Printmaking', 'Pottery']);
  await page.getByRole('radio', { name: 'Multiple choice' }).click();
  await page.getByRole('radio', { name: 'Undisclosed' }).click();
  const card = await submitPollEditor(page, question);

  await expect(card.getByText('Results hidden until poll ends.').first()).toBeVisible();
  await expect(card.locator('[aria-hidden="true"]')).toHaveCount(0);
  await expect(card.getByText(/\b0 votes?\b/)).toHaveCount(0);
  const pottery = card.getByRole('checkbox', { name: 'Pottery' });
  const printmaking = card.getByRole('checkbox', { name: 'Printmaking' });
  await pottery.click();
  await expect(pottery).toHaveAttribute('aria-checked', 'true');
  await printmaking.click();
  await expect(printmaking).toHaveAttribute('aria-checked', 'true');
  await pottery.click();
  await expect(pottery).toHaveAttribute('aria-checked', 'false');
  await expect(pottery).toBeEnabled();
  await expect(card.getByText(/\b1 vote\b/)).toHaveCount(0);
  await card.getByRole('button', { name: 'Close poll' }).click();
  await expect(
    page.getByText('Closing the poll is permanent. Voters will no longer be able to vote.')
  ).toBeVisible();
  const confirmation = page.getByRole('dialog', { name: 'Close this poll?' });
  await expect(confirmation).toBeFocused();
  await confirmation.getByRole('button', { name: 'Close poll', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await expect(card.getByText('Poll closed')).toBeVisible();
  await expect(card.getByText('1 vote').first()).toBeVisible();
  await expect(pottery).toBeDisabled();
});
