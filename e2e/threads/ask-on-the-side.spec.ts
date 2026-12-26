import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { buildLoginPath } from '../env';
import { activeAccountButtonNamePattern, loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as homeserver,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { bounds, expectPageZoom } from '../helpers/hitAreas';
import { standInVisualViewport } from '../helpers/keyboardViewport';
import {
  allowActiveRunsState,
  allowBackgroundJobsState,
  joinRoom,
  matrixFetch,
  publishActiveRuns,
  redactEvent,
  registerAgentAccount,
  sendRoomMessage,
  sendStateEvent,
} from '../helpers/matrix';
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

async function setup(page: Page, withProgress = false, prepare?: () => Promise<void>) {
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
  await prepare?.();
  await page.goto(threadUrl(roomId, rootId));
  await expect(body(parent(page), replyId)).toBeVisible({ timeout: 30_000 });
  return {
    owner,
    agent,
    roomId,
    rootId,
    replyId,
    progressIds,
    agentMessage,
    redact: (id: string) => redactEvent(homeserver, agent.accessToken, roomId, id),
  };
}

async function selectBody(locator: Locator, suffix?: string) {
  await locator.scrollIntoViewIfNeeded();
  await locator.evaluate((element, suffix) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) =>
        node.parentElement?.closest('[data-find-ignore], button') || !node.textContent?.trim()
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT,
    });
    const range = document.createRange();
    const first = walker.nextNode();
    if (!first) throw new Error('Expected a selectable message');
    const start = suffix ? (first.textContent?.indexOf(suffix) ?? -1) : 0;
    if (start < 0) throw new Error(`Expected to find ${suffix} at the start of the message`);
    range.setStart(first, start);
    let last = first;
    for (let next = walker.nextNode(); next; next = walker.nextNode()) last = next;
    range.setEnd(last, last.textContent?.length ?? 0);
    const selected = window.getSelection();
    selected?.removeAllRanges();
    selected?.addRange(range);
  }, suffix);
}

async function dragToSelectReply(page: Page, reply: Locator, endIn?: string) {
  await reply.scrollIntoViewIfNeeded();
  const [start, end] = await reply.evaluate((element, endIn) => {
    const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()!;
    const range = document.createRange();
    const point = (text: Node, offset: number, trailing: boolean) => {
      range.setStart(text, offset);
      range.setEnd(text, offset + 1);
      const rect = range.getBoundingClientRect();
      return { x: trailing ? rect.right - 0.5 : rect.left + 0.5, y: rect.y + rect.height / 2 };
    };
    const last = endIn ? element.querySelector(endIn)!.firstChild! : text;
    return [point(text, 0, false), point(last, last.textContent!.length - 1, true)] as const;
  }, endIn);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 8 });
  await page.mouse.up();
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
  await yieldShot(page, 'desktop');
  if (process.env.ASK_SIDE_SHOTS) {
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('[data-theme-kind="dark"]').first()).toBeVisible();
    await shot(page, 'desktop-dark-action');
    await page.emulateMedia({ colorScheme: 'light' });
  }
  const selectedText = () => page.evaluate(() => window.getSelection()?.toString());
  expect(await selectedText()).toBe(streamText);
  await row(parent(page), replyId).locator('time').click();
  expect(await selectedText()).toBe(streamText);
  await expect(askAction).toHaveCount(0);

  const growing = 'The fern needs shade. It also likes humidity.';
  await agentMessage(edit(replyId, growing));
  await expect(streaming).toHaveText(growing);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  await expect(askAction).toHaveCount(0);

  await row(parent(page), replyId).focus();
  await dragToSelectReply(page, streaming);
  expect(await selectedText()).toBe(growing);
  await expect(askAction).toBeVisible();
  const later = `${growing} Check the soil.`;
  await agentMessage(edit(replyId, later));
  await expect(streaming).toHaveText(later);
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
  await expect(ask.locator('blockquote')).toHaveText(growing);
  await expect(ask).toBeFocused();
  await expect(composer(side(page))).toHaveText('Keep this parent draft');
  await expect(body(side(page), replyId)).toHaveText(later);
  const finished = `${later} Keep it away from the heater.`;
  await agentMessage(edit(replyId, finished, 'completed'));
  await expect(body(side(page), replyId)).toHaveText(finished);
  await expect(ask.locator('blockquote')).toHaveText(growing);
  await shot(page, 'desktop-after-ask');

  const secondQuote = 'Keep it away from the heater.';
  await row(side(page), replyId).focus();
  await selectBody(body(side(page), replyId), secondQuote);
  expect(await selectedText()).toBe(secondQuote);
  const askAgain = side(page).getByRole('button', { name: 'Ask on the side', exact: true });
  await askAgain.click();
  await expect(ask.locator('blockquote')).toHaveText([growing, secondQuote]);
  await expect(ask).toBeFocused();
  // Use real keystrokes and verify they land below the second quote, not in the kept pane.
  await page.keyboard.type(question);
  await expect(ask.locator(':scope > p').last()).toHaveText(question);
  await expect(composer(side(page))).toHaveText('Keep this parent draft');

  const sent = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' && response.url().includes('/send/m.room.message/'),
    { timeout: 10_000 }
  );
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

