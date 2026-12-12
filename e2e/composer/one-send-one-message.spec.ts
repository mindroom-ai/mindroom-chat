import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { sendComposerFiles } from '../helpers/composerFiles';
import { COMPACT_VIEW } from '../helpers/compactCards';
import { createRoom } from '../helpers/createRoom';
import { seedSettings } from '../helpers/designChoices';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import {
  createDefaultThreadFilterState,
  joinRoom,
  matrixFetch,
  redactEvent,
  registerAgentAccount,
  seedRoomOverviewState,
  sendReaction,
  sendRoomMessage,
} from '../helpers/matrix';
import { toggleRoomView } from '../helpers/roomViewSwitch';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAIAAADYYG7QAAAAQklEQVR4nO3OMQ0AIBAAsRfMhmWE4IJjaFIBnbXPVyYfCAkJCdUDISEhoXogJCQkVA+EhISE6oGQkJBQPRASEnrsAoyv2+L3888UAAAAAElFTkSuQmCC',
  'base64'
);
const image = (name: string) => ({ name, mimeType: 'image/png', buffer: png });
const notes = {
  name: 'checklist.txt',
  mimeType: 'text/plain',
  buffer: Buffer.from('Ready to ship.'),
};
const group = '[data-submission-group]';
const files = '[data-submission-attachment]';
const roomRows = '[data-timeline-rows]';
const composer = (page: Page, scope: 'room' | 'thread') =>
  page.locator(`[data-footer-of="${scope}"]`);
const editor = (footer: Locator) => footer.locator('[data-editable-name="RoomInput"]');

const start = async (
  page: Page,
  viewMode: 'classic' | 'threaded',
  seed?: (
    roomId: string,
    writer: Awaited<ReturnType<typeof registerDisposableUser>>
  ) => Promise<void>,
  filterState?: Parameters<typeof seedRoomOverviewState>[0]['filterState']
) => {
  const writer = await registerDisposableUser(`one_send_${randomUUID()}`, 'one-send-password');
  const roomId = await createRoom(HOMESERVER, writer.accessToken, { name: 'Shipment review' });
  await seed?.(roomId, writer);
  await seedSettings(page, { mediaAutoLoad: true });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...writer });
  await seedRoomOverviewState({ page, roomId, userId: writer.userId, viewMode, filterState });
  const roomPath = `/home/${encodeURIComponent(roomId)}`;
  await page.goto(roomPath);
  await expect(editor(composer(page, 'room'))).toBeVisible({ timeout: 60_000 });
  return { writer, roomId, roomPath };
};

const inRow = (content: Locator) => content.locator('xpath=ancestor::*[@data-message-id][1]');

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
  test.setTimeout(120_000);
});
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'wait' });
});

