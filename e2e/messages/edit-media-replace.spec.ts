import { openAttachFiles } from '../helpers/attachFiles';
import { randomUUID } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { createClient, EventType, MatrixEvent, type IEvent } from 'matrix-js-sdk';
import { buildLoginPath } from '../env';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import {
  createDefaultThreadFilterState,
  joinRoom,
  matrixFetch,
  seedRoomOverviewState,
  sendRoomMessage,
} from '../helpers/matrix';

// The tests use separate accounts and rooms, so they can run in separate workers.
test.describe.configure({ mode: 'parallel' });

test.beforeEach(async () => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
  test.setTimeout(180_000);
});

const account = () => {
  const id = randomUUID();
  return registerDisposableUser(`edit_media_${id.replaceAll('-', '')}`, id);
};

const openRoom = async (page: Page, user: DisposableUser, roomId: string) => {
  await page.goto(buildLoginPath(HOMESERVER));
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: user.username,
    password: user.password,
  });
  await seedRoomOverviewState({
    page,
    roomId,
    userId: user.userId,
    viewMode: 'classic',
    filterState: createDefaultThreadFilterState(),
  });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  const viewSwitch = page.locator('[data-room-view-switch]');
  await expect(viewSwitch).toBeVisible({ timeout: 60_000 });
  if ((await viewSwitch.getAttribute('aria-pressed')) === 'true') await viewSwitch.click();
};

const roomInput = (page: Page) => page.locator('[data-editable-name="RoomInput"]');
const renderedCaption = (row: Locator) => row.locator('[data-find-searchable="caption"]');
const captionEditor = (row: Locator) => row.locator('[data-editable-name="MediaMessageEditor"]');
const nextEventId = async (page: Page, roomId: string, type: EventType) => {
  const path = `/rooms/${roomId}/send/${type}/`;
  const response = await page.waitForResponse(
    (res) =>
      res.request().method() === 'PUT' &&
      decodeURIComponent(new URL(res.url()).pathname).includes(path) &&
      res.ok(),
    { timeout: 60_000 }
  );
  const { event_id: id } = (await response.json()) as { event_id: string };
  return id;
};
const rowFor = (page: Page, eventId: string) => page.locator(`[data-message-id="${eventId}"]`);
const readEvent = (user: DisposableUser, roomId: string, eventId: string) =>
  matrixFetch<IEvent>(
    HOMESERVER,
    `/rooms/${encodeURIComponent(roomId)}/event/${encodeURIComponent(eventId)}`,
    { accessToken: user.accessToken }
  );

