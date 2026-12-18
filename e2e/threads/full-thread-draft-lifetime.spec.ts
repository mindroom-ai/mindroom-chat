import { expect, test, type Page } from '@playwright/test';
import { fingersOn } from '../helpers/fingers';
import { setRoomCompact } from '../helpers/roomViewSwitch';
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
  seedAcrossRooms,
  settle,
  skipWithoutHomeserver,
} from './thread-keys-fixture';

const DRAFT_FILE = 'orchard-notes.txt';
const DRAFT_CAPTION = 'Save these pruning notes for Saturday.';
const threadColumn = (page: Page) => page.getByTestId('thread-column');
const draftFooter = (page: Page) => threadColumn(page).locator('[data-room-footer]');

const expectThreadDraft = async (
  page: Page,
  target?: string,
  caption = target ? DRAFT_CAPTION : '',
  fileName: string | RegExp = DRAFT_FILE
) => {
  const footer = draftFooter(page);
  const cancelReply = footer.getByRole('button', { name: 'Cancel reply', exact: true });
  await expect
    .poll(async () => ({
      caption: await composerText(page),
      file: await footer.getByText(fileName, { exact: true }).isVisible(),
      reply: await cancelReply.isVisible(),
      replyTarget: target ? await footer.getByText(target, { exact: true }).isVisible() : false,
    }))
    .toEqual({
      caption,
      file: !!target,
      reply: !!target,
      replyTarget: !!target,
    });
};

const firstReply = (page: Page) =>
  threadColumn(page).locator('[data-message-id]').filter({ hasText: 'A first note on:' });

const stageReply = async (page: Page) => {
  const reply = firstReply(page);
  const target = await reply.getByText(/^A first note on: /).innerText();
  await reply.hover();
  await reply.getByRole('button', { name: 'Reply', exact: true }).click();
  return target;
};

const typeCaption = async (page: Page) => {
  await composer(page).click();
  await page.keyboard.insertText(DRAFT_CAPTION);
};

const watchSends = (page: Page) => {
  const sent: { body?: string }[] = [];
  page.on('request', (request) => {
    if (request.method() === 'PUT' && request.url().includes('/send/m.room.message/')) {
      sent.push(request.postDataJSON() as { body?: string });
    }
  });
  return sent;
};

const stageThreadDraft = async (page: Page) => {
  const target = await stageReply(page);
  const chooser = page.waitForEvent('filechooser');
  await draftFooter(page).getByRole('button', { name: 'Attach files', exact: true }).click();
  await (
    await chooser
  ).setFiles({
    name: DRAFT_FILE,
    mimeType: 'text/plain',
    buffer: Buffer.from('Orchard notes'),
  });
  await expect(draftFooter(page).getByText(DRAFT_FILE, { exact: true })).toBeVisible();
  await typeCaption(page);
  await expectThreadDraft(page, target);
  return target;
};

const stepTo = async (page: Page, direction: 'Up' | 'Down', root: string) => {
  await backButton(page).focus();
  await page.keyboard.press(`ControlOrMeta+Alt+Arrow${direction}`);
  await expect.poll(() => openThread(page)).toBe(root);
};

test.beforeEach(skipWithoutHomeserver);

test('Previous and Next keep a full-screen draft on its own thread', async ({ page }) => {
  test.setTimeout(180_000);
  const [first, second, third] = (await openOrchard(page, 'staged', 1280)) as [
    string,
    string,
    string,
  ];
  await card(page, second).click();
  await expect.poll(() => openThread(page)).toBe(second);
  const sent = watchSends(page);
  const target = await stageThreadDraft(page);

  // A shortcut does not take over the focused composer. From Back it can park the draft.
  await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
  await settle(page);
  expect(openThread(page)).toBe(second);
  await expectThreadDraft(page, target);
  await stepTo(page, 'Down', third);
  await expectThreadDraft(page);
  await stepTo(page, 'Up', second);
  await expectThreadDraft(page, target);

  await stepTo(page, 'Up', first);
  await expectThreadDraft(page);
  await stepTo(page, 'Down', second);
  await expectThreadDraft(page, target);

  await draftFooter(page).getByRole('button', { name: 'Cancel Upload', exact: true }).click();
  await draftFooter(page).getByRole('button', { name: 'Cancel reply', exact: true }).click();
  await stepTo(page, 'Down', third);
  await stepTo(page, 'Up', second);
  await expectThreadDraft(page, undefined, DRAFT_CAPTION);
  await clearComposer(composer(page));
  await expectThreadDraft(page);
  expect(sent).toEqual([]);
});

