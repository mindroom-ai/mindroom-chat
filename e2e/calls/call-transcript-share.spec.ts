import { randomUUID } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { matrixFetch } from '../helpers/matrix';
import { PASSWORD, RUN, join, register, say, seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';

const SOURCE_NAME = 'Private working room';
const DESTINATION = 'Release desk';
const SECOND_DESTINATION = 'Support desk';

// Like the call card regression, post the structured content from a synthetic agent into a thread.
const seed = async (encrypted = false) => {
  const suffix = `share_${RUN}_${randomUUID().slice(0, 6)}`;
  const caller = await register(`caller_${suffix}`, 'Robin Tester');
  const agent = await register(`mindroom_helper_${suffix}`, 'Helper');
  const roomId = await createRoom(HOMESERVER, caller.token, {
    name: SOURCE_NAME,
    invite: [agent.userId],
  });
  const destination = await createRoom(HOMESERVER, caller.token, { name: DESTINATION });
  const second = await createRoom(HOMESERVER, caller.token, {
    name: SECOND_DESTINATION,
    encrypted,
  });
  await join(agent, roomId);
  const root = await say(caller, roomId, 'Call about the release and support handoff.');
  const turns = [
    { sender: caller.userId, text: 'Check the launch checklist.', offset_seconds: 0 },
    {
      sender: caller.userId,
      text: `Review the rollout in ${SOURCE_NAME} (${roomId}).`,
      offset_seconds: 4,
    },
    {
      sender: agent.userId,
      text: 'Ask @sample:example.org via https://matrix.to/#/#rollout:example.org or team@example.org.',
      offset_seconds: 11,
    },
    { sender: caller.userId, text: 'Hand off the support queue.', offset_seconds: 40 },
  ];
  await say(agent, roomId, 'Voice call summary', root, {
    format: 'org.matrix.custom.html',
    formatted_body: '<p>Voice call summary</p>',
    'io.mindroom.call_transcript': { duration_seconds: 125, turns },
  });
  if (encrypted) {
    // Retain the already seeded card while ensuring its live room is classified as encrypted.
    await matrixFetch(HOMESERVER, `/rooms/${encodeURIComponent(roomId)}/state/m.room.encryption`, {
      method: 'PUT',
      accessToken: caller.token,
      body: JSON.stringify({ algorithm: 'm.megolm.v1.aes-sha2' }),
    });
  }
  return { caller, roomId, root, destination, second };
};

const openCard = async (page: Page, data: Awaited<ReturnType<typeof seed>>) => {
  await seedSettings(page, { isPeopleDrawer: false });
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: data.caller.username,
    password: PASSWORD,
  });
  await page.goto(
    `/home/${encodeURIComponent(data.roomId)}?threadId=${encodeURIComponent(data.root)}`
  );
  const card = page.locator('[data-call-transcript]');
  await expect(card).toBeVisible({ timeout: 30_000 });
  const trigger = card.getByRole('button', { name: 'Share transcript' });
  await expect(trigger).toHaveCount(0);
  await card.getByRole('button', { name: /^Transcript/ }).click();
  await trigger.click();
  return page.getByRole('dialog', { name: 'Split and share transcript' });
};

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), 'Test homeserver is not running.');
  test.slow();
});

