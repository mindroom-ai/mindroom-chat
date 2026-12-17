import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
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
import { selectThreadLayout, threadOverview } from '../helpers/threadOverview';
import {
  MAC,
  PASSWORD,
  RUN,
  TOPICS,
  banner,
  card,
  composer,
  composerText,
  nextThread,
  openOrchard,
  openThread,
  settle,
  skipWithoutHomeserver,
} from './thread-keys-fixture';

const previousThread = (page: Page) =>
  banner(page).getByRole('button', { name: 'Focus the previous thread', exact: true });

test.beforeEach(skipWithoutHomeserver);

test('full-screen keys and chevrons move through threads without stacking entries', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const [first, second, third, fourth] = (await openOrchard(page, 'step', 1280)) as [
    string,
    string,
    string,
    string,
  ];
  await card(page, second).click();
  await expect(banner(page)).toBeVisible();
  await expect.poll(() => openThread(page)).toBe(second);

  await test.step('the keys leave a composer draft alone, and the chevrons let it be revisited', async () => {
    await composer(page).click();
    await page.keyboard.type('draft');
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

  await page.keyboard.press('Alt+ArrowLeft');
  await expect(banner(page)).toHaveCount(0);
  await expect(card(page, second)).toBeFocused();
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
