import { openAttachFiles } from '../helpers/attachFiles';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { buildLoginPath } from '../env';
import { createDefaultThreadFilterState, seedRoomOverviewState } from '../helpers/matrix';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
} from '../helpers/disposableAccounts';

// Attachments against the disposable homeserver of `just hs-up`: a large picture goes out with a
// thumbnail that the timeline shows while the viewer opens the original, an encrypted room
// decrypts both for the other person, files download whole, spoilers stay hidden until revealed,
// and a draft blocked by an oversize file can be sent after removing just that file.
const PASSWORD = 'media-spec-password';

const matrix = async <T>(path: string, init: { token?: string; body?: unknown } = {}) => {
  const response = await fetch(`${HOMESERVER}/_matrix/client/v3${path}`, {
    method: init.body ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  expect(response.ok, `${path} answered ${response.status}`).toBe(true);
  return (await response.json()) as T;
};

const register = async (username: string): Promise<string> => {
  const { access_token: token } = await matrix<{ access_token: string }>('/register', {
    body: { username, password: PASSWORD, auth: { type: 'm.login.dummy' } },
  });
  return token;
};

/** A room both people have joined, made through sessions that sign out again. */
const createSharedRoom = async (
  owner: string,
  guest: string,
  { encrypted }: { encrypted: boolean }
): Promise<string> => {
  const ownerToken = await register(owner);
  const guestToken = await register(guest);
  const { room_id: roomId } = await matrix<{ room_id: string }>('/createRoom', {
    token: ownerToken,
    body: {
      name: encrypted ? 'Harbor Survey' : 'Upload Desk',
      preset: 'private_chat',
      invite: [`@${guest}:matrix.localhost`],
      initial_state: encrypted
        ? [
            {
              type: 'm.room.encryption',
              state_key: '',
              content: { algorithm: 'm.megolm.v1.aes-sha2' },
            },
          ]
        : [],
    },
  });
  await matrix(`/join/${encodeURIComponent(roomId)}`, { token: guestToken, body: {} });
  await matrix('/logout', { token: ownerToken, body: {} });
  await matrix('/logout', { token: guestToken, body: {} });
  return roomId;
};

const signIn = async (browser: Browser, username: string): Promise<Page> => {
  const page = await (await browser.newContext()).newPage();
  await page.goto(buildLoginPath(HOMESERVER));
  await expect(page.locator('input[name="serverInput"]')).toBeVisible({ timeout: 90_000 });
  await loginWithPassword(page, { homeserver: HOMESERVER, username, password: PASSWORD });
  return page;
};

/**
 * Opens the room in the Full view, where each message is its own row. A room without agents
 * opens in Threads and its switch returns there, so the spec chooses Classic for it.
 */
const openFullRoom = async (page: Page, roomId: string, username: string) => {
  await seedRoomOverviewState({
    page,
    roomId,
    userId: `@${username}:matrix.localhost`,
    viewMode: 'classic',
    filterState: createDefaultThreadFilterState(),
  });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  const viewSwitch = page.locator('[data-room-view-switch]');
  await expect(viewSwitch).toBeVisible({ timeout: 30_000 });
  if ((await viewSwitch.getAttribute('aria-pressed')) === 'true') await viewSwitch.click();
};

/** A JPEG of the given size, drawn by the browser so the picture really decodes. */
const drawPicture = async (page: Page, width: number, height: number): Promise<Buffer> => {
  const base64 = await page.evaluate(
    async ({ w, h }) => {
      const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
      const context = canvas.getContext('2d')!;
      const gradient = context.createLinearGradient(0, 0, w, h);
      gradient.addColorStop(0, '#1d4ed8');
      gradient.addColorStop(1, '#f97316');
      context.fillStyle = gradient;
      context.fillRect(0, 0, w, h);
      const blob = await new Promise<Blob>((resolve) => {
        canvas.toBlob((result) => resolve(result!), 'image/jpeg', 0.9);
      });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = '';
      bytes.forEach((byte) => {
        binary += String.fromCharCode(byte);
      });
      return btoa(binary);
    },
    { w: width, h: height }
  );
  return Buffer.from(base64, 'base64');
};

type StagedFile = { name: string; mimeType: string; buffer: Buffer };

const stageFiles = async (page: Page, files: StagedFile[]) => {
  const chooser = page.waitForEvent('filechooser');
  await openAttachFiles(page);
  await (await chooser).setFiles(files);
  for (const file of files) {
    await expect(page.getByText(file.name, { exact: true }).first()).toBeVisible();
  }
};

const sendWithCaption = async (page: Page, caption: string) => {
  await page.locator('[data-editable-name="RoomInput"]').click();
  await page.keyboard.type(caption);
  await page.keyboard.press('Enter');
};

const naturalWidth = (photo: Locator) =>
  photo.evaluate((image: HTMLImageElement) => image.naturalWidth);

test('pictures and files reach the other person in an encrypted room', async ({ browser }) => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
  test.setTimeout(300_000);

  const stamp = Date.now().toString(36);
  const roomId = await createSharedRoom(`ines_${stamp}`, `omar_${stamp}`, { encrypted: true });

  // The reader's session exists before anything is sent, so the room key reaches it.
  const reader = await signIn(browser, `omar_${stamp}`);
  await openFullRoom(reader, roomId, `omar_${stamp}`);
  const sender = await signIn(browser, `ines_${stamp}`);
  await openFullRoom(sender, roomId, `ines_${stamp}`);

  const notes = 'Tide tables for the survey, version 3\n';
  await stageFiles(sender, [
    { name: 'harbor.jpg', mimeType: 'image/jpeg', buffer: await drawPicture(sender, 1600, 1000) },
    { name: 'tides.txt', mimeType: 'text/plain', buffer: Buffer.from(notes) },
  ]);

  // The encrypted requests are opaque, but the composer sends the photo and file first,
  // then the caption. Hold that third send until the reader has opened the standalone photo.
  let sends = 0;
  let releaseCaption!: () => void;
  const captionGate = new Promise<void>((resolve) => {
    releaseCaption = resolve;
  });
  await sender.route(
    (url) =>
      url.origin === HOMESERVER &&
      decodeURIComponent(url.pathname).includes(`/rooms/${roomId}/send/m.room.encrypted/`),
    async (route) => {
      if (route.request().method() === 'PUT' && ++sends === 3) await captionGate;
      await route.continue();
    }
  );

  const rows = reader.locator('[data-message-id]');
  const photo = 'img[alt="harbor.jpg"]';
  const imageRow = rows.filter({ has: reader.locator(photo) });
  const thumbnail = imageRow.locator(photo);
  const downloadButton = 'button[aria-label="Download tides.txt"]';
  const fileRow = rows.filter({ has: reader.locator(downloadButton) });
  const caption = reader.getByText('Survey pictures', { exact: true });
  const viewer = reader.locator('[data-image-viewer]');
  const viewerImage = viewer.locator('img');
  const grouped = imageRow.filter({ has: reader.locator(downloadButton) }).filter({ has: caption });
  const groupedThumbnail = grouped.locator(photo);
  try {
    await sendWithCaption(sender, 'Survey pictures');
    await expect.poll(() => sends).toBe(3);
    await expect(thumbnail).toBeVisible({ timeout: 60_000 });
    await expect(fileRow).toBeVisible();
    await expect(caption).toHaveCount(0);
    await expect(grouped).toHaveCount(0);
    await expect.poll(() => naturalWidth(thumbnail)).toBe(800);
    const anchor = await imageRow.getAttribute('data-message-id');
    expect(await fileRow.getAttribute('data-message-id')).not.toBe(anchor);
    const standalone = await thumbnail.evaluateHandle((image) => image);

    await thumbnail.click();
    await expect(viewer).toBeVisible();
    await expect.poll(() => naturalWidth(viewerImage)).toBe(1600);
    const original = await viewerImage.evaluate((image: HTMLImageElement) => image.src);

    releaseCaption();
    await expect(grouped).toHaveAttribute('data-message-id', anchor!);
    await expect.poll(() => naturalWidth(groupedThumbnail)).toBe(800);
    expect(await standalone.evaluate((image) => image.isConnected)).toBe(false);
    await expect(
      viewer,
      'viewer stays open after the standalone thumbnail is replaced'
    ).toHaveCount(1);
    await expect(viewerImage).toHaveAttribute('src', original);
    await expect.poll(() => naturalWidth(viewerImage)).toBe(1600);
  } finally {
    releaseCaption();
  }

  await reader.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);
  await groupedThumbnail.click();
  await expect(viewer).toBeVisible();
  await expect.poll(() => naturalWidth(viewerImage)).toBe(1600);
  await reader.keyboard.press('Escape');
  await expect(viewer).toHaveCount(0);

  await expect(sender.getByText('Survey pictures', { exact: true })).toBeVisible();
  await expect.poll(() => naturalWidth(sender.locator(photo))).toBe(800);

  // The grouped file downloads decrypted and whole.
  const download = reader.waitForEvent('download');
  await grouped.locator(downloadButton).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe('tides.txt');
  const stream = await saved.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  expect(Buffer.concat(chunks).toString()).toBe(notes);

  // A standalone image can change without a click or a gallery step by the reader.
  await stageFiles(sender, [
    { name: 'beacon.jpg', mimeType: 'image/jpeg', buffer: await drawPicture(sender, 96, 60) },
  ]);
  await sender.locator('[data-editable-name="RoomInput"]').press('Enter');
  const beaconSelector = 'img[alt="beacon.jpg"]';
  const beacon = rows.locator(beaconSelector);
  await expect.poll(() => naturalWidth(beacon)).toBe(96);
  // Regrouping already exercises pointer input. Use the photo’s keyboard shortcut here
  // so the edit and deletion checks do not depend on pointer hit-testing.
  await beacon.press('Enter');
  await expect(viewer).toBeVisible();
  await expect.poll(() => naturalWidth(viewerImage)).toBe(96);
  const beaconOriginal = await viewerImage.getAttribute('src');

  const beaconRow = rows.filter({ has: reader.locator(beaconSelector) });
  const beaconId = await beaconRow.getAttribute('data-message-id');
  const senderRow = sender.locator(`[data-message-id="${beaconId}"]`);
  const editBeacon = async () => {
    await senderRow.hover();
    await senderRow.getByRole('button', { name: 'Edit Message', exact: true }).click();
  };
  const save = senderRow.getByRole('button', { name: 'Save', exact: true });
  await editBeacon();
  await senderRow.locator('[data-editable-name="MediaMessageEditor"]').fill('Beacon at dusk');
  await save.click();
  await expect(beaconRow.locator('[data-find-searchable="caption"]')).toContainText(
    'Beacon at dusk'
  );
  await expect(viewerImage).toHaveAttribute('src', beaconOriginal!);

  await editBeacon();
  await senderRow.locator('input[type="file"]').setInputFiles({
    name: 'beacon-updated.jpg',
    mimeType: 'image/jpeg',
    buffer: await drawPicture(sender, 120, 75),
  });
  await save.click();
  const updated = reader.locator('[data-message-id] img[alt="beacon-updated.jpg"]');
  await expect.poll(() => naturalWidth(updated)).toBe(120);
  await expect(viewer, 'replacing the opened attachment dismisses its viewer').toHaveCount(0);

  await updated.press('Enter');
  await expect(viewer).toBeVisible();
  await expect.poll(() => naturalWidth(viewerImage)).toBe(120);
  await senderRow.hover();
  await senderRow.getByRole('button', { name: 'More Options', exact: true }).click();
  await sender.getByRole('menuitem', { name: 'Delete', exact: true }).click();
  await sender
    .getByRole('dialog', { name: 'Delete Message' })
    .getByRole('button', { name: 'Delete', exact: true })
    .click();
  await expect(updated).toHaveCount(0);
  await expect(viewer, 'deleting the opened attachment dismisses its viewer').toHaveCount(0);
});