test('sends a quoted /leave in a fork without leaving the room', async ({ page }) => {
  test.setTimeout(240_000);
  const { owner, roomId, rootId, agentMessage } = await setup(page);
  const command = '/leave this room';
  const commandId = await agentMessage(replyTo(rootId, command));
  const reply = body(parent(page), commandId);
  await expect(reply).toHaveText(command);
  await selectBody(reply);
  await action(page).click();
  const ask = composer(parent(page));
  await expect(ask.locator('blockquote')).toHaveText(command);
  await expect(ask).toBeFocused();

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
    body: `> ${command}\n${question}`,
    'io.mindroom.fork': { thread_id: rootId, event_id: commandId },
  });
  const { event_id: forkId } = (await response.json()) as { event_id: string };
  await expect(body(parent(page), forkId)).toContainText(question);
  const joined = await matrixFetch<{ joined_rooms: string[] }>(homeserver, '/joined_rooms', {
    accessToken: owner.accessToken,
  });
  expect(joined.joined_rooms).toContain(roomId);
});

test('drags into a rendered formula and sends the entire formula once', async ({ page }) => {
  test.setTimeout(240_000);
  const { rootId, agentMessage } = await setup(page);
  const latex = 'x^2+y^2';
  const quote = `Use $${latex}$`;
  const formulaId = await agentMessage(replyTo(rootId, quote));
  const reply = body(parent(page), formulaId);
  const glyph = '.katex-html .mord.mathnormal';
  await expect(reply.locator(glyph).first()).toBeVisible();
  await dragToSelectReply(page, reply, glyph);
  expect(
    await reply.evaluate((element) => {
      const selection = element.ownerDocument.getSelection();
      const inGlyphs = (node: Node | null | undefined) =>
        !!node?.parentElement?.closest('.katex-html');
      return !inGlyphs(selection?.anchorNode) && inGlyphs(selection?.focusNode);
    })
  ).toBe(true);
  await action(page).click({ timeout: 10_000 });
  const ask = composer(parent(page));
  await expect(ask.locator('blockquote')).toHaveText(quote);
  await expect(ask).toBeFocused();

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
    body: `> ${quote}\n${question}`,
    'io.mindroom.fork': { thread_id: rootId, event_id: formulaId },
  });
  const { event_id: forkId } = (await response.json()) as { event_id: string };
  const annotation = body(parent(page), forkId).locator('annotation[encoding="application/x-tex"]');
  await expect(annotation).toHaveText([latex]);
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

