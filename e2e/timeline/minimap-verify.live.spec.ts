/* eslint-disable no-await-in-loop -- Replies must arrive in alternating sender order. */
import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { getHomeserver } from '../env';
import { loginWithPassword } from '../helpers/auth';
import { DISPOSABLE_HOMESERVER, registerDisposableUser } from '../helpers/disposableAccounts';
import {
  createPrivateRoom,
  joinRoom,
  registerAgentAccount,
  sendRoomMessage,
  threadRelation,
} from '../helpers/matrix';
import { settlePaint, threadPath } from '../helpers/threadHistory';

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
  const human = await registerDisposableUser(`minimap_${randomUUID()}`, randomUUID());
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
  await loginWithPassword(page, { homeserver, ...human });
  await page.goto(threadPath(roomId, rootId));
  const thread = page.getByTestId('thread-column');
  const scroller = thread.locator('[data-thread-header-scroller]');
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
  const jumpTo = async (leg: 'setup' | 'out' | 'return') => {
    const outward = leg === 'out';
    await hoverStripe(outward ? QUESTION_COUNT : 0);
    const motion = await scroller.evaluateHandle(
      (el, { leg, id }) => {
        const start = el.scrollTop;
        const readable = (padded = false) => {
          const message = el.querySelector(`[data-message-id="${CSS.escape(id)}"]`);
          const banner = el.querySelector('[data-thread-header-banner]');
          if (!message || !banner) return false;
          const view = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          const top = padded
            ? view.top + Number.parseFloat(style.scrollPaddingTop)
            : Math.max(view.top, banner.getBoundingClientRect().bottom);
          const bottom = view.bottom - Number.parseFloat(style.scrollPaddingBottom);
          const row = message.getBoundingClientRect();
          return row.height > 0 && row.top >= top && row.bottom <= bottom;
        };
        // Only setup may already be positioned. A prior leg's scrollend cannot prove fresh travel.
        let endedAt = leg === 'setup' && readable(true) ? start : undefined;
        const events = new AbortController();
        const onScroll = () => {
          endedAt = undefined;
        };
        const onScrollEnd = () => {
          const moved = leg === 'out' ? el.scrollTop > start : el.scrollTop < start;
          if (moved && readable()) endedAt = el.scrollTop;
        };
        el.addEventListener('scroll', onScroll, { signal: events.signal });
        el.addEventListener('scrollend', onScrollEnd, { signal: events.signal });
        return { landed: () => endedAt === el.scrollTop && readable(), stop: () => events.abort() };
      },
      { leg, id: outward ? lastQuestionId : rootId }
    );
    try {
      await page.mouse.down();
      await page.mouse.up();
      const isSettled = () => motion.evaluate(({ landed }) => landed());
      await expect
        .poll(
          async () => {
            if (!(await isSettled())) return false;
            await settlePaint(page);
            return isSettled();
          },
          { message: `minimap ${leg} jump finished with its message readable` }
        )
        .toBe(true);
    } finally {
      await motion.evaluate(({ stop }) => stop());
      await motion.dispose();
    }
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
  await jumpTo('setup');
  await expect(root).toBeInViewport();
  await expect(root).toContainText(ROOT_QUESTION);
  await expect(last).toHaveAttribute('data-in-view', 'false');

  await jumpTo('out');
  await expect(first).toHaveAttribute('data-in-view', 'false');
  await expect(last).toHaveAttribute('data-in-view', 'true');
  await expect(lastQuestion).toBeInViewport();

  await expect(root).not.toBeInViewport();
  await jumpTo('return');
  await expect(root).toBeInViewport();
  await expect(first).toHaveAttribute('data-in-view', 'true');
  await page.screenshot({ path: 'ui-audit/minimap-clicked.png' });
});
