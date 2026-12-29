import { expect, test } from '@playwright/test';
import { DISPOSABLE_HOMESERVER } from '../helpers/disposableAccounts';
import { matrixFetch } from '../helpers/matrix';
import {
  fillPollEditor,
  openComposerPoll,
  openPollRoom,
  skipIfNoDisposableHomeserver,
  submitPollEditor,
} from '../helpers/polls';

const RUN = Date.now().toString(36);

type RoomEvent = {
  event_id: string;
  type: string;
  content: Record<string, unknown>;
};

test('renders a stable m.poll.start event alongside unstable polls', async ({ page }) => {
  await skipIfNoDisposableHomeserver();
  const { user, roomId } = await openPollRoom(page, 'wire');

  const question = `Unstable poll ${RUN}`;
  await openComposerPoll(page);
  await fillPollEditor(page, question, ['First response', 'Second response']);
  await submitPollEditor(page, question);

  const { chunk } = await matrixFetch<{ chunk: RoomEvent[] }>(
    DISPOSABLE_HOMESERVER,
    `/rooms/${encodeURIComponent(roomId)}/messages?dir=b&limit=30`,
    { accessToken: user.accessToken }
  );
  const unstableStart = chunk.find((event) => event.type === 'org.matrix.msc3381.poll.start');
  expect(unstableStart).toBeDefined();
  const send = (type: string, content: Record<string, unknown>, txn: string) =>
    matrixFetch<{ event_id: string }>(
      DISPOSABLE_HOMESERVER,
      `/rooms/${encodeURIComponent(roomId)}/send/${type}/poll-${txn}-${RUN}`,
      { method: 'PUT', accessToken: user.accessToken, body: JSON.stringify(content) }
    );
  const { event_id: stableId } = await send(
    'm.poll.start',
    {
      'm.poll.start': {
        question: { 'm.text': question },
        kind: 'm.poll.disclosed',
        max_selections: 1,
        answers: [
          { id: 'first', 'm.text': 'First response' },
          { id: 'second', 'm.text': 'Second response' },
        ],
      },
    },
    'stable'
  );
  const cards = page.locator('[data-poll-card]');
  await expect(cards.filter({ hasText: question })).toHaveCount(2, { timeout: 30_000 });
  const stable = page.locator(`[data-message-id="${stableId}"] [data-poll-card]`);
  const first = stable.getByRole('radio', { name: 'First response' });
  const second = stable.getByRole('radio', { name: 'Second response' });
  const reference = { rel_type: 'm.reference', event_id: stableId };
  await send(
    'm.poll.response',
    { 'm.poll.response': { answers: ['first'] }, 'm.relates_to': reference },
    'vote'
  );
  await expect(first).toHaveAttribute('aria-checked', 'true');
  const { event_id: spoiled } = await send(
    'm.poll.response',
    { 'm.poll.response': { answers: ['first', 'unknown'] }, 'm.relates_to': reference },
    'spoiled'
  );
  await expect(first).toHaveAttribute('aria-checked', 'false');
  await send(
    'm.poll.end',
    { 'm.poll.end': {}, 'm.text': 'Poll closed', 'm.relates_to': reference },
    'close'
  );
  await expect(stable.getByText('Poll closed')).toBeVisible();
  await send(
    'm.poll.response',
    { 'm.poll.response': { answers: ['second'] }, 'm.relates_to': reference },
    'late'
  );
  await page.reload();
  await expect(stable.getByText('Poll closed')).toBeVisible();
  // A cached close can render before hydration, which shows a status while loading or on failure.
  await expect(stable.getByRole('status')).toHaveCount(0);
  await expect(first).toHaveAccessibleDescription('0 votes · 0%');
  await expect(second).toHaveAccessibleDescription('0 votes · 0%');
  const voters = stable.getByRole('button', { name: 'View voters' });
  await expect(voters).toHaveCount(0);

  await matrixFetch(
    DISPOSABLE_HOMESERVER,
    `/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(spoiled)}/poll-${RUN}`,
    { method: 'PUT', accessToken: user.accessToken, body: '{}' }
  );
  await expect(first).toHaveAttribute('aria-checked', 'true');
  await expect(first).toHaveAccessibleDescription('1 vote · 100% · Winner');
  await expect(second).toHaveAccessibleDescription('0 votes · 0%');
  await expect(voters).toBeVisible();
});