test('keeps an encrypted fork draft in memory until reload', async ({ page }) => {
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

  const pressSend = async () => {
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
  const sendEncrypted = async (text: string) => {
    await page.locator('[data-editable-name="RoomInput"]').fill(text);
    return pressSend();
  };
  const orchard = await sendEncrypted('Encrypted orchard plan');
  await expect(page).toHaveURL((url) => url.searchParams.get('threadId') === orchard);
  await parent(page).getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page).toHaveURL((url) => !url.searchParams.has('threadId'));
  const root = await sendEncrypted('Encrypted greenhouse plan');
  await expect(page).toHaveURL((url) => url.searchParams.get('threadId') === root);
  const secret = 'Rare orchid prefers fog.';
  const reply = await sendEncrypted(secret);
  await expect(body(parent(page), reply)).toHaveText(secret);
  await selectBody(body(parent(page), reply));
  await action(page).click({ timeout: 10_000 });
  const input = composer(parent(page));
  const quote = input.locator('blockquote');
  const empty = async () => {
    await expect(input.locator('p [data-slate-zero-width]')).toHaveCount(1);
    await expect(input.locator('[data-slate-string]')).toHaveCount(0);
  };
  await expect(quote).toHaveText(secret);

  await quote.evaluate((element) => {
    const leaf = element.querySelector('[data-slate-string]')?.firstChild;
    if (!leaf) throw new Error('Missing quoted text');
    window.getSelection()?.collapse(leaf, 'Rare orchid'.length);
  });
  await page.keyboard.type(' note');
  await expect(quote).toHaveText('Rare orchid note prefers fog.');
  await input.locator(':scope > p').last().click();
  await page.keyboard.type('Water tomorrow');
  const draft = 'Rare orchid note prefers fog.Water tomorrow';
  await expect(input).toHaveText(draft);
  const stored = () =>
    page.evaluate(
      (id) =>
        Object.keys(localStorage)
          .filter((key) => key.startsWith('roomInputDraft:') && key.includes(id))
          .map((key) => localStorage.getItem(key))
          .join(''),
      roomId
    );
  expect(await stored()).toBe('');

  const showThread = async (id: string) => {
    await page.getByRole('link', { name: 'Private greenhouse', exact: true }).click();
    await expect(page).toHaveURL((url) => !url.searchParams.has('threadId'));
    await page.locator(`[data-compact-room-view] [data-thread-root-id="${id}"]`).click();
    await expect(page).toHaveURL((url) => url.searchParams.get('threadId') === id);
  };
  const forkUrl = page.url();
  await showThread(orchard);
  await empty();
  await input.fill('Check the orchard');
  expect(await stored()).toContain('Check the orchard');
  await page.goBack();
  await expect(page).toHaveURL((url) => !url.searchParams.has('threadId'));
  await page.goBack();
  await expect(page).toHaveURL(forkUrl);
  await expect(input).toHaveText(draft);
  expect(await stored()).not.toMatch(/Rare orchid|prefers fog|Water tomorrow/);

  await page.reload();
  await expect(input).toBeVisible({ timeout: 90_000 });
  await empty();
  await expect(quote).toHaveCount(0);

  // Sending a new encrypted quote must not affect the confirmed fork's next draft.
  await showThread(root);
  await expect(body(parent(page), reply)).toHaveText(secret);
  await selectBody(body(parent(page), reply));
  await action(page).click({ timeout: 10_000 });
  await expect(quote).toHaveText(secret);
  await input.locator(':scope > p').last().click();
  await page.keyboard.type('Does it need daily misting?');
  const sentFork = await pressSend();
  await expect(page).toHaveURL((url) => url.searchParams.get('threadId') === sentFork);
  await empty();
  await input.fill('An ordinary follow-up');
  expect(await stored()).toContain('An ordinary follow-up');
});

const yieldShot = async (page: Page, name: string) => {
  const dir = process.env.ASK_SIDE_YIELD_SHOTS;
  if (dir) await page.screenshot({ path: join(dir, `${name}.png`) });
};

