import { expect, test, type Locator, type Page } from '@playwright/test';
import { buildLoginPath } from '../env';
import { activeAccountButtonNamePattern, loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as homeserver,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, redactEvent, registerAgentAccount, sendRoomMessage } from '../helpers/matrix';
import { setRoomCompact } from '../helpers/roomViewSwitch';

const password = 'side-chat-test-password';
const streamText = 'The fern needs shade.';
const question = 'Which fern should go by the window?';
const progress = ['Checking the soil.', 'Measuring the light.'];
const edit = (id: string, body: string, status = 'streaming') => ({
  msgtype: 'm.text',
  body: `* ${body}`,
  'm.relates_to': { rel_type: 'm.replace', event_id: id },
  'm.new_content': { msgtype: 'm.text', body, 'io.mindroom.stream_status': status },
});
const shot = async (page: Page, name: string) => {
  if (process.env.ASK_SIDE_SHOTS) await page.screenshot({ path: `a1-shots/${name}.png` });
};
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

test.use({ viewport: { width: 1600, height: 900 }, colorScheme: 'light' });

async function setup(page: Page, withProgress = false) {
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
  const agentMessage = (content: Record<string, unknown>) =>
    sendRoomMessage(homeserver, agent.accessToken, roomId, content);
  const progressIds: string[] = [];
  if (withProgress) {
    for (const note of progress)
      progressIds.push(
        await agentMessage({ ...replyTo(rootId, note), 'io.mindroom.stream_status': 'completed' })
      );
  }
  const replyId = await agentMessage({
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
    progressIds,
    agentMessage,
    redact: (id: string) => redactEvent(homeserver, agent.accessToken, roomId, id),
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
  const askAction = action(page);
  await expect(askAction).toBeVisible();
  await shot(page, 'desktop-light-action');
  if (process.env.ASK_SIDE_SHOTS) {
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('[data-theme-kind="dark"]').first()).toBeVisible();
    await shot(page, 'desktop-dark-action');
    await page.emulateMedia({ colorScheme: 'light' });
  }
  const growing = 'The fern needs shade. It also likes humidity.';
  await agentMessage(edit(replyId, growing));
  await expect(streaming).toHaveText(growing);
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
  const finished = `${growing} Keep it away from the heater.`;
  await agentMessage(edit(replyId, finished, 'completed'));
  await expect(body(side(page), replyId)).toHaveText(finished);
  await expect(ask.locator('blockquote')).toHaveText(streamText);
  await shot(page, 'desktop-after-ask');

  const sent = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' && response.url().includes('/send/m.room.message/'),
    { timeout: 10_000 }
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
  await expect(body(side(page), replyId)).toHaveText(finished);
  await side(page).getByRole('button', { name: 'Expand', exact: true }).click({ timeout: 10_000 });
  await expect(body(parent(page), replyId)).toHaveText(finished);
  await expect(side(page)).toHaveCount(0);
});

test('keeps the quote through an automatic fold and a keyboard close', async ({ page }) => {
  test.setTimeout(240_000);
  const { replyId, progressIds, agentMessage } = await setup(page, true);
  const note = body(parent(page), progressIds[0]!);
  const disclosure = page.locator('[data-turn-break]').getByRole('button');
  await selectBody(note);
  await expect(action(page)).toBeVisible();
  await agentMessage(edit(replyId, streamText, 'completed'));
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
  await expect(note).toHaveCount(0);
  await expect(action(page)).toBeVisible();

  await disclosure.click();
  await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
  await selectBody(note);
  await expect(action(page)).toBeVisible();
  await disclosure.press('Enter');
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
  await expect(note).toHaveCount(0);
  await action(page).click({ timeout: 10_000 });
  await expect(composer(parent(page)).locator('blockquote')).toHaveText(progress[0]!);
});