test('splits individual turns, reviews the exact excerpts, and posts each as a new message', async ({
  page,
}) => {
  const data = await seed();
  const dialog = await openCard(page, data);
  const turn = (number: number) =>
    dialog.getByRole('checkbox', { name: new RegExp(`^Turn ${number}:`) });
  await expect(turn(4)).toBeChecked();
  await expect(dialog.getByRole('button', { name: 'Review excerpts' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Clear', exact: true }).click();
  await turn(1).click();
  await turn(3).click({ modifiers: ['Shift'] });
  await expect(turn(2)).toBeChecked();
  await expect(turn(4)).not.toBeChecked();
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill('Release follow-up');
  await dialog
    .getByRole('textbox', { name: 'Intro note (optional)' })
    .fill('Review before Friday.');
  await dialog.getByRole('searchbox').fill('Release');
  await dialog.getByRole('button', { name: DESTINATION, exact: true }).click();
  const preview = dialog.locator('[data-call-excerpt-preview]');
  await expect(preview).toContainText('Robin Tester (0:00)');
  const firstHtml = await preview.innerHTML();

  await dialog.getByRole('button', { name: 'Add excerpt' }).click();
  await dialog.getByRole('button', { name: 'Select unassigned turns' }).click();
  await expect(turn(1)).not.toBeChecked();
  await expect(turn(4)).toBeChecked();
  await dialog.getByRole('textbox', { name: 'Title', exact: true }).fill('Support handoff');
  await dialog.getByRole('button', { name: SECOND_DESTINATION, exact: true }).click();
  const secondHtml = await preview.innerHTML();
  await dialog.getByRole('button', { name: 'Review excerpts' }).click();
  await expect(dialog.getByRole('heading', { name: `Destination: ${DESTINATION}` })).toBeVisible();
  await expect(
    dialog.getByRole('heading', { name: `Destination: ${SECOND_DESTINATION}` })
  ).toBeVisible();
  await expect(preview.nth(0)).toContainText('Review before Friday.');
  await expect(preview.nth(1)).toContainText('Hand off the support queue.');
  expect(await preview.nth(0).innerHTML()).toBe(firstHtml);
  expect(await preview.nth(1).innerHTML()).toBe(secondHtml);

  const sentTo = (roomId: string) =>
    page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' &&
        decodeURIComponent(new URL(response.url()).pathname).includes(
          `/rooms/${roomId}/send/m.room.message/`
        )
    );
  const targets = [
    { roomId: data.destination, html: firstHtml },
    { roomId: data.second, html: secondHtml },
  ];
  const posted = Promise.all(targets.map(({ roomId }) => sentTo(roomId)));
  await dialog.getByRole('button', { name: 'Confirm and share' }).click();
  const responses = await posted;
  const events = await Promise.all(
    responses.map(async (response, index) => {
      expect(response.ok()).toBe(true);
      const { event_id: eventId } = (await response.json()) as { event_id: string };
      const { roomId, html } = targets[index]!;
      const event = await matrixFetch<{ type: string; content: Record<string, unknown> }>(
        HOMESERVER,
        `/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(eventId)}`,
        { accessToken: data.caller.token }
      );
      expect(event.type).toBe('m.room.message');
      expect(event.content).toMatchObject({
        msgtype: 'm.text',
        formatted_body: html,
      });
      expect(event.content['m.mentions']).toEqual({});
      expect(event.content).not.toHaveProperty('m.relates_to');
      const postedText = `${String(event.content.body)} ${String(event.content.formatted_body)}`;
      expect(postedText).not.toContain(SOURCE_NAME);
      expect(postedText).not.toContain(data.roomId);
      expect(postedText).not.toMatch(/matrix\.to|@sample:|#rollout:|@caller_/);
      return eventId;
    })
  );
  expect(firstHtml).toContain('team@example.org');
  expect(firstHtml).not.toContain('Hand off the support queue.');
  expect(secondHtml).not.toContain('launch checklist');
  await expect(dialog.getByText('Sent', { exact: true })).toHaveCount(2);
  await dialog.getByRole('button', { name: 'Open room' }).first().click();
  await expect(dialog).toBeHidden();
  await expect(page).toHaveURL((url) =>
    decodeURIComponent(url.pathname).includes(data.destination)
  );
  const postedMessage = page.locator(`[data-message-id="${events[0]}"]`);
  await expect(postedMessage.getByText('Release follow-up', { exact: true })).toBeVisible({
    timeout: 30_000,
  });
  await expect(postedMessage.getByText(/Check the launch checklist/)).toBeVisible();
});

test('blocks plaintext rooms when the source room has encryption state', async ({ page }) => {
  const data = await seed(true);
  const dialog = await openCard(page, data);
  await expect(dialog.getByText(/only be shared to an encrypted room/)).toBeVisible();
  await expect(dialog.getByRole('button', { name: DESTINATION, exact: true })).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Review excerpts' })).toBeDisabled();
  await dialog.getByRole('button', { name: `${SECOND_DESTINATION} Encrypted` }).click();
  await dialog.getByRole('button', { name: 'Review excerpts' }).click();
  await expect(
    dialog.getByRole('heading', { name: `Destination: ${SECOND_DESTINATION}` })
  ).toBeVisible();
  await expect(dialog.getByRole('heading', { name: `Destination: ${DESTINATION}` })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('button', { name: 'Share transcript' })).toBeFocused();
});