// The English pill misses Ask by 1px at 100%; 110% is the next Page Zoom step.
for (const [locale, zoom, lessLabel, fullLabel, askLabel, jumpLabel] of [
  ['en', 110, 'Show less', 'Show full message', 'Ask on the side', 'Jump to Latest'],
  [
    'fr',
    100,
    'Afficher moins',
    'Afficher le message complet',
    'Poser une question dans un chat à côté',
    'Accéder au plus récent',
  ],
] as const) {
  test.describe(`sticky Show less (${locale}, ${zoom}%)`, () => {
    test.use({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
    test('yields while Ask shows and folds after dismissal', async ({ page }) => {
      test.setTimeout(240_000);
      const { owner, roomId, rootId, replyId, agentMessage } = await setup(page, false, () =>
        page.evaluate(
          ({ locale, zoom }) => {
            localStorage.setItem('i18nextLng', locale);
            const settings = JSON.parse(localStorage.getItem('settings') ?? '{}') as object;
            localStorage.setItem('settings', JSON.stringify({ ...settings, pageZoom: zoom }));
          },
          { locale, zoom }
        )
      );
      if (zoom === 100) await expect(page.locator('html')).toHaveCSS('font-size', '16px');
      else await expectPageZoom(page, zoom);
      const tall = await sendRoomMessage(
        homeserver,
        owner.accessToken,
        roomId,
        replyTo(
          rootId,
          Array.from(
            { length: 24 },
            (_, i) => `Note ${i + 1}: Check the moisture in every pot before watering.`
          ).join('\n\n')
        )
      );
      const latest = await agentMessage(replyTo(rootId, 'Check the shade screens.'));
      const thread = parent(page);
      await expect(body(thread, latest)).toBeInViewport();
      const more = row(thread, tall).getByRole('button', { name: fullLabel, exact: true });
      const less = row(thread, tall).locator('[data-message-disclosure-toggle]');
      await more.tap({ timeout: 10_000 });
      const scroller = thread.locator('[data-message-scrollport]');
      await scroller.evaluate((el) => el.scrollTo(0, 0));
      const jump = thread.getByRole('button', { name: jumpLabel, exact: true });
      await expect(jump).toBeVisible();
      await expect(thread.locator('[data-room-dock]')).toHaveText('');
      await expect(less).toHaveAccessibleName(lessLabel);
      await expect(less).toBeInViewport();
      const initial = await bounds(less);
      const ask = thread.getByRole('button', { name: askLabel, exact: true });
      await selectBody(body(thread, replyId));
      await expect(ask).toBeVisible();
      const [askBox, lessBox, jumpBox] = await Promise.all([
        bounds(ask),
        bounds(less),
        bounds(jump),
      ]);
      console.log(`sticky ${locale} ${zoom}%`, { ask: askBox, less: lessBox, jump: jumpBox });
      expect(jumpBox.left).toBeGreaterThan(270);
      expect(lessBox).toEqual(initial);
      const left = Math.max(askBox.left, lessBox.left);
      const right = Math.min(askBox.right, lessBox.right);
      const top = Math.max(askBox.top, lessBox.top);
      const bottom = Math.min(askBox.bottom, lessBox.bottom);
      expect(left).toBeLessThan(right);
      expect(top).toBeLessThan(bottom);
      expect(
        await less.evaluate(
          (button, { x, y }) =>
            document.elementsFromPoint(x, y).some((hit) => button.contains(hit)),
          { x: (left + right) / 2, y: (top + bottom) / 2 }
        ),
        'the sticky pill must not be hit-testable under Ask'
      ).toBe(false);
      await expect(less).toBeHidden();
      if (locale === 'en' && process.env.ASK_SIDE_YIELD_SHOTS) {
        await yieldShot(page, 'phone-light');
        await page.emulateMedia({ colorScheme: 'dark' });
        await expect(page.locator('[data-theme-kind="dark"]').first()).toBeVisible();
        await yieldShot(page, 'phone-dark');
        await page.emulateMedia({ colorScheme: 'light' });
      }
      // Dismiss by tapping outside Ask; Escape has its own focus-composer shortcut.
      await body(thread, tall).tap({ position: { x: 160, y: 80 }, timeout: 10_000 });
      await expect(ask).toHaveCount(0);
      await expect(less).toBeVisible();
      expect(await bounds(less)).toEqual(initial);
      if (locale === 'en') await yieldShot(page, 'show-less-restored');
      await less.tap({ timeout: 10_000 });
      await expect(more).toBeVisible();
      await expect(more).toHaveAttribute('aria-expanded', 'false');
    });
  });
}

test.describe('in a landscape keyboard pane', () => {
  test.use({ viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true });
  test('keeps Ask inside the 98px keyboard band', async ({ context, page }) => {
    test.setTimeout(240_000);
    await standInVisualViewport(context);
    // With its details collapsed, the banner leaves the center of this keyboard band free.
    const { replyId } = await setup(page, false, () =>
      page.evaluate(() => {
        const settings = JSON.parse(localStorage.getItem('settings') ?? '{}') as object;
        localStorage.setItem(
          'settings',
          JSON.stringify({ ...settings, threadBannerCollapsed: true })
        );
      })
    );
    const thread = parent(page);
    const area = thread.locator('[data-room-area]');
    await composer(thread).tap();
    await expect(composer(thread)).toBeFocused();
    await selectBody(body(thread, replyId));
    const ask = action(page);
    await expect(ask).toBeVisible();
    await page.evaluate(() => window.__setKeyboardViewport?.(98, 0, 'resize'));
    await expect.poll(async () => (await bounds(area)).height).toBe(98);
    const [pane, box, editor, banner] = await Promise.all([
      bounds(area),
      bounds(ask),
      bounds(composer(thread)),
      bounds(thread.locator('[data-thread-header-banner]')),
    ]);
    console.log('keyboard', { pane, ask: box, editor, banner });
    const touchReach = Math.max(0, (44 - box.height) / 2);
    expect(box.top - touchReach, 'Ask starts inside the keyboard pane').toBeGreaterThanOrEqual(
      pane.top
    );
    expect(box.bottom + touchReach).toBeLessThanOrEqual(pane.bottom);
    expect(box.left).toBeGreaterThanOrEqual(pane.left);
    expect(box.right).toBeLessThanOrEqual(pane.right);
    await ask.tap({ timeout: 10_000 });
    await expect(page).toHaveURL((url) => url.searchParams.get('forkAt') === replyId);
    await expect(composer(thread).locator('blockquote')).toHaveText(streamText);
  });
});

async function setupScrollableThread(page: Page, prepare?: () => Promise<void>) {
  const fixture = await setup(page, false, prepare);
  let latest = fixture.replyId;
  for (let n = 1; n <= 28; n += 1)
    latest = await fixture.agentMessage(
      replyTo(fixture.rootId, `Greenhouse note ${n}\nCheck the soil and water the ferns.`)
    );
  const thread = parent(page);
  const scroller = thread.locator('[data-thread-count]').locator('xpath=../..');
  await expect(body(thread, latest)).toBeInViewport();
  await expect
    .poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight))
    .toBeGreaterThan(400);
  const selectOlder = async () => {
    await scroller.evaluate((el) => el.scrollTo(0, 0));
    const older = body(thread, fixture.replyId);
    await expect(older).toBeAttached();
    await selectBody(older);
  };
  return { ...fixture, thread, latest, selectOlder };
}

