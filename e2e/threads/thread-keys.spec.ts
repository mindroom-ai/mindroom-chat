import fs from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { AXE_PATH, axeFindings } from '../helpers/axe';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  addRoomToSpace,
  createPrivateSpace,
  joinRoom,
  sendRoomMessage,
  sendStateEvent,
  sendThreadInRoom,
  threadRelation,
} from '../helpers/matrix';
import { setRoomCompact } from '../helpers/roomViewSwitch';
import { COMPACT_VIEW, expectCompactCardCount, walkCompactCards } from '../helpers/compactCards';
import { selectThreadLayout, showResolvedThreads, threadOverview } from '../helpers/threadOverview';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';

// Into a thread and out of it by keyboard, in a Compact room against the disposable homeserver of
// `just hs-up` (or a slot of scripts/e2e-slot.sh). Alt and the right arrow goes one level in (the
// composer, the cards, the focused card's thread), Alt and the left arrow one level out; Mod, Alt
// and the arrows move the focus through the cards; the plain arrows, Home and End move between
// focused cards; Mod, Shift and Enter resolves a focused card's thread. A composer with text
// keeps Alt and the left arrow. Set THREAD_KEYS_SHOTS=<dir> to also save screenshots.
const PASSWORD = 'thread-keys-spec-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.THREAD_KEYS_SHOTS;
const MAC = process.platform === 'darwin';
const TOPICS = [
  'Prune the apple trees',
  'Order new ladders',
  'Fix the cider press',
  'Paint the barn',
];
const LONG_ORCHARD_TOPICS = Array.from(
  { length: 60 },
  (_, index) => `Row ${index + 1} of the orchard`
);

const cards = (page: Page) => page.locator('[data-compact-room-view] [data-thread-root-id]');
const card = (page: Page, threadId: string) =>
  page.locator(`[data-compact-room-view] [data-thread-root-id="${threadId}"]`);
const cardOrder = (page: Page) =>
  cards(page).evaluateAll((elements) =>
    elements.map((element) => element.getAttribute('data-thread-root-id') ?? '')
  );
const banner = (page: Page) => page.locator('[data-thread-context-banner]');
const previousThread = (page: Page) =>
  banner(page).getByRole('button', { name: 'Focus the previous thread', exact: true });
const nextThread = (page: Page) =>
  banner(page).getByRole('button', { name: 'Focus the next thread', exact: true });
const openThread = (page: Page) => new URL(page.url()).searchParams.get('threadId');
const composer = (page: Page) => page.locator('[data-room-footer]').getByRole('textbox').last();
/** The composer's text, without its placeholder and the fillers of empty lines. */
const composerText = (page: Page) =>
  composer(page).evaluate((element) => {
    const copy = element.cloneNode(true) as HTMLElement;
    copy
      .querySelectorAll('[data-slate-placeholder]')
      .forEach((placeholder) => placeholder.remove());
    return (copy.textContent ?? '').replace(/[\u200B\uFEFF]/g, '');
  });

/** Nothing happened after a key: give the app a moment to act on it first. */
const settle = (page: Page) => page.waitForTimeout(400);

test.beforeEach(async () => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
});

/** A Compact room of one thread per topic, open on a page `width` wide: its cards' thread IDs. */
const openOrchard = async (
  page: Page,
  tag: string,
  width: number,
  topics: readonly string[] = TOPICS
): Promise<string[]> => {
  const me = await registerDisposableUser(`thread_keys_${tag}_${RUN}`, PASSWORD);
  const roomId = await createRoom(HOMESERVER, me.accessToken, { name: 'Orchard' });
  const roots: string[] = [];
  for (const topic of topics) {
    // eslint-disable-next-line no-await-in-loop
    const rootId = await sendRoomMessage(HOMESERVER, me.accessToken, roomId, {
      msgtype: 'm.text',
      body: topic,
    });
    roots.push(rootId);
    // eslint-disable-next-line no-await-in-loop
    await sendRoomMessage(HOMESERVER, me.accessToken, roomId, {
      msgtype: 'm.text',
      body: `A first note on: ${topic}`,
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: rootId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: rootId },
      },
    });
  }

  await page.setViewportSize({ width, height: 800 });
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: me.username,
    password: PASSWORD,
  });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  await setRoomCompact(page, true);
  const view = page.locator(COMPACT_VIEW);
  await expect(view).toHaveAttribute('data-compact-card-count', String(topics.length), {
    timeout: 30_000,
  });
  const mounted = await cardOrder(page);
  if (mounted.length === topics.length) return mounted;
  const order = await walkCompactCards(view, roots);
  expect(order).toHaveLength(topics.length);
  await view.evaluate((element) => {
    element.scrollTop = 0;
  });
  return order;
};

