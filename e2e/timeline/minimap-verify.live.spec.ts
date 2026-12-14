/* eslint-disable no-await-in-loop -- Replies must arrive in alternating sender order. */
import { expect, test } from '@playwright/test';
import { getHomeserver, getPrimaryCredentials } from '../env';
import { loginWithPassword } from '../helpers/auth';
import { DISPOSABLE_HOMESERVER } from '../helpers/disposableAccounts';
import {
  createPrivateRoom,
  joinRoom,
  loginToMatrix,
  registerAgentAccount,
  sendRoomMessage,
  threadRelation,
} from '../helpers/matrix';
import { threadPath } from '../helpers/threadHistory';

const ROOT_QUESTION = 'Root question: how does the whole local stack fit together?';
const QUESTION_COUNT = 5;
const paragraph =
  'This is a deliberately long explanation of how the parts of the local stack fit together. ' +
  'Each part has its own role in delivering a conversation, from loading its history to rendering ' +
  'new messages and showing their previews. The explanation takes several lines so there is ' +
  'room to scroll between the start and the end of the conversation.';

// Manual verification capture for the timeline minimap (ISSUE-219).
test('timeline minimap: stripes render, hover previews, click jumps', async ({ page }) => {
  const homeserver = getHomeserver();
  expect(homeserver, 'Minimap seeds only the disposable homeserver').toBe(DISPOSABLE_HOMESERVER);
  const credentials = getPrimaryCredentials();
  const human = await loginToMatrix(homeserver, credentials.username, credentials.password);
  const agent = await registerAgentAccount(homeserver, 'minimap');
  const roomId = await createPrivateRoom(homeserver, human.accessToken, {
    name: 'Minimap Long Room',
    invite: [agent.userId],
  });
  expect(await joinRoom(homeserver, agent.accessToken, roomId)).toBe(roomId);
  const rootId = await sendRoomMessage(homeserver, human.accessToken, roomId, {
    msgtype: 'm.text',
    body: `${ROOT_QUESTION} ${paragraph}`,
  });
  let lastQuestionId = rootId;
  for (let turn = 0; turn <= QUESTION_COUNT; turn += 1) {
    if (turn > 0) {
      lastQuestionId = await sendRoomMessage(homeserver, human.accessToken, roomId, {
        msgtype: 'm.text',
        body: `Question number ${turn} about the setup?`,
        ...threadRelation(rootId),
      });
    }
    await sendRoomMessage(homeserver, agent.accessToken, roomId, {
      msgtype: 'm.text',
      body: `Answer number ${turn + 1}. ${paragraph} ${paragraph}`,
      ...threadRelation(rootId),
      'io.mindroom.ai_run': { version: 1, status: 'completed' },
    });
  }

  // Short viewport so the thread overflows and jumps actually scroll.
  await page.setViewportSize({ width: 1200, height: 520 });
  await loginWithPassword(page, { homeserver, ...credentials });
  await page.goto(threadPath(roomId, rootId));
  const thread = page.getByTestId('thread-column');
  const root = thread.locator(`[data-message-id="${rootId}"]`);
  const lastQuestion = thread.locator(`[data-message-id="${lastQuestionId}"]`);

  // One stripe per loaded human message (root plus questions); agent replies get none.
  const minimap = thread.getByTestId('timeline-minimap');
  await expect(minimap).toBeVisible();
  const strips = minimap.locator('[data-minimap-strip]');
  await expect(strips).toHaveCount(1 + QUESTION_COUNT);
  await page.screenshot({ path: 'ui-audit/minimap-rest.png' });

  const rail = minimap.getByRole('slider');
  const hoverStripe = async (index: number) => {
    const stripe = await strips.nth(index).boundingBox();
    const box = await rail.boundingBox();
    if (!stripe || !box) throw new Error('Minimap rail or stripe has no bounding box');
    // The end stripes are centered on the rail's edges. Point at the part inside the button.
    const y = Math.max(box.y + 1, Math.min(stripe.y + stripe.height / 2, box.y + box.height - 1));
    await page.mouse.move(box.x + box.width / 2, y);
    await expect(rail).toHaveAttribute('aria-valuenow', String(index));
  };
  const jumpTo = async (index: number) => {
    await hoverStripe(index);
    await page.mouse.down();
    await page.mouse.up();
  };

  // Hover the second stripe: the first follow-up question and its answer share a preview.
  await hoverStripe(1);
  await expect(
    minimap.getByText('Question number 1 about the setup?', { exact: true })
  ).toBeVisible();
  await expect(minimap.getByText(/^Answer number 2\./)).toBeVisible();
  await page.screenshot({ path: 'ui-audit/minimap-hover.png' });

  // Start at the root so the jump to the last stripe must move the viewport.
  const first = strips.nth(0);
  const last = strips.nth(QUESTION_COUNT);
  await jumpTo(0);
  await expect(root).toBeInViewport();
  await expect(root).toContainText(ROOT_QUESTION);
  await expect(last).toHaveAttribute('data-in-view', 'false');

  await jumpTo(QUESTION_COUNT);
  await expect(first).toHaveAttribute('data-in-view', 'false');
  await expect(last).toHaveAttribute('data-in-view', 'true');
  await expect(lastQuestion).toBeInViewport();

  await jumpTo(0);
  await expect(root).toBeInViewport();
  await expect(first).toHaveAttribute('data-in-view', 'true');
  // The root is the first row. Being in view does not mean the smooth jump has reached the top.
  const scroller = thread.locator('[data-timeline-rows][data-thread-count]').locator('xpath=../..');
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(0);
  await page.screenshot({ path: 'ui-audit/minimap-clicked.png' });
});