test('lets expanded jobs take a hit through the Ask lane', async ({ page }) => {
  test.setTimeout(240_000);
  const { owner, agent, roomId, rootId, thread, selectOlder } = await setupScrollableThread(page);
  await allowBackgroundJobsState(homeserver, owner.accessToken, roomId);
  await sendStateEvent(
    homeserver,
    agent.accessToken,
    roomId,
    'io.mindroom.background_jobs',
    agent.userId,
    {
      jobs: Array.from({ length: 6 }, (_, i) => ({
        job_id: `watering-${i}`,
        thread_id: rootId,
        kind: 'tool',
        tool: `water_ferns_${i}`,
        status: 'running',
        requester_id: owner.userId,
        started_at: new Date().toISOString(),
      })),
    }
  );
  const jobs = thread.locator('[data-jobs-bar]');
  await jobs.getByRole('button', { name: /6 background jobs/ }).click();
  await expect(jobs).toHaveAttribute('data-jobs-bar', 'expanded');
  await selectOlder();
  const ask = action(page);
  await expect(ask).toBeVisible();
  const [box, bar] = await Promise.all([bounds(ask), bounds(jobs)]);
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  console.log('jobs stacking', { ask: box, bar });
  expect(y).toBeGreaterThan(bar.top);
  expect(y).toBeLessThan(bar.bottom);
  expect(
    await jobs.evaluate((el, point) => el.contains(document.elementFromPoint(point.x, point.y)), {
      x,
      y,
    }),
    'jobs must take the overlapping hit'
  ).toBe(true);
});