test('a threaded upload root retains its caption, gallery, and zero-reply thread after reload', async ({
  page,
}) => {
  const { roomPath, roomId, writer } = await start(page, 'threaded');
  const caption = 'Photographs from the handover';
  const delivered = page.waitForResponse(
    (response) =>
      response.ok() &&
      response.url().includes('/send/m.room.message/') &&
      response.request().postDataJSON()?.body === caption
  );
  await sendComposerFiles(
    page,
    composer(page, 'room'),
    [image('entrance.png'), image('loading-bay.png')],
    caption
  );
  await delivered;
  await page.goto(roomPath);
  const content = page.locator(group).filter({ hasText: caption });
  await expect(content).toBeVisible({ timeout: 30_000 });
  await expect(content.locator(files)).toHaveCount(2);
  await expect(content.locator('[data-submission-gallery]')).toHaveCount(1);
  await page.reload();
  await expect(content.locator(files)).toHaveCount(2, { timeout: 30_000 });
  await content.getByRole('img', { name: 'entrance.png', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'entrance.png' })).toBeVisible();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('dialog', { name: 'loading-bay.png' })).toBeVisible();
  await page.keyboard.press('Escape');
  const roomRow = inRow(content);
  const captionId = await content
    .locator('[data-submission-caption]')
    .getAttribute('data-submission-member-id');
  expect(captionId).toMatch(/^\$/);
  await roomRow.hover();
  await roomRow.getByRole('button', { name: 'Add Reaction' }).click();
  await page.getByRole('textbox', { name: 'Search or Text Reaction' }).fill('Reviewed');
  const [sentReaction] = await Promise.all([
    page.waitForRequest((request) => request.url().includes('/send/m.reaction/'), {
      timeout: 10_000,
    }),
    page.getByRole('button', { name: 'React', exact: true }).click({ timeout: 10_000 }),
  ]);
  expect(sentReaction.postDataJSON()['m.relates_to']).toMatchObject({
    rel_type: 'm.annotation',
    event_id: captionId,
    key: 'Reviewed',
  });
  await roomRow.getByRole('button', { name: /0 replies/ }).click();
  const thread = composer(page, 'thread');
  await expect(editor(thread)).toBeVisible();
  const threadColumn = page.getByTestId('thread-column');
  const threadRoot = inRow(threadColumn.locator(group).filter({ hasText: caption }));
  await threadRoot.hover();
  await threadRoot.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(thread).toContainText(caption);
  const followUp = 'A follow-up with the checklist';
  const sent = (body: string) =>
    page.waitForResponse(
      (response) =>
        response.ok() &&
        response.url().includes('/send/m.room.message/') &&
        response.request().postDataJSON()?.body?.includes(body),
      { timeout: 30_000 }
    );
  const [sentReply, sentFile] = await Promise.all([
    sent(followUp),
    sent(notes.name),
    sendComposerFiles(page, thread, [notes], followUp),
  ]);
  expect(sentReply.request().postDataJSON()['m.relates_to']).toMatchObject({
    rel_type: 'm.thread',
    event_id: await threadRoot.getAttribute('data-message-id'),
    'm.in_reply_to': { event_id: captionId },
  });
  const replyEvents = [
    { id: (await sentFile.json()).event_id, body: notes.name },
    { id: (await sentReply.json()).event_id, body: followUp },
  ];
  const reply = page.getByTestId('thread-column').locator(group).filter({ hasText: followUp });
  await expect(reply.locator(files)).toHaveCount(1, { timeout: 30_000 });
  await page.goto(roomPath);
  const row = inRow(content);
  await expect(row.getByRole('button', { name: /1 reply/ })).toBeVisible();
  await row.hover();
  await row.getByRole('button', { name: 'More Options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  const confirmation = page.getByRole('dialog', { name: 'Delete Message' });
  await expect(confirmation).toContainText('Delete the displayed parts of this message?');
  await expect(confirmation).toContainText('Thread replies will stay intact.');
  await confirmation.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(content).toHaveCount(0);
  for (const { id, body } of replyEvents) {
    // eslint-disable-next-line no-await-in-loop
    const surviving = await matrixFetch<{ content: { body?: string } }>(
      HOMESERVER,
      `/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(id)}`,
      { accessToken: writer.accessToken }
    );
    expect(surviving.content.body).toContain(body);
  }
});

