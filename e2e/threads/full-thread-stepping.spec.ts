import { openAttachFiles } from '../helpers/attachFiles';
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
  PASSWORD,
  RUN,
  TOPICS,
  banner,
  card,
  clearComposer,
  composer,
  composerText,
  openOrchard,
  openThread,
  settle,
  skipWithoutHomeserver,
} from './thread-keys-fixture';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
);
const backButton = (page: Page) => banner(page).getByRole('button', { name: 'Back', exact: true });
const stepButtons = (page: Page) =>
  banner(page).getByRole('button', { name: /^Focus the (previous|next) thread$/ });

test.beforeEach(skipWithoutHomeserver);

test('full-screen threads step by keyboard only without stacking history', async ({ page }) => {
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
  await expect(stepButtons(page)).toHaveCount(0);
  const back = backButton(page);

  await test.step('a focused composer keeps its draft, and stepping from Back lets it be revisited', async () => {
    await composer(page).click();
    await page.keyboard.type('draft');
    // A full-screen step shortcut does not take over a composer containing a draft.
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await settle(page);
    expect(openThread(page)).toBe(second);
    expect(await composerText(page)).toBe('draft');
    await back.focus();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect.poll(() => openThread(page)).toBe(third);
    await expect.poll(() => composerText(page)).toBe('');
    await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
    await expect.poll(() => openThread(page)).toBe(second);
    await expect.poll(() => composerText(page)).toBe('draft');
    await clearComposer(composer(page));
  });

  await test.step('the keys follow opening order and stop at both ends', async () => {
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect.poll(() => openThread(page)).toBe(third);
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect.poll(() => openThread(page)).toBe(fourth);
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await settle(page);
    expect(openThread(page)).toBe(fourth);
    await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
    await expect.poll(() => openThread(page)).toBe(third);
    await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
    await expect.poll(() => openThread(page)).toBe(second);
    await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
    await expect.poll(() => openThread(page)).toBe(first);
    // At the edge, an unhandled Up from the empty composer can start editing its last message.
    await back.focus();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
    await settle(page);
    expect(openThread(page)).toBe(first);
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect.poll(() => openThread(page)).toBe(second);
  });

  await test.step('a narrow full-screen header keeps Back and Thread options, with keyboard stepping only', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(back).toBeInViewport();
    await expect(banner(page).getByRole('button', { name: 'Thread options' })).toBeInViewport();
    await expect(stepButtons(page)).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect.poll(() => openThread(page)).toBe(third);
    await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
    await expect.poll(() => openThread(page)).toBe(second);
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  await page.keyboard.press('Alt+ArrowLeft');
  await expect(banner(page)).toHaveCount(0);
  await expect(card(page, second)).toBeFocused();
});

test('full-screen step shortcuts leave Thread options open', async ({ page }) => {
  test.setTimeout(180_000);
  const [first, second] = (await openOrchard(page, 'step_menu', 1280)) as [string, string];
  await card(page, first).click();
  await expect(banner(page)).toBeVisible();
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
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await expect.poll(() => openThread(page)).toBe(second);
});

test('full-screen stepping leaves an invalid title draft available to correct', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const [first, second] = (await openOrchard(page, 'step_title', 1280)) as [string, string];
  await card(page, first).click();
  await expect(banner(page)).toBeVisible();
  await banner(page).locator('[data-thread-context-root-title]').dblclick();
  const field = banner(page).getByRole('textbox', { name: 'Summary', exact: true });
  const draft = 'Orchard '.repeat(40).trim();
  await field.fill(draft);
  await field.press('Enter');
  await expect(field).toHaveAttribute('aria-invalid', 'true');
  const more = banner(page).getByRole('button', { name: 'Thread options', exact: true });
  await more.focus();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await settle(page);
  expect(openThread(page)).toBe(first);
  await expect(field).toHaveValue(draft);
  await more.click();
  await page.getByRole('menuitem', { name: 'Hide thread details', exact: true }).click();
  const showDetails = banner(page).getByRole('button', {
    name: 'Show thread details',
    exact: true,
  });
  await expect(showDetails).toBeFocused();
  await showDetails.click();
  await expect(field).toHaveCount(0);
  await expect(more).toBeFocused();

  await more.click();
  await page.getByRole('menuitem', { name: 'Hide thread details', exact: true }).click();
  await expect(showDetails).toBeFocused();
  await expect(stepButtons(page)).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await expect.poll(() => openThread(page)).toBe(second);
});

