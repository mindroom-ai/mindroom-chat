import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Locator, type Page, type Route } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import { createThreadFixture } from '../helpers/matrix';

const PASSWORD = 'pending-upload-thread-spec-password';
const RUN = Date.now().toString(36);
const SHOTS = process.env.PENDING_UPLOAD_SHOTS;
const MEDIA_UPLOAD = '**/_matrix/media/*/upload**';
const COMPOSER = '[data-editable-name="RoomInput"]';
const PENDING_THREAD = '[data-pending-submission="thread"]';
const QUEUED = 'Queued until attachments finish';

test.use({
  video: 'off',
  trace: 'off',
  viewport: { width: 1280, height: 800 },
  launchOptions: CHROMIUM_WITH_SCROLLBARS,
});

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

test.afterEach(({ context }) => context.unrouteAll({ behavior: 'ignoreErrors' }));

const openRoom = async (page: Page, user: DisposableUser, roomId: string, threadId?: string) => {
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: user.username,
    password: PASSWORD,
  });
  await page.evaluate(
    (id) => localStorage.setItem(`roomViewMode:${id}`, JSON.stringify('compact')),
    roomId
  );
  const roomPath = `/home/${encodeURIComponent(roomId)}`;
  await page.goto(threadId ? `${roomPath}?threadId=${encodeURIComponent(threadId)}` : roomPath);
  if (!threadId) {
    await expect(
      page.getByRole('button', { name: 'Compact view', exact: true, pressed: true })
    ).toBeVisible();
  }
};

const openCompactRoom = async (page: Page, tag: string) => {
  const user = await registerDisposableUser(`put_${tag}_${RUN}`, PASSWORD);
  const roomId = await createRoom(HOMESERVER, user.accessToken, { name: 'Harbour planning desk' });
  await openRoom(page, user, roomId);
  return page.locator('[data-footer-of="room"]');
};

const trackMessageSends = (page: Page) => {
  const sends: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/send/m.room.message/')) sends.push(request.url());
  });
  return sends;
};

const holdFirstUpload = async (page: Page) => {
  let capture!: (route: Route) => void;
  const held = new Promise<Route>((resolve) => {
    capture = resolve;
  });
  // Leave the first upload intercepted so the test decides when it finishes.
  await page.route(MEDIA_UPLOAD, capture, { times: 1 });
  return { held };
};

const sendFileWithCaption = async (page: Page, footer: Locator, file: string, caption: string) => {
  const chooser = page.waitForEvent('filechooser');
  await footer.getByRole('button', { name: 'Attach files', exact: true }).click();
  await (
    await chooser
  ).setFiles({
    name: file,
    mimeType: 'text/plain',
    buffer: Buffer.from('Check tide tables before the next shift.'),
  });
  await expect(footer.getByText(file, { exact: true })).toBeVisible();
  await footer.locator(COMPOSER).click();
  await page.keyboard.type(caption);
  await footer.getByRole('button', { name: 'Send message', exact: true }).click();
};

const shot = async (page: Page, filename: string) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, filename) });
};

const expectPromotedThread = async (page: Page, file: string, caption: string) => {
  await expect(page.locator(PENDING_THREAD)).toHaveCount(0, { timeout: 30_000 });
  const thread = page.getByTestId('thread-column');
  await expect(thread.locator('[data-thread-context-banner]')).toBeVisible();
  await expect(thread.getByText(file, { exact: true }).first()).toBeVisible();
  const sentRows = thread.locator('[data-message-id^="$"]');
  await expect(sentRows.getByText(caption, { exact: true })).toBeVisible({ timeout: 30_000 });
};