test('deleting the first file of a threaded upload leaves its thread and other members reachable', async ({
  page,
}) => {
  const { roomPath } = await start(page, 'threaded');
  const caption = 'Photographs for the report';
  await sendComposerFiles(
    page,
    composer(page, 'room'),
    [image('first.png'), image('remaining.png')],
    caption
  );
  const content = page.locator(group).filter({ hasText: caption });
  await expect(content.locator(files)).toHaveCount(2, { timeout: 30_000 });
  const rootId = await inRow(content).getAttribute('data-message-id');
  const rootFile = content.locator(files).first();
  await expect(rootFile.getByRole('img', { name: 'first.png' })).toBeVisible();
  const confirmed = page.waitForResponse(
    (response) => response.ok() && response.url().includes('/redact/')
  );
  await rootFile.getByRole('button', { name: /^File options/ }).click();
  await page.getByRole('menuitem', { name: 'Delete file', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  expect(decodeURIComponent((await confirmed).url())).toContain(`/redact/${rootId}/`);

  const entry = page.locator(`${roomRows} [data-message-id="${rootId}"]`);
  const threadButton = entry.locator('button[data-thread-root-id]');
  await expect(threadButton).toBeVisible();
  await expect(entry).toContainText('This message has been deleted');
  await page.goto(roomPath);
  await expect(threadButton).toBeVisible();
  await threadButton.click();
  const threadColumn = page.getByTestId('thread-column');
  await expect(threadColumn.getByText(caption, { exact: true })).toBeVisible();
  await expect(threadColumn.getByRole('img', { name: 'remaining.png' })).toBeVisible();
  await expect(threadColumn.getByRole('img', { name: 'first.png' })).toHaveCount(0);
});

test('Classic displays a mixed submission with caption edit, reactions, and per-file controls', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { writer, roomId } = await start(page, 'classic');
  await sendComposerFiles(
    page,
    composer(page, 'room'),
    [image('site.png'), notes],
    'The inspection is complete'
  );
  const content = page.locator(group);
  await expect(content).toBeVisible({ timeout: 30_000 });
  const caption = content.locator('[data-submission-caption]');
  await expect(caption).toHaveText('The inspection is complete');
  await expect(content.locator(files)).toHaveCount(2);
  await page.keyboard.press('ControlOrMeta+f');
  const find = page.getByRole('searchbox', { name: 'Find in conversation' });
  await find.fill('checklist.txt');
  const findSelection = () =>
    page.evaluate(() => Array.from(CSS.highlights.get('mindroom-find-active') ?? [], String));
  await expect.poll(findSelection).toEqual(['checklist.txt']);
  await find.fill('inspection is complete');
  await expect.poll(findSelection).toEqual(['inspection is complete']);
  await find.press('Escape');
  const row = inRow(content);
  const anchorId = (await row.getAttribute('data-message-id'))!;
  const captionId = (await caption.getAttribute('data-submission-member-id'))!;
  const duplicates = await Promise.all(
    [anchorId, captionId].map((id) =>
      sendReaction(HOMESERVER, writer.accessToken, roomId, id, '👍')
    )
  );
  await page.reload();
  const reaction = row.getByRole('button', { name: /👍/ });
  await expect(reaction).toHaveText('👍1', { timeout: 30_000 });
  const removed = duplicates.map((id) =>
    page.waitForResponse(
      (response) => response.ok() && decodeURIComponent(response.url()).includes(`/redact/${id}/`)
    )
  );
  await reaction.click();
  await Promise.all(removed);
  await expect(reaction).toHaveCount(0);
  await editor(composer(page, 'room')).press('ArrowUp');
  const edit = caption.locator('[contenteditable="true"]');
  await expect(edit).toBeFocused();
  await edit.fill('The inspection passed');
  await row.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(caption).toHaveText('The inspection passed (edited)');
  const first = content.locator(files).first();
  await first.getByRole('button', { name: /^File options/ }).press('Enter');
  await page.getByRole('menuitem', { name: 'Copy link to file' }).click();
  expect(decodeURIComponent(await page.evaluate(() => navigator.clipboard.readText()))).toContain(
    anchorId
  );
  const downloaded = page.waitForEvent('download');
  await first.getByRole('button', { name: /Download/ }).click();
  expect((await downloaded).suggestedFilename()).toBe('site.png');
  await first.getByRole('button', { name: /^File options/ }).click();
  await page.getByRole('menuitem', { name: 'Delete file', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(content.locator(files)).toHaveCount(1);
  await expect(content).toContainText('checklist.txt');
  await expect(caption).toHaveText('The inspection passed (edited)');

  await row.hover();
  await row.getByRole('button', { name: 'Reply', exact: true }).click();
  const footer = composer(page, 'room');
  await expect(footer).toContainText('The inspection passed');
  const quoted = page.waitForRequest(
    (request) =>
      request.url().includes('/send/m.room.message/') &&
      request.postDataJSON()?.body?.includes('Thanks for the inspection')
  );
  await editor(footer).fill('Thanks for the inspection');
  await footer.getByRole('button', { name: 'Send message', exact: true }).click();
  expect((await quoted).postDataJSON()['m.relates_to']).toEqual({
    'm.in_reply_to': { event_id: captionId },
  });
});

test('a copied file link reveals the part inside a tall thread submission', async ({
  page,
  context,
}) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { roomId, roomPath, writer } = await start(page, 'threaded');
  const threadId = await sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Shipment photos',
  });
  await page.goto(`${roomPath}?threadId=${encodeURIComponent(threadId)}`);
  const footer = composer(page, 'thread');
  await expect(editor(footer)).toBeVisible({ timeout: 30_000 });
  const rows = page.getByTestId('thread-column').locator(roomRows);
  await sendComposerFiles(
    page,
    footer,
    Array.from({ length: 12 }, (_, i) => ({ ...notes, name: `checklist-${i + 1}.txt` })),
    'The shipment checklists'
  );
  const submission = rows.locator(group);
  await expect(submission.locator(files)).toHaveCount(12, { timeout: 30_000 });
  const last = submission.locator(files).last();
  const fileId = await last.getAttribute('data-submission-member-id');
  expect(fileId).toMatch(/^\$/);
  const options = last.getByRole('button', { name: 'File options: checklist-12.txt' });
  await options.click();
  await page.getByRole('menuitem', { name: 'Copy link to file' }).click();
  const href = await page.evaluate(() => navigator.clipboard.readText());
  expect(decodeURIComponent(href)).toContain(`/${fileId!}`);

  const send = (body: string, formatted?: string) =>
    sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
      msgtype: 'm.text',
      body,
      ...(formatted && { format: 'org.matrix.custom.html', formatted_body: formatted }),
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: threadId,
        is_falling_back: true,
        'm.in_reply_to': { event_id: threadId },
      },
    });
  await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      send(`Later note ${i + 1}\n${'Delivery update. '.repeat(80)}`)
    )
  );
  await send('See the last checklist', `<a href="${href}">See the last checklist</a>`);
  const link = rows.getByRole('link', { name: 'See the last checklist' });
  await link.scrollIntoViewIfNeeded({ timeout: 30_000 });
  await expect(options).not.toBeInViewport();
  await link.click();
  await expect
    .poll(() => decodeURIComponent(new URL(page.url()).pathname))
    .toContain(`/${fileId!}`);
  await expect.poll(() => new URL(page.url()).searchParams.get('threadId')).toBe(threadId);
  await expect(options).toBeInViewport({ ratio: 1, timeout: 10_000 });
});

