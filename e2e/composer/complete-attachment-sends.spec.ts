import { setComposerFiles } from '../helpers/attachFiles';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { PAGE_ZOOM_MIN } from '../../src/app/preferences/settings';
import { loginWithPassword } from '../helpers/auth';
import { seedSettings } from '../helpers/designChoices';
import { fingersOn } from '../helpers/fingers';
import {
  expectNoCompetingHits,
  expectPageZoom,
  measureBoxedTouchPoint,
  setInlinePageZoom,
} from '../helpers/hitAreas';
import {
  createPrivateRoom,
  createThreadFixture,
  joinRoom,
  matrixFetch,
  redactEvent,
  seedRoomOverviewState,
  sendReaction,
  sendRoomMessage,
} from '../helpers/matrix';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { settlePaint } from '../helpers/threadHistory';

type RoomEvent = { event_id: string; type: string; content: Record<string, unknown> };

const password = 'attachment-send-test-password';
const run = Date.now().toString(36);
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAIAAAABgCAMAAADipIp7AAAAA1BMVEU8gs1ma2XqAAAAIklEQVR42u3BAQEAAACCIP+vbkhAAQAAAAAAAAAAAAAA7wYwYAAB7wCmQgAAAABJRU5ErkJggg==',
  'base64'
);
const shortPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAIAAAAAYCAAAAAAXYKo5AAAAJUlEQVR4nO3OIQEAAAACIKc73RkWWEB6FgEBAQEBAQEBAQGBd2AsbgBbdoatRQAAAABJRU5ErkJggg==',
  'base64'
);
const textFile = (name: string) => ({ name, mimeType: 'text/plain', buffer: Buffer.from('Notes') });
const imageFile = (name: string, buffer = png) => ({ name, mimeType: 'image/png', buffer });
const zipFile = (name: string) => ({
  name,
  mimeType: 'application/zip',
  // End of central directory: a valid empty ZIP.
  buffer: Buffer.concat([Buffer.from('504b0506', 'hex'), Buffer.alloc(18)]),
});
const editorOf = (footer: Locator) => footer.locator('[data-editable-name="RoomInput"]');
const footerOf = (page: Page, surface: 'room' | 'thread') =>
  page.locator(`[data-footer-of="${surface}"]`);
const rowOf = (page: Page, eventId: string) => page.locator(`[data-message-id="${eventId}"]`);
const copyFileLink = (row: Locator, filename: string) =>
  row.getByRole('button', { name: `Copy Link: ${filename}`, exact: true });
const viewerMore = (viewer: Locator) =>
  viewer.getByRole('button', { name: 'More actions', exact: true });
const copyViewerLink = async (viewer: Locator) => {
  await viewerMore(viewer).click();
  await viewer.getByRole('menuitem', { name: 'Copy Link', exact: true }).click();
  await expect(viewer.getByRole('menu')).toBeHidden();
};
const capturePageClipboard = async (page: Page) => {
  // Other browser jobs share the machine's clipboard; capture this page's own writes.
  await page.addInitScript(() => {
    let copied = '';
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: (text: string) => {
          copied = text;
          return Promise.resolve();
        },
        readText: () => Promise.resolve(copied),
      },
    });
  });
};
const expectCopiedEvent = (page: Page, eventId: string) =>
  expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(eventId);
const holdPhotoUntil = async (page: Page, photo: Locator, action: Locator) => {
  await photo.scrollIntoViewIfNeeded();
  const box = (await photo.boundingBox())!;
  const finger = await fingersOn(page);
  await finger('touchStart', [[1, box.x + box.width / 2, box.y + box.height / 2]]);
  try {
    await expect(action).toBeVisible();
  } finally {
    await finger('touchEnd', []);
  }
};
const closeThread = (page: Page) => page.getByRole('button', { name: 'Back', exact: true }).click();
const cardOf = (page: Page, rootId: string) =>
  page.locator(`[data-compact-room-view] button[data-thread-root-id="${rootId}"]`);
