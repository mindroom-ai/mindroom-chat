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
import { settlePaint } from '../helpers/threadHistory';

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
        ...(turn === 1 && {
          format: 'org.matrix.custom.html',
          formatted_body:
            '<p>Question number 1 about the <strong>setup</strong>?</p><p>Where does it start?</p>',
        }),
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
  const home = page.getByRole('navigation', { name: 'Home', exact: true });
  await home.locator(`[data-room-id="${roomId}"]`).getByRole('link').click();
  await page.locator(`[data-compact-room-view] button[data-thread-root-id="${rootId}"]`).click();
  const thread = page.getByTestId('thread-column');
  const root = thread.locator(`[data-message-id="${rootId}"]`);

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
  const readable = (id: string, index?: number) =>
    thread.evaluate(
      (column, target) => {
        const box = (selector: string) => column.querySelector(selector)?.getBoundingClientRect();
        const row = box(`[data-message-id="${CSS.escape(target.id)}"]`);
        const view = box('[data-thread-header-scroller]');
        const banner = box('[data-thread-header-banner]');
        const footer = box('[data-footer-of="thread"]');
        if (!row?.height || !view || !banner || !footer) return false;
        const top = Math.max(0, view.top, banner.bottom);
        const bottom = Math.min(innerHeight, view.bottom, footer.top);
        if (row.top < top || row.bottom > bottom) return false;
        if (target.index === undefined) return true;
        const stripe = column.querySelectorAll('[data-minimap-strip]')[target.index];
        return stripe?.getAttribute('data-in-view') === 'true';
      },
      { id, index }
    );
  const jumpTo = async (index: number, id: string) => {
    await hoverStripe(index);
    const motion = await rail.evaluateHandle(
      (button, direction) => {
        const el = button.closest<HTMLElement>('[data-thread-header-scroller]')!;
        const events = new AbortController();
        const options = { signal: events.signal };
        let start: number | undefined;
        let end: number | undefined;
        let moved = false;
        const onDown = (event: Event) => {
          if (event instanceof PointerEvent && event.isPrimary && event.button === 0)
            start = el.scrollTop;
        };
        const onMotion = ({ type }: Event) => {
          const offset = el.scrollTop;
          if (type === 'scroll') moved = start !== undefined && direction * (offset - start) > 0;
          end = type === 'scrollend' && moved ? offset : undefined;
        };
        button.addEventListener('pointerdown', onDown, { ...options, capture: true });
        el.addEventListener('scroll', onMotion, options);
        el.addEventListener('scrollend', onMotion, options);
        return {
          offset: () => (end === el.scrollTop ? end : undefined),
          stop: () => events.abort(),
        };
      },
      index === 0 ? -1 : 1
    );
    try {
      await page.mouse.down();
      await page.mouse.up();
      const completedOffset = () => motion.evaluate(({ offset }) => offset());
      const landed = async () => {
        const end = await completedOffset();
        if (end === undefined) return false;
        await settlePaint(page);
        return (await readable(id, index)) && (await completedOffset()) === end;
      };
      await expect.poll(landed, { message: `stripe ${index}: settled and readable` }).toBe(true);
    } finally {
      await motion.evaluate(({ stop }) => stop());
      await motion.dispose();
    }
  };

  // Hover the second stripe: see the formatted follow-up question, not the answer.
  await hoverStripe(1);
  await expect(
    minimap.getByText('Question number 1 about the setup?', { exact: true })
  ).toBeVisible();
  await expect(minimap.locator('strong')).toHaveText('setup');
  await expect(minimap.getByText('Where does it start?', { exact: true })).toBeVisible();
  await expect(rail).toHaveAttribute(
    'aria-valuetext',
    'Question number 1 about the setup? Where does it start?'
  );
  await expect(minimap.getByText(/^Answer number 2\./)).toHaveCount(0);
  await page.screenshot({ path: 'ui-audit/minimap-hover.png' });
  for (let index = 2; index < QUESTION_COUNT; index += 1) {
    await hoverStripe(index);
    await expect(
      minimap.getByText(`Question number ${index} about the setup?`, { exact: true })
    ).toBeVisible();
  }

  // Start at the root so the jump to the last stripe must move the viewport.
  const first = strips.nth(0);
  if (!(await readable(rootId))) await jumpTo(0, rootId);
  await expect(first).toHaveAttribute('data-in-view', 'true');
  await expect(root).toContainText(ROOT_QUESTION);
  await expect(strips.nth(QUESTION_COUNT)).toHaveAttribute('data-in-view', 'false');

  await jumpTo(QUESTION_COUNT, lastQuestionId);
  await expect(first).toHaveAttribute('data-in-view', 'false');
  await expect(root).not.toBeInViewport();
  await jumpTo(0, rootId);
  await page.screenshot({ path: 'ui-audit/minimap-clicked.png' });
});