for (const withCaption of [true, false]) {
  test(`Classic Reply in Thread keeps the whole ${withCaption ? 'captioned' : 'media-only'} upload`, async ({
    page,
  }) => {
    const { roomId, writer } = await start(page, 'classic');
    const roomComposer = composer(page, 'room');
    await sendComposerFiles(
      page,
      roomComposer,
      [image('north.png'), notes],
      withCaption ? 'Site inspection' : undefined
    );
    const content = page.locator(roomRows).locator(group);
    await expect(content.locator(files)).toHaveCount(2, { timeout: 30_000 });
    const edited = 'Site inspection passed';
    const root = inRow(content);
    const rootId = await root.getAttribute('data-message-id');
    await root.hover();
    await root.getByRole('button', { name: 'Reply in Thread', exact: true }).click();

    const column = page.getByTestId('thread-column');
    const thread = composer(page, 'thread');
    await expect(editor(thread)).toBeVisible();
    expect(new URL(page.url()).searchParams.get('threadId')).toBe(rootId);
    await expect(thread.getByRole('button', { name: 'Cancel reply' })).toHaveCount(0);
    const opened = column.locator(group);
    await expect(opened.locator(files)).toHaveCount(2);
    if (withCaption) {
      const title = column.locator('[data-thread-context-root-title]');
      await expect(title).toHaveText('Site inspection');
      await inRow(opened).hover();
      await inRow(opened).getByRole('button', { name: 'Edit Message', exact: true }).click();
      const caption = opened.locator('[data-submission-caption]');
      const edit = caption.locator('[contenteditable="true"]');
      await expect(edit).toBeFocused();
      await edit.fill(edited);
      await inRow(opened).getByRole('button', { name: 'Save', exact: true }).click();
      await expect(caption).toHaveText(`${edited} (edited)`);
      await expect(title).toHaveText(edited);
    } else {
      await expect(opened.locator('[data-submission-caption]')).toHaveCount(0);
    }

    const followUp = 'Thanks for the files';
    const sent = page.waitForResponse(
      (response) =>
        response.ok() &&
        response.url().includes('/send/m.room.message/') &&
        response.request().postDataJSON()?.body?.includes(followUp)
    );
    await editor(thread).fill(followUp);
    await thread.getByRole('button', { name: 'Send message', exact: true }).click();
    const response = await sent;
    expect(response.request().postDataJSON()['m.relates_to']).toEqual({
      rel_type: 'm.thread',
      event_id: rootId,
      'm.in_reply_to': { event_id: rootId },
      is_falling_back: true,
    });
    await expect(column.locator(roomRows).getByText(followUp, { exact: true })).toBeVisible();
    const { chunk } = await matrixFetch<{ chunk: { event_id: string }[] }>(
      HOMESERVER,
      `/rooms/${encodeURIComponent(roomId)}/relations/${encodeURIComponent(rootId!)}/m.thread`,
      { accessToken: writer.accessToken, apiVersion: 'v1' }
    );
    expect(chunk.map((event) => event.event_id)).toEqual([(await response.json()).event_id]);

    if (withCaption) {
      await inRow(opened).hover();
      await inRow(opened).getByRole('button', { name: 'Reply', exact: true }).click();
      await expect(thread).toContainText(edited);
    }
    await column.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(editor(roomComposer)).toBeVisible();
    await expect(roomComposer.getByRole('button', { name: 'Cancel reply' })).toHaveCount(0);
    if (withCaption) {
      await root.hover();
      await root.getByRole('button', { name: 'Reply', exact: true }).click();
      await expect(roomComposer).toContainText(edited);
      const captionId = await content
        .locator('[data-submission-caption]')
        .getAttribute('data-submission-member-id');
      await root.hover();
      await root.getByRole('button', { name: 'Reply in Thread', exact: true }).click();
      const title = column.locator('[data-thread-context-root-title]');
      await expect(title).toHaveText(edited);
      await redactEvent(HOMESERVER, writer.accessToken, roomId, captionId!);
      await expect(title).not.toHaveText(edited);
    }
  });
}

