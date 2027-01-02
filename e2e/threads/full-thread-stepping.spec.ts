import { setComposerFiles } from '../helpers/attachFiles';
import { expect, test, type Page, type Request } from '@playwright/test';
import { DISPOSABLE_HOMESERVER as HOMESERVER } from '../helpers/disposableAccounts';
import { sendRoomMessage, threadRelation } from '../helpers/matrix';
import { deferred, settlePaint } from '../helpers/threadHistory';
import { selectThreadLayout, threadOverview } from '../helpers/threadOverview';
import {
  TINY_PNG,
  TOPICS,
  backButton,
  banner,
  card,
  clearComposer,
  composer,
  composerText,
  openAcrossRooms,
  openOrchard,
  openThread,
  settle,
  skipWithoutHomeserver,
} from './thread-keys-fixture';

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
  const [, second, third] = (await openOrchard(page, 'staged_attachment', 1280)) as [
    string,
    string,
    string,
  ];
  await card(page, second).click();
  await expect(banner(page)).toBeVisible();

  const column = page.getByTestId('thread-column');
  const attachment = column.getByText('orchard-notes.txt', { exact: true });
  const cancelReply = column.getByRole('button', { name: 'Cancel reply' });
  await setComposerFiles(
    page,
    {
      name: 'orchard-notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Orchard notes'),
    },
    column
  );
  await expect(attachment).toBeVisible();
  await composer(page).click();
  expect(await composerText(page)).toBe('');
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await expect.poll(() => openThread(page)).toBe(third);
  await expect(attachment).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
  await expect.poll(() => openThread(page)).toBe(second);
  await expect(attachment).toBeVisible();
  const reply = column.locator('[data-message-id]').filter({ hasText: 'A first note on:' });
  await reply.hover();
  await reply.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(cancelReply).toBeVisible();
  await backButton(page).focus();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await expect.poll(() => openThread(page)).toBe(third);
  await expect(attachment).toHaveCount(0);
  await expect(cancelReply).toHaveCount(0);
  await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
  await expect.poll(() => openThread(page)).toBe(second);
  await expect(cancelReply).toBeVisible();
  await expect(attachment).toBeVisible();
  await column.getByRole('button', { name: 'Remove All', exact: true }).click();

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

test('full-screen stepping waits for an inline media edit to be cancelled or saved', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const [first, neighbor] = (await openOrchard(page, 'inline_edit', 1280)) as [string, string];
  const roomId = new URL(page.url()).pathname.split('/')[2]!;
  await card(page, first).click();
  await expect(banner(page)).toBeVisible();
  const column = page.getByTestId('thread-column');
  const image = (name: string) => ({ name, mimeType: 'image/png', buffer: TINY_PNG });
  await setComposerFiles(page, image('orchard-original.png'), column);
  await expect(column.getByText('orchard-original.png', { exact: true })).toBeVisible();
  const isMessagePut = (request: Request) =>
    request.method() === 'PUT' &&
    new URL(request.url()).pathname.includes(`/rooms/${roomId}/send/m.room.message/`);
  const waitForMessageSent = () =>
    page.waitForResponse((response) => isMessagePut(response.request()), { timeout: 30_000 });
  const sent = waitForMessageSent();
  await column.getByRole('button', { name: 'Send message', exact: true }).click();
  const sentResponse = await sent;
  expect(sentResponse.ok(), `Send HTTP status ${sentResponse.status()}`).toBe(true);
  const { event_id: id } = (await sentResponse.json()) as { event_id: string };
  let editSends = 0;
  page.on('request', (request) => {
    if (isMessagePut(request)) editSends += 1;
  });
  const row = column.locator(`[data-message-id="${id}"]`);
  const caption = row.locator('[data-editable-name="MediaMessageEditor"]');
  const captionText = 'Keep this orchard caption';
  const replacement = row.getByText('orchard-replacement.png', { exact: true });
  const expectOriginal = async () => {
    await expect(row.getByRole('img', { name: 'orchard-original.png', exact: true })).toBeVisible();
    await expect(row.locator('[data-find-searchable="caption"]')).toHaveCount(0);
    expect(editSends).toBe(0);
  };
  const edit = async () => {
    await row.hover();
    await row.getByRole('button', { name: 'Edit Message', exact: true }).click();
    await expect(caption).toBeFocused();
    await page.keyboard.insertText(captionText);
    const picker = page.waitForEvent('filechooser');
    await row.getByRole('button', { name: 'Replace image', exact: true }).click();
    await (await picker).setFiles(image('orchard-replacement.png'));
    await expect(replacement).toBeVisible();
  };
  const next = async () => {
    await backButton(page).focus();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  };
  const expectNoStep = async () => {
    await next();
    await settlePaint(page);
    expect(openThread(page)).toBe(first);
    await expect(caption).toHaveText(captionText);
  };
  await edit();
  await expectNoStep();
  await expect(replacement).toBeVisible();
  await row.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(caption).toHaveCount(0);
  await expectOriginal();
  await next();
  await expect.poll(() => openThread(page)).toBe(neighbor);
  await backButton(page).focus();
  await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
  await expect.poll(() => openThread(page)).toBe(first);

  await edit();
  await backButton(page).click();
  await expect.poll(() => openThread(page)).toBeNull();
  await expect(banner(page)).toHaveCount(0);
  await card(page, first).click();
  await expect.poll(() => openThread(page)).toBe(first);
  await expectOriginal();

  await edit();
  const { promise: hold, resolve: release } = deferred<void>();
  const upload = '**/_matrix/media/*/upload**';
  await page.route(upload, async (route) => {
    await hold;
    await route.continue();
  });
  try {
    const saving = page.waitForRequest(
      (request) =>
        request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/upload'),
      { timeout: 30_000 }
    );
    await row.getByRole('button', { name: 'Save', exact: true }).click();
    await saving;
    await expect(caption).toHaveAttribute('contenteditable', 'false');
    await expectNoStep();
    expect(editSends).toBe(0);
    const saved = waitForMessageSent();
    release();
    const savedResponse = await saved;
    expect(savedResponse.ok(), `Save HTTP status ${savedResponse.status()}`).toBe(true);
    const content: unknown = savedResponse.request().postDataJSON();
    expect(content).toMatchObject({
      'm.relates_to': { rel_type: 'm.replace', event_id: id },
      'm.new_content': { body: captionText, filename: 'orchard-replacement.png' },
    });
  } finally {
    release();
    await page.unroute(upload);
  }
  await expect(caption).toHaveCount(0);
  await next();
  await expect.poll(() => openThread(page)).toBe(neighbor);
  expect(editSends).toBe(1);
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