async function expectSeparate(ask: Locator, jump: Locator, phone: boolean) {
  const [a, j] = await Promise.all([ask.boundingBox(), jump.boundingBox()]);
  if (!a || !j) throw new Error('Both controls must have hit areas');
  const halfWidth = (box: typeof a) => Math.max(box.width, phone ? 44 : 0) / 2;
  const halfHeight = (box: typeof a) => Math.max(box.height, phone ? 44 : 0) / 2;
  const horizontal = Math.abs(a.x + a.width / 2 - (j.x + j.width / 2));
  const vertical = Math.abs(a.y + a.height / 2 - (j.y + j.height / 2));
  expect(
    Math.max(horizontal - halfWidth(a) - halfWidth(j), vertical - halfHeight(a) - halfHeight(j)),
    'the hit areas should not intersect'
  ).toBeGreaterThanOrEqual(0);
  if (phone) {
    for (const control of [ask, jump]) {
      expect(
        await control.evaluate((button) => {
          const { x, y, width, height } = button.getBoundingClientRect();
          return [
            [0, -21],
            [0, 21],
            [-21, 0],
            [21, 0],
          ].every(([dx, dy]) =>
            button.contains(document.elementFromPoint(x + width / 2 + dx!, y + height / 2 + dy!))
          );
        }),
        'the 44 px touch target must take its own hits'
      ).toBe(true);
    }
  }
}

for (const phone of [false, true]) {
  test.describe(phone ? 'on a touch phone' : 'on desktop', () => {
    if (phone) test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    test('keeps Ask and Jump to Latest independently usable', async ({ page }) => {
      test.setTimeout(240_000);
      const { owner, agent, roomId, rootId, replyId, thread, latest, selectOlder } =
        await setupScrollableThread(page);
      const jump = thread.getByRole('button', { name: 'Jump to Latest', exact: true });
      const ask = action(page);
      const press = (control: Locator) =>
        phone ? control.tap({ timeout: 10_000 }) : control.click({ timeout: 10_000 });
      const showBoth = async () => {
        await selectOlder();
        await expect(jump).toBeVisible();
        await expect(ask).toBeVisible();
      };
      await showBoth();
      await expectSeparate(ask, jump, phone);
      const shots = process.env.ASK_SIDE_JUMP_SHOTS;
      if (shots) {
        const device = phone ? 'phone' : 'desktop';
        await page.screenshot({ path: join(shots, `${device}-light.png`) });
        await page.emulateMedia({ colorScheme: 'dark' });
        await expect(page.locator('[data-theme-kind="dark"]').first()).toBeVisible();
        await page.screenshot({ path: join(shots, `${device}-dark.png`) });
        await page.emulateMedia({ colorScheme: 'light' });
      }
      await press(jump);
      await expect(jump).toHaveCount(0);
      await expect(body(thread, latest)).toBeInViewport();
      expect(new URL(page.url()).searchParams.has('forkAt')).toBe(false);

      if (shots && !phone) {
        await selectBody(body(thread, latest));
        await expect(ask).toBeVisible();
        await expect(jump).toHaveCount(0);
        await page.screenshot({ path: join(shots, 'desktop-jump-hidden.png') });
      }

      // Full-width jobs lift Jump into the center. Park the mouse away from the new
      // bar so it stays folded; the expanded bar intentionally takes overlapping hits.
      if (!phone) await page.mouse.move(0, 0);
      await allowBackgroundJobsState(homeserver, owner.accessToken, roomId);
      await sendStateEvent(
        homeserver,
        agent.accessToken,
        roomId,
        'io.mindroom.background_jobs',
        agent.userId,
        {
          jobs: [
            {
              job_id: 'greenhouse',
              thread_id: rootId,
              kind: 'tool',
              tool: 'check_soil',
              status: 'running',
              requester_id: owner.userId,
              started_at: new Date().toISOString(),
            },
          ],
        }
      );
      const jobs = thread.locator('[data-jobs-bar]');
      await expect(jobs).toBeVisible();
      await expect(jobs).toHaveAttribute('data-jobs-bar', '');
      await showBoth();
      await expectSeparate(ask, jump, phone);
      await press(ask);
      await expect(page).toHaveURL((url) => url.searchParams.get('forkAt') === replyId);
      await expect(composer(thread).locator('blockquote')).toHaveText(streamText);
    });
  });
}