test('a rejected Classic caption keeps Retry off the delivered file row', async ({ page }) => {
  await start(page, 'classic');
  const caption = 'Caption that needs retry';
  let rejectCaption = true;
  await page.route('**/send/m.room.message/**', (route) =>
    rejectCaption && route.request().postDataJSON()?.body === caption
      ? route.fulfill({ status: 400, json: { errcode: 'M_UNKNOWN', error: 'Caption refused' } })
      : route.continue()
  );
  const fileResponse = page.waitForResponse(
    (response) =>
      response.ok() &&
      response.url().includes('/send/m.room.message/') &&
      response.request().postDataJSON()?.body === notes.name
  );
  await sendComposerFiles(page, composer(page, 'room'), [notes], caption);
  const { event_id: fileId } = await (await fileResponse).json();
  const fileRow = page.locator(`${roomRows} [data-message-id="${fileId}"]`);
  const retry = page.locator(roomRows).getByRole('button', { name: 'Retry', exact: true });
  await expect(retry).toBeVisible();
  await expect(fileRow).not.toContainText(caption);

  await fileRow.hover();
  await fileRow.getByRole('button', { name: 'Reply', exact: true }).click();
  const footer = composer(page, 'room');
  await expect(footer).toContainText(notes.name);
  rejectCaption = false;
  await retry.click();
  await expect(fileRow.locator(group)).toContainText(caption);
});

test('a composer retry rejoins the existing thread’s media-only submission', async ({ page }) => {
  const { roomId, roomPath, writer } = await start(page, 'threaded');
  const rootId = await sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'What did the site look like?',
  });
  await page.goto(`${roomPath}?threadId=${encodeURIComponent(rootId)}`);
  const thread = composer(page, 'thread');
  await expect(editor(thread)).toBeVisible();
  let refuseFile = true;
  await page.route('**/send/m.room.message/**', (route) => {
    if (refuseFile && route.request().postDataJSON()?.body === 'south.png') {
      return route.fulfill({
        status: 400,
        json: { errcode: 'M_UNKNOWN', error: 'Delivery rejected' },
      });
    }
    return route.continue();
  });
  await sendComposerFiles(page, thread, [image('north.png'), image('south.png')]);
  // The composer owns an upload whose send rejects and retains it for manual retry.
  await expect(thread.getByText('M_UNKNOWN: Delivery rejected', { exact: true })).toBeVisible();
  await expect(thread.getByText('south.png', { exact: true })).toBeVisible();
  refuseFile = false;
  await thread.getByRole('button', { name: 'Send message', exact: true }).click();
  const content = page.getByTestId('thread-column').locator(group);
  await expect(content.locator(files)).toHaveCount(2, { timeout: 30_000 });
  await expect(content.locator('[data-submission-caption]')).toHaveCount(0);
  await page.goto(roomPath);
  await expect(page.locator(roomRows).getByRole('button', { name: /1 reply/ })).toBeVisible();
});

test('Reply in Thread retains a room caption and its sole retried upload', async ({ page }) => {
  const caption = 'Caption delivered before the upload retry';
  let fileId = '';
  await start(page, 'classic', async (roomId, writer) => {
    // Both events are sent to the room when the sole upload fails and is retried after the caption.
    const send = (content: Record<string, unknown>) =>
      sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
        ...content,
        'io.mindroom.submission': { id: 'sole-retry', more: false },
      });
    await send({ msgtype: 'm.text', body: caption });
    fileId = await send({
      msgtype: 'm.file',
      body: notes.name,
      url: 'mxc://example.org/checklist',
    });
  });
  const grouped = page.locator(roomRows).locator(group).filter({ hasText: caption });
  await expect(grouped.locator(files)).toHaveCount(1);
  const row = inRow(grouped);
  await row.hover();
  await row.getByRole('button', { name: 'Reply in Thread', exact: true }).click();
  await expect(editor(composer(page, 'thread'))).toBeVisible();
  const opened = page.getByTestId('thread-column').locator(group).filter({ hasText: caption });
  await expect(opened.locator(files)).toHaveCount(1);
  expect(new URL(page.url()).searchParams.get('threadId')).toBe(fileId);
});