test('the keyboard goes into a thread and out again, and between the cards', async ({ page }) => {
  test.setTimeout(180_000);
  const order = await openOrchard(page, 'full', 1280);
  const [first, second, third, fourth] = order as [string, string, string, string];

  await test.step('Alt and the right arrow goes from the composer to the cards, the left arrow back', async () => {
    await composer(page).click();
    await page.keyboard.press('Alt+ArrowRight');
    await expect(card(page, first)).toBeFocused();
    await expect(card(page, first)).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(composer(page)).toBeFocused();
    expect(openThread(page)).toBeNull();
  });

  await test.step('Mod, Alt and the down arrow moves the focus from the composer into the cards', async () => {
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect(card(page, first)).toBeFocused();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect(card(page, second)).toBeFocused();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
    await expect(card(page, first)).toBeFocused();
    // The focus shows after a chord too, where a browser reports no `:focus-visible`.
    await expect(card(page, first)).toHaveCSS('outline-style', 'solid');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/thread-keys-focused-card.png` });
  });

  await test.step('the arrows, Home and End move between focused cards', async () => {
    await page.keyboard.press('ArrowDown');
    await expect(card(page, second)).toBeFocused();
    await page.keyboard.press('End');
    await expect(card(page, fourth)).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(card(page, fourth)).toBeFocused();
    await page.keyboard.press('Home');
    await expect(card(page, first)).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(card(page, second)).toBeFocused();
  });

  await test.step('Alt and the right arrow opens the focused card', async () => {
    await page.keyboard.press('Alt+ArrowRight');
    await expect(banner(page)).toBeVisible({ timeout: 30_000 });
    expect(openThread(page)).toBe(second);
  });

  await test.step("the back button names its keys, and a composer's text keeps them", async () => {
    const back = banner(page).getByRole('button', { name: 'Back', exact: true });
    await expect(back).toHaveAttribute('aria-keyshortcuts', 'Alt+ArrowLeft');
    await back.hover();
    const tooltip = page.getByRole('tooltip').filter({ hasText: 'Back' });
    await expect(tooltip).toContainText(MAC ? '⌥←' : 'Alt+←');
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/thread-keys-back-tooltip.png` });
    await page.mouse.move(640, 500);

    await composer(page).click();
    await page.keyboard.type('draft');
    // Alt and the left arrow moves by word in text, so the thread stays.
    await page.keyboard.press('Alt+ArrowLeft');
    await settle(page);
    expect(openThread(page)).toBe(second);
    // A full-screen step shortcut does not take over a composer containing a draft.
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await settle(page);
    expect(openThread(page)).toBe(second);
    expect(await composerText(page)).toBe('draft');
    await nextThread(page).click();
    await expect.poll(() => openThread(page)).toBe(third);
    await expect.poll(() => composerText(page)).toBe('');
    await previousThread(page).click();
    await expect.poll(() => openThread(page)).toBe(second);
    await expect.poll(() => composerText(page)).toBe('draft');
    await composer(page).click();
    await expect(async () => {
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.press('Backspace');
      expect(await composerText(page)).toBe('');
    }).toPass({ timeout: 10_000 });
  });

  await test.step('the remappable thread keys and chevrons step without stacking entries', async () => {
    await expect(nextThread(page)).toHaveAttribute(
      'aria-keyshortcuts',
      `${MAC ? 'Meta' : 'Control'}+Alt+ArrowDown`
    );
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect.poll(() => openThread(page)).toBe(third);
    await nextThread(page).click();
    await expect.poll(() => openThread(page)).toBe(fourth);
    await expect(nextThread(page)).toBeDisabled();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await settle(page);
    expect(openThread(page)).toBe(fourth);
    await previousThread(page).click();
    await expect.poll(() => openThread(page)).toBe(third);
    await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
    await expect.poll(() => openThread(page)).toBe(second);
    await previousThread(page).click();
    await expect.poll(() => openThread(page)).toBe(first);
    await expect(previousThread(page)).toBeDisabled();
    await nextThread(page).click();
    await expect.poll(() => openThread(page)).toBe(second);
  });

  await test.step('a narrow full-screen header keeps its stepping buttons and menu in view', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(previousThread(page)).toBeInViewport();
    await expect(nextThread(page)).toBeInViewport();
    await expect(banner(page).getByRole('button', { name: 'Thread options' })).toBeInViewport();
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  await test.step('Alt and the left arrow leaves the thread for its card, Alt and the right arrow opens it again', async () => {
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(banner(page)).toHaveCount(0);
    await expect(cards(page)).toHaveCount(TOPICS.length);
    expect(openThread(page)).toBeNull();
    await expect(card(page, second)).toBeFocused();
    await expect(card(page, second)).toHaveCSS('outline-style', 'solid');
    await page.keyboard.press('Alt+ArrowRight');
    await expect(banner(page)).toBeVisible();
    expect(openThread(page)).toBe(second);
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(banner(page)).toHaveCount(0);
    await expect(card(page, second)).toBeFocused();
    // The next thread from here: the down arrow, then in.
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Alt+ArrowRight');
    await expect(banner(page)).toBeVisible();
    expect(openThread(page)).toBe(third);
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(banner(page)).toHaveCount(0);
    await expect(card(page, third)).toBeFocused();
    // One more level out: the composer.
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(composer(page)).toBeFocused();
    // Without a thread or a focused card, the keys are the browser's.
    await page.keyboard.press('Alt+ArrowLeft');
    await settle(page);
    await expect(cards(page)).toHaveCount(TOPICS.length);
    // From the composer, Alt and the right arrow goes to the card of the thread just left.
    await page.keyboard.press('Alt+ArrowRight');
    await expect(card(page, third)).toBeFocused();
    await page.keyboard.press('Alt+ArrowLeft');
    await expect(composer(page)).toBeFocused();
  });

  await test.step('from outside the cards, the focus goes to the card beside the thread just left', async () => {
    await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
    await expect(card(page, second)).toBeFocused();
  });

  await test.step("Mod, Shift and Enter resolves the focused card's thread and moves on", async () => {
    await page.keyboard.press('ControlOrMeta+Shift+Enter');
    await expect(card(page, third)).toBeFocused();
    // The resolved thread's card says so, or has left the list with the filter that hides them.
    await expect(async () => {
      const resolved = card(page, second);
      if ((await resolved.count()) > 0) {
        await expect(resolved.locator('[data-compact-card-resolved-badge]')).toBeVisible();
      }
    }).toPass({ timeout: 15_000 });
  });

  await test.step('the shortcuts dialog lists the thread keys', async () => {
    await page.keyboard.press('ControlOrMeta+/');
    const row = (id: string) => page.locator(`[data-shortcut-row="${id}"]`);
    await expect(row('nextThread')).toContainText('Focus the next thread');
    await expect(row('nextThread')).toContainText('↓');
    await expect(row('leaveThread')).toContainText('Leave the open thread');
    await expect(row('openThread')).toBeVisible();
    await expect(row('previousThread')).toBeVisible();
    if (SHOTS) {
      await row('leaveThread').scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${SHOTS}/thread-keys-help.png` });
    }
    await page.keyboard.press('ControlOrMeta+/');
    await expect(row('nextThread')).toHaveCount(0);
  });
});

test('full-screen step shortcuts leave Thread options open', async ({ page }) => {
  test.setTimeout(180_000);
  const [first] = (await openOrchard(page, 'step_menu', 1280)) as [string];
  await card(page, first).click();
  await expect(nextThread(page)).toBeEnabled();
  await banner(page).getByRole('button', { name: 'Thread options', exact: true }).click();
  const menu = page.getByRole('menu');
  const item = menu.getByRole('menuitem').first();
  await item.focus();
  await expect(item).toBeFocused();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await settle(page);
  expect(openThread(page)).toBe(first);
  await expect(menu).toBeVisible();
  await expect(item).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
});

test('full-screen stepping leaves an invalid title draft available to correct', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const [first, second] = (await openOrchard(page, 'step_title', 1280)) as [string, string];
  await card(page, first).click();
  await expect(nextThread(page)).toBeEnabled();
  await banner(page).locator('[data-thread-context-root-title]').dblclick();
  const field = banner(page).getByRole('textbox', { name: 'Summary', exact: true });
  const draft = 'Orchard '.repeat(40).trim();
  await field.fill(draft);
  await field.press('Enter');
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  await nextThread(page).evaluate((button: HTMLButtonElement) => button.click());
  await settle(page);
  expect(openThread(page)).toBe(first);
  const more = banner(page).getByRole('button', { name: 'Thread options', exact: true });
  await more.focus();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await settle(page);
  expect(openThread(page)).toBe(first);
  await expect(nextThread(page)).toBeDisabled();
  await expect(field).toHaveValue(draft);
  await more.click();
  await page.getByRole('menuitem', { name: 'Hide thread details', exact: true }).click();
  const showDetails = banner(page).getByRole('button', {
    name: 'Show thread details',
    exact: true,
  });
  await expect(showDetails).toBeFocused();
  await expect(nextThread(page)).toBeEnabled();
  await showDetails.click();
  await expect(field).toHaveCount(0);
  await expect(more).toBeFocused();
  await nextThread(page).click();
  await expect.poll(() => openThread(page)).toBe(second);
});

test('full-screen stepping cannot drop an attachment or reply draft', async ({ page }) => {
  test.setTimeout(180_000);
  const [, second, third] = (await openOrchard(page, 'staged', 1280)) as [string, string, string];
  await card(page, second).click();
  await expect(nextThread(page)).toBeEnabled();

  const column = page.getByTestId('thread-column');
  const attachment = column.getByText('orchard-notes.txt', { exact: true });
  const cancelReply = column.getByRole('button', { name: 'Cancel reply' });
  const chooser = page.waitForEvent('filechooser');
  await column.getByRole('button', { name: 'Attach files' }).click();
  await (
    await chooser
  ).setFiles({
    name: 'orchard-notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Orchard notes'),
  });
  await expect(attachment).toBeVisible();
  await composer(page).click();
  expect(await composerText(page)).toBe('');
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await settle(page);
  expect(openThread(page)).toBe(second);
  await expect(nextThread(page)).toBeDisabled();
  await expect(previousThread(page)).toBeDisabled();
  await expect(attachment).toBeVisible();

  const reply = column.locator('[data-message-id]').filter({ hasText: 'A first note on:' });
  await reply.hover();
  await reply.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(cancelReply).toBeVisible();
  await column.getByRole('button', { name: 'Remove All', exact: true }).click();
  await expect(attachment).toHaveCount(0);
  await expect(nextThread(page)).toBeDisabled();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
  await settle(page);
  expect(openThread(page)).toBe(second);
  await expect(cancelReply).toBeVisible();

  await cancelReply.click();
  await nextThread(page).click();
  await expect.poll(() => openThread(page)).toBe(third);
  await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
  await expect.poll(() => openThread(page)).toBe(second);
  await expect(cancelReply).toHaveCount(0);
  await expect(attachment).toHaveCount(0);
});

test('full-screen stepping leaves the kept thread recovery control alone', async ({ page }) => {
  test.setTimeout(180_000);
  const [first, neighbor] = (await openOrchard(page, 'recovery', 1600)) as [string, string];
  await card(page, neighbor).click({ modifiers: ['ControlOrMeta'] });
  await expect(page.getByTestId('second-thread-panel')).toBeVisible();
  await card(page, first).click();
  await page.setViewportSize({ width: 790, height: 780 });
  await expect(nextThread(page)).toBeEnabled();
  const recovery = page.getByTestId('second-thread-recovery');
  const restore = recovery.getByRole('button', { name: /^Open side thread:/ });
  const close = recovery.getByRole('button', { name: 'Close thread', exact: true });
  await expect(restore).toBeVisible();
  const keptLabel = (await restore.getAttribute('aria-label'))!;
  const address = page.url();
  await close.focus();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await settle(page);
  await expect(page).toHaveURL(address);
  await expect(close).toBeFocused();
  await expect(restore).toHaveAttribute('aria-label', keptLabel);
});

test('full-screen stepping leaves an inline media edit in place', async ({ page }) => {
  test.setTimeout(180_000);
  const [first, neighbor] = (await openOrchard(page, 'inline_edit', 1280)) as [string, string];
  await card(page, first).click();
  await expect(nextThread(page)).toBeEnabled();
  const column = page.getByTestId('thread-column');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64'
  );
  const choose = async (action: string, name: string) => {
    const picker = page.waitForEvent('filechooser');
    await column.getByRole('button', { name: action, exact: true }).click();
    await (await picker).setFiles({ name, mimeType: 'image/png', buffer: png });
  };
  await choose('Attach files', 'orchard-original.png');
  await expect(column.getByText('orchard-original.png', { exact: true })).toBeVisible();
  await column.getByRole('button', { name: 'Send message', exact: true }).click();
  const original = column.locator('[data-message-id^="$"]').filter({
    has: page.getByRole('img', { name: 'orchard-original.png', exact: true }),
  });
  await expect(original).toBeVisible({ timeout: 30_000 });
  const id = await original.getAttribute('data-message-id');
  const row = column.locator(`[data-message-id="${id}"]`);
  await row.hover();
  await row.getByRole('button', { name: 'Edit Message', exact: true }).click();
  const caption = row.locator('[data-editable-name="MediaMessageEditor"]');
  await expect(caption).toBeFocused();
  await page.keyboard.insertText('Keep this orchard caption');
  await choose('Replace image', 'orchard-replacement.png');
  const replacement = row.getByText('orchard-replacement.png', { exact: true });
  await expect(replacement).toBeVisible();

  await nextThread(page).evaluate((button: HTMLButtonElement) => button.click());
  await expect.poll(() => openThread(page)).toBe(first);
  await banner(page).getByRole('button', { name: 'Thread options', exact: true }).focus();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await settle(page);
  expect(openThread(page)).toBe(first);
  await expect(nextThread(page)).toBeDisabled();
  await expect(caption).toHaveText('Keep this orchard caption');
  await expect(replacement).toBeVisible();
  await row.getByRole('button', { name: 'Cancel', exact: true }).click();
  await nextThread(page).click();
  await expect.poll(() => openThread(page)).toBe(neighbor);
});

test('beside its thread, the keys reach the cards and open the next thread', async ({ page }) => {
  test.setTimeout(180_000);
  const order = await openOrchard(page, 'beside', 1600);
  // Later shortcuts need to reach the second card after its thread is resolved.
  await showResolvedThreads(page);
  const [, second, third] = order as [string, string, string, string];

  await card(page, second).click();
  await expect(banner(page)).toBeVisible({ timeout: 30_000 });
  await banner(page).getByRole('button', { name: 'Thread options', exact: true }).click();
  await page
    .getByRole('menuitem', { name: 'Show the thread beside the messages', exact: true })
    .click();
  await expect(cards(page)).toHaveCount(TOPICS.length);
  await expect(nextThread(page)).toHaveCount(0);

  // From the thread's own composer, the keys resolve the open thread.
  await page.getByTestId('thread-column').getByRole('textbox').last().click();
  await page.keyboard.press('ControlOrMeta+Shift+Enter');
  await expect(card(page, second).locator('[data-compact-card-resolved-badge]')).toBeVisible({
    timeout: 15_000,
  });
  expect(openThread(page)).toBe(second);

  // Mod, Alt and the down arrow goes to the card below the open thread's. From the open thread's
  // own card, Alt and the right arrow goes back into that thread.
  const threadComposer = page.getByTestId('thread-column').getByRole('textbox').last();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await expect(card(page, third)).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(card(page, second)).toBeFocused();
  await page.keyboard.press('Alt+ArrowRight');
  await expect(threadComposer).toBeFocused();
  expect(openThread(page)).toBe(second);

  // And from another card it opens that card's thread.
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await expect(card(page, third)).toBeFocused();
  await page.keyboard.press('Alt+ArrowRight');
  await expect.poll(() => openThread(page)).toBe(third);
});

const openAcrossRooms = async (page: Page, scope: 'all' | 'space', tag: string = scope) => {
  const { accessToken, username, userId } = await registerDisposableUser(
    `thread_keys_${tag}_${RUN}`,
    PASSWORD
  );
  // Workflow layouts are offered to spaces with an agent.
  const agent =
    scope === 'space'
      ? await registerDisposableUser(`mindroom_thread_keys_${RUN}`, PASSWORD)
      : undefined;
  const rooms = await Promise.all([
    createRoom(HOMESERVER, accessToken, { name: 'Orchard', invite: agent && [agent.userId] }),
    createRoom(HOMESERVER, accessToken, { name: 'Workshop' }),
  ]);
  if (agent) await joinRoom(HOMESERVER, agent.accessToken, rooms[0]);
  const roots = new Map<string, string>();
  for (const [i, rootBody] of TOPICS.entries()) {
    const roomId = rooms[scope === 'space' ? Number(i === TOPICS.length - 1) : i % 2]!;
    // eslint-disable-next-line no-await-in-loop
    const { rootId } = await sendThreadInRoom(HOMESERVER, accessToken, roomId, {
      rootBody,
      replyBody: `A first note on: ${rootBody}`,
    });
    roots.set(rootId, roomId);
  }
  let path = '/threads/';
  if (scope === 'space') {
    const space = await createPrivateSpace(HOMESERVER, accessToken, { name: 'Orchard Projects' });
    await Promise.all(rooms.map((id) => addRoomToSpace(HOMESERVER, accessToken, space, id)));
    const done = [...roots.keys()].at(-1)!;
    await sendStateEvent(
      HOMESERVER,
      accessToken,
      roots.get(done)!,
      'com.mindroom.thread.tags',
      JSON.stringify([done, 'resolved']),
      { set_by: userId, set_at: new Date().toISOString() }
    );
    path = `/${encodeURIComponent(space)}/threads`;
  }
  await page.setViewportSize({ width: 1440, height: 800 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username, password: PASSWORD });
  await page.goto(path);
  const list = page.locator('[data-space-threads-list]');
  const listCards = list.locator('[data-thread-root-id]');
  const order = () =>
    listCards.evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute('data-thread-root-id')!)
    );
  const listed = (id: string) => list.locator(`[data-thread-root-id=${JSON.stringify(id)}]`);
  await expect(listCards).toHaveCount(TOPICS.length, { timeout: 30_000 });
  return { accessToken, roots, list, order, listed, origin: page.url() };
};

test('cross-room stepping waits for attachment preparation', async ({ page }) => {
  test.setTimeout(180_000);
  const { roots, order, listed } = await openAcrossRooms(page, 'all', 'preparing');
  const initial = await order();
  const boundary = initial.findIndex(
    (id, i) => i + 1 < initial.length && roots.get(id) !== roots.get(initial[i + 1]!)
  );
  expect(boundary).toBeGreaterThanOrEqual(0);
  const from = initial[boundary]!;
  const neighbor = initial[boundary + 1]!;
  await listed(from).click();
  await expect(nextThread(page)).toBeEnabled();

  // Hold the compressor's PNG header read before it can stage a file. Pad a tiny PNG to reach
  // the compression threshold without a large fixture.
  const image = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    'base64'
  );
  await page.evaluate(() => {
    const slice = File.prototype.slice;
    const hold = new Promise<void>((resolve) => {
      document.addEventListener('release-orchard-photo', () => resolve(), { once: true });
    });
    File.prototype.slice = function (this: File, ...args: Parameters<Blob['slice']>) {
      const chunk = slice.apply(this, args);
      if (this.name === 'orchard-photo.png') {
        const read = chunk.arrayBuffer.bind(chunk);
        chunk.arrayBuffer = async () => {
          document.documentElement.dataset.orchardPhotoPreparing = 'true';
          await hold;
          return read();
        };
      }
      return chunk;
    };
  });
  const column = page.getByTestId('thread-column');
  const attachment = column.getByText(/^orchard-photo\.(png|webp|jpg)$/);
  try {
    const chooser = page.waitForEvent('filechooser');
    await column.getByRole('button', { name: 'Attach files' }).click();
    await (
      await chooser
    ).setFiles({
      name: 'orchard-photo.png',
      mimeType: 'image/png',
      buffer: Buffer.concat([image, Buffer.alloc(64 * 1024)]),
    });
    await expect(page.locator('html')).toHaveAttribute('data-orchard-photo-preparing', 'true');
    await expect(attachment).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await settle(page);
    expect(openThread(page)).toBe(from);
    await expect(nextThread(page)).toBeDisabled();
  } finally {
    await page.evaluate(() => document.dispatchEvent(new Event('release-orchard-photo')));
  }

  await expect(attachment).toBeVisible();
  await expect(nextThread(page)).toBeDisabled();
  await column.getByRole('button', { name: 'Remove All', exact: true }).click();
  await nextThread(page).click();
  await expect.poll(() => openThread(page)).toBe(neighbor);
});

test('All threads steps across rooms in its opening order and returns to the reordered list', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const { accessToken, roots, order, listed, origin } = await openAcrossRooms(page, 'all');
  const initial = await order();
  const boundary = initial.findIndex(
    (id, i) => i < initial.length - 2 && roots.get(id) !== roots.get(initial[i + 1]!)
  );
  expect(boundary).toBeGreaterThanOrEqual(0);
  const [from, neighbor, following] = initial.slice(boundary) as [string, string, string];
  await listed(from).click();
  await expect(banner(page)).toBeVisible();
  await sendRoomMessage(HOMESERVER, accessToken, roots.get(neighbor)!, {
    msgtype: 'm.text',
    body: 'A new update that moves this thread to the top',
    ...threadRelation(neighbor),
  });
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await expect.poll(() => openThread(page)).toBe(neighbor);
  await expect(
    page.getByText('A new update that moves this thread to the top', { exact: true })
  ).toBeVisible();
  await nextThread(page).click();
  await expect.poll(() => openThread(page)).toBe(following);

  await page.goBack();
  await expect(page).toHaveURL(origin);
  await expect.poll(order).toEqual([neighbor, ...initial.filter((id) => id !== neighbor)]);
  await listed(from).click();
  await nextThread(page).click();
  await expect.poll(() => openThread(page)).toBe(following);
  await banner(page).getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page).toHaveURL(origin);
});

test('Space Columns steps to the next unfolded column across rooms and focuses the card on Back', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const { listed, list, origin, roots } = await openAcrossRooms(page, 'space');
  const toolbar = threadOverview(page);
  await expect(toolbar.locator('[data-layout-option="columns"]')).toBeVisible();
  await selectThreadLayout(toolbar, 'columns');
  const doneRail = list.locator('[data-compact-column-rail="done"]');
  await expect(doneRail).toBeVisible();
  const openCards = list.locator('[data-thread-root-id]');
  await expect(openCards).toHaveCount(3);
  const from = (await openCards.last().getAttribute('data-thread-root-id'))!;
  const done = [...roots.keys()].at(-1)!;
  await listed(from).click();
  await expect(nextThread(page)).toBeDisabled();
  await page.goBack();
  await expect(page).toHaveURL(origin);

  await doneRail.click();
  await expect(openCards).toHaveCount(TOPICS.length);
  await listed(from).click();
  await nextThread(page).click();
  await expect.poll(() => openThread(page)).toBe(done);
  await expect(nextThread(page)).toBeDisabled();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(page).toHaveURL(origin);
  await expect(listed(done)).toBeFocused();
});

/** The control that has the focus in the cards: its card and name, and whether it shows. */
const focusedStop = (page: Page) =>
  page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    const view = active?.closest('[data-compact-room-view]');
    if (!active || !view || active.getAttribute('role') === 'scrollbar') return undefined;
    if (active.hasAttribute('data-compact-spacer')) return 'a spacer kept the focus';
    const box = active.getBoundingClientRect();
    const area = view.getBoundingClientRect();
    const control = active.dataset.threadRootId ? 'card' : active.getAttribute('aria-label');
    const id = active.closest<HTMLElement>('[data-scroll-anchor]')?.dataset.scrollAnchor;
    const shown = box.bottom > area.top && box.top < area.bottom;
    const place = `${Math.round(box.top)}..${Math.round(box.bottom)} of ${Math.round(area.bottom)}`;
    return `${id} ${control}${shown ? '' : `, out of view at ${place}, ${view.scrollTop}`}`;
  });

/** The stops `key` (Tab or Shift+Tab) makes from the focused control until it leaves the cards. */
const tabStops = async (page: Page, key: string): Promise<string[]> => {
  const stops: string[] = [];
  for (let press = 0; press < 400; press += 1) {
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.press(key);
    // eslint-disable-next-line no-await-in-loop
    const stop = await focusedStop(page);
    if (stop === undefined) break;
    stops.push(stop);
  }
  return stops;
};

// Tab and Shift+Tab are the browser's own in a list that mounts a window of its cards: every
// card is a stop in the page's order, forwards from its button and backwards from its last
// control, as when every card is mounted. `tab` is the browser's key for every control: Safari
// tabs past buttons without Option.
const checkTabOrder = async (page: Page, tag: string, tab = 'Tab') => {
  const back = `Shift+${tab}`;
  const order = await openOrchard(page, tag, 1280, LONG_ORCHARD_TOPICS);
  const view = page.locator(COMPACT_VIEW);
  const scrollTo = (top: number) =>
    view.evaluate(async (scroller, to) => {
      scroller.scrollTop = to < 0 ? scroller.scrollHeight : to;
      await new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      });
    }, top);
  await expect(view).not.toHaveAttribute('data-cards-pending', 'true', { timeout: 30_000 });
  const [first, second] = [order[0] ?? '', order[1] ?? ''];
  const last = order.at(-1) ?? '';
  await expect(card(page, last)).toHaveCount(0);
  await card(page, first).focus();
  const forward = [`${first} card`, ...(await tabStops(page, tab))];
  expect([...new Set(forward.map((stop) => stop.split(' ')[0]))]).toEqual(order);
  expect(forward.filter((stop) => /spacer|out of view/.test(stop))).toEqual([]);
  // Each card has the same controls: its button, then at least its menu.
  expect(forward.length % order.length).toBe(0);
  const controls = forward.length / order.length;
  expect(controls).toBeGreaterThanOrEqual(2);
  // Past the last card, then back: the same stops in reverse, each card entered at its end.
  expect(await view.getByRole('scrollbar').evaluate((bar) => bar === document.activeElement)).toBe(
    true
  );
  expect(await tabStops(page, back)).toEqual([...forward].reverse());

  // From the first card's last control, with the list scrolled to its end: only that card is
  // left of the first cards, and the next stop of the page is the spacer after it.
  await card(page, first).focus();
  for (let press = 1; press < controls; press += 1) {
    // eslint-disable-next-line no-await-in-loop
    await page.keyboard.press(tab);
  }
  await scrollTo(-1);
  await expect(card(page, second)).toHaveCount(0);
  await page.keyboard.press(tab);
  expect(await focusedStop(page)).toBe(`${second} card`);
  // From the scrollbar, with the list back at its top: the last card is entered at its end.
  await scrollTo(-1);
  await view.getByRole('scrollbar').focus();
  await scrollTo(0);
  await expect(card(page, last)).toHaveCount(0);
  await page.keyboard.press(back);
  expect(await focusedStop(page)).toBe(forward.at(-1));
};

test('Tab and Shift+Tab stop at every card of a long list, in both directions', async ({
  page,
}) => {
  test.setTimeout(240_000);
  await checkTabOrder(page, 'tab');
});

test('Tab and Shift+Tab stop at every card of a long list, in both directions (WebKit)', async ({
  baseURL,
}) => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  test.setTimeout(240_000);
  await onWebKitPage({ baseURL }, (page) => checkTabOrder(page, 'tabw', MAC ? 'Alt+Tab' : 'Tab'));
});

test('the cards a long list has not mounted are a named button that shows them', async ({
  page,
}) => {
  test.skip(!fs.existsSync(AXE_PATH), 'axe-core is not installed');
  test.setTimeout(240_000);
  const order = await openOrchard(page, 'axe', 1280, LONG_ORCHARD_TOPICS);
  const view = page.locator(COMPACT_VIEW);
  await expectCompactCardCount(view, order.length);
  await expect(card(page, order[0] ?? '')).toBeInViewport();
  const spacer = view.locator('[data-compact-spacer]');
  await expect(spacer).toHaveCount(1);
  const mounted = await cardOrder(page);
  expect(mounted).toEqual(order.slice(0, mounted.length));
  const omitted = order.slice(mounted.length);
  expect(omitted.length).toBeGreaterThan(0);
  await expect(spacer).toHaveAccessibleName(
    `${omitted.length} more thread${omitted.length === 1 ? '' : 's'}`
  );
  // No critical or serious finding names it (aria-hidden-focus, button-name), in any rule.
  const findings = await axeFindings(page);
  expect(findings.filter((finding) => finding.includes('data-compact-spacer'))).toEqual([]);
  expect(findings.filter((finding) => /^(aria-hidden-focus|button-name):/.test(finding))).toEqual(
    []
  );
  // A screen reader activates it without moving the focus to it: its first card takes the focus.
  const firstOmitted = card(page, omitted[0]!);
  await spacer.evaluate((button: HTMLElement) => button.click());
  await expect(firstOmitted).toBeFocused();
  await expect(firstOmitted).toBeInViewport();
});

test('a thread left far down a long list hands the focus to its card', async ({ page }) => {
  test.setTimeout(240_000);
  // More cards than the list mounts at first on the way back from a thread.
  const order = await openOrchard(page, 'long', 1280, LONG_ORCHARD_TOPICS);
  const deep = order.at(-3) ?? '';
  const first = order[0] ?? '';
  const last = order.at(-1) ?? '';
  await expect(card(page, last)).toHaveCount(0);
  await card(page, first).focus();
  await page.keyboard.press('End');
  await expect(card(page, last)).toBeFocused();
  await page.keyboard.press('Home');
  await expect(card(page, first)).toBeFocused();

  // Opened by its address, as from a link: the list has no place of the reader's to open on.
  const address = new URL(page.url());
  address.searchParams.set('threadId', deep);
  await page.goto(address.toString());
  await expect(banner(page)).toBeVisible({ timeout: 30_000 });
  await expect(nextThread(page)).toHaveCount(0);
  await composer(page).click();

  await page.keyboard.press('Alt+ArrowLeft');
  await expect(banner(page)).toHaveCount(0);
  await expect(card(page, deep)).toBeFocused();

  // With the thread open beside a scrolled-away list, Alt+ArrowLeft reveals its card in view.
  await page.setViewportSize({ width: 1600, height: 800 });
  const view = page.locator(COMPACT_VIEW);
  await expect(view).toHaveAttribute('data-compact-card-count', String(order.length), {
    timeout: 30_000,
  });
  await page.keyboard.press('Alt+ArrowRight');
  await expect(banner(page)).toBeVisible({ timeout: 30_000 });
  await banner(page).getByRole('button', { name: 'Thread options', exact: true }).click();
  await page
    .getByRole('menuitem', { name: 'Show the thread beside the messages', exact: true })
    .click();
  await view.evaluate((element) => {
    element.scrollTop = 0;
  });
  await expect(card(page, deep)).not.toBeInViewport();
  await page.getByTestId('thread-column').getByRole('textbox').last().click();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(card(page, deep)).toBeFocused();
  await expect(card(page, deep)).toBeInViewport();
});