test('an oversize file blocks delivery until removed from the draft', async ({ browser }) => {
  test.skip(
    !(await disposableHomeserverIsUp()),
    `No homeserver at ${HOMESERVER}; run \`just hs-up\``
  );
  test.setTimeout(240_000);

  const stamp = Date.now().toString(36);
  const roomId = await createSharedRoom(`lena_${stamp}`, `teo_${stamp}`, { encrypted: false });
  const page = await signIn(browser, `lena_${stamp}`);
  // The server allows uploads of 4 KB in this test.
  await page.route('**/media/config', (route) =>
    route.fulfill({ status: 200, json: { 'm.upload.size': 4_000 } })
  );
  await openFullRoom(page, roomId, `lena_${stamp}`);

  const sends: string[] = [];
  await page.route('**/send/m.room.message/**', async (route) => {
    const { body } = route.request().postDataJSON() as { body: string };
    sends.push(body);
    await route.continue();
  });

  await stageFiles(page, [
    { name: 'plot-twist.jpg', mimeType: 'image/jpeg', buffer: await drawPicture(page, 40, 30) },
    { name: 'archive.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(8_000) },
    { name: 'summary.txt', mimeType: 'text/plain', buffer: Buffer.from('All findings, short.\n') },
  ]);
  const composer = page.locator('[data-footer-of="room"]');
  const sizeError = composer.getByText(/File is too large\. Maximum upload size is/);
  const spoiler = composer.getByRole('button', { name: 'Spoiler', exact: true });
  const caption = 'Findings attached';
  await expect(sizeError).toBeVisible();
  await spoiler.click();
  await sendWithCaption(page, caption);

  // Failed Send restores the entire draft; removing the bad file alone does not send it.
  await expect(composer.locator('[data-editable-name="RoomInput"]')).toHaveText(caption);
  for (const name of ['plot-twist.jpg', 'archive.bin', 'summary.txt']) {
    await expect(composer.getByText(name, { exact: true })).toBeVisible();
  }
  await expect(spoiler).toHaveAttribute('aria-pressed', 'true');
  await expect(sizeError).toBeVisible();
  await composer
    .getByText('archive.bin', { exact: true })
    .locator('xpath=../..')
    .getByRole('button', { name: 'Cancel Upload', exact: true })
    .click();
  await expect(sizeError).toHaveCount(0);
  expect(sends).toEqual([]);
  await composer.getByRole('button', { name: 'Send message', exact: true }).click();

  const rows = page.locator('[data-message-id]');
  const delivery = rows.filter({ has: page.getByText(caption, { exact: true }) });
  await expect(delivery).toBeVisible({ timeout: 60_000 });
  await expect(delivery.getByText('summary.txt', { exact: true })).toBeVisible();
  await expect(rows.filter({ hasText: 'archive.bin' })).toHaveCount(0);
  await expect.poll(() => sends).toEqual(['plot-twist.jpg', 'summary.txt', caption]);

  // Reveal in the confirmed group, without scrolling the tiny photo's clipped button for a click.
  const reveal = delivery.getByRole('button', { name: 'Spoiler', exact: true });
  const picture = delivery.locator('img[alt="plot-twist.jpg"]');
  await expect(reveal).toBeVisible();
  await expect(picture.locator('xpath=..')).toHaveCSS('filter', /^blur\(/);
  await reveal.press('Enter');
  await expect(reveal).toHaveCount(0);
  await expect(picture).toBeVisible();
  await expect(picture.locator('xpath=..')).toHaveCSS('filter', 'none');
});
