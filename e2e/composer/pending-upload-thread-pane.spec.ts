import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createThreadFixture } from '../helpers/matrix';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

const shots = process.env.PENDING_UPLOAD_SHOTS;
const password = 'pending-upload-spec-password';
const run = Date.now().toString(36);
const caption = 'Please review the attached handover notes.';
const file = 'handover-notes.txt';

const shot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) });
};

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
test.beforeEach(async ({ browserName }) => {
  test.skip(browserName !== 'chromium', 'Chromium only');
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

const start = async (page: Page, label: string, inThread = false) => {
  const user = await registerDisposableUser(`pending_${label}_${run}`, password);
  const fixture = await createThreadFixture(HOMESERVER, user.accessToken, {
    name: 'Harbour office',
    rootBody: 'Weekend handover',
    replyBody: 'The pilot is ready.',
  });
  await loginWithPassword(page, { homeserver: HOMESERVER, username: user.username, password });
  await page.evaluate(
    (roomId) => localStorage.setItem(`roomViewMode:${roomId}`, '"compact"'),
    fixture.roomId
  );
  const roomPath = `/home/${encodeURIComponent(fixture.roomId)}`;
  await page.goto(
    inThread ? `${roomPath}?threadId=${encodeURIComponent(fixture.rootId)}` : roomPath
  );
  const composer = page.locator(`[data-footer-of="${inThread ? 'thread' : 'room'}"]`);
  const editor = composer.locator('[data-editable-name="RoomInput"]');
  await expect(editor).toBeVisible({ timeout: 60_000 });

  let releaseUpload!: (outcome: 'ok' | 'error') => void;
  const upload = new Promise<'ok' | 'error'>((resolve) => {
    releaseUpload = resolve;
  });
  await page.route(/\/_matrix\/media\/[^/]+\/upload(?:\?|$)/, async (route) => {
    if ((await upload) === 'ok') await route.continue();
    else
      await route.fulfill({ status: 500, json: { errcode: 'M_UNKNOWN', error: 'Upload failed' } });
  });
  const sends: string[] = [];
  await page.route('**/send/m.room.message/**', async (route) => {
    const { body } = route.request().postDataJSON() as { body: string };
    sends.push(body);
    await route.continue();
  });
  const chooser = page.waitForEvent('filechooser');
  await composer.getByRole('button', { name: 'Attach files', exact: true }).click();
  await (
    await chooser
  ).setFiles({
    name: file,
    mimeType: 'text/plain',
    buffer: Buffer.from('Pilot boarding at 06:15.'),
  });
  await expect(composer.getByText(file, { exact: true })).toBeVisible();
  await editor.fill(caption);
  await composer.getByRole('button', { name: 'Send message', exact: true }).click();
  return { releaseUpload, sends, editor, composer };
};

for (const back of [false, true]) {
  test(`Compact pending pane ${back ? 'stays closed after Back' : 'promotes to the confirmed thread'}`, async ({
    page,
  }) => {
    const { releaseUpload, sends } = await start(page, back ? 'back' : 'open');
    const pane = page.locator('[data-pending-submission="pane"]');
    await expect(pane.getByRole('heading', { name: 'Starting thread' })).toBeVisible();
    await expect(pane).toContainText(caption);
    await expect(pane.getByText(file, { exact: true })).toBeVisible();
    expect(sends).toEqual([]);
    await shot(page, back ? 'before-back' : 'starting-thread');
    if (back) {
      await pane.getByRole('button', { name: 'Back', exact: true }).click();
      await expect(pane).toHaveCount(0);
      await expect(page.locator('[data-pending-submission="row"]')).toContainText(caption);
    }
    releaseUpload('ok');
    await expect.poll(() => sends).toEqual([file, caption]);
    if (back) {
      await expect(page.locator('[data-pending-submission="row"]')).toHaveCount(0);
      await expect(page).not.toHaveURL(/threadId=/);
    } else {
      await expect(page).toHaveURL(/threadId=.*(?:%24|\$)/);
      await expect(
        page.locator('[data-footer-of="thread"] [contenteditable="true"]')
      ).toBeVisible();
    }
    await expect(pane).toHaveCount(0);
  });
}

test('upload failure returns the caption and the file to the editable board', async ({ page }) => {
  const { releaseUpload, sends, editor, composer } = await start(page, 'error');
  await expect(page.getByRole('heading', { name: 'Starting thread' })).toBeVisible();
  releaseUpload('error');
  await expect(editor).toHaveText(caption);
  await expect(composer.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
  await expect(composer.getByText(file, { exact: true })).toBeVisible();
  await expect(page.locator('[data-pending-submission]')).toHaveCount(0);
  expect(sends).toEqual([]);
  await shot(page, 'upload-failed');
});

test('existing thread: Stay keeps the queued row alive, and Cancel restores the caption', async ({
  page,
}) => {
  const { releaseUpload, sends, editor, composer } = await start(page, 'cancel', true);
  const row = composer.locator('[data-pending-submission="row"]');
  await expect(row).toContainText(caption);
  await expect(composer.getByText(file, { exact: true })).toHaveCount(1);
  await expect(composer.getByRole('button', { name: 'Send message', exact: true })).toBeDisabled();
  const dialogPromise = page.waitForEvent('dialog');
  await page.close({ runBeforeUnload: true });
  const dialog = await dialogPromise;
  expect(dialog.type()).toBe('beforeunload');
  await dialog.dismiss();
  await expect(row).toBeVisible();
  await shot(page, 'queued-reply');
  await row.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(row).toHaveCount(0);
  await expect(editor).toHaveText(caption);
  await expect(composer.getByText(file, { exact: true })).toBeVisible();
  await expect(composer.getByRole('progressbar')).toBeVisible();
  releaseUpload('ok');
  await expect(composer.getByRole('progressbar')).toHaveCount(0);
  expect(sends).toEqual([]);
});