test.describe('on a 360px touch phone', () => {
  test.use({ viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true });
  test('fits the long French Ask label at 150% Page Zoom', async ({ page }) => {
    test.setTimeout(240_000);
    const { thread, replyId, latest, selectOlder } = await setupScrollableThread(page, async () => {
      await page.evaluate(() => {
        localStorage.setItem('i18nextLng', 'fr');
        const settings = JSON.parse(localStorage.getItem('settings') ?? '{}') as object;
        localStorage.setItem('settings', JSON.stringify({ ...settings, pageZoom: 150 }));
      });
    });
    await expectPageZoom(page, 150);
    const ask = thread.getByRole('button', {
      name: 'Poser une question dans un chat à côté',
      exact: true,
    });
    const jump = thread.getByRole('button', { name: 'Accéder au plus récent', exact: true });
    const area = thread.locator('[data-room-area]');
    const showBoth = async () => {
      await selectOlder();
      await expect(jump).toBeVisible();
      await expect(ask).toBeVisible();
    };
    await showBoth();
    const pane = await bounds(area);
    for (const control of [ask, jump]) {
      const box = await bounds(control);
      expect(box.left).toBeGreaterThanOrEqual(pane.left);
      expect(box.right).toBeLessThanOrEqual(pane.right);
      expect(box.top).toBeGreaterThanOrEqual(pane.top);
      expect(box.bottom).toBeLessThanOrEqual(pane.bottom);
    }
    await expectSeparate(ask, jump, true);
    const shots = process.env.ASK_SIDE_JUMP_SHOTS;
    if (shots) await page.screenshot({ path: join(shots, 'phone-french-150.png') });
    await jump.tap();
    await expect(jump).toHaveCount(0);
    await expect(body(thread, latest)).toBeInViewport();
    await showBoth();
    await ask.tap();
    await expect(page).toHaveURL((url) => url.searchParams.get('forkAt') === replyId);
    await expect(composer(thread).locator('blockquote')).toHaveText(streamText);
  });
});

test.describe('on a touch phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test('leaves the typing dismiss touch target usable while Ask is shown', async ({ page }) => {
    test.setTimeout(240_000);
    const { owner, agent, roomId, rootId, thread, replyId } = await setupScrollableThread(page);
    const roomPath = `/rooms/${encodeURIComponent(roomId)}`;
    const agentPath = encodeURIComponent(agent.userId);
    const put = (path: string, content: object) =>
      matrixFetch(homeserver, path, {
        method: 'PUT',
        accessToken: agent.accessToken,
        body: JSON.stringify(content),
      });
    await put(`/profile/${agentPath}/displayname`, { displayname: 'Helper' });
    await allowActiveRunsState(homeserver, owner.accessToken, roomId);
    await publishActiveRuns(homeserver, agent, roomId, [rootId]);
    await put(`${roomPath}/typing/${agentPath}`, { typing: true, timeout: 120_000 });
    const dismiss = thread.getByRole('button', { name: 'Drop Typing Status' });
    await expect(dismiss).toBeVisible();
    await selectBody(body(thread, replyId));
    await expect(action(page)).toBeVisible();
    await expect(thread.getByRole('button', { name: 'Jump to Latest', exact: true })).toBeVisible();
    const editor = thread.locator('[data-footer-of="thread"] [data-editor-layout]').locator('..');
    const { top } = await bounds(editor);
    const point = await dismiss.evaluate((button, y) => {
      const { left, width } = button.getBoundingClientRect();
      const x = left + width / 2;
      return { x, y, ownsHit: button.contains(document.elementFromPoint(x, y)) };
    }, top - 43);
    expect(point.ownsHit, 'the top of the typing dismiss target should take its own tap').toBe(
      true
    );
    await page.touchscreen.tap(point.x, point.y);
    await expect(dismiss).toHaveCount(0);
    expect(new URL(page.url()).searchParams.has('forkAt')).toBe(false);
  });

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
      if (colorScheme === 'light') {
        await test.step('unencrypted fork text and quote survive a reload', async () => {
          const input = composer(parent(page));
          await input.locator(':scope > p').last().click();
          await page.keyboard.insertText(question);
          await expect(input).toContainText(question);
          await page.reload();
          await expect(input).toBeVisible({ timeout: 90_000 });
          await expect(quote).toHaveText(streamText);
          await expect(input).toContainText(question);
        });
      }
    });
  }
});
