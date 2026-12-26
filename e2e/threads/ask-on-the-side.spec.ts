import { expect, test, type Locator, type Page } from '@playwright/test';
import { buildLoginPath } from '../env';
import { activeAccountButtonNamePattern } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as homeserver,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, registerAgentAccount, sendRoomMessage } from '../helpers/matrix';

const password = 'side-chat-test-password';
const streamText = 'The fern needs shade.';
const question = 'Which fern should go by the window?';
const replyTo = (rootId: string, body: string) => ({
  msgtype: 'm.text',
  body,
  'm.relates_to': {
    rel_type: 'm.thread',
    event_id: rootId,
    is_falling_back: true,
    'm.in_reply_to': { event_id: rootId },
  },
});
const parent = (page: Page) => page.getByTestId('thread-column');
const side = (page: Page) => page.getByTestId('second-thread-panel');
const composer = (pane: Locator) => pane.locator('[data-editable-name="RoomInput"]');
const row = (pane: Locator, id: string) => pane.locator(`[data-message-id="${id}"]`);
const body = (pane: Locator, id: string) =>
  row(pane, id).locator('[data-find-searchable="body"]').first();
const action = (page: Page) => page.getByRole('button', { name: 'Ask on the side', exact: true });
const threadUrl = (roomId: string, rootId: string) =>
  `/home/${encodeURIComponent(roomId)}/?threadId=${encodeURIComponent(rootId)}`;

test.use({ viewport: { width: 1600, height: 900 } });

async function setup(page: Page) {
  test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${homeserver}`);
  const nonce = Math.random().toString(36).slice(2, 9);
  const owner = await registerDisposableUser(`side_${nonce}`, password);
  const agent = await registerAgentAccount(homeserver, `side_${nonce}`);
  const roomId = await createRoom(homeserver, owner.accessToken, {
    name: 'Fern greenhouse',
    invite: [agent.userId],
  });
  await joinRoom(homeserver, agent.accessToken, roomId);
  const send = (text: string) =>
    sendRoomMessage(homeserver, owner.accessToken, roomId, { msgtype: 'm.text', body: text });
  const rootId = await send('Plan the greenhouse layout');
  const replyId = await sendRoomMessage(homeserver, agent.accessToken, roomId, {
    ...replyTo(rootId, streamText),
    'io.mindroom.stream_status': 'streaming',
  });
  await page.goto(buildLoginPath(homeserver, false));
  await page.locator('input[name="usernameInput"]').fill(owner.username);
  await page.locator('input[name="passwordInput"]').fill(password);
  await page.getByRole('button', { name: 'Login' }).click();
  await expect(
    page.getByRole('button', { name: activeAccountButtonNamePattern }).first()
  ).toBeVisible({ timeout: 120_000 });
  await page.goto(threadUrl(roomId, rootId));
  await expect(body(parent(page), replyId)).toBeVisible({ timeout: 30_000 });
  return {
    rootId,
    replyId,
    agentMessage: (content: Record<string, unknown>) =>
      sendRoomMessage(homeserver, agent.accessToken, roomId, content),
  };
}

async function selectBody(locator: Locator) {
  await locator.scrollIntoViewIfNeeded();
  await locator.evaluate((element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) =>
        node.parentElement?.closest('[data-find-ignore], button') || !node.textContent?.trim()
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT,
    });
    const range = document.createRange();
    const first = walker.nextNode();
    if (!first) throw new Error('Expected a selectable message');
    range.setStart(first, 0);
    let last = first;
    for (let next = walker.nextNode(); next; next = walker.nextNode()) last = next;
    range.setEnd(last, last.textContent?.length ?? 0);
    const selected = window.getSelection();
    selected?.removeAllRanges();
    selected?.addRange(range);
  });
}

test('asks in the main column while the parent stays live beside it', async ({ page }) => {
  test.setTimeout(240_000);
  const { rootId, replyId, agentMessage } = await setup(page);
  await composer(parent(page)).fill('Keep this parent draft');
  await expect(action(page)).toHaveCount(0);
  const streaming = body(parent(page), replyId);
  await row(parent(page), replyId).focus();
  await selectBody(streaming);
  const growing = 'The fern needs shade. It also likes humidity.';
  await agentMessage({
    msgtype: 'm.text',
    body: `* ${growing}`,
    'm.relates_to': { rel_type: 'm.replace', event_id: replyId },
    'm.new_content': { msgtype: 'm.text', body: growing, 'io.mindroom.stream_status': 'streaming' },
  });
  const askAction = action(page);
  await expect(askAction).toBeVisible();
  for (let tab = 0; tab < 12; tab += 1) {
    await page.keyboard.press('Tab');
    await expect(composer(parent(page))).not.toBeFocused();
    if (await askAction.and(page.locator(':focus')).count()) break;
  }
  await expect(askAction).toBeFocused();
  await page.keyboard.press('Enter');

  await expect.poll(() => new URL(page.url()).searchParams.get('forkAt')).toBe(replyId);
  const ask = composer(parent(page));
  await expect(ask.locator('blockquote')).toHaveText(streamText);
  await expect(ask).toBeFocused();
  await expect(composer(side(page))).toHaveText('Keep this parent draft');
  await expect(body(side(page), replyId)).toHaveText(growing);

  const sent = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' && response.url().includes('/send/m.room.message/')
  );
  await page.keyboard.insertText(question);
  await page.keyboard.press('Enter');
  const response = await sent;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toMatchObject({
    'io.mindroom.fork': { thread_id: rootId, event_id: replyId },
  });
  const { event_id: forkId } = (await response.json()) as { event_id: string };
  await expect.poll(() => new URL(page.url()).searchParams.get('threadId')).toBe(forkId);
  await expect(body(parent(page), forkId)).toContainText(question);

  const answer = 'Use a bird’s nest fern.';
  const answerId = await agentMessage(replyTo(forkId, answer));
  await expect(body(parent(page), answerId)).toHaveText(answer);
  await expect(body(side(page), answerId)).toHaveCount(0);
  await side(page).getByRole('button', { name: 'Swap sides' }).click();
  await expect(body(parent(page), replyId)).toHaveText(growing);
  await expect(body(side(page), answerId)).toHaveText(answer);
});