// The composer sends exactly this sequence after an initial upload preparation fails.
// Seed the events directly so the retry and room-row projection are independent of upload timing.
test('forking a grouped upload copies through its last thread member, not its room-only caption', async ({
  page,
}) => {
  const { roomId, writer, roomPath } = await start(page, 'threaded');
  const send = (content: Record<string, unknown>, more: boolean) =>
    sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
      ...content,
      'io.mindroom.submission': { id: 'retry', more },
    });
  const file = (name: string) => ({ msgtype: 'm.file', body: name, url: 'mxc://example.org/file' });
  const caption = 'Shipment checklist';
  const captionId = await send({ msgtype: 'm.text', body: caption }, false);
  const captionRow = page.locator(`${roomRows} [data-message-id="${captionId}"]`);
  await expect(captionRow).toContainText(caption);
  const root = await send(file('manifest.txt'), true);
  const relation = { rel_type: 'm.thread', event_id: root };
  const firstFileId = await send({ ...file('labels.txt'), 'm.relates_to': relation }, false);
  const oldForkId = await sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Previous fork',
    'io.mindroom.fork': { thread_id: root, event_id: firstFileId },
  });
  const replyId = await sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'When should this ship?',
    'm.relates_to': relation,
  });
  const lastFileId = await send({ ...file('late-retry.txt'), 'm.relates_to': relation }, false);
  const upload = page.locator(`${roomRows} [data-message-id="${root}"]`);
  await expect(upload.locator(group)).toContainText(caption);
  await expect(upload.locator(files)).toHaveCount(3);
  await expect(captionRow).toHaveCount(0);
  await upload.locator(`button[data-thread-root-id="${root}"]`).click();
  const column = page.getByTestId('thread-column');
  const opened = column.locator(group).filter({ hasText: caption });
  await expect(opened.locator(files)).toHaveCount(3);
  const row = inRow(opened);
  // The chip on the now-folded first file still opens the old, shorter fork.
  await row.locator('[data-thread-forks-chip]').click();
  await page.locator(`[data-fork-thread-id="${oldForkId}"]`).click();
  await expect(column.locator(`[data-message-id="${oldForkId}"]`)).toContainText('Previous fork');
  const back = column.getByRole('button', { name: /Forked from/ });
  await expect(back).toBeVisible();
  await expect(column.locator(files)).toHaveCount(2);
  await expect(column.getByText(caption, { exact: true })).toHaveCount(0);
  await expect(column.getByText('When should this ship?', { exact: true })).toHaveCount(0);
  await back.click();
  await expect(opened.locator(files)).toHaveCount(3);
  await row.hover();
  await row.getByRole('button', { name: 'Edit Message', exact: true }).click();
  const edit = opened.locator('[data-submission-caption] [contenteditable="true"]');
  await expect(edit).toBeFocused();
  await expect(edit).toContainText(caption);
  await edit.press('Escape');
  await row.hover();
  await row.getByRole('button', { name: 'More Options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Fork from here', exact: true }).click();
  await expect(page.locator('[data-fork-draft-banner="true"]')).toBeVisible();
  expect(new URL(page.url()).searchParams.get('forkAt')).toBe(lastFileId);
  await expect(column.locator(files)).toHaveCount(3);
  await expect(column.getByText(caption, { exact: true })).toHaveCount(0);
  const reply = column.locator(`[data-message-id="${replyId}"]`);
  const divider = column.locator('[data-fork-divider-variant="forking"]');
  await expect(reply).toBeVisible();
  await expect(divider).toBeVisible();
  const replyBox = (await reply.boundingBox())!;
  expect(replyBox.y + replyBox.height).toBeLessThanOrEqual((await divider.boundingBox())!.y);

  await seedRoomOverviewState({ page, roomId, userId: writer.userId, viewMode: 'compact' });
  const card = page.getByRole('main').locator(`button[data-thread-root-id="${root}"]`).first();
  await page.goto(roomPath);
  await expect(card).toContainText(caption);
  await page.goto('/threads/');
  await expect(card).toContainText(caption);
  await redactEvent(HOMESERVER, writer.accessToken, roomId, captionId);
  await expect(card).toContainText('manifest.txt');
});