test('does not quote a redacted edit or original message', async ({ page }) => {
  test.setTimeout(240_000);
  const { replyId, agentMessage, redact } = await setup(page);
  const reply = body(parent(page), replyId);
  const edited = 'The fern needs afternoon shade.';
  const editId = await agentMessage(edit(replyId, edited));
  await expect(reply).toHaveText(edited);
  await selectBody(reply);
  await expect(action(page)).toBeVisible();
  await redact(editId);
  await expect(reply).toHaveText(streamText);
  await action(page).click({ timeout: 10_000 });
  await expect(action(page)).toHaveCount(0);
  expect(new URL(page.url()).searchParams.has('forkAt')).toBe(false);

  await selectBody(reply);
  await expect(action(page)).toBeVisible();
  await redact(replyId);
  await expect(reply).toHaveCount(0);
  await action(page).click({ timeout: 10_000 });
  await expect(action(page)).toHaveCount(0);
  await expect(composer(parent(page)).locator('blockquote')).toHaveCount(0);
  expect(new URL(page.url()).searchParams.has('forkAt')).toBe(false);
});

test('keeps only typed characters after reloading an encrypted fork', async ({ page }) => {
  test.setTimeout(240_000);
  test.skip(!(await disposableHomeserverIsUp()), `No disposable homeserver at ${homeserver}`);
  const reader = await registerDisposableUser(`side_private_${Date.now().toString(36)}`, password);
  const roomId = await createRoom(homeserver, reader.accessToken, {
    name: 'Private greenhouse',
    encrypted: true,
  });
  await loginWithPassword(page, { homeserver, ...reader });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  await setRoomCompact(page, true);

  const sendEncrypted = async (text: string) => {
    await page.locator('[data-editable-name="RoomInput"]').fill(text);
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => r.request().method() === 'PUT' && r.url().includes('/send/m.room.encrypted/'),
        { timeout: 20_000 }
      ),
      page.keyboard.press('Enter'),
    ]);
    expect(response.ok()).toBe(true);
    return ((await response.json()) as { event_id: string }).event_id;
  };
  const root = await sendEncrypted('Encrypted greenhouse plan');
  await expect(page).toHaveURL((url) => url.searchParams.get('threadId') === root);
  const secret = 'Rare orchid prefers fog.';
  const reply = await sendEncrypted(secret);
  await expect(body(parent(page), reply)).toHaveText(secret);
  await selectBody(body(parent(page), reply));
  await action(page).click({ timeout: 10_000 });
  const input = composer(parent(page));
  const quote = input.locator('blockquote');
  await expect(quote).toHaveText(secret);

  await quote.evaluate((element) => {
    const leaf = element.querySelector('[data-slate-string]')?.firstChild;
    if (!leaf) throw new Error('Missing quoted text');
    window.getSelection()?.collapse(leaf, 'Rare orchid'.length);
  });
  await page.keyboard.type(' note');
  await expect(quote).toHaveText('Rare orchid note prefers fog.');
  await page.keyboard.press('End');
  await page.keyboard.type(' tail');
  await expect(quote).toHaveText('Rare orchid note prefers fog. tail');
  await input.locator(':scope > p').last().click();
  await page.keyboard.type('Water tomorrow');
  await expect(input).toHaveText('Rare orchid note prefers fog. tailWater tomorrow');
  const stored = await page.evaluate(
    (id) =>
      Object.keys(localStorage)
        .filter((key) => key.startsWith('roomInputDraft:') && key.includes(id))
        .map((key) => localStorage.getItem(key))
        .join(''),
    roomId
  );
  expect(stored).toContain(' note');
  expect(stored).toContain(' tail');
  expect(stored).toContain('Water tomorrow');
  expect(stored).not.toMatch(/Rare orchid|prefers fog/);
  await page.reload();
  await expect(quote).toHaveText('note tail');
  await expect(input).toHaveText('note tailWater tomorrow');
});

test.describe('on a touch phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  for (const colorScheme of ['light', 'dark'] as const) {
    test(`taps the docked action after native selection clears (${colorScheme})`, async ({
      page,
    }) => {
      test.setTimeout(240_000);
      await page.emulateMedia({ colorScheme });
      const { replyId } = await setup(page);
      await selectBody(body(parent(page), replyId));
      await expect(action(page)).toBeVisible();
      await shot(page, `phone-${colorScheme}-action`);
      await page.evaluate(() => window.getSelection()?.removeAllRanges());
      await expect(action(page)).toBeVisible();
      await action(page).tap({ timeout: 10_000 });
      const quote = composer(parent(page)).locator('blockquote');
      await expect(quote).toHaveText(streamText);
      await expect(side(page)).toHaveCount(0);
      await shot(page, `phone-${colorScheme}-after-ask`);
    });
  }
});