const photo = async (page: Page, name: string, width: number) => {
  const base64 = await page.evaluate((w) => {
    const canvas = Object.assign(document.createElement('canvas'), { width: w, height: 24 });
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#1d4ed8';
    context.fillRect(0, 0, w, 24);
    return canvas.toDataURL('image/png').split(',')[1]!;
  }, width);
  return { name, mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') };
};

const sendPhoto = async (page: Page, roomId: string, type: EventType) => {
  const picture = await photo(page, 'before.png', 32);
  const picker = page.waitForEvent('filechooser');
  await openAttachFiles(page);
  await (await picker).setFiles(picture);
  await expect(page.getByText(picture.name, { exact: true }).first()).toBeVisible();
  await roomInput(page).click();
  const [eventId] = await Promise.all([
    nextEventId(page, roomId, type),
    page.keyboard.press('Enter'),
  ]);
  const row = rowFor(page, eventId);
  await expect(row.getByRole('img', { name: picture.name })).toBeVisible({ timeout: 60_000 });
  return { eventId, row };
};

const openEdit = async (row: Locator) => {
  await row.hover();
  await row.getByRole('button', { name: 'Edit Message', exact: true }).click();
  await expect(captionEditor(row)).toBeFocused();
};

const setCaption = async (page: Page, row: Locator, text: string) => {
  await captionEditor(row).press('ControlOrMeta+a');
  if (text) await page.keyboard.insertText(text);
  else await page.keyboard.press('Backspace');
};

const saveEdit = async (page: Page, row: Locator, roomId: string, type: EventType) => {
  const [editId] = await Promise.all([
    nextEventId(page, roomId, type),
    row.getByRole('button', { name: 'Save', exact: true }).click(),
  ]);
  await expect(captionEditor(row)).toHaveCount(0);
  return editId;
};

test('a single sent image can gain a caption, become a file, and keep its latest revision after reload', async ({
  page,
}) => {
  const user = await account();
  const roomId = await createRoom(HOMESERVER, user.accessToken, { name: 'Attachment editing' });
  await openRoom(page, user, roomId);
  const type = EventType.RoomMessage;
  const { eventId, row } = await sendPhoto(page, roomId, type);
  const original = await readEvent(user, roomId, eventId);
  expect(original.content.msgtype).toBe('m.image');

  const save = async (expected: Record<string, unknown>) => {
    const editId = await saveEdit(page, row, roomId, type);
    const edit = await readEvent(user, roomId, editId);
    expect(edit.content['m.relates_to']).toMatchObject({
      rel_type: 'm.replace',
      event_id: eventId,
    });
    expect(edit.content['m.new_content']).toMatchObject(expected);
    expect(edit.content['m.new_content']).not.toHaveProperty(['io.mindroom.submission']);
  };
  await roomInput(page).press('ArrowUp');
  await expect(captionEditor(row)).toBeFocused();
  await setCaption(page, row, 'First caption');
  await save({
    msgtype: 'm.image',
    filename: 'before.png',
    body: 'First caption',
    url: original.content.url,
  });
  await expect(renderedCaption(row)).toContainText('First caption');

  await openEdit(row);
  await expect(captionEditor(row)).toHaveText('First caption');
  await setCaption(page, row, 'Updated caption');
  await save({
    msgtype: 'm.image',
    filename: 'before.png',
    body: 'Updated caption',
    url: original.content.url,
  });
  await expect(renderedCaption(row)).toContainText('Updated caption');

  const notes = {
    name: 'notes.bin',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from('Replacement content'),
  };
  await openEdit(row);
  await setCaption(page, row, 'Rejected caption');
  await row.locator('input[type="file"]').setInputFiles(notes);
  const sends = '**/send/m.room.message/**';
  await page.route(sends, (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({ status: 403, json: { errcode: 'M_FORBIDDEN', error: 'Edit rejected' } })
      : route.continue()
  );
  const rejected = page.waitForResponse(
    (response) =>
      response.status() === 403 &&
      response.request().method() === 'PUT' &&
      response.url().includes('/send/m.room.message/')
  );
  await row.getByRole('button', { name: 'Save', exact: true }).click();
  await rejected;
  await expect(row.getByRole('alert')).toBeVisible();
  await expect(captionEditor(row)).toHaveText('Rejected caption');
  await expect(row.getByText(notes.name, { exact: true })).toBeVisible();
  await row.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(captionEditor(row)).toHaveCount(0);
  await expect(row.getByRole('img', { name: 'before.png' })).toBeVisible();
  await expect(renderedCaption(row)).toContainText('Updated caption');
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
  await page.unroute(sends);

  await openEdit(row);
  const chooser = page.waitForEvent('filechooser');
  await row.getByRole('button', { name: 'Replace image' }).click();
  await (await chooser).setFiles(notes);
  await save({
    msgtype: 'm.file',
    filename: 'notes.bin',
    body: 'Updated caption',
    url: expect.stringMatching(/^mxc:\/\//),
  });
  await expect(row.getByRole('button', { name: 'Download notes.bin' })).toBeVisible();
  await expect(row.getByRole('img', { name: 'before.png' })).toHaveCount(0);

  await openEdit(row);
  await expect(row.getByRole('button', { name: 'Replace file' })).toBeVisible();
  await setCaption(page, row, '');
  await save({ msgtype: 'm.file', filename: 'notes.bin', body: 'notes.bin', 'm.mentions': {} });
  await expect(renderedCaption(row)).toHaveCount(0);
  await expect(
    row.locator('[data-find-ignore="true"]').getByText('(edited)', { exact: true })
  ).toBeVisible();

  await openEdit(row);
  await setCaption(page, row, 'Final caption');
  await save({ msgtype: 'm.file', body: 'Final caption', filename: 'notes.bin' });
  await page.reload();
  await expect(renderedCaption(row)).toContainText('Final caption', { timeout: 60_000 });
  await expect(row.getByRole('button', { name: 'Download notes.bin' })).toBeVisible();
});

test('media edits survive scrolling before and after Save and a switch to another editor', async ({
  page,
}) => {
  const user = await account();
  const roomId = await createRoom(HOMESERVER, user.accessToken, { name: 'Edit while scrolling' });
  const sendText = (body: string) =>
    sendRoomMessage(HOMESERVER, user.accessToken, roomId, { msgtype: 'm.text', body });
  await Promise.all(Array.from({ length: 60 }, (_, i) => sendText(`Earlier message ${i}`)));
  const neighborId = await sendText('Unpinned neighbor');
  await openRoom(page, user, roomId);
  const { eventId, row } = await sendPhoto(page, roomId, EventType.RoomMessage);
  const neighbor = rowFor(page, neighborId);
  await expect(neighbor).toBeAttached();
  await openEdit(row);
  await setCaption(page, row, 'Saved while offscreen');
  await row.locator('input[type="file"]').setInputFiles({
    name: 'offscreen.bin',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from('Replacement kept across scroll'),
  });

  let release!: () => void;
  const heldUpload = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/_matrix/media/*/upload**', async (route) => {
    await heldUpload;
    await route.continue();
  });
  let editCount = 0;
  page.on('request', (request) => {
    if (request.method() === 'PUT' && request.url().includes('/send/m.room.message/')) {
      editCount += 1;
    }
  });
  const scroller = page
    .getByTestId('room-virtual-inner')
    .locator('xpath=ancestor::*[@data-y-scrollbar-width][1]');
  const scrollAway = async () => {
    await scroller.hover();
    await page.mouse.wheel(0, -5000);
    await expect(neighbor).toHaveCount(0);
    await expect(row).not.toBeInViewport();
  };
  const scrollBack = () =>
    scroller.evaluate((el) => el.scrollTo({ top: el.scrollHeight, behavior: 'instant' }));

  // The neighbor would normally still be in overscan, so its absence proves the scroll
  // moved beyond the editor's normal virtualization range.
  await scrollAway();
  await scrollBack();
  await expect(captionEditor(row)).toBeInViewport();
  await expect(captionEditor(row)).toHaveText('Saved while offscreen');
  await expect(row.getByText('offscreen.bin', { exact: true })).toBeVisible();
  expect(editCount).toBe(0);

  try {
    const upload = page.waitForRequest(
      (request) =>
        request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/upload')
    );
    await row.getByRole('button', { name: 'Save', exact: true }).click();
    await upload;
    await scrollAway();
    await expect(captionEditor(row)).toHaveAttribute('contenteditable', 'false');
    const earlierRow = scroller
      .locator('[data-message-id]')
      .filter({ has: page.getByText(/^Earlier message \d+$/) })
      .first();
    await earlierRow.hover();
    await earlierRow.getByRole('button', { name: 'Edit Message', exact: true }).click();
    const otherEditor = earlierRow.locator('[data-editable-name="MessageEditor"]');
    await expect(otherEditor).toBeFocused();
    await expect(captionEditor(row)).toHaveCount(0);
    await expect(neighbor).toHaveCount(0);

    const saved = nextEventId(page, roomId, EventType.RoomMessage);
    release();
    const edit = await readEvent(user, roomId, await saved);
    expect(edit.content).toMatchObject({
      'm.relates_to': { rel_type: 'm.replace', event_id: eventId },
      'm.new_content': {
        msgtype: 'm.file',
        filename: 'offscreen.bin',
        body: 'Saved while offscreen',
      },
    });
    await expect(otherEditor).toBeVisible();
    await earlierRow.getByRole('button', { name: 'Cancel', exact: true }).click();
    await scrollBack();
    await expect(renderedCaption(row)).toContainText('Saved while offscreen');
    await expect(row.getByRole('button', { name: 'Download offscreen.bin' })).toBeVisible();
    expect(editCount).toBe(1);
  } finally {
    release();
  }

  const saveCaptionOffscreen = async (caption: string, reject: boolean) => {
    await openEdit(row);
    await setCaption(page, row, caption);
    let resume!: () => void;
    const heldSend = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const sends = '**/send/m.room.message/**';
    await page.route(sends, async (route) => {
      if (route.request().method() !== 'PUT') return route.continue();
      await heldSend;
      return reject
        ? route.fulfill({ status: 403, json: { errcode: 'M_FORBIDDEN', error: 'Edit rejected' } })
        : route.continue();
    });
    try {
      const sent = page.waitForRequest(
        (request) => request.method() === 'PUT' && request.url().includes('/send/m.room.message/')
      );
      await row.getByRole('button', { name: 'Save', exact: true }).click();
      await sent;
      await scrollAway();
      await expect(captionEditor(row)).toHaveAttribute('contenteditable', 'false');
      resume();
      if (reject) await expect(row.getByRole('alert')).toBeAttached();
      else await expect(captionEditor(row)).toHaveCount(0);
      await scrollBack();
    } finally {
      resume();
      await page.unroute(sends);
    }
  };
  await saveCaptionOffscreen('Confirmed caption', false);
  await expect(renderedCaption(row)).toContainText('Confirmed caption');
  await expect(captionEditor(row)).toHaveCount(0);

  await saveCaptionOffscreen('Rejected draft caption', true);
  await expect(row.getByRole('alert')).toBeVisible();
  await expect(captionEditor(row)).toHaveText('Rejected draft caption');
  await row.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(renderedCaption(row)).toContainText('Confirmed caption');
});

test('an encrypted media replacement is file-only and decodes after a reload', async ({ page }) => {
  const sender = await account();
  const reader = await account();
  const roomId = await createRoom(HOMESERVER, sender.accessToken, {
    name: 'Encrypted attachment editing',
    encrypted: true,
    invite: [reader.userId],
  });
  await joinRoom(HOMESERVER, reader.accessToken, roomId);
  // A second device independently decrypts the actual replacement event from the server.
  const { device_id: deviceId } = await matrixFetch<{ device_id: string }>(
    HOMESERVER,
    '/account/whoami',
    { accessToken: reader.accessToken }
  );
  const observer = createClient({
    baseUrl: HOMESERVER,
    accessToken: reader.accessToken,
    userId: reader.userId,
    deviceId,
  });
  await observer.initRustCrypto({ useIndexedDB: false });
  try {
    await observer.startClient();
    await expect.poll(() => observer.isInitialSyncComplete()).toBe(true);
    await openRoom(page, sender, roomId);
    const { eventId, row } = await sendPhoto(page, roomId, EventType.RoomMessageEncrypted);
    await openEdit(row);
    const chooser = page.waitForEvent('filechooser');
    await row.getByRole('button', { name: 'Replace image' }).click();
    const picture = await photo(page, 'after.png', 48);
    await (await chooser).setFiles(picture);
    const editId = await saveEdit(page, row, roomId, EventType.RoomMessageEncrypted);
    const raw = await readEvent(reader, roomId, editId);
    expect(raw.type).toBe(EventType.RoomMessageEncrypted);
    expect(raw.content).not.toHaveProperty(['m.new_content']);
    await expect(async () => {
      const edit = new MatrixEvent({ ...raw, room_id: roomId });
      await observer.decryptEventIfNeeded(edit);
      expect(edit.isDecryptionFailure()).toBe(false);
      const content = edit.getContent();
      expect(content['m.relates_to']).toMatchObject({ rel_type: 'm.replace', event_id: eventId });
      expect(content['m.new_content']).toMatchObject({
        msgtype: 'm.image',
        filename: picture.name,
        body: picture.name,
        file: { url: expect.stringMatching(/^mxc:\/\//), iv: expect.any(String) },
      });
      expect(content['m.new_content']).not.toHaveProperty('url');
    }).toPass({ timeout: 45_000 });

    await page.reload();
    const image = row.getByRole('img', { name: picture.name });
    await expect(image).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBe(48);
    await expect(row.getByText('(edited)', { exact: true })).toBeVisible();
  } finally {
    observer.stopClient();
  }
});
