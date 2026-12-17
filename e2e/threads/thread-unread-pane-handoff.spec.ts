import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as homeserver,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, registerAgentAccount, sendRoomMessage, threadRelation } from '../helpers/matrix';
import { gapBelow, trackReads, settlePaint, threadPath } from '../helpers/threadHistory';

test.use({ viewport: { width: 1920, height: 1080 }, launchOptions: CHROMIUM_WITH_SCROLLBARS });

const readingOffset = (row: Locator) =>
  row.evaluate((element) => {
    const area = element.closest<HTMLElement>('[data-thread-header-scroller]');
    if (!area) throw new Error('Missing thread scroller');
    const padding = Number.parseFloat(getComputedStyle(area).scrollPaddingTop) || 0;
    return element.getBoundingClientRect().top - area.getBoundingClientRect().top - padding;
  });

const handoffAnswer = async (page: Page, mode: 'partial' | 'caught-up') => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${homeserver}`);
  const tag = Date.now().toString(36);
  const reader = await registerDisposableUser(`handoff_reader_${tag}`, 'handoff-fixture-password');
  const agent = await registerAgentAccount(homeserver, 'auditor');
  const name = `Review notes ${tag}`;
  const room = await createRoom(homeserver, reader.accessToken, { name, invite: [agent.userId] });
  await joinRoom(homeserver, agent.accessToken, room);
  const root = await sendRoomMessage(homeserver, reader.accessToken, room, {
    msgtype: 'm.text',
    body: 'List the verification steps',
  });
  const send = (content: Record<string, unknown>) =>
    sendRoomMessage(homeserver, agent.accessToken, room, { msgtype: 'm.text', ...content });
  const lastParagraph = 'Last, file the finished review.';
  const paragraphs = [
    'First, review the examples.',
    ...Array.from(
      { length: 72 },
      (_, i) =>
        `Step ${i + 1}: compare this note with the draft and record any differences in the review checklist.`
    ),
    lastParagraph,
  ];
  const complete = {
    msgtype: 'm.text',
    body: paragraphs.join('\n\n'),
    format: 'org.matrix.custom.html',
    formatted_body: paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join(''),
  };
  const reply = await send({
    body: 'Checking the examples',
    'io.mindroom.stream_status': 'streaming',
    ...threadRelation(root),
  });
  const finish = await send({
    ...complete,
    'io.mindroom.stream_status': 'completed',
    'm.new_content': { ...complete, 'io.mindroom.stream_status': 'completed' },
    'm.relates_to': { rel_type: 'm.replace', event_id: reply },
  });
  const reads = trackReads(page)(root);
  await loginWithPassword(page, { homeserver, ...reader });
  await expect(page.getByRole('link', { name }).first()).toBeVisible({ timeout: 30_000 });
  await page.goto(threadPath(room, root));
  const row = (pane: Locator) => pane.locator(`[data-message-id=${JSON.stringify(reply)}]`);
  const main = page.getByTestId('thread-column');
  const side = page.getByTestId('second-thread-panel');
  const scroller = (pane: Locator) => pane.locator('[data-thread-header-scroller]');
  const gap = (pane: Locator) => gapBelow(page, scroller(pane));
  const moveAside = async () => {
    await main.getByRole('button', { name: 'Thread options', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Keep on the side', exact: true }).click();
  };
  const last = (pane: Locator) => row(pane).getByText(lastParagraph, { exact: true });
  await expect(main.getByRole('separator', { name: 'New Messages' })).toBeInViewport();
  await expect.poll(() => reads.responses).toEqual([[finish, 200]]);
  if (mode === 'caught-up') {
    await main.getByRole('button', { name: 'Jump to Latest', exact: true }).click();
    await expect(last(main)).toBeInViewport();
    const height = (pane: Locator) =>
      row(pane).evaluate((node) => node.getBoundingClientRect().height);
    const wideHeight = await height(main);
    await moveAside();
    await expect.poll(() => height(side)).toBeGreaterThan(wideHeight + 100);
    await expect.poll(() => gap(side)).toBeLessThanOrEqual(2);
    await expect(last(side)).toBeInViewport();
  } else {
    // Move into the answer, not onto the divider or its predecessor.
    await row(main).getByText('First, review the examples.', { exact: true }).hover();
    await page.mouse.wheel(0, 150);
    await expect.poll(() => readingOffset(row(main))).toBeLessThan(-50);
    const offset = await readingOffset(row(main));
    await moveAside();
    await expect.poll(() => readingOffset(row(side))).toBeCloseTo(offset, 0);
    await expect(last(side)).not.toBeInViewport();
  }
  await settlePaint(page);
  expect(reads.dispatched).toEqual([finish]);
};

test('moving an opening snapshot preserves the reading offset without another receipt', async ({
  page,
}) => handoffAnswer(page, 'partial'));

test('moving a caught-up answer to a narrower pane keeps its actual latest edge', async ({
  page,
}) => handoffAnswer(page, 'caught-up'));