for (const exit of ['Back', 'a committed narrow swipe'] as const) {
  test(`reopening after ${exit} restores the whole full-screen draft`, async ({
    page,
    browserName,
  }) => {
    test.skip(exit !== 'Back' && browserName !== 'chromium', 'Real touch input uses Chromium CDP');
    test.setTimeout(180_000);
    const tag = exit === 'Back' ? 'draft_back' : 'draft_swipe';
    const [root] = (await openOrchard(page, tag, 1280, TOPICS.slice(0, 1))) as [string];
    await card(page, root).click();
    await expect.poll(() => openThread(page)).toBe(root);
    const sent = watchSends(page);
    const target = await stageThreadDraft(page);
    const replyId = await firstReply(page).getAttribute('data-message-id');
    expect(replyId).toBeTruthy();

    if (exit === 'Back') {
      await backButton(page).click();
    } else {
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(banner(page)).toBeInViewport();
      const touch = await fingersOn(page);
      await touch('touchStart', [[1, 4, 420]]);
      try {
        for (let x = 28; x <= 292; x += 24) {
          // eslint-disable-next-line no-await-in-loop
          await touch('touchMove', [[1, x, 420]]);
        }
        await expect(page.locator('[data-swipe-over-thread][data-swiping]')).toBeVisible();
      } finally {
        await touch('touchEnd', []);
      }
    }
    await expect.poll(() => openThread(page)).toBeNull();
    await expect(banner(page)).toHaveCount(0);
    await card(page, root).click();
    await expect.poll(() => openThread(page)).toBe(root);
    await expectThreadDraft(page, target);
    expect(sent).toEqual([]);

    await draftFooter(page).getByRole('button', { name: 'Send message', exact: true }).click();
    await expect.poll(() => sent.map(({ body }) => body)).toEqual([DRAFT_FILE, DRAFT_CAPTION]);
    expect(sent[0]).toMatchObject({
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: root,
        'm.in_reply_to': { event_id: replyId },
      },
    });
    await expectThreadDraft(page);
  });
}

test('switching rooms from a full-screen thread keeps its draft without leaking to another room', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const { roots, rooms } = await seedAcrossRooms(page, 'all', 'draft_rooms');
  const [orchard, workshop] = rooms;
  const inRoom = (roomId: string) => [...roots].find(([, room]) => room === roomId)![0];
  const from = inRoom(orchard);
  const neighbor = inRoom(workshop);
  const nav = page.getByTestId('resizable-page-nav');
  await page.goto(`/home/${encodeURIComponent(orchard)}/`);
  await setRoomCompact(page, true);
  await card(page, from).click();
  await expect.poll(() => openThread(page)).toBe(from);
  const target = await stageThreadDraft(page);

  await nav.getByRole('link', { name: 'Workshop', exact: true }).click();
  await setRoomCompact(page, true);
  await card(page, neighbor).click();
  await expect.poll(() => openThread(page)).toBe(neighbor);
  await expectThreadDraft(page);

  await nav.getByRole('link', { name: 'Orchard', exact: true }).click();
  await card(page, from).click();
  await expect.poll(() => openThread(page)).toBe(from);
  await expectThreadDraft(page, target);
});

test('cross-room stepping waits for preparation, then parks the whole draft', async ({ page }) => {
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
  const column = threadColumn(page);
  const fileName = /^orchard-photo\.(png|webp|jpg)$/;
  const attachment = column.getByText(fileName);
  try {
    const chooser = page.waitForEvent('filechooser');
    await column.getByRole('button', { name: 'Attach files' }).click();
    await (
      await chooser
    ).setFiles({
      name: 'orchard-photo.png',
      mimeType: 'image/png',
      buffer: Buffer.concat([TINY_PNG, Buffer.alloc(64 * 1024)]),
    });
    await expect(page.locator('html')).toHaveAttribute('data-orchard-photo-preparing', 'true');
    await expect(attachment).toHaveCount(0);
    await banner(page).getByRole('button', { name: 'Thread options', exact: true }).focus();
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await settle(page);
    expect(openThread(page)).toBe(from);
  } finally {
    await page.evaluate(() => document.dispatchEvent(new Event('release-orchard-photo')));
  }

  await expect(attachment).toBeVisible();
  const target = await stageReply(page);
  await typeCaption(page);
  await expectThreadDraft(page, target, DRAFT_CAPTION, fileName);
  await stepTo(page, 'Down', neighbor);
  await expectThreadDraft(page, undefined, '', fileName);
  await stepTo(page, 'Up', from);
  await expectThreadDraft(page, target, DRAFT_CAPTION, fileName);
});
