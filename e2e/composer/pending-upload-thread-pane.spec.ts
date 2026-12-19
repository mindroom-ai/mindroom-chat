import path from 'node:path';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { attachFiles } from '../helpers/attachFiles';
import { loginWithPassword } from '../helpers/auth';
import { standInVisualViewport } from '../helpers/keyboardViewport';
import {
  allowBackgroundJobsState,
  createThreadFixture,
  joinRoom,
  registerAgentAccount,
  sendRoomMessage,
  sendStateEvent,
  sendThreadInRoom,
} from '../helpers/matrix';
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
const uploadRoute = /\/_matrix\/media\/[^/]+\/upload(?:\?|$)/;
const sendRoute = '**/send/m.room.message/**';

const shot = async (page: Page, name: string) => {
  if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) });
};

const navigateInApp = (page: Page, url: string) =>
  page.evaluate((to) => {
    history.pushState({}, '', to);
    dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  }, url);

test.use({ serviceWorkers: 'block', viewport: { width: 1280, height: 800 } });
test.beforeEach(async ({ browserName }) => {
  test.skip(browserName !== 'chromium', 'Chromium only');
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

const openFixture = async (
  page: Page,
  label: string,
  { inThread = false, populated = false, jobTools = ['example_task'] } = {}
) => {
  const user = await registerDisposableUser(`pending_${label}_${run}`, password);
  const agent = populated
    ? await registerAgentAccount(HOMESERVER, `example_helper_${label}`)
    : undefined;
  const fixture = await createThreadFixture(HOMESERVER, user.accessToken, {
    name: 'Harbour office',
    rootBody: 'Weekend handover',
    replyBody: 'The pilot is ready.',
    ...(agent ? { invite: [agent.userId] } : {}),
  });
  if (agent) {
    const { roomId, rootId } = fixture;
    for (let i = 1; i <= 6; i += 1) {
      await sendThreadInRoom(HOMESERVER, user.accessToken, roomId, {
        rootBody: `Example thread ${i}`,
        replyBody: `Example thread ${i} reply`,
      });
    }
    for (let i = 1; i <= 10; i += 1) {
      await sendRoomMessage(HOMESERVER, user.accessToken, roomId, {
        msgtype: 'm.text',
        body: `Example handover reply ${i}`,
        'm.relates_to': { rel_type: 'm.thread', event_id: rootId },
      });
    }
    await joinRoom(HOMESERVER, agent.accessToken, roomId);
    await allowBackgroundJobsState(HOMESERVER, user.accessToken, roomId);
    await sendStateEvent(
      HOMESERVER,
      agent.accessToken,
      roomId,
      'io.mindroom.background_jobs',
      agent.userId,
      {
        jobs: jobTools.map((tool) => ({
          job_id: tool,
          thread_id: rootId,
          kind: 'tool',
          tool,
          status: 'running',
          requester_id: user.userId,
          started_at: new Date().toISOString(),
        })),
      }
    );
  }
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
  return { composer, editor, fixture, user };
};

const queueUpload = async (
  page: Page,
  composer: Locator,
  editor: Locator,
  ...moreNames: string[]
) => {
  let releaseUpload!: (outcome: 'ok' | 'error') => void;
  const upload = new Promise<'ok' | 'error'>((resolve) => {
    releaseUpload = resolve;
  });
  await page.route(uploadRoute, async (route) => {
    if ((await upload) === 'ok') await route.continue();
    else
      await route.fulfill({ status: 500, json: { errcode: 'M_UNKNOWN', error: 'Upload failed' } });
  });
  const sends: string[] = [];
  await page.route(sendRoute, async (route) => {
    const { body } = route.request().postDataJSON() as { body: string };
    sends.push(body);
    await route.continue();
  });
  await attachFiles(page, composer, file, ...moreNames);
  await editor.fill(caption);
  await composer.getByRole('button', { name: 'Send message', exact: true }).click();
  return { releaseUpload, sends };
};

const start = async (page: Page, label: string, inThread = false) => {
  const fixture = await openFixture(page, label, { inThread });
  return { ...fixture, ...(await queueUpload(page, fixture.composer, fixture.editor)) };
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

test.describe('phone upload stack', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('one tap on queued Cancel after Back restores the draft', async ({ page }) => {
    const { releaseUpload, sends, editor, composer } = await start(page, 'phone_cancel_after_back');
    try {
      const pane = page.locator('[data-pending-submission="pane"]');
      await expect(pane.getByRole('heading', { name: 'Starting thread' })).toBeVisible();
      await pane.getByRole('button', { name: 'Back', exact: true }).tap();
      await expect(pane).toHaveCount(0);
      const row = composer.locator('[data-pending-submission="row"]');
      await expect(row).toContainText(caption);
      const collapsed = composer.locator('[data-composer-expanded]');
      await expect(collapsed).toHaveAttribute('data-composer-expanded', 'false');
      const cancel = row.getByRole('button', { name: 'Cancel', exact: true });
      await expect(cancel).toBeInViewport({ ratio: 1 });
      await cancel.tap();
      await expect(row).toHaveCount(0);
      await expect(editor).toHaveText(caption);
      await expect(composer.getByText(file, { exact: true })).toBeVisible();
      expect(sends).toEqual([]);
    } finally {
      releaseUpload('ok');
    }
  });

  test('a staged file leaves failed-root actions clear above the editor', async ({ page }) => {
    const { composer, editor } = await openFixture(page, 'failed_root', { populated: true });
    await page.route(sendRoute, (route) =>
      route.fulfill({ status: 403, json: { errcode: 'M_FORBIDDEN', error: 'Posting refused' } })
    );
    await editor.fill('Weekend shift notes');
    await composer.getByRole('button', { name: 'Send message', exact: true }).tap();

    const footer = page.locator('[data-footer-of="thread"]');
    const retry = footer.getByRole('button', { name: 'Retry', exact: true });
    await expect(retry).toBeVisible();
    await attachFiles(page, footer, file);
    const notice = retry.locator('xpath=../..'); // Actions row, then notice surface.
    const [noticeBox, editorBox, boardBox] = await Promise.all([
      notice.boundingBox(),
      footer.locator('[data-editor-layout]').locator('..').boundingBox(),
      footer.locator('[data-room-upload-stack] > *').boundingBox(),
    ]);
    if (!noticeBox || !editorBox || !boardBox) throw new Error('Expected all three surfaces');
    expect(noticeBox.y - (boardBox.y + boardBox.height), 'file preview to notice').toBeCloseTo(
      8,
      0
    );
    expect(editorBox.y - (noticeBox.y + noticeBox.height), 'notice to editor').toBeCloseTo(8, 0);
    await retry.tap({ trial: true });
  });
});

test('All Threads pending uploads stay below the expanded toolbar on a short phone', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openFixture(page, 'all_threads_phone');
  await page.goto('/threads/');
  const bar = page.locator('[data-room-thread-overview]');
  await bar.getByRole('button', { name: 'Search threads', exact: true }).click();
  const composer = page.locator('[data-space-composer]');
  const editor = composer.locator('[contenteditable="true"]');
  const { releaseUpload } = await queueUpload(page, composer, editor, 'another-note.txt');
  const pane = composer.locator('[data-pending-submission="pane"]');
  await expect(pane).toBeVisible();
  await page.setViewportSize({ width: 390, height: 270 });
  await expect
    .poll(async () => {
      const { y, height } = (await bar.boundingBox())!;
      return (await composer.boundingBox())!.y - (y + height);
    })
    .toBeGreaterThanOrEqual(-1);
  await pane.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(pane).toBeHidden();
  releaseUpload('ok');
});

test('upload failure restores the draft; media Retry uploads but only a new Send delivers', async ({
  page,
}) => {
  const { releaseUpload, sends, editor, composer } = await start(page, 'error');
  await expect(page.getByRole('heading', { name: 'Starting thread' })).toBeVisible();
  releaseUpload('error');
  await expect(editor).toHaveText(caption);
  const retry = composer.getByRole('button', { name: 'Retry', exact: true });
  await expect(retry).toBeVisible();
  await expect(composer.getByText(file, { exact: true })).toBeVisible();
  await expect(page.locator('[data-pending-submission]')).toHaveCount(0);
  expect(sends).toEqual([]);
  await shot(page, 'upload-failed');

  await page.unroute(uploadRoute);
  const retried = page.waitForResponse((r) => uploadRoute.test(r.url()) && r.ok());
  await retry.click();
  await retried;
  await expect(retry).toHaveCount(0);
  await expect(composer.getByRole('progressbar')).toHaveCount(0);
  await expect(editor).toHaveText(caption);
  expect(sends).toEqual([]);

  await composer.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect.poll(() => sends).toEqual([file, caption]);
  await expect(page).toHaveURL(/threadId=.*(?:%24|\$)/);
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

for (const phone of [false, true]) {
  test(`queued row floats above the jobs dock on ${phone ? 'phone' : 'desktop'}`, async ({
    page,
  }) => {
    if (phone) await page.setViewportSize({ width: 390, height: 844 });
    const { composer, editor } = await openFixture(page, phone ? 'phone_dock' : 'desktop_dock', {
      inThread: true,
      populated: true,
    });
    const jobs = page.getByTestId('thread-column').locator('[data-jobs-bar]');
    const composerRoot = composer.locator('[data-composer-expanded]');
    const readLayout = () =>
      jobs.evaluate((bar) => {
        const style = getComputedStyle(bar);
        return {
          composerHeight: parseFloat(style.getPropertyValue('--room-composer-height')),
          footerHeight: parseFloat(style.getPropertyValue('--room-footer-height')),
          jobsY: bar.getBoundingClientRect().top,
        };
      });
    await expect(jobs).toBeVisible();
    await expect(composerRoot).toHaveAttribute('data-composer-expanded', String(!phone));
    await expect
      .poll(async () => {
        const { composerHeight, footerHeight } = await readLayout();
        return footerHeight - composerHeight;
      })
      .toBeGreaterThan(0);
    const before = await readLayout();

    const { releaseUpload, sends } = await queueUpload(page, composer, editor);
    const row = composer.locator('[data-pending-submission="row"]');
    await expect(row).toContainText(caption);
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await expect(composerRoot).toHaveAttribute('data-composer-expanded', String(!phone));
    await expect.poll(readLayout).toEqual(before);

    const surface = await row.evaluate((element) => {
      const { backdropFilter, backgroundColor, borderRadius, maxBlockSize } =
        getComputedStyle(element);
      // Canvas resolves the alpha for rgb() and color() alike, independently of the palette.
      const context = document.createElement('canvas').getContext('2d')!;
      context.fillStyle = backgroundColor;
      context.fillRect(0, 0, 1, 1);
      return {
        backdropFilter,
        alpha: context.getImageData(0, 0, 1, 1).data[3],
        borderRadius,
        maxBlockSize,
      };
    });
    expect(surface.alpha).toBeGreaterThan(200);
    expect(surface.backdropFilter).toContain('blur(');
    expect(parseFloat(surface.borderRadius)).toBeGreaterThan(0);
    expect(parseFloat(surface.maxBlockSize)).toBeCloseTo((phone ? 844 : 800) * 0.3, 0);

    const staged = 'example-followup.txt';
    const followups = phone
      ? Array.from({ length: 14 }, (_, i) => `example-followup-${i + 1}.txt`)
      : [];
    await attachFiles(page, composer, staged, ...followups);
    const board = row.locator('xpath=following-sibling::*[1]');
    const boardToggle = board.getByRole('button', {
      name: phone ? `${followups.length + 1} Files` : '1 File',
      exact: true,
    });
    await expect(boardToggle).toHaveAttribute('aria-expanded', 'true');
    if (phone) {
      await editor.focus();
      // Leave room for the timeline and both headers. The long staged list still scrolls.
      await page.setViewportSize({ width: 390, height: 640 });
      const list = board.locator(':scope > div');
      await expect
        .poll(() => list.evaluate((el) => el.scrollHeight - el.clientHeight))
        .toBeGreaterThan(0);
    }
    const cancel = row.getByRole('button', { name: 'Cancel', exact: true });
    await expect(cancel).toBeInViewport({ ratio: 1 });
    await expect(row.getByRole('status')).toBeInViewport({ ratio: 1 });
    await expect(boardToggle).toBeInViewport({ ratio: 1 });
    await expect(board.getByRole('button', { name: 'Remove All', exact: true })).toBeInViewport({
      ratio: 1,
    });
    const [rowBox, boardBox, stackBox, jobsBox] = await Promise.all([
      row.boundingBox(),
      board.boundingBox(),
      row.locator('..').boundingBox(),
      jobs.boundingBox(),
    ]);
    if (!rowBox || !boardBox || !stackBox || !jobsBox) {
      throw new Error('Expected both panels and the jobs dock');
    }
    if (phone) {
      expect(rowBox.y + rowBox.height).toBeLessThan(boardBox.y);
      // On the short phone, the scrollport may clip the board and its trailing gap.
      expect(stackBox.y + stackBox.height).toBeLessThanOrEqual(jobsBox.y);
      await shot(page, 'queued-row-with-staged-followups');
    } else {
      expect(boardBox.y - (rowBox.y + rowBox.height)).toBeCloseTo(8, 0);
      expect(jobsBox.y - (boardBox.y + boardBox.height)).toBeCloseTo(8, 0);
    }

    await cancel.click();
    await expect(row).toHaveCount(0);
    await expect(editor).toHaveText(caption);
    await expect(composer.getByText(staged, { exact: true })).toBeVisible();
    releaseUpload('ok');
    expect(sends).toEqual([]);
  });
}

test.describe('touch jobs dock', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test('expanded jobs receive Stop clicks above a pending upload row', async ({ page }) => {
    const { composer, editor } = await openFixture(page, 'phone_stop', {
      inThread: true,
      populated: true,
      jobTools: ['example_task', 'example_review'],
    });
    const { releaseUpload, sends } = await queueUpload(page, composer, editor);
    const row = composer.locator('[data-pending-submission="row"]');
    await expect(row).toContainText(caption);
    await editor.blur();

    const thread = page.getByTestId('thread-column');
    const jobs = thread.getByRole('region', { name: '2 background jobs', exact: true });
    await jobs.getByRole('button', { name: '2 background jobs', exact: true }).tap();
    await expect(jobs.getByRole('listitem')).toHaveCount(2);
    const stop = jobs.getByRole('button', { name: 'Stop task: Use example review', exact: true });
    const [stopBox, rowBox, headerBox, jobsBox] = await Promise.all([
      stop.boundingBox(),
      row.boundingBox(),
      thread.locator('[data-room-header]').boundingBox(),
      jobs.boundingBox(),
    ]);
    if (!stopBox || !rowBox || !headerBox || !jobsBox) {
      throw new Error('Expected the expanded jobs, pending row and room header');
    }
    expect(jobsBox.y).toBeGreaterThanOrEqual(headerBox.y + headerBox.height);
    // Without the dock above the footer, the pending row intercepts this click.
    expect(stopBox.x + stopBox.width / 2).toBeGreaterThan(rowBox.x);
    expect(stopBox.x + stopBox.width / 2).toBeLessThan(rowBox.x + rowBox.width);
    expect(stopBox.y + stopBox.height / 2).toBeGreaterThan(rowBox.y);
    expect(stopBox.y + stopBox.height / 2).toBeLessThan(rowBox.y + rowBox.height);
    await shot(page, 'queued-row-with-expanded-jobs');
    await stop.click({ timeout: 5_000 });
    await expect(jobs).toContainText('Stopping…');
    await expect(stop).toHaveCount(0);
    releaseUpload('ok');
    await expect.poll(() => sends).toEqual([file, caption]);
    await expect(row).toHaveCount(0);
  });
});

const checkUploadPanelsAboveKeyboard = async (
  page: Page,
  context: BrowserContext,
  coarse: boolean
) => {
  await standInVisualViewport(context);
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(coarse);
  const label = coarse ? 'phone_keyboard_touch' : 'phone_keyboard';
  const { composer, editor } = await openFixture(page, label, { inThread: true, populated: true });
  const moreNames = Array.from({ length: 7 }, (_, i) => `example-appendix-${i + 1}.txt`);
  const { releaseUpload, sends } = await queueUpload(page, composer, editor, ...moreNames);
  const row = composer.locator('[data-pending-submission="row"]');
  await expect(row).toContainText(caption);
  const staged = 'example-keyboard-followup.txt';
  const discarded = 'example-keyboard-discard.txt';
  await attachFiles(page, composer, discarded, staged);
  const board = row.locator('xpath=following-sibling::*[1]');
  const toggle = board.getByRole('button', { name: '2 Files', exact: true });
  const removeAll = board.getByRole('button', { name: 'Remove All', exact: true });
  const removeFile = board.getByRole('button', { name: 'Cancel Upload', exact: true }).first();
  const cancel = row.getByRole('button', { name: 'Cancel', exact: true });
  const thread = page.getByTestId('thread-column');
  const scroll = thread.locator('[data-thread-header-scroller]');
  const jump = thread.getByRole('button', { name: 'Jump to Latest', exact: true });
  await scroll.evaluate((el) => {
    el.scrollTop -= 500;
  });
  await expect(jump).toBeVisible();

  const keyboardHeight = () =>
    page.locator('#root').evaluate((root) => root.getBoundingClientRect().height);
  const banner = thread.locator('[data-thread-header]');
  const stackLocator = composer.locator('[data-room-upload-stack]');
  const keyboardWithTimeline = 460;
  await editor.focus();
  await page.evaluate(
    (height) => window.__setKeyboardViewport?.(height, 0, 'resize'),
    keyboardWithTimeline
  );
  await expect.poll(keyboardHeight).toBe(keyboardWithTimeline);
  await expect
    .poll(async () => {
      const [header, control] = await Promise.all([banner.boundingBox(), jump.boundingBox()]);
      return header && control ? control.y - (header.y + header.height) : -Infinity;
    })
    .toBeGreaterThanOrEqual(0);
  await jump.click({ timeout: 5_000 });
  // Jump can release editor focus. Read the latest row with the keyboard taking space again.
  await editor.focus();
  await expect.poll(keyboardHeight).toBe(keyboardWithTimeline);
  await expect
    .poll(() => scroll.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeLessThan(2);
  const last = scroll
    .getByText('Example handover reply 10', { exact: true })
    .locator('xpath=ancestor::*[@data-message-id][1]');
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect
    .poll(async () => {
      const [header, reply, files] = await Promise.all([
        banner.boundingBox(),
        last.boundingBox(),
        stackLocator.boundingBox(),
      ]);
      return header && reply && files
        ? Math.max(header.y + header.height - reply.y, reply.y + reply.height - files.y)
        : Infinity;
    })
    .toBeLessThanOrEqual(0);
  expect(
    await last.evaluate((el) => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })
  ).toBe(true);
  await expect(row).toContainText(caption);
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');

  await page.evaluate(() => window.__setKeyboardViewport?.(310, 0, 'resize'));
  await expect.poll(keyboardHeight).toBe(310);
  expect(page.viewportSize()?.height).toBe(844);

  const [header, stack, jobs, cancelBox] = await Promise.all([
    thread.locator('[data-room-header]').boundingBox(),
    stackLocator.boundingBox(),
    thread.locator('[data-jobs-bar]').boundingBox(),
    cancel.boundingBox(),
  ]);
  if (!header || !stack || !jobs || !cancelBox) {
    throw new Error('Expected the room chrome and both upload panels');
  }
  expect(stack.y).toBeGreaterThanOrEqual(header.y + header.height);
  expect(stack.y + stack.height).toBeLessThanOrEqual(jobs.y);
  expect(cancelBox.y).toBeGreaterThanOrEqual(header.y + header.height);
  await expect(cancel).toBeInViewport({ ratio: 1 });
  await expect(removeAll).not.toBeInViewport({ ratio: 1 });
  // Check the queued file while the editor still holds the keyboard open. The outer
  // stack is too short to show the pending header and the whole file card at once.
  const queuedName = row.getByText(file, { exact: true });
  const progress = row.getByRole('progressbar').first().locator('..');
  await queuedName.scrollIntoViewIfNeeded();
  await expect(queuedName).toBeInViewport({ ratio: 1 });
  await progress.scrollIntoViewIfNeeded();
  await expect(progress).toBeInViewport({ ratio: 1 });
  await expect(editor).toBeFocused();
  await shot(page, coarse ? 'queued-row-phone-keyboard-touch' : 'queued-row-phone-keyboard');

  // At the end of the pending list, the next wheel gesture must scroll the outer stack.
  const pendingList = row.locator(':scope > div');
  await pendingList.evaluate((list) => {
    list.scrollTop = list.scrollHeight;
  });
  await row.getByRole('progressbar').last().locator('..').hover();
  await expect
    .poll(() =>
      pendingList.evaluate((list) => list.scrollHeight - list.clientHeight - list.scrollTop)
    )
    .toBeLessThanOrEqual(1);
  await expect(toggle).not.toBeInViewport({ ratio: 1 });
  const toggleBox = await toggle.boundingBox();
  if (!toggleBox) throw new Error('Expected the staged files header');
  await page.mouse.wheel(0, toggleBox.y - stack.y + (toggleBox.height - stack.height) / 2);
  await expect(toggle).toBeInViewport({ ratio: 1 });
  await expect(removeAll).toBeInViewport({ ratio: 1 });
  // Wheel over the header to reach the end of the outer stack, not the end of the file list.
  const stackScrollRange = await stackLocator.evaluate((el) => el.scrollHeight - el.clientHeight);
  await removeAll.hover();
  await page.mouse.wheel(0, stackScrollRange);
  await expect
    .poll(() => stackLocator.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
    .toBeLessThanOrEqual(1);
  await expect(removeFile).toBeInViewport({ ratio: 1 });
  const removeSize = await removeFile.boundingBox();
  const targetSize = coarse ? 44 : 36;
  expect(removeSize?.width ?? 0).toBeGreaterThanOrEqual(targetSize);
  expect(removeSize?.height ?? 0).toBeGreaterThanOrEqual(targetSize);
  await expect(editor).toBeFocused();
  await expect.poll(keyboardHeight).toBe(310);
  if (coarse) await removeFile.tap();
  else await removeFile.click();
  await expect(board.getByText(discarded, { exact: true })).toHaveCount(0);
  await expect(board.getByRole('button', { name: '1 File', exact: true })).toHaveCount(1);

  await page.mouse.wheel(0, -stackScrollRange);
  await expect(cancel).toBeInViewport({ ratio: 1 });
  await cancel.click();
  await expect(row).toHaveCount(0);
  await expect(editor).toHaveText(caption);
  await expect(composer.getByText(staged, { exact: true })).toBeVisible();
  releaseUpload('ok');
  expect(sends).toEqual([]);
};

for (const coarse of [false, true]) {
  test.describe(coarse ? 'coarse pointer' : 'standard pointer', () => {
    test.use({ viewport: { width: 390, height: 844 }, hasTouch: coarse });

    test('both upload panels stay reachable above a short phone keyboard', ({ page, context }) =>
      checkUploadPanelsAboveKeyboard(page, context, coarse));
  });
}

test('leaving a thread destroys its board but the queued batch still sends', async ({ page }) => {
  const { releaseUpload, sends, composer } = await start(page, 'leave', true);
  await page
    .getByTestId('thread-column')
    .getByRole('button', { name: 'Back', exact: true })
    .click();
  await expect(composer).toHaveCount(0);
  releaseUpload('ok');
  await expect.poll(() => sends).toEqual([file, caption]);
  await expect(page).not.toHaveURL(/threadId=/);
});

test('delivery rejected after the thread unmounts restores its caption, file and error', async ({
  page,
}) => {
  const { releaseUpload, composer, editor, sends } = await start(page, 'delivery', true);
  const threadUrl = page.url();
  await page
    .getByTestId('thread-column')
    .getByRole('button', { name: 'Back', exact: true })
    .click();
  await expect(composer).toHaveCount(0);
  await page.route(
    sendRoute,
    (route) =>
      route.fulfill({ status: 400, json: { errcode: 'M_UNKNOWN', error: 'Delivery rejected' } }),
    { times: 1 }
  );
  const rejected = page.waitForResponse(
    (r) => r.url().includes('/send/m.room.message/') && r.status() === 400
  );
  releaseUpload('ok');
  await rejected;
  // Wait for recovery before remounting, so the new view has to adopt the canonical draft.
  await page.waitForFunction(() => dispatchEvent(new Event('beforeunload', { cancelable: true })));
  await navigateInApp(page, threadUrl);
  await expect(editor).toHaveText(caption);
  await expect(composer.getByText(file, { exact: true })).toBeVisible();
  await expect(composer.getByText('M_UNKNOWN: Delivery rejected', { exact: true })).toBeVisible();
  expect(sends).toEqual([]);
  await composer.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect.poll(() => sends).toEqual([file, caption]);
  await expect(page.locator('[data-pending-submission]')).toHaveCount(0);
});

test('switching threads in the same view never exposes the claimed or failed file in the other thread', async ({
  page,
}) => {
  const { fixture, user, releaseUpload, composer, editor, sends } = await start(
    page,
    'switch',
    true
  );
  const first = page.url();
  const second = new URL(first);
  second.searchParams.set(
    'threadId',
    await sendRoomMessage(HOMESERVER, user.accessToken, fixture.roomId, {
      msgtype: 'm.text',
      body: 'The other handover',
    })
  );
  const footer = await composer.elementHandle();
  await navigateInApp(page, second.href);
  await expect(
    page.getByTestId('thread-column').getByText('The other handover').first()
  ).toBeVisible();
  expect(await footer?.evaluate((element) => element.isConnected)).toBe(true);
  await expect(composer.getByText(file, { exact: true })).toHaveCount(0);
  releaseUpload('error');
  await page.waitForFunction(() => dispatchEvent(new Event('beforeunload', { cancelable: true })));
  await expect(editor).not.toContainText(caption);
  await expect(composer.getByText(file, { exact: true })).toHaveCount(0);
  expect(sends).toEqual([]);

  await navigateInApp(page, first);
  await expect(editor).toHaveText(caption);
  await expect(composer.getByText(file, { exact: true })).toBeVisible();
  await expect(composer.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
});

test('confirmation under the phone navigation drawer sends without changing the route', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { releaseUpload, sends } = await start(page, 'drawer');
  const pane = page.locator('[data-pending-submission="pane"]');
  await expect(pane).toBeVisible();
  await expect(pane.locator('header')).toHaveCSS('border-block-end-style', 'solid');
  const cancel = pane.getByRole('button', { name: 'Cancel', exact: true });
  await expect(cancel).toBeInViewport({ ratio: 1 });
  await expect(pane.getByRole('button', { name: 'Back', exact: true })).toBeInViewport({
    ratio: 1,
  });
  const [paneBox, columnBox] = await Promise.all([
    pane.boundingBox(),
    page.getByTestId('thread-column').boundingBox(),
  ]);
  if (!paneBox || !columnBox) throw new Error('Expected a full-height pane');
  expect(paneBox.y).toBe(columnBox.y);
  expect(paneBox.y + paneBox.height).toBeCloseTo(844, 0);
  const gaps = await pane.locator(':scope > div').evaluate((stage) => {
    const outer = stage.getBoundingClientRect();
    const card = stage.firstElementChild!.getBoundingClientRect();
    const { paddingBlockStart, paddingBlockEnd } = getComputedStyle(stage);
    return {
      start: card.top - outer.top - parseFloat(paddingBlockStart),
      end: outer.bottom - card.bottom - parseFloat(paddingBlockEnd),
    };
  });
  expect(gaps.start).toBeGreaterThan(0);
  expect(gaps.end).toBeCloseTo(gaps.start, 0);
  await shot(page, 'starting-thread-phone');
  const roomUrl = page.url();
  const drawer = page.locator('#phone-nav-menu-button');
  await drawer.click();
  await expect(drawer).toHaveAttribute('aria-expanded', 'true');
  releaseUpload('ok');
  await expect.poll(() => sends).toEqual([file, caption]);
  await expect(pane).toHaveCount(0);
  await expect(page).toHaveURL(roomUrl);
  await expect(drawer).toHaveAttribute('aria-expanded', 'true');
  await drawer.click();
  await expect(page).toHaveURL(roomUrl);
});