test('cold Classic reads a displayed bundled caption without skipping an unseen reply', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 560 });
  await page.addInitScript(() => {
    document.hasFocus = () => false;
  });
  const other = await registerDisposableUser(`one_send_${randomUUID()}`, 'one-send-password');
  const uploads: { rootId: string; captionId: string; caption: string }[] = [];
  const omitted = new Set<string>();
  let unseenReplyId = '';
  const receiptThreads = new Set<string>();
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/receipt/'))
      receiptThreads.add(request.postDataJSON()?.thread_id);
  });
  const receipts: { eventId: string; threadId: string; status: number }[] = [];
  page.on('response', (response) => {
    const match = /\/receipt\/[^/]+\/([^/?]+)/.exec(response.url());
    if (match && response.request().method() === 'POST') {
      receipts.push({
        eventId: decodeURIComponent(match[1]!),
        threadId: response.request().postDataJSON()?.thread_id,
        status: response.status(),
      });
    }
  });
  await start(page, 'classic', async (roomId, reader) => {
    await matrixFetch(HOMESERVER, `/rooms/${encodeURIComponent(roomId)}/invite`, {
      accessToken: reader.accessToken,
      method: 'POST',
      body: JSON.stringify({ user_id: other.userId }),
    });
    await joinRoom(HOMESERVER, other.accessToken, roomId);
    const send = (content: Record<string, unknown>) =>
      sendRoomMessage(HOMESERVER, other.accessToken, roomId, content);
    for (let index = 0; index < 16; index += 1) {
      await send({ msgtype: 'm.text', body: `Earlier message ${index + 1}` });
    }
    for (const gap of [true, false]) {
      const id = gap ? 'gapped' : 'complete';
      const rootId = await send({
        msgtype: 'm.file',
        body: `${id}.txt`,
        url: 'mxc://example.org/file',
        'io.mindroom.submission': { id, more: true },
      });
      const relation = { rel_type: 'm.thread', event_id: rootId };
      if (gap) {
        unseenReplyId = await send({
          msgtype: 'm.text',
          body: 'Unseen reply',
          'm.relates_to': relation,
        });
      }
      const caption = `Packing instructions (${id})`;
      const captionId = await send({
        msgtype: 'm.text',
        body: caption,
        'm.relates_to': relation,
        'io.mindroom.submission': { id, more: false },
      });
      uploads.push({ rootId, captionId, caption });
    }
    // Keep the bundles but omit those replies from both sync and backfill of the room window.
    await page.route(
      /\/_matrix\/client\/[^/]+\/(?:sync\?|rooms\/[^/]+\/(?:messages|relations)[/?])/,
      async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith('/sync') && url.searchParams.has('since'))
          return route.continue();
        const response = await route.fetch();
        const json = await response.json();
        const hideReplies = (events: { event_id?: string }[]) =>
          events.filter(({ event_id: id }) => {
            if (!id || (id !== unseenReplyId && !uploads.some((upload) => upload.captionId === id)))
              return true;
            omitted.add(id);
            return false;
          });
        const timeline = json.rooms?.join?.[roomId]?.timeline;
        if (timeline?.events) timeline.events = hideReplies(timeline.events);
        if (json.chunk) json.chunk = hideReplies(json.chunk);
        await route.fulfill({ response, json });
      }
    );
  });
  const gapped = uploads[0]!;
  const complete = uploads[1]!;
  expect(omitted).toEqual(new Set([gapped.captionId, complete.captionId, unseenReplyId]));
  for (const { rootId, caption } of uploads) {
    const submission = page.locator(`${roomRows} [data-message-id="${rootId}"] ${group}`);
    const captionNode = submission.locator('[data-submission-caption]');
    await expect(captionNode).toContainText(caption);
    await expect(captionNode).toBeInViewport();
    await expect(submission.locator(files)).toHaveCount(1);
  }
  await expect(page.getByText('Unseen reply', { exact: true })).toHaveCount(0);
  expect(receiptThreads.has(complete.rootId)).toBe(false);
  // The room is already within its Classic live-end margin, before the short caption clears the
  // composer. The rows are mounted, so focusing must read at the same frontier as Classic rows.
  const captionNode = page.locator(`[data-submission-member-id="${complete.captionId}"]`);
  const { fromEnd, occludedBy } = await captionNode.evaluate(async (node) => {
    let scroll = node.parentElement;
    while (scroll && !/auto|scroll/.test(getComputedStyle(scroll).overflowY))
      scroll = scroll.parentElement;
    if (!scroll) throw new Error('No Classic timeline scroller');
    scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight - 90;
    await new Promise(requestAnimationFrame);
    // Model a larger floating composer inset without touching row placement or the live anchor.
    const footer = Number.parseFloat(getComputedStyle(scroll).scrollPaddingBottom) + 80;
    scroll.style.scrollPaddingBottom = `${footer}px`;
    return {
      fromEnd: scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop,
      occludedBy:
        node.getBoundingClientRect().top - (scroll.getBoundingClientRect().bottom - footer),
    };
  });
  expect(fromEnd).toBeGreaterThan(0);
  expect(fromEnd).toBeLessThanOrEqual(96);
  expect(occludedBy, `caption at ${fromEnd}px from live end`).toBeGreaterThan(0);
  await page.evaluate(() => {
    delete (document as { hasFocus?: () => boolean }).hasFocus;
    window.dispatchEvent(new Event('focus'));
  });
  await expect
    .poll(() => receipts, { timeout: 10_000 })
    .toContainEqual({
      eventId: complete.captionId,
      threadId: complete.rootId,
      status: 200,
    });
  expect(receiptThreads.has(gapped.rootId)).toBe(false);
});

