import { createAgentRoom, expect, test, uniqueWord } from '../helpers/agentStack';
import { createRoom } from '../helpers/createRoom';
import {
  assertReloadPersists,
  attachDisposableJourneyGuards,
  captureJourneyShot,
  checkThemeAndNarrowLayout,
} from '../helpers/liveJourney';
import { fillPollEditor, submitPollEditor } from '../helpers/polls';
import { roomHeader } from '../helpers/roomMenu';

test.use({
  agentStackArgs: ['--client-sessions'],
  clientApiUrl: true,
  viewport: { width: 1280, height: 850 },
  serviceWorkers: 'block',
});
test.describe.configure({ timeout: 180_000 });

test('creates, changes a vote on, and closes a poll', async ({ page, stack }, testInfo) => {
  const { assertNoJourneyErrors } = attachDisposableJourneyGuards(page, stack.homeserver);
  const room = await createRoom(stack.homeserver, stack.tester.accessToken, {
    name: `Workshop planning ${uniqueWord('poll')}`,
  });
  await page.goto(`/home/${encodeURIComponent(room)}`);
  await page.getByRole('button', { name: 'Create poll', exact: true }).click({ timeout: 60_000 });
  const question = 'What should we make for the workshop?';
  const answers = ['Paper lanterns', 'Clay tiles', 'Seed packets'];
  const editor = page.getByRole('dialog', { name: 'Create poll' });
  await editor.getByRole('button', { name: 'Add answer', exact: true }).click();
  await fillPollEditor(page, question, answers);
  const poll = await submitPollEditor(page, question);
  const lanterns = poll.getByRole('radio', { name: 'Paper lanterns' });
  const tiles = poll.getByRole('radio', { name: 'Clay tiles' });
  const seeds = poll.getByRole('radio', { name: 'Seed packets' });
  await expect(poll.getByRole('radio')).toHaveCount(3);

  await lanterns.click();
  await expect(lanterns).toBeChecked();
  await expect(lanterns).toHaveAccessibleDescription('1 vote · 100%');
  // Wait for the next vote to reach the homeserver before reloading, not just a local echo.
  const voteSent = page.waitForResponse((response) => {
    const path = decodeURIComponent(new URL(response.url()).pathname);
    return (
      response.request().method() === 'PUT' &&
      response.ok() &&
      path.includes(`/rooms/${room}/send/`) &&
      /poll\.response\//.test(path)
    );
  });
  await tiles.click();
  await voteSent;
  const checkVote = async () => {
    await expect(tiles).toBeChecked();
    await expect(tiles).toHaveAccessibleDescription('1 vote · 100%');
    await expect(lanterns).not.toBeChecked();
    await expect(lanterns).toHaveAccessibleDescription('0 votes · 0%');
    await expect(seeds).toHaveAccessibleDescription('0 votes · 0%');
  };
  await checkVote();
  await assertReloadPersists(page, checkVote);

  await poll.getByRole('button', { name: 'Close poll', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: 'Close this poll?' });
  await confirmation.getByRole('button', { name: 'Close poll', exact: true }).click();
  await expect(confirmation).toBeHidden();
  const checkClosed = async () => {
    await expect(poll.getByText('Poll closed', { exact: true })).toBeVisible();
    await expect(tiles).toBeChecked();
    await expect(tiles).toHaveAccessibleDescription('1 vote · 100% · Winner');
    await expect(tiles).toBeDisabled();
    await expect(lanterns).toBeDisabled();
    await expect(seeds).toBeDisabled();
  };
  await checkClosed();
  await assertReloadPersists(page, checkClosed);
  await captureJourneyShot(page, testInfo, 'closed-poll');
  assertNoJourneyErrors();
});

test('uploads a Room File and finds it again after reload', async ({ page, stack }, testInfo) => {
  const { assertNoJourneyErrors } = attachDisposableJourneyGuards(page, stack.homeserver);
  const room = await createAgentRoom(stack, `Studio files ${uniqueWord('files')}`, false);
  await page.goto(`/home/${encodeURIComponent(room)}`);
  const openFiles = () =>
    roomHeader(page)
      .getByRole('button', { name: 'Room files', exact: true })
      .click({ timeout: 60_000 });
  const panel = page.getByRole('region', { name: 'Room files', exact: true });
  const upload = panel.getByRole('button', { name: 'Upload files', exact: true });
  const filename = 'quarterly-plan.txt';
  const content = 'Sketch three poster ideas for the spring workshop.';
  const entry = panel.getByRole('listitem').filter({ hasText: filename });

  await openFiles();
  const chooser = page.waitForEvent('filechooser');
  await upload.click();
  await (
    await chooser
  ).setFiles({ name: filename, mimeType: 'text/plain', buffer: Buffer.from(content) });
  await expect(entry).toBeVisible();
  await assertReloadPersists(page, async () => {
    await openFiles();
    await expect(entry).toBeVisible();
    await entry.getByRole('button', { name: 'Preview', exact: true }).click();
    await expect(panel.getByText(content, { exact: true })).toBeVisible();
    await panel.getByRole('button', { name: 'Back', exact: true }).click();
  });
  await checkThemeAndNarrowLayout(page, {
    checkVisible: (check) =>
      check(panel.getByRole('heading', { name: 'Room files' }), upload, entry),
  });
  await captureJourneyShot(page, testInfo, 'room-files');
  assertNoJourneyErrors();
});