test('full-screen stepping cannot drop an attachment or reply draft', async ({ page }) => {
  test.setTimeout(180_000);
  const [, second, third] = (await openOrchard(page, 'staged', 1280)) as [string, string, string];
  await card(page, second).click();
  await expect(banner(page)).toBeVisible();

  const column = page.getByTestId('thread-column');
  const attachment = column.getByText('orchard-notes.txt', { exact: true });
  const cancelReply = column.getByRole('button', { name: 'Cancel reply' });
  const chooser = page.waitForEvent('filechooser');
  await openAttachFiles(page, column);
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
  await backButton(page).focus();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
  await settle(page);
  expect(openThread(page)).toBe(second);
  await expect(attachment).toBeVisible();

  const reply = column.locator('[data-message-id]').filter({ hasText: 'A first note on:' });
  await reply.hover();
  await reply.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(cancelReply).toBeVisible();
  await column.getByRole('button', { name: 'Remove All', exact: true }).click();
  await expect(attachment).toHaveCount(0);
  await backButton(page).focus();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await settle(page);
  expect(openThread(page)).toBe(second);
  await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
  await settle(page);
  expect(openThread(page)).toBe(second);
  await expect(cancelReply).toBeVisible();

  await cancelReply.click();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await expect.poll(() => openThread(page)).toBe(third);
  await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
  await expect.poll(() => openThread(page)).toBe(second);
  await expect(cancelReply).toHaveCount(0);
  await expect(attachment).toHaveCount(0);
});

test('full-screen stepping is only available without a kept thread', async ({ page }) => {
  test.setTimeout(180_000);
  const [first, neighbor] = (await openOrchard(page, 'kept', 1600)) as [string, string];
  const side = page.getByTestId('second-thread-panel');
  await card(page, neighbor).click({ modifiers: ['ControlOrMeta'] });
  await expect(side).toBeVisible();
  await card(page, first).click();
  const back = page.getByTestId('thread-column').getByRole('button', { name: 'Back', exact: true });
  const expectNoStep = async () => {
    await back.focus();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await settle(page);
    expect(openThread(page)).toBe(first);
  };
  await expect(back).toBeVisible();
  await expectNoStep();
  await expect(side).toBeVisible();

  await page.setViewportSize({ width: 790, height: 780 });
  const recovery = page.getByTestId('second-thread-recovery');
  await expect(recovery).toBeVisible();
  await expectNoStep();
  await recovery.getByRole('button', { name: 'Close thread', exact: true }).click();
  await expect(recovery).toHaveCount(0);
  await back.focus();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await expect.poll(() => openThread(page)).toBe(neighbor);
});

test('full-screen stepping leaves an inline media edit in place', async ({ page }) => {
  test.setTimeout(180_000);
  const [first, neighbor] = (await openOrchard(page, 'inline_edit', 1280)) as [string, string];
  await card(page, first).click();
  await expect(banner(page)).toBeVisible();
  const column = page.getByTestId('thread-column');
  const choose = async (action: string, name: string) => {
    const picker = page.waitForEvent('filechooser');
    if (action === 'Attach files') await openAttachFiles(page, column);
    else await column.getByRole('button', { name: action, exact: true }).click();
    await (await picker).setFiles({ name, mimeType: 'image/png', buffer: TINY_PNG });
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

  await banner(page).getByRole('button', { name: 'Thread options', exact: true }).focus();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await settle(page);
  expect(openThread(page)).toBe(first);
  await expect(caption).toHaveText('Keep this orchard caption');
  await expect(replacement).toBeVisible();
  await row.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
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
  await expect(banner(page)).toBeVisible();

  // Hold the compressor's PNG header read before it can stage a file. Pad a tiny PNG to reach
  // the compression threshold without a large fixture.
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
    await openAttachFiles(page, column);
    await (
      await chooser
    ).setFiles({
      name: 'orchard-photo.png',
      mimeType: 'image/png',
      buffer: Buffer.concat([TINY_PNG, Buffer.alloc(64 * 1024)]),
    });
    await expect(page.locator('html')).toHaveAttribute('data-orchard-photo-preparing', 'true');
    await expect(attachment).toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await settle(page);
    expect(openThread(page)).toBe(from);
  } finally {
    await page.evaluate(() => document.dispatchEvent(new Event('release-orchard-photo')));
  }

  await expect(attachment).toBeVisible();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await settle(page);
  expect(openThread(page)).toBe(from);
  await expect(attachment).toBeVisible();
  await column.getByRole('button', { name: 'Remove All', exact: true }).click();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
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
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await expect.poll(() => openThread(page)).toBe(following);

  await page.goBack();
  await expect(page).toHaveURL(origin);
  await expect.poll(order).toEqual([neighbor, ...initial.filter((id) => id !== neighbor)]);
  await listed(from).click();
  await expect(banner(page)).toBeVisible();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await expect.poll(() => openThread(page)).toBe(following);
  await backButton(page).click();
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
  await expect(banner(page)).toBeVisible();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await settle(page);
  expect(openThread(page)).toBe(from);
  await page.goBack();
  await expect(page).toHaveURL(origin);

  await doneRail.click();
  await expect(openCards).toHaveCount(TOPICS.length);
  await listed(from).click();
  await expect(banner(page)).toBeVisible();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await expect.poll(() => openThread(page)).toBe(done);
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await settle(page);
  expect(openThread(page)).toBe(done);
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(page).toHaveURL(origin);
  await expect(listed(done)).toBeFocused();
});