const openDelete = async (page: Page, row: Locator, title: string) => {
  await row.hover();
  await row.getByRole('button', { name: 'More Options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  return page.getByRole('dialog', { name: title, exact: true });
};

const findParts = async (page: Page, caption: RoomEvent, file: RoomEvent) => {
  await page.keyboard.press('ControlOrMeta+f');
  const bar = page.getByRole('search', { name: 'Find in conversation', exact: true });
  const box = bar.getByRole('searchbox');
  await expect(box).toBeFocused();
  const find = async (event: RoomEvent) => {
    const body = String(event.content.body);
    await box.fill(body);
    await expect(bar.getByText('1 of 1', { exact: true })).toBeVisible();
    await expect
      .poll(() =>
        rowOf(page, event.event_id).evaluate(
          (row, text) =>
            [...(CSS.highlights.get('mindroom-find-active') ?? [])].some(
              (range) => row.contains(range.startContainer) && range.toString() === text
            ),
          body
        )
      )
      .toBe(true);
  };
  await find(caption);
  await find(file);
  await box.press('Escape');
  await expect(bar).toHaveCount(0);
};

const setup = async (
  page: Page,
  label: string,
  view: 'compact' | 'classic' | 'threaded',
  existing = false,
  invite?: string[]
) => {
  const user = await registerDisposableUser(`attach_${label}_${run}`, password);
  const name = `Attachment sends: ${label}`;
  const fixture = existing
    ? await createThreadFixture(HOMESERVER, user.accessToken, {
        name,
        rootBody: 'Existing conversation',
        replyBody: 'An earlier answer',
      })
    : {
        roomId: await createPrivateRoom(HOMESERVER, user.accessToken, { name, invite }),
        rootId: '',
      };
  await loginWithPassword(page, { homeserver: HOMESERVER, username: user.username, password });
  await seedRoomOverviewState({
    page,
    roomId: fixture.roomId,
    userId: user.userId,
    viewMode: view,
  });
  const path = `/home/${encodeURIComponent(fixture.roomId)}`;
  await page.goto(fixture.rootId ? `${path}?threadId=${encodeURIComponent(fixture.rootId)}` : path);
  return { ...fixture, ...user, path };
};

const send = async (footer: Locator, caption?: string) => {
  if (caption) await editorOf(footer).fill(caption);
  await footer.getByRole('button', { name: 'Send message', exact: true }).click();
};

const sendThreadReply = (
  { roomId, accessToken }: { roomId: string; accessToken: string },
  rootId: string,
  body: string,
  replyTo?: string
) =>
  sendRoomMessage(HOMESERVER, accessToken, roomId, {
    msgtype: 'm.text',
    body,
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: rootId,
      is_falling_back: replyTo === undefined,
      'm.in_reply_to': { event_id: replyTo ?? rootId },
    },
  });

const stageFiles = async (page: Page, footer: Locator, files: ReturnType<typeof textFile>[]) => {
  await expect(editorOf(footer)).toBeVisible({ timeout: 60_000 });
  await setComposerFiles(page, files, footer);
  await expect(footer.getByText(files[0]!.name, { exact: true })).toBeVisible();
};

const sendFiles = async (
  page: Page,
  footer: Locator,
  files: ReturnType<typeof textFile>[],
  caption?: string
) => {
  await stageFiles(page, footer, files);
  await send(footer, caption);
};

const eventByBody = async (world: { roomId: string; accessToken: string }, body: string) => {
  let event: RoomEvent | undefined;
  await expect
    .poll(
      async () => {
        const { chunk } = await matrixFetch<{ chunk: RoomEvent[] }>(
          HOMESERVER,
          `/rooms/${encodeURIComponent(world.roomId)}/messages?dir=b&limit=30`,
          { accessToken: world.accessToken }
        );
        event = chunk.find((item) => item.type === 'm.room.message' && item.content.body === body);
        return event?.event_id;
      },
      { timeout: 25_000, message: `server has ${body}` }
    )
    .toBeTruthy();
  return event!;
};

test.use({
  reducedMotion: 'reduce',
  serviceWorkers: 'block',
  viewport: { width: 1440, height: 900 },
});
test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No Tuwunel at ${HOMESERVER}`);
});

test('a new upload-root thread shows its caption and ordered files, then counts only answers', async ({
  page,
}) => {
  const world = await setup(page, 'root', 'compact');
  const caption = 'Review this crossing plan';
  await sendFiles(
    page,
    footerOf(page, 'room'),
    [imageFile('route-map.png'), zipFile('crossing.zip')],
    caption
  );
  const root = await eventByBody(world, 'route-map.png');
  const file = await eventByBody(world, 'crossing.zip');
  const captionEvent = await eventByBody(world, caption);
  const thread = footerOf(page, 'thread');
  await expect(editorOf(thread)).toBeVisible({ timeout: 30_000 });
  const row = rowOf(page, root.event_id);
  await expect(row.getByText(caption, { exact: true })).toBeVisible();
  const photo = row.getByRole('img', { name: 'route-map.png', exact: true });
  await expect(photo).toBeVisible();
  await expect(row.getByText('route-map.png', { exact: true })).toHaveCount(0);
  const actions = row.locator('[data-file-actions]');
  await expect(copyFileLink(actions, 'crossing.zip')).toBeVisible();
  await expect(actions.getByRole('button', { name: 'Download crossing.zip' })).toBeVisible();
  await expect(copyFileLink(row, 'crossing.zip')).toHaveCount(1);
  await expect(copyFileLink(row, 'route-map.png')).toBeHidden();
  await photo.hover();
  await expect(copyFileLink(row, 'route-map.png')).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(copyFileLink(row, 'route-map.png')).toBeHidden();
  await photo.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(photo).toBeFocused();
  await expect(copyFileLink(row, 'route-map.png')).toBeVisible();
  const card = cardOf(page, root.event_id);
  await closeThread(page);
  await expect(card).toContainText(caption);
  await expect(card.getByText('No replies yet', { exact: true })).toBeVisible();
  await expect(card.getByTitle(/\d+ msgs?/i)).toHaveCount(0);
  await card.click();

  await send(thread, 'The crossing is approved');
  const answer = await eventByBody(world, 'The crossing is approved');
  expect(answer.content['m.relates_to']).toMatchObject({
    rel_type: 'm.thread',
    event_id: root.event_id,
  });
  await expect(rowOf(page, answer.event_id)).toContainText('The crossing is approved');
  await closeThread(page);
  await expect(card.getByTitle('1 msg')).toBeVisible();

  await card.click();
  await send(thread, 'The maps are ready');
  const middle = await eventByBody(world, 'The maps are ready');
  await expect(rowOf(page, middle.event_id)).toBeVisible();
  const answerRow = rowOf(page, answer.event_id);
  await answerRow.hover();
  await answerRow.getByRole('button', { name: 'Reply', exact: true }).click();
  await send(thread, 'Thanks for checking the crossing');
  const quote = await eventByBody(world, 'Thanks for checking the crossing');
  await expect(copyFileLink(row, 'crossing.zip')).toBeVisible();
  await findParts(page, captionEvent, file);
  await closeThread(page);
  await expect(card.getByTitle('3 msgs')).toBeVisible();
  await seedRoomOverviewState({ page, ...world, viewMode: 'classic' });
  const quoteRow = rowOf(page, quote.event_id);
  await expect(quoteRow.locator(`button[data-event-id="${answer.event_id}"]`)).toContainText(
    'The crossing is approved'
  );
  await expect(quoteRow.locator('[data-thread-root-id]')).toHaveCount(0);
  await expect(copyFileLink(row, 'crossing.zip')).toBeVisible();
  await findParts(page, captionEvent, file);
});

test('a reply to a grouped caption quotes it only after an intervening message', async ({
  page,
}) => {
  const world = await setup(page, 'caption_reply', 'compact', true);
  const caption = 'Map of the fictional harbor';
  const file = 'harbor-map.png';
  await sendFiles(page, footerOf(page, 'thread'), [imageFile(file)], caption);
  const anchor = await eventByBody(world, file);
  const { event_id: captionId } = await eventByBody(world, caption);
  const group = rowOf(page, anchor.event_id);
  await expect(group.getByRole('img', { name: file, exact: true })).toBeVisible();
  await expect(group.getByText(caption, { exact: true })).toBeVisible();

  const firstBody = 'The map is clear';
  const first = await sendThreadReply(world, world.rootId, firstBody, captionId);
  const middle = await sendThreadReply(world, world.rootId, 'The ferry has arrived');
  const laterBody = 'Please mark the pier on the map';
  const later = await sendThreadReply(world, world.rootId, laterBody, captionId);

  const firstRow = rowOf(page, first);
  await expect(firstRow).toContainText(firstBody);
  await expect(rowOf(page, middle)).toBeVisible();
  const laterRow = rowOf(page, later);
  await expect(laterRow).toContainText(laterBody);
  const quote = `button[data-event-id="${captionId}"]`;
  await expect(laterRow.locator(quote).filter({ hasText: caption })).toBeVisible();
  await expect(rowOf(page, captionId)).toHaveCount(0);
  await expect(firstRow.locator(quote)).toHaveCount(0);
});

test('media-only sends are one reply in an existing thread, with the member deep link still available', async ({
  page,
}) => {
  await capturePageClipboard(page);
  const world = await setup(page, 'existing', 'compact', true);
  await sendFiles(page, footerOf(page, 'thread'), [imageFile('north.png'), imageFile('south.png')]);
  const first = await eventByBody(world, 'north.png');
  const second = await eventByBody(world, 'south.png');
  const row = rowOf(page, first.event_id);
  await expect(row.getByRole('img', { name: 'north.png' })).toBeVisible();
  await expect(row.getByRole('img', { name: 'south.png' })).toBeVisible();
  await expect(rowOf(page, second.event_id)).toHaveCount(0);
  await closeThread(page);
  await expect(cardOf(page, world.rootId).getByTitle('2 msgs')).toBeVisible();

  await page.goto(
    `${world.path}/${encodeURIComponent(second.event_id)}?threadId=${encodeURIComponent(world.rootId)}`
  );
  await expect(rowOf(page, second.event_id).getByRole('img', { name: 'south.png' })).toBeVisible({
    timeout: 30_000,
  });
  const standalone = rowOf(page, second.event_id);
  await expect(standalone.getByText('south.png', { exact: true })).toHaveCount(0);
  await standalone.getByRole('img', { name: 'south.png' }).click();
  const viewer = page.getByRole('dialog', { name: 'south.png' });
  await copyViewerLink(viewer);
  await expectCopiedEvent(page, second.event_id);
  await viewer.getByRole('button', { name: 'Close', exact: true }).click();
  const ordinary = await openDelete(page, standalone, 'Delete Message');
  await expect(ordinary).toContainText('Are you sure that you want to delete this message?');
});

test('a grouped photo root in Threads pages through both images and counts only real replies', async ({
  page,
}) => {
  await capturePageClipboard(page);
  const world = await setup(page, 'gallery', 'threaded');
  await sendFiles(page, footerOf(page, 'room'), [imageFile('east.png'), imageFile('west.png')]);
  const root = await eventByBody(world, 'east.png');

  const row = rowOf(page, root.event_id);
  const chip = row.locator(`[data-thread-root-id="${root.event_id}"]`);
  await expect(row.getByRole('img', { name: 'west.png', exact: true })).toBeVisible();
  await expect(chip).toHaveCount(0);
  await row.getByRole('img', { name: 'east.png', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Next image', exact: true }).click();
  const next = page.getByRole('dialog', { name: 'west.png', exact: true });
  const member = await eventByBody(world, 'west.png');
  await copyViewerLink(next);
  await expectCopiedEvent(page, member.event_id);
  await next.getByRole('button', { name: 'Close', exact: true }).click();

  const reaction = await sendReaction(
    HOMESERVER,
    world.accessToken,
    world.roomId,
    member.event_id,
    '👍'
  );
  await expect(row.getByRole('img', { name: 'west.png', exact: true })).toHaveCount(0);
  await chip.click();
  await expect(rowOf(page, member.event_id).getByRole('img', { name: 'west.png' })).toBeVisible();
  await redactEvent(HOMESERVER, world.accessToken, world.roomId, reaction, 'Remove reaction');
  await closeThread(page);

  await sendThreadReply(world, root.event_id, 'The photos are ready');
  await expect(chip.getByText('1 reply', { exact: true })).toBeVisible();

  const dialog = await openDelete(page, row, 'Delete first attachment');
  await expect(dialog).toContainText(
    'Only the first attachment (east.png) will be deleted. The rest of the message will remain.'
  );
  const redacted = page.waitForResponse(
    (response) =>
      response.ok() && response.url().includes(`/redact/${encodeURIComponent(root.event_id)}/`)
  );
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await redacted;
  await expect(row.getByRole('img', { name: 'east.png', exact: true })).toHaveCount(0);
  const remaining = await matrixFetch<RoomEvent>(
    HOMESERVER,
    `/rooms/${encodeURIComponent(world.roomId)}/event/${encodeURIComponent(member.event_id)}`,
    { accessToken: world.accessToken }
  );
  expect(remaining.content.body).toBe('west.png');
});

test('three photos use a lead tile, and a file splits two consecutive photo runs', async ({
  page,
}) => {
  const world = await setup(page, 'split_album', 'classic');
  const names = Array.from({ length: 7 }, (_, i) => `survey-${i + 1}.png`);
  await sendFiles(page, footerOf(page, 'room'), [
    ...names.slice(0, 3).map((name) => imageFile(name)),
    zipFile('survey.zip'),
    ...names.slice(3).map((name) => imageFile(name)),
  ]);
  const root = await eventByBody(world, names[0]!);
  const row = rowOf(page, root.event_id);
  const photos = row.getByRole('img', { name: /^survey-\d+\.png$/ });
  await expect(photos).toHaveCount(7);
  const boxes = await Promise.all(
    names.slice(0, 4).map((name) => row.getByRole('img', { name, exact: true }).boundingBox())
  );
  const [lead, top, bottom, next] = boxes.map((box) => box!);
  expect(lead!.y).toBe(top!.y);
  expect(bottom!.x).toBe(top!.x);
  expect(bottom!.y).toBeGreaterThanOrEqual(top!.y + top!.height);
  expect(lead!.y + lead!.height).toBe(bottom!.y + bottom!.height);
  const file = (await row
    .getByRole('button', { name: 'Download survey.zip', exact: true })
    .boundingBox())!;
  expect(file.y).toBeGreaterThanOrEqual(lead!.y + lead!.height);
  expect(next!.y).toBeGreaterThan(file.y + file.height);
  await expect(row.getByRole('button', { name: /more photos/ })).toHaveCount(0);
});

test('a compact photo album keeps all twenty originals in timeline order', async ({ page }) => {
  await capturePageClipboard(page);
  const world = await setup(page, 'album', 'threaded');
  const files = Array.from({ length: 20 }, (_, i) => imageFile(`album-${i + 1}.png`));
  await sendFiles(page, footerOf(page, 'room'), files);
  const root = await eventByBody(world, 'album-1.png');
  const last = await eventByBody(world, 'album-20.png');
  const row = rowOf(page, root.event_id);
  const photos = row.getByRole('img', { name: /^album-\d+\.png$/ });
  await expect(photos).toHaveCount(4);
  const [a, b, c, d] = await Promise.all(
    [0, 1, 2, 3].map(async (i) => (await photos.nth(i).boundingBox())!)
  );
  expect(a!.y).toBe(b!.y);
  expect(c!.y).toBe(d!.y);
  expect(c!.y).toBeGreaterThanOrEqual(a!.y + a!.height);
  expect(a!.x).toBe(c!.x);
  expect(b!.x).toBe(d!.x);
  expect(a!.height).toBe(d!.height);
  const more = row.getByRole('button', { name: 'View 16 more photos', exact: true });
  await expect(more).toHaveText('+16');
  await photos.nth(3).click();
  const fourth = page.getByRole('dialog', { name: 'album-4.png', exact: true });
  await expect(fourth).toBeVisible();
  await fourth.getByRole('button', { name: 'Close', exact: true }).click();
  await more.press('Enter');
  await expect(fourth).toBeVisible();
  const viewer = page.getByRole('dialog');
  const next = viewer.getByRole('button', { name: 'Next image', exact: true });
  for (const { name } of files.slice(4)) {
    await next.click();
    await expect(viewer).toHaveAccessibleName(name);
  }
  await copyViewerLink(viewer);
  await expectCopiedEvent(page, last.event_id);
  const saved = page.waitForEvent('download');
  await viewer.getByRole('button', { name: 'Download', exact: true }).click();
  expect((await saved).suggestedFilename()).toBe('album-20.png');
  await viewer.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(photos).toHaveCount(4);
});

test('the thread gallery pages across separate image sends and acts on the displayed event', async ({
  page,
}) => {
  await capturePageClipboard(page);
  const world = await setup(page, 'thread_gallery', 'threaded', true);
  const footer = footerOf(page, 'thread');
  await sendFiles(page, footer, [imageFile('first.png')]);
  const first = await eventByBody(world, 'first.png');
  const between = await sendThreadReply(world, world.rootId, 'Text between separate image sends');
  await expect(rowOf(page, between)).toBeVisible();
  await sendFiles(page, footer, [imageFile('second.png', shortPng)]);
  const second = await eventByBody(world, 'second.png');
  expect(second.event_id).not.toBe(first.event_id);
  await expect(rowOf(page, second.event_id).getByRole('img', { name: 'second.png' })).toBeVisible();

  await rowOf(page, first.event_id).getByRole('img', { name: 'first.png' }).click();
  const viewer = page.locator('[data-image-viewer]');
  await expect(viewer.getByRole('status')).toHaveText('1 / 2 · first.png');
  await page.keyboard.press('ArrowRight');
  await expect(viewer.getByRole('img', { name: 'second.png' })).toBeVisible();
  await expect(viewer.getByRole('status')).toHaveText('2 / 2 · second.png');
  await page.keyboard.press('ArrowRight');
  await expect(viewer).toHaveAccessibleName('second.png');
  await copyViewerLink(viewer);
  await expectCopiedEvent(page, second.event_id);
  const download = page.waitForEvent('download');
  await viewer.getByRole('button', { name: 'Download', exact: true }).click();
  expect((await download).suggestedFilename()).toBe('second.png');
  await page.goBack();
  await expect(viewer).toBeHidden();
  await expect(rowOf(page, between)).toBeVisible();
});

test('a short photo keeps View and the loaded preview clickable at their centers', async ({
  page,
}) => {
  await seedSettings(page, { mediaAutoLoad: false });
  const world = await setup(page, 'short_photo', 'classic');
  const filename = 'short-chart.png';
  await sendFiles(page, footerOf(page, 'room'), [imageFile(filename, shortPng)]);
  const event = await eventByBody(world, filename);
  const row = rowOf(page, event.event_id);
  await expect(copyFileLink(row, filename)).toBeVisible();
  await row.getByRole('button', { name: `View ${filename}`, exact: true }).click();

  const photo = row.getByRole('img', { name: filename, exact: true });
  await expect(photo).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(copyFileLink(row, filename)).toBeHidden();
  expect((await photo.boundingBox())?.height).toBeCloseTo(24);
  await photo.hover();
  await expect(copyFileLink(row, filename)).toBeVisible();
  await photo.click();
  await expect(page.getByRole('dialog', { name: filename, exact: true })).toBeVisible();
});

test('a spoiler photo clips its blur until revealed', async ({ page }) => {
  const world = await setup(page, 'spoiler_photo', 'classic');
  const filename = 'spoiler.png';
  const footer = footerOf(page, 'room');
  await stageFiles(page, footer, [imageFile(filename)]);
  await footer.getByRole('button', { name: 'Spoiler', exact: true }).click();
  await send(footer);

  const event = await eventByBody(world, filename);
  const row = rowOf(page, event.event_id);
  const photo = row.getByRole('img', { name: filename, exact: true });
  const layer = photo.locator('..');
  const frame = layer.locator('..');
  await expect(layer).toHaveCSS('filter', /^blur\(/);
  await expect(frame).toHaveCSS('overflow', 'hidden');

  await row.getByRole('button', { name: 'Spoiler', exact: true }).click();
  await expect(layer).toHaveCSS('filter', 'none');
  await expect(frame).toHaveCSS('overflow', 'visible');
  await photo.hover();
  await expect(copyFileLink(row, filename)).toBeVisible();
});

test.describe('on a narrow touchscreen', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 700 } });

  test('contains an unloaded short photo View target at minimum Page Zoom @webkit', async ({
    page,
  }) => {
    await seedSettings(page, { mediaAutoLoad: false });
    const world = await setup(page, 'short_photo_view', 'classic');
    const filename = 'short-chart.png';
    await sendFiles(page, footerOf(page, 'room'), [imageFile(filename, shortPng)]);
    const event = await eventByBody(world, filename);
    await setInlinePageZoom(page, PAGE_ZOOM_MIN);
    await expectPageZoom(page, PAGE_ZOOM_MIN);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const view = rowOf(page, event.event_id).getByRole('button', { name: `View ${filename}` });
    await expect(view).toBeVisible();
    const bounds = await view.evaluate((element) => {
      const target = element.getBoundingClientRect();
      const frame = element.parentElement!.parentElement!.getBoundingClientRect();
      return {
        height: target.height,
        before: target.top - frame.top,
        after: frame.bottom - target.bottom,
      };
    });
    expect(bounds.height).toBeGreaterThanOrEqual(44);
    expect(bounds.before).toBeGreaterThanOrEqual(-0.5);
    expect(bounds.after).toBeGreaterThanOrEqual(-0.5);
  });

  test('photos stay side by side and a hold reveals only that photo’s actions', async ({
    page,
  }) => {
    await seedSettings(page, { mediaAutoLoad: false });
    const world = await setup(page, 'touch', 'classic');
    await sendFiles(page, footerOf(page, 'room'), [imageFile('buoy.png'), imageFile('pier.png')]);
    const first = await eventByBody(world, 'buoy.png');
    const row = rowOf(page, first.event_id);
    const buttons = row.getByRole('button', { name: /^View (buoy|pier)\.png$/ });
    await expect(buttons).toHaveCount(2);
    await expect(copyFileLink(row, 'buoy.png')).toBeVisible();
    const saved = page.waitForEvent('download');
    await row.getByRole('button', { name: 'Download buoy.png', exact: true }).tap();
    expect((await saved).suggestedFilename()).toBe('buoy.png');
    await row.getByRole('button', { name: 'View buoy.png', exact: true }).tap();
    await expect(buttons).toHaveCount(1);
    await row.getByRole('button', { name: 'View pier.png', exact: true }).tap();

    const buoy = row.getByRole('img', { name: 'buoy.png', exact: true });
    const pier = row.getByRole('img', { name: 'pier.png', exact: true });
    await expect(buoy).toBeVisible();
    await expect(pier).toBeVisible();
    await expect(copyFileLink(row, 'pier.png')).toBeHidden();
    await pier.scrollIntoViewIfNeeded();
    const a = (await buoy.boundingBox())!;
    const b = (await pier.boundingBox())!;
    expect(Math.abs(a.y - b.y)).toBeLessThan(1);
    expect(b.x).toBeGreaterThanOrEqual(a.x + a.width);

    await holdPhotoUntil(page, pier, copyFileLink(row, 'pier.png'));
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('menuitem', { name: 'Copy Link', exact: true })).toHaveCount(0);
    await expect(copyFileLink(row, 'buoy.png')).toBeHidden();
    const heldDownload = page.waitForEvent('download');
    await row.getByRole('button', { name: 'Download pier.png', exact: true }).tap();
    expect((await heldDownload).suggestedFilename()).toBe('pier.png');
    await buoy.tap();
    const viewer = page.getByRole('dialog', { name: 'buoy.png', exact: true });
    const download = viewer.getByRole('button', { name: 'Download', exact: true });
    const name = viewer.getByText('buoy.png', { exact: true });
    await expect(name).toHaveCount(1);
    await expect(name.locator('..')).toHaveCSS('clip-path', 'inset(50%)');
    for (const action of [download, viewerMore(viewer)]) {
      await expect(action).toBeInViewport({ ratio: 1 });
      const box = (await action.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    await viewerMore(viewer).tap();
    const menu = viewer.getByRole('menu');
    await expect(menu.getByText('buoy.png', { exact: true })).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Copy Link', exact: true })).toBeVisible();
  });

  test('a held short photo keeps its center and the next file’s shortcuts tappable', async ({
    page,
  }) => {
    const world = await setup(page, 'short_photo_touch', 'classic');
    const filename = 'short-chart.png';
    await sendFiles(page, footerOf(page, 'room'), [
      imageFile(filename, shortPng),
      zipFile('charts.zip'),
    ]);
    const root = await eventByBody(world, filename);
    await eventByBody(world, 'charts.zip');
    // Read the completed send without the composer resizing and scrolling the timeline mid-hold.
    await page.reload();

    const row = rowOf(page, root.event_id);
    const photo = row.getByRole('img', { name: filename, exact: true });
    const copy = copyFileLink(row, 'charts.zip');
    const download = row.getByRole('button', { name: 'Download charts.zip', exact: true });
    const photoLink = copyFileLink(row, filename);
    await expect(row.locator('[data-photo-preview]')).toBeVisible();
    await expect(photoLink).toBeHidden();
    await expect(download).toBeInViewport();
    await holdPhotoUntil(page, photo, photoLink);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    for (const action of [photo, copy, download]) {
      await expect(action).toBeInViewport({ ratio: 1 });
      expect(
        await action.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return element.contains(
            document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
          );
        })
      ).toBe(true);
    }
    const photoDownload = row.getByRole('button', { name: `Download ${filename}`, exact: true });
    const original = page.waitForEvent('download');
    await photoDownload.tap();
    expect((await original).suggestedFilename()).toBe(filename);
    const saved = page.waitForEvent('download');
    await download.tap();
    expect((await saved).suggestedFilename()).toBe('charts.zip');
    await photo.tap();
    await expect(page.getByRole('dialog', { name: filename, exact: true })).toBeVisible();
  });

  test('the overflow opens an unloaded album without taking the View or Retry hitbox @webkit', async ({
    page,
    browserName,
  }) => {
    await seedSettings(page, { mediaAutoLoad: false });
    const world = await setup(page, `unloaded_album_${browserName}`, 'classic');
    const files = Array.from({ length: 5 }, (_, i) =>
      imageFile(`Vacation_2026_DSC_${1042 + i}.png`)
    );
    const firstName = files[0]!.name;
    const retryName = files[3]!.name;
    const overflowName = files[4]!.name;
    // The offline warmer can read originals before the send settles, so block media reads
    // before uploading. Once identified, only the fourth photo stays blocked.
    let blockedMxcPath = '';
    const mediaReads = /\/_matrix\/(?:client|media)\/v\d+\/(?:media\/)?(?:thumbnail|download)\//;
    await page.route(mediaReads, (route) => {
      const request = route.request();
      return request.method() === 'GET' &&
        (!blockedMxcPath || new URL(request.url()).pathname.includes(blockedMxcPath))
        ? route.abort()
        : route.fallback();
    });
    await sendFiles(page, footerOf(page, 'room'), files);
    const root = await eventByBody(world, firstName);
    const fourth = await eventByBody(world, retryName);
    blockedMxcPath = String(fourth.content.url).slice('mxc://'.length);
    const row = rowOf(page, root.event_id);
    const views = row.getByRole('button', { name: /^View Vacation_2026_DSC_\d+\.png$/ });
    await expect(views).toHaveCount(4);
    await expect(row.getByRole('img', { name: /^Vacation_2026_DSC_\d+\.png$/ })).toHaveCount(0);
    for (const { name } of files.slice(0, 4)) {
      const label = row.getByText(name, { exact: true });
      const download = row.getByRole('button', { name: `Download ${name}`, exact: true });
      await expect(label).toBeVisible();
      await expect(download).toBeVisible();
      await expect(row.getByRole('button', { name: `View ${name}`, exact: true })).toBeVisible();
      // The real text must wrap and fit, not merely exist in an ellipsized node.
      expect(
        await label.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const bounds = element.getBoundingClientRect();
          const lines = [...range.getClientRects()];
          return (
            lines.length > 1 &&
            lines.every((line) => line.left >= bounds.left - 1 && line.right <= bounds.right + 1)
          );
        })
      ).toBe(true);
      // Sample both edges in the same browser task so scrolling cannot skew the comparison.
      const { labelBottom, downloadTop } = await label.evaluate(
        (filename, button) => {
          if (!filename.isConnected || !button.isConnected) throw new Error('Detached album tile');
          return {
            labelBottom: filename.getBoundingClientRect().bottom,
            downloadTop: button.getBoundingClientRect().top,
          };
        },
        await download.elementHandle()
      );
      expect(downloadTop).toBeGreaterThanOrEqual(labelBottom);
    }
    await expect(row.getByText(overflowName, { exact: true })).toHaveCount(0);
    // Keep the filename-wrap check at default zoom, then shrink the real album around its targets.
    await setInlinePageZoom(page, PAGE_ZOOM_MIN);
    await expectPageZoom(page, PAGE_ZOOM_MIN);
    const view = row.getByRole('button', { name: `View ${retryName}`, exact: true });
    const more = row.getByRole('button', { name: 'View 1 more photo', exact: true });
    const tapAlbumEdge = async (
      target: Locator,
      neighbours: Locator,
      kind: 'button' | 'inset-face' = 'button'
    ) => {
      await target.scrollIntoViewIfNeeded();
      await settlePaint(page);
      // Check frame stability and actionability without sending any input.
      await target.tap({ trial: true });
      const click = await target.evaluateHandle((button) => {
        let trusted = false;
        button.addEventListener(
          'click',
          (event) => {
            trusted = event.isTrusted && event.target === button;
          },
          { capture: true, once: true }
        );
        return () => trusted;
      });
      try {
        await expectNoCompetingHits(neighbours);
        const edge = await measureBoxedTouchPoint(target, kind);
        await page.touchscreen.tap(edge.x, edge.y);
        await expect
          .poll(() => click.evaluate((wasTrusted) => wasTrusted()), {
            message: 'the edge tap clicks the intended native album button',
          })
          .toBe(true);
      } finally {
        await click.dispose();
      }
    };
    await tapAlbumEdge(view, view.or(more));
    const retry = row.getByRole('button', { name: `Retry ${retryName}`, exact: true });
    const fourthName = row.getByText(retryName, { exact: true });
    await expect(retry).toBeVisible();
    await expect(fourthName).toBeVisible();
    await expect(more).toHaveText('+1');
    await expect(more).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const moreFace = more.locator(':scope > span');
    await expect(moreFace).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await tapAlbumEdge(more, retry.or(more), 'inset-face');
    const viewer = page.getByRole('dialog', { name: retryName, exact: true });
    await expect(viewer).toBeVisible();
    await viewerMore(viewer).tap();
    await viewer.getByRole('menuitem', { name: 'Next image', exact: true }).tap();
    const fifth = page.getByRole('dialog', { name: overflowName, exact: true });
    await expect(fifth.getByRole('button', { name: 'Download', exact: true })).toBeEnabled();
    await fifth.getByRole('button', { name: 'Close', exact: true }).tap();
    await page.unroute(mediaReads);
    await retry.tap();
    await expect(row.getByRole('img', { name: retryName, exact: true })).toBeVisible();
    await expect(fourthName).toHaveCount(0);
    await expect(views).toHaveCount(3);
  });
});

test('a recipient can open an unread grouped Threads root with zero real replies', async ({
  baseURL,
  browser,
  page,
}) => {
  const reader = await registerDisposableUser(`attach_reader_${run}`, password);
  const world = await setup(page, 'unread', 'threaded', false, [reader.userId]);
  await joinRoom(HOMESERVER, reader.accessToken, world.roomId);
  const recipient = await browser.newPage({
    baseURL,
    reducedMotion: 'reduce',
    serviceWorkers: 'block',
  });
  try {
    await loginWithPassword(recipient, {
      homeserver: HOMESERVER,
      username: reader.username,
      password,
    });
    await seedRoomOverviewState({
      page: recipient,
      userId: reader.userId,
      roomId: world.roomId,
      viewMode: 'threaded',
    });
    await recipient.goto(world.path);
    await expect(editorOf(footerOf(recipient, 'room'))).toBeVisible();

    await sendFiles(page, footerOf(page, 'room'), [textFile('chart.txt'), textFile('notes.txt')]);
    const root = await eventByBody(world, 'chart.txt');
    const member = await eventByBody(world, 'notes.txt');
    const row = rowOf(recipient, root.event_id);
    const chip = row.locator(`[data-thread-root-id="${root.event_id}"]`);
    await expect(copyFileLink(row, 'notes.txt')).toBeVisible();
    await expect(chip).toHaveAccessibleName('Thread New · 0 replies');
    await recipient.bringToFront();
    const read = recipient.waitForResponse(
      (response) =>
        response.ok() &&
        response.url().includes('/receipt/') &&
        response.url().endsWith(`/${encodeURIComponent(member.event_id)}`)
    );
    await chip.click();
    await expect(editorOf(footerOf(recipient, 'thread'))).toBeVisible();
    await read;
    await closeThread(recipient);
    await expect(copyFileLink(row, 'notes.txt')).toBeVisible();
    await expect(chip).toHaveCount(0);
  } finally {
    await recipient.close();
  }
});

test('the thread minimap scrubs to one stop for a complete attachment send', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 640 });
  const world = await setup(page, 'minimap', 'compact', true);
  const thread = footerOf(page, 'thread');
  const caption = 'Review the survey packet';
  await sendFiles(page, thread, [textFile('survey.txt'), textFile('findings.txt')], caption);
  const first = await eventByBody(world, 'survey.txt');
  const captionEvent = await eventByBody(world, caption);
  const anchor = rowOf(page, first.event_id);
  await expect(anchor.getByText(caption, { exact: true })).toBeVisible();
  for (let i = 0; i < 6; i += 1) {
    const body = `Follow-up ${i + 1}\n\n${'Survey details. '.repeat(40)}`;
    await sendThreadReply(world, world.rootId, body);
  }

  const rail = page.getByTestId('timeline-minimap').getByRole('slider');
  // Root, existing reply, grouped send, then six later replies that fill the viewport.
  await expect(rail).toHaveAttribute('aria-valuemax', '8');
  // Selection can move the rail. Read the rendered stripe's position before each move.
  const moveToStripe = async (index: number) => {
    const box = (await rail.locator('[data-minimap-strip]').nth(index).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  };
  await moveToStripe(7);
  await page.mouse.down();
  try {
    await expect(anchor.getByText(caption, { exact: true })).not.toBeInViewport();
    await moveToStripe(2);
    await expect(rail).toHaveAttribute('aria-valuetext', caption);
    await expect(anchor.getByText(caption, { exact: true })).toBeInViewport();
    await expect(rowOf(page, captionEvent.event_id)).toHaveCount(0);
  } finally {
    await page.mouse.up();
  }
});

test('Classic keeps grouped caption editing and falls back to separate rows after a file is redacted', async ({
  page,
}) => {
  const world = await setup(page, 'classic', 'classic');
  const footer = footerOf(page, 'room');
  await sendFiles(
    page,
    footer,
    [textFile('agenda.txt'), textFile('appendix.txt')],
    'Meeting packet'
  );
  const first = await eventByBody(world, 'agenda.txt');
  const second = await eventByBody(world, 'appendix.txt');
  const caption = await eventByBody(world, 'Meeting packet');
  const row = rowOf(page, first.event_id);
  await expect(row.getByText('Meeting packet', { exact: true })).toBeVisible();
  await expect(copyFileLink(row, 'appendix.txt')).toBeVisible();
  await expect(row.getByRole('button', { name: 'Download agenda.txt', exact: true })).toBeVisible();

  const updated = 'Updated meeting packet';
  let rejectEdit = true;
  await page.route('**/send/m.room.message/**', async (route) => {
    const content = route.request().postDataJSON() as { 'm.new_content'?: { body?: string } };
    if (!rejectEdit || content['m.new_content']?.body !== updated) return route.continue();
    await route.fulfill({ status: 403, json: { errcode: 'M_FORBIDDEN', error: 'Edit refused' } });
  });
  await editorOf(footer).press('ArrowUp');
  const editor = row.getByRole('textbox', { name: 'Edit Message', exact: true });
  await expect(editor).toBeFocused();
  await expect(editor).toHaveText('Meeting packet');
  await editor.press('ControlOrMeta+A');
  await page.keyboard.insertText(updated);
  await row.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(row.getByRole('alert')).toBeVisible();
  await row.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(row).toContainText(updated);
  await expect(row.locator('[data-failed-send-icon]')).toBeVisible();
  await expect(row.getByRole('button', { name: 'Delete', exact: true })).toBeVisible();

  rejectEdit = false;
  await row.getByRole('button', { name: 'Retry', exact: true }).click();
  const confirmedEdit = await eventByBody(world, `* ${updated}`);
  expect(confirmedEdit.content['m.relates_to']).toMatchObject({
    rel_type: 'm.replace',
    event_id: caption.event_id,
  });
  await expect(row.locator('[data-failed-send-icon]')).toHaveCount(0);

  const dialog = await openDelete(page, row, 'Delete first attachment');
  await expect(dialog).toContainText(
    'Only the first attachment (agenda.txt) will be deleted. The rest of the message will remain.'
  );
  await dialog.screenshot({ path: test.info().outputPath('delete-first-attachment.png') });
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();

  await redactEvent(
    HOMESERVER,
    world.accessToken,
    world.roomId,
    second.event_id,
    'Removed appendix'
  );
  await expect(rowOf(page, caption.event_id)).toContainText(updated);
  await expect(row.getByText('agenda.txt', { exact: true })).toBeVisible();
  await expect(row).not.toContainText(updated);
});

test('the grouped row copies the full long caption from its toolbar and menu', async ({
  context,
  page,
  browserName,
}) => {
  await context.grantPermissions(
    browserName === 'chromium' ? ['clipboard-read', 'clipboard-write'] : ['clipboard-read']
  );
  const world = await setup(page, 'copy', 'classic');
  const caption = `${'Long caption '.repeat(4000)}The end of the caption`;
  await sendFiles(page, footerOf(page, 'room'), [textFile('report.txt')], caption);
  const file = await eventByBody(world, 'report.txt');
  const row = rowOf(page, file.event_id);
  await expect(row).toContainText('Long caption');
  await expect(row.getByRole('button', { name: 'Show full message', exact: true })).toBeVisible();

  await row.hover();
  await row.getByRole('button', { name: 'Copy Text', exact: true }).click();
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await expect.poll(clipboard).toBe(caption);
  await page.evaluate(() => navigator.clipboard.writeText('Menu copy sentinel'));
  await expect.poll(clipboard).toBe('Menu copy sentinel');
  await row.getByRole('button', { name: 'More Options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Copy Text', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Copy Text', exact: true })).toHaveCount(0);
  await expect.poll(clipboard).toBe(caption);
});

test('two inline pastes keep their own event links beside Download', async ({ page }) => {
  await capturePageClipboard(page);
  const world = await setup(page, 'paste_links', 'classic');
  const footer = footerOf(page, 'room');
  const composer = editorOf(footer);
  await composer.fill('Logs from the fictional harbor survey');
  const markers = composer.locator('[data-editor-inline="paste-marker"]');
  for (const [index, text] of [
    'Day shift: checked the buoy.',
    'Night shift: recorded the tide.',
  ].entries()) {
    await composer.press('End');
    await composer.press('Shift+Enter');
    await composer.evaluate((element, line) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData('text/plain', `${line}\n`.repeat(2_500));
      element.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true })
      );
    }, text);
    await expect(markers).toHaveCount(index + 1);
  }
  const filenames = await markers.allTextContents();
  await send(footer);
  const files = await Promise.all(filenames.map((name) => eventByBody(world, name.trim())));
  const row = rowOf(page, files[0]!.event_id);
  // Let both excerpts finish loading before interacting with their headers.
  const previews = row.locator('[data-paste-preview]');
  await expect(previews.locator('code')).toHaveCount(2);
  for (const file of files) {
    const filename = String(file.content.body);
    const label = { name: `Download ${filename}`, exact: true };
    await expect(row.getByRole('button', label)).toHaveCount(1);
    const preview = previews.filter({
      has: page.getByRole('button', label),
    });
    await copyFileLink(preview, filename).press('Enter');
    await expect(copyFileLink(row, filename)).toHaveCount(1);
    await expectCopiedEvent(page, file.event_id);
  }
  await row.screenshot({ path: test.info().outputPath('inline-paste-links.png') });

  const first = files[0]!;
  const filename = String(first.content.body);
  await sendReaction(HOMESERVER, world.accessToken, world.roomId, first.event_id, '👍');
  await expect(row.locator('[data-reaction-chip]')).toBeVisible();
  await expect(previews.locator('code')).toHaveCount(2);
  const card = row.locator('[data-file-actions]');
  await expect(copyFileLink(row, filename)).toHaveCount(1);
  await expect(card.getByRole('button', { name: 'Download', exact: true })).toBeVisible();
  const inlineDownload = row.getByRole('button', { name: `Download ${filename}`, exact: true });
  await expect(inlineDownload).toHaveCount(0);
  await copyFileLink(card, filename).click();
  await expectCopiedEvent(page, first.event_id);
});

for (const surface of ['room', 'thread'] as const) {
  test(`Find keeps an unsaved grouped caption edit in the ${surface} timeline`, async ({
    page,
  }) => {
    const inThread = surface === 'thread';
    const world = await setup(page, `edit_${surface}`, inThread ? 'compact' : 'classic', inThread);
    const footer = footerOf(page, surface);
    const caption = 'Draft agenda';
    const file = 'agenda.txt';
    await sendFiles(page, footer, [textFile(file)], caption);
    const anchor = await eventByBody(world, file);
    const captionEvent = await eventByBody(world, caption);
    const row = rowOf(page, anchor.event_id);
    await expect(row.getByText(caption, { exact: true })).toBeVisible();
    await editorOf(footer).press('ArrowUp');
    const editor = page.getByRole('textbox', { name: 'Edit Message', exact: true });
    await expect(row.getByRole('textbox', { name: 'Edit Message', exact: true })).toBeFocused();
    const updated = 'Revised draft agenda';
    await editor.press('ControlOrMeta+A');
    await page.keyboard.insertText(updated);

    await editor.press('ControlOrMeta+f');
    const find = page.getByRole('search', { name: 'Find in conversation', exact: true });
    const box = find.getByRole('searchbox');
    await expect(box).toBeFocused();
    await box.fill(file);
    await expect(find.getByText('1 of 1', { exact: true })).toBeVisible();
    await expect(rowOf(page, captionEvent.event_id).getByRole('textbox')).toHaveText(updated);
    await expect(box).toBeFocused();
    await box.press('Escape');

    await expect(find).toHaveCount(0);
    await expect(row.getByRole('textbox', { name: 'Edit Message', exact: true })).toHaveText(
      updated
    );
    await row.getByRole('button', { name: 'Save', exact: true }).click();
    const edit = await eventByBody(world, `* ${updated}`);
    expect(edit.content['m.relates_to']).toMatchObject({
      rel_type: 'm.replace',
      event_id: captionEvent.event_id,
    });
  });
}

test('forking at a grouped send keeps all its parts but not the later reply', async ({ page }) => {
  const world = await setup(page, 'fork', 'compact', true);
  const thread = footerOf(page, 'thread');
  const caption = 'Plans for the harbor';
  await sendFiles(page, thread, [textFile('map.txt'), textFile('tides.txt')], caption);
  const first = await eventByBody(world, 'map.txt');
  const file = await eventByBody(world, 'tides.txt');
  const captionEvent = await eventByBody(world, caption);
  const anchor = rowOf(page, first.event_id);
  await expect(anchor.getByText(caption, { exact: true })).toBeVisible();
  await expect(copyFileLink(anchor, 'tides.txt')).toBeVisible();
  await send(thread, 'Later harbor update');
  const later = await eventByBody(world, 'Later harbor update');
  await expect(rowOf(page, later.event_id)).toBeVisible();

  await anchor.hover();
  await anchor.getByRole('button', { name: 'More Options', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Fork from here', exact: true }).click();
  await expect
    .poll(() => new URL(page.url()).searchParams.get('forkAt'))
    .toBe(captionEvent.event_id);
  await expect(page.locator('[data-fork-divider-variant="forking"]')).toBeVisible();
  await expect(anchor.getByText('map.txt', { exact: true })).toBeVisible();
  await expect(rowOf(page, file.event_id).getByText('tides.txt', { exact: true })).toBeVisible();
  await expect(rowOf(page, captionEvent.event_id)).toContainText(caption);
  await expect(rowOf(page, later.event_id)).toHaveCount(0);

  await send(thread, 'Continue the harbor discussion');
  const fork = await eventByBody(world, 'Continue the harbor discussion');
  expect(fork.content['io.mindroom.fork']).toEqual({
    thread_id: world.rootId,
    event_id: captionEvent.event_id,
  });
  await expect(rowOf(page, fork.event_id)).toBeVisible();
  await expect(anchor.getByText('map.txt', { exact: true })).toBeVisible();
  await expect(rowOf(page, file.event_id).getByText('tides.txt', { exact: true })).toBeVisible();
  await expect(rowOf(page, captionEvent.event_id)).toContainText(caption);
  await expect(rowOf(page, later.event_id)).toHaveCount(0);
});