test('a Classic caption with its own thread stays reachable in the threaded room view', async ({
  page,
}) => {
  const { roomId, roomPath, writer } = await start(page, 'classic');
  const send = (content: Record<string, unknown>, more: boolean) =>
    sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
      ...content,
      'io.mindroom.submission': { id: 'classic-send', more },
    });
  await send({ msgtype: 'm.file', body: 'shipment.txt', url: 'mxc://example.org/shipment' }, true);
  const caption = 'Caption with a discussion';
  const captionId = await send({ msgtype: 'm.text', body: caption }, false);
  await expect(page.locator(roomRows).locator(group)).toContainText(caption);
  const answer = 'Let us discuss this part';
  await sendRoomMessage(HOMESERVER, writer.accessToken, roomId, {
    msgtype: 'm.text',
    body: answer,
    'm.relates_to': { rel_type: 'm.thread', event_id: captionId },
  });
  await seedRoomOverviewState({ page, roomId, userId: writer.userId, viewMode: 'threaded' });
  await page.goto(roomPath);
  const captionRow = page.locator(`${roomRows} [data-message-id="${captionId}"]`);
  await expect(captionRow).toContainText(caption);
  await captionRow.locator(`button[data-thread-root-id="${captionId}"]`).click();
  await expect(page.getByTestId('thread-column').getByText(answer, { exact: true })).toBeVisible();
});

test.describe('room overviews', () => {
  const caption = 'Photographs for the shipment';
  const sendPhotos = (page: Page) =>
    sendComposerFiles(
      page,
      composer(page, 'room'),
      [image('first.png'), image('second.png')],
      caption
    );
  const roomGroup = (page: Page) =>
    page.locator(roomRows).locator(group).filter({ hasText: caption });

  test('Last Reply orders Classic submissions, not the files within them', async ({ page }) => {
    await start(
      page,
      'classic',
      async (id, author) => {
        const agent = await registerAgentAccount(HOMESERVER, 'shipment');
        await matrixFetch(HOMESERVER, `/rooms/${encodeURIComponent(id)}/invite`, {
          accessToken: author.accessToken,
          method: 'POST',
          body: JSON.stringify({ user_id: agent.userId }),
        });
        await joinRoom(HOMESERVER, agent.accessToken, id);
      },
      createDefaultThreadFilterState()
    );
    await sendPhotos(page);
    const content = roomGroup(page);
    await expect(content.locator(files)).toHaveCount(2);
    const rootId = await inRow(content).getAttribute('data-message-id');
    await toggleRoomView(page);
    await toggleRoomView(page);
    await page.getByRole('button', { name: 'Natural', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Last Reply', exact: true })).toBeVisible();
    await expect(page.locator('[data-thread-count]')).toHaveText('1');
    const row = inRow(content);
    const roomFiles = content.locator(files).locator('img[alt]');
    await expect
      .poll(() => roomFiles.evaluateAll((images) => images.map((img) => img.getAttribute('alt'))))
      .toEqual(['first.png', 'second.png']);
    await expect(row).toHaveAttribute('data-message-id', rootId!);
    await row.hover();
    await row.getByRole('button', { name: 'Reply in Thread', exact: true }).click();
    const column = page.getByTestId('thread-column');
    await expect(column.locator(group).locator(files)).toHaveCount(2);
    expect(new URL(page.url()).searchParams.get('threadId')).toBe(rootId);
    await column.getByRole('button', { name: 'Back', exact: true }).click();
    await page.getByRole('button', { name: 'Search threads', exact: true }).click();
    const search = page.getByRole('textbox', { name: 'Search threads', exact: true });
    await search.fill('nothing matches this');
    await expect(row).toHaveCount(0);
    await search.fill('second.png');
    await expect(content.locator(files)).toHaveCount(2);
  });

  test('Compact has one card for a loaded Classic submission', async ({ page }) => {
    await start(page, 'classic');
    await sendPhotos(page);
    const content = roomGroup(page);
    await expect(content.locator(files)).toHaveCount(2);
    const rootId = await inRow(content).getAttribute('data-message-id');
    await toggleRoomView(page);
    const cards = page.locator(COMPACT_VIEW).locator('button[data-thread-root-id]');
    await expect(cards).toHaveCount(1);
    await expect(cards).toHaveAttribute('data-thread-root-id', rootId!);
    await expect(cards).toContainText(caption);
    await cards.click();
    await expect(page.getByTestId('thread-column').locator(group).locator(files)).toHaveCount(2);
  });

  test('Search threads finds an upload by filename while keeping the caption title', async ({
    page,
  }) => {
    await start(page, 'threaded');
    await sendPhotos(page);
    await expect(roomGroup(page).locator(files)).toHaveCount(2);
    await toggleRoomView(page);
    const card = page.locator(COMPACT_VIEW).locator('button[data-thread-root-id]');
    await expect(card).toContainText(caption);
    await page.getByRole('button', { name: 'Search threads', exact: true }).click();
    const search = page.getByRole('textbox', { name: 'Search threads', exact: true });
    await search.fill('nothing matches this');
    await expect(card).toHaveCount(0);
    await search.fill('first.png');
    await expect(card).toContainText(caption);
    await search.fill('nothing matches this');
    await expect(card).toHaveCount(0);
    await search.fill('second.png');
    await expect(card).toContainText(caption);
  });
});
