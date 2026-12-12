import { expect, test } from '@playwright/test';
import { loginWithPassword, waitForLoggedInShell } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { matrixFetch } from '../helpers/matrix';

const PASSWORD = 'native-polls-wire-e2e-password';
const RUN = Date.now().toString(36);

type RoomEvent = {
  event_id: string;
  type: string;
  content: Record<string, unknown>;
};

test('renders a stable m.poll.start event alongside unstable polls', async ({ page }) => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${DISPOSABLE_HOMESERVER}`);
  const user = await registerDisposableUser(`poll_wire_${RUN}`, PASSWORD);
  const roomId = await createRoom(DISPOSABLE_HOMESERVER, user.accessToken, {
    name: `Poll wire ${RUN}`,
  });
  await loginWithPassword(page, { homeserver: DISPOSABLE_HOMESERVER, ...user });
  await waitForLoggedInShell(page);
  await page.goto(`/home/${encodeURIComponent(roomId)}`);

  const question = `Unstable poll ${RUN}`;
  await page.getByRole('button', { name: 'Create poll', exact: true }).click();
  await page.getByLabel('Question', { exact: true }).fill(question);
  await page.getByLabel('Answer 1', { exact: true }).fill('First response');
  await page.getByLabel('Answer 2', { exact: true }).fill('Second response');
  await page.getByRole('button', { name: 'Create poll', exact: true }).last().click();
  await expect(page.locator('[data-poll-card]').filter({ hasText: question })).toBeVisible({
    timeout: 15_000,
  });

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
  const reference = { rel_type: 'm.reference', event_id: stableId };
  await send(
    'm.poll.response',
    { 'm.poll.response': { answers: ['first'] }, 'm.relates_to': reference },
    'vote'
  );
  await expect(stable.getByRole('radio', { name: 'First response' })).toHaveAttribute(
    'aria-checked',
    'true'
  );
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
  await expect(stable.getByRole('radio', { name: 'First response' })).toHaveAttribute(
    'aria-checked',
    'true'
  );
  await expect(stable.getByRole('radio', { name: 'Second response' })).toHaveAttribute(
    'aria-checked',
    'false'
  );
});
