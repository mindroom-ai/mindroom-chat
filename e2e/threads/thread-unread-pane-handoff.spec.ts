import { expect, test, type Locator } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as homeserver,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, registerAgentAccount, sendRoomMessage } from '../helpers/matrix';
import { settlePaint, threadPath } from '../helpers/threadHistory';

test.use({ viewport: { width: 1920, height: 1080 }, launchOptions: CHROMIUM_WITH_SCROLLBARS });

const readingOffset = (row: Locator) =>
  row.evaluate((element) => {
    const area = element.closest<HTMLElement>('[data-thread-header-scroller]');
    if (!area) throw new Error('Missing thread scroller');
    const padding = Number.parseFloat(getComputedStyle(area).scrollPaddingTop) || 0;
    return element.getBoundingClientRect().top - area.getBoundingClientRect().top - padding;
  });

test('moving a partially read answer preserves its offset and does not acknowledge its finish', async ({
  page,
}) => {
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
  const reply = await send({
    body: 'Checking the examples',
    'io.mindroom.stream_status': 'streaming',
    'm.relates_to': { rel_type: 'm.thread', event_id: root },
  });
  const lastParagraph = 'Last, file the finished review.';
  const paragraphs = [
    'First, review the examples.',
    ...Array.from({ length: 72 }, (_, i) => `Step ${i + 1}: compare this note with the draft.`),
    lastParagraph,
  ];
  const complete = {
    msgtype: 'm.text',
    body: paragraphs.join('\n\n'),
    format: 'org.matrix.custom.html',
    formatted_body: paragraphs.map((paragraph) => `<p>${paragraph}</p>`).join(''),
    'io.mindroom.stream_status': 'completed',
  };
  const finish = await send({
    ...complete,
    'm.new_content': complete,
    'm.relates_to': { rel_type: 'm.replace', event_id: reply },
  });
  const dispatched: string[] = [];
  page.on('request', (request) => {
    const id = /\/receipt\/[^/]+\/([^/?]+)/.exec(request.url())?.[1];
    if (id && request.method() === 'POST') {
      const { thread_id: threadId } = request.postDataJSON() as { thread_id?: string };
      if (threadId === root) dispatched.push(decodeURIComponent(id));
    }
  });
  await loginWithPassword(page, { homeserver, ...reader });
  await expect(page.getByRole('link', { name }).first()).toBeVisible({ timeout: 30_000 });
  await page.goto(threadPath(room, root));
  const row = (pane: Locator) => pane.locator(`[data-message-id=${JSON.stringify(reply)}]`);
  const main = page.getByTestId('thread-column');
  const side = page.getByTestId('second-thread-panel');
  await expect(main.getByRole('separator', { name: 'New Messages' })).toBeInViewport();
  await expect(row(main)).toContainText(lastParagraph);
  // Move a little way INTO the long row, rather than restoring the divider or its predecessor.
  await row(main).getByText('First, review the examples.', { exact: true }).hover();
  await page.mouse.wheel(0, 150);
  await expect.poll(() => readingOffset(row(main))).toBeLessThan(-50);
  const offset = await readingOffset(row(main));
  expect(dispatched).toEqual([]);

  await main.getByRole('button', { name: 'Thread options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Keep on the side', exact: true }).click();
  await expect.poll(() => readingOffset(row(side))).toBeCloseTo(offset, 0);
  await expect(row(side).getByText(lastParagraph, { exact: true })).not.toBeInViewport();
  await settlePaint(page);
  expect(dispatched).toEqual([]);

  await side.locator('[data-thread-header-scroller]').hover();
  const accepted = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      decodeURIComponent(new URL(response.url()).pathname).endsWith(`/receipt/m.read/${finish}`)
  );
  await page.mouse.wheel(0, 10_000);
  await expect(row(side).getByText(lastParagraph, { exact: true })).toBeInViewport();
  expect((await accepted).status()).toBe(200);
  expect(dispatched).toEqual([finish]);
});