test('compact room opens a pending thread while uploading and promotes it after the send', async ({
  page,
}) => {
  const footer = await openCompactRoom(page, 'held');
  const file = 'berth-plan.txt';
  const caption = 'Draft berth plan for Tuesday morning arrivals.';
  const sends = trackMessageSends(page);
  const { held } = await holdFirstUpload(page);

  await sendFileWithCaption(page, footer, file, caption);
  const pane = page.locator(PENDING_THREAD);
  await expect(pane.getByRole('heading', { name: 'Starting thread', exact: true })).toBeVisible();
  await expect(pane.getByRole('status')).toHaveText(QUEUED);
  await expect(pane.getByText(caption, { exact: true })).toBeVisible();
  await expect(pane.getByText(file, { exact: true })).toBeVisible();
  await expect(pane.getByRole('progressbar')).toBeVisible();
  await expect(pane.getByRole('button', { name: 'Back', exact: true })).toBeVisible();
  await expect(pane.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  const upload = await held;
  await shot(page, '01-pending-thread-pane-uploading.png');
  expect(sends).toHaveLength(0);

  await upload.continue();
  await expectPromotedThread(page, file, caption);
});

test('failed upload in a pending thread offers recovery and Retry sends the file and caption', async ({
  page,
}) => {
  const footer = await openCompactRoom(page, 'retry');
  const file = 'manifest-notes.txt';
  const caption = 'Updated container schedule for Friday arrival.';
  const sends = trackMessageSends(page);
  const { held } = await holdFirstUpload(page);

  await sendFileWithCaption(page, footer, file, caption);
  const pane = page.locator(PENDING_THREAD);
  // Staging starts the upload. Fail it after Send so the pending pane owns recovery.
  await expect(pane.getByRole('status')).toHaveText(QUEUED);
  await (
    await held
  ).fulfill({
    status: 500,
    headers: { 'access-control-allow-origin': '*' },
    json: { errcode: 'M_UNKNOWN', error: 'Upload failed' },
  });
  await expect(pane.getByRole('status')).toHaveText('Message failed to send');
  await expect(pane.getByText(caption, { exact: true })).toBeVisible();
  await expect(pane.getByText(file, { exact: true })).toBeVisible();
  const retry = pane.getByRole('button', { name: 'Retry', exact: true });
  await expect(retry).toBeVisible();
  await expect(pane.getByRole('button', { name: 'Send text only', exact: true })).toBeVisible();
  await expect(pane.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  await shot(page, '02-pending-thread-pane-failed.png');
  expect(sends).toHaveLength(0);

  await retry.click();
  await expectPromotedThread(page, file, caption);
});

test('cancelling a queued upload in an existing thread restores the caption without sending', async ({
  page,
}) => {
  const user = await registerDisposableUser(`put_cancel_${RUN}`, PASSWORD);
  const { roomId, rootId, replyBody } = await createThreadFixture(HOMESERVER, user.accessToken, {
    name: 'Harbour inspection desk',
    rootBody: 'Checklist for the morning quay inspection',
    replyBody: 'The inspection team will start at the north gate.',
  });
  await openRoom(page, user, roomId, rootId);
  const thread = page.getByTestId('thread-column');
  await expect(thread.getByText(replyBody, { exact: true })).toBeVisible();
  const footer = thread.locator('[data-footer-of="thread"]');
  const composer = footer.locator(COMPOSER);
  const file = 'inspection-list.txt';
  const caption = 'Added the final inspection checklist.';
  const sends = trackMessageSends(page);
  const { held } = await holdFirstUpload(page);

  await sendFileWithCaption(page, footer, file, caption);
  const row = footer.locator('[data-pending-submission="row"]');
  await expect(row.getByRole('status')).toHaveText(QUEUED);
  await expect(row.getByText(caption, { exact: true })).toBeVisible();
  await expect(row.getByText(file, { exact: true })).toBeVisible();
  await expect(composer.locator('[data-slate-string]')).toHaveCount(0);
  const cancel = row.getByRole('button', { name: 'Cancel', exact: true });
  await expect(cancel).toBeVisible();
  const upload = await held;
  await shot(page, '03-existing-thread-queued-row.png');
  expect(sends).toHaveLength(0);

  await cancel.click();
  await expect(row).toHaveCount(0);
  await expect(composer).toHaveText(caption);

  const request = upload.request();
  if (!request.failure()) {
    try {
      await upload.continue();
    } catch (error) {
      // Cancel may abort the XHR while the upload is still intercepted.
      if ((await request.response()) !== null || !request.failure()) throw error;
    }
  }
  const response = await request.response();
  await response?.finished();
  // Give the upload observer and SDK send queue a chance to react to settlement.
  await page.waitForTimeout(500);
  expect(sends).toHaveLength(0);
  const messages = thread.locator('[data-message-id]');
  await expect(messages.getByText(caption, { exact: true })).toHaveCount(0);
  await expect(messages.getByText(file, { exact: true })).toHaveCount(0);
});
