import { expect, test, type Locator, type Page } from '@playwright/test';
import { attachFiles, openComposerMenu } from '../helpers/attachFiles';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  CHROMIUM_WITH_SCROLLBARS,
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';
import { sendRoomMessage } from '../helpers/matrix';
import { fillPollEditor, openComposerPoll, pollEventId } from '../helpers/polls';
import { onWebKitPage, WEBKIT_EXECUTABLE } from '../helpers/webkit';

// A letter typed while the focus is outside the composer moves the focus to the composer and
// types there, and a paste (Cmd+V or Ctrl+V) pastes there: in the room, and in an open thread
// that fills the page, into the thread's composer. A region of the page that needs its own typing
// keeps its keys: one marked `data-keeps-typing`, and one whose handler cancels the keys it takes
// (`preventDefault`). Chromium, and the pastes in WebKit too when PLAYWRIGHT_WEBKIT_EXECUTABLE
// names it, against the disposable homeserver of `just hs-up` (or a slot of scripts/e2e-slot.sh).
const PASSWORD = 'type-to-compose-spec-password';
const RUN = Date.now().toString(36);
const MESSAGE = 'The shed gets its second coat of paint on Saturday.';

const VIEWPORT = { width: 1280, height: 800 };
const PASTED = 'Bring the green brushes too.';

test.use({
  viewport: VIEWPORT,
  launchOptions: {
    ...CHROMIUM_WITH_SCROLLBARS,
    args: [...CHROMIUM_WITH_SCROLLBARS.args, '--use-fake-device-for-media-stream'],
  },
});

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

/**
 * Signs a new account in and opens its room, which holds one message, or that message's thread,
 * which fills the page as threads do until a person shows one beside the room.
 */
const openRoom = async (page: Page, name: string, where: 'room' | 'thread' = 'room') => {
  const user = await registerDisposableUser(`type_to_compose_${name}_${RUN}`, PASSWORD);
  const roomId = await createRoom(HOMESERVER, user.accessToken, { name: 'Garden Shed' });
  const rootId = await sendRoomMessage(HOMESERVER, user.accessToken, roomId, {
    msgtype: 'm.text',
    body: MESSAGE,
  });
  await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
  const thread = where === 'thread' ? `?threadId=${encodeURIComponent(rootId)}` : '';
  await page.goto(`/home/${encodeURIComponent(roomId)}${thread}`);
  const footer = page.locator(`[data-room-footer="true"][data-footer-of="${where}"]`);
  const composer = footer.locator('[data-editable-name="RoomInput"]');
  await expect(composer).toBeVisible({ timeout: 30_000 });
  const message = page.getByText(MESSAGE, { exact: true }).last();
  await expect(message).toBeVisible();
  return { composer, message, roomId, rootId, user };
};

const openBesideThread = async (page: Page, name: string) => {
  await page.addInitScript(() => localStorage.setItem('mindroom.threadColumn.layout', '"beside"'));
  const { composer: thread, roomId, rootId, user } = await openRoom(page, name, 'thread');
  const column = page.getByTestId('thread-column');
  const threadFooter = column.locator('[data-footer-of="thread"]');
  const roomFooter = page.locator('[data-footer-of="room"]');
  const room = roomFooter.locator('[data-editable-name="RoomInput"]');
  await expect(column.getByRole('separator')).toBeVisible();
  await expect(room).toBeVisible();
  return { room, roomFooter, thread, threadFooter, column, roomId, rootId, user };
};

/**
 * Puts `text` on the clipboard with a native copy from a field of its own, which reaches the
 * clipboard the same way in every engine, then takes the field away.
 */
const copyText = async (page: Page, text: string) => {
  await page.evaluate(() => {
    const field = document.createElement('textarea');
    field.setAttribute('aria-label', 'Clipboard source');
    field.style.cssText = 'position: fixed; top: 120px; left: 480px; z-index: 1000;';
    document.body.append(field);
  });
  const field = page.getByRole('textbox', { name: 'Clipboard source' });
  await field.fill(text);
  await field.selectText();
  await page.keyboard.press('ControlOrMeta+c');
  await field.evaluate((element) => element.remove());
};

/** Copies a text, clicks the message (nothing editable focused) and pastes with Cmd+V or Ctrl+V. */
const pastesIntoComposer = async (page: Page, name: string, where: 'room' | 'thread') => {
  const { composer, message } = await openRoom(page, name, where);
  await copyText(page, PASTED);
  await message.click();
  await expect(composer).not.toBeFocused();
  await page.keyboard.press('ControlOrMeta+v');
  await page.screenshot({ path: test.info().outputPath(`paste-${name}.png`) });
  await expect(composer).toBeFocused();
  await expect(composer).toHaveText(PASTED);
};

/**
 * Adds a focusable region over the room that writes each key it gets into itself, as a terminal
 * or a game would take them: marked to keep its typing, or cancelling each key it takes.
 */
const addRegion = async (page: Page, name: string, takesKeys: 'marked' | 'cancels') => {
  await page.evaluate(
    ([label, how]) => {
      const region = document.createElement('div');
      region.tabIndex = 0;
      region.setAttribute('role', 'application');
      region.setAttribute('aria-label', label);
      if (how === 'marked') region.setAttribute('data-keeps-typing', '');
      region.style.cssText =
        'position: fixed; top: 120px; left: 480px; width: 320px; height: 80px; z-index: 1000;' +
        ' background: white; color: black; border: 2px solid black; font: 20px monospace;';
      region.addEventListener('keydown', (event) => {
        region.textContent += event.key;
        if (how === 'cancels') event.preventDefault();
      });
      document.body.append(region);
    },
    [name, takesKeys] as const
  );
  return page.getByRole('application', { name });
};

test('a region marked data-keeps-typing keeps the keys typed in it', async ({ page }, testInfo) => {
  const { composer } = await openRoom(page, 'marked');
  const terminal = await addRegion(page, 'Terminal', 'marked');
  await terminal.click();
  await page.keyboard.type('ls', { delay: 50 });
  await page.screenshot({ path: testInfo.outputPath('marked-region.png') });
  await expect(terminal).toHaveText('ls');
  await expect(terminal).toBeFocused();
  await expect(composer.locator('[data-slate-string]')).toHaveCount(0);
});

test('a key that a handler cancels stays where it was typed', async ({ page }, testInfo) => {
  const { composer } = await openRoom(page, 'cancels');
  const game = await addRegion(page, 'Game', 'cancels');
  await game.click();
  await page.keyboard.type('wasd', { delay: 50 });
  await page.screenshot({ path: testInfo.outputPath('cancelling-handler.png') });
  await expect(game).toHaveText('wasd');
  await expect(game).toBeFocused();
  await expect(composer.locator('[data-slate-string]')).toHaveCount(0);
});

test('a letter typed on the timeline starts a message in the composer', async ({
  page,
}, testInfo) => {
  const { composer, message } = await openRoom(page, 'timeline');
  await message.click();
  await page.keyboard.type('hello', { delay: 50 });
  await page.screenshot({ path: testInfo.outputPath('timeline.png') });
  await expect(composer).toBeFocused();
  await expect(composer).toHaveText('hello');
});

test('typing after attaching a file in a beside thread continues that draft', async ({ page }) => {
  const { room, thread, threadFooter } = await openBesideThread(page, 'thread_attach');
  await room.fill('Room draft.');
  await thread.fill('Thread draft.');

  await attachFiles(page, threadFooter, 'notes.txt');
  await page.keyboard.type('Caption...');

  await expect(thread).toHaveText('Thread draft.Caption...');
  await expect(room).toHaveText('Room draft.');
});

test('typing immediately after canceling a poll stays in the beside thread', async ({ page }) => {
  const { room, thread, threadFooter } = await openBesideThread(page, 'thread_poll');
  await room.fill('Room draft: moss.');
  await thread.fill('Thread draft: chalk.');

  const openPoll = async () => {
    const menu = await openComposerMenu(page, threadFooter);
    await menu.getByRole('menuitem', { name: 'Create poll', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Create poll', exact: true });
    await expect(dialog.getByLabel('Question', { exact: true })).toBeFocused();
    return dialog;
  };
  const dialog = await openPoll();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.keyboard.type('Followup');
  await expect(room).toHaveText('Room draft: moss.');
  await expect(thread).toHaveText('Thread draft: chalk.Followup');

  const reopened = await openPoll();
  await reopened.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.keyboard.press('Tab');
  await expect(threadFooter.getByRole('button', { name: 'Emoji', exact: true })).toBeFocused();
});

test('typing immediately after a reply poll stays in the beside thread', async ({ page }) => {
  const { room, thread, threadFooter, column, roomId, rootId, user } = await openBesideThread(
    page,
    'thread_reply_poll'
  );
  const replyId = await sendRoomMessage(HOMESERVER, user.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'Bring a notebook to the workshop.',
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: rootId,
      is_falling_back: true,
      'm.in_reply_to': { event_id: rootId },
    },
  });
  await room.fill('Room draft: moss.');
  await thread.fill('Thread draft: chalk.');
  const reply = column.locator(`[data-message-id="${replyId}"]`);
  await reply.hover();
  await reply.getByRole('button', { name: 'Reply', exact: true }).click();
  const cancelReply = threadFooter.getByRole('button', { name: 'Cancel reply', exact: true });
  await expect(cancelReply).toBeVisible();

  await openComposerPoll(page, threadFooter);
  const question = 'Which notebook should we bring?';
  await fillPollEditor(page, question, ['Blue', 'Green']);
  const dialog = page.getByRole('dialog', { name: 'Create poll', exact: true });
  // Wait on the removal itself, before a deferred dialog fallback can repair focus.
  const closed = await dialog.evaluateHandle((modal) => ({
    focusLabel: new Promise<string | null>((resolve) => {
      const observer = new MutationObserver(() => {
        if (modal.isConnected) return;
        observer.disconnect();
        resolve(document.activeElement?.getAttribute('aria-label') ?? null);
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }),
  }));
  await dialog.getByRole('button', { name: 'Create poll', exact: true }).click();
  const focusLabel = await closed.evaluate((result) => result.focusLabel);
  await page.keyboard.type('Followup');

  await expect(cancelReply).toHaveCount(0);
  const poll = column.locator('[data-poll-card]').filter({ hasText: question });
  await pollEventId(poll);
  expect.soft(focusLabel).toBe('More actions');
  await expect.soft(room).toHaveText('Room draft: moss.');
  await expect.soft(thread).toHaveText('Thread draft: chalk.Followup');
});

test('tablet formatting reveal and hide do not wake an idle beside-thread editor', async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 1180, height: 820 },
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  });
  try {
    const page = await context.newPage();
    const { roomFooter, thread, threadFooter } = await openBesideThread(page, 'tablet_formats');
    const idle = roomFooter.getByRole('button', { name: 'More actions', exact: true });
    const reveal = threadFooter.getByRole('button', { name: 'Formatting', exact: true });
    const hide = threadFooter.getByRole('button', { name: 'Hide formatting', exact: true });
    const bold = threadFooter.getByRole('button', { name: 'Bold', exact: true });
    await thread.fill('Blue compass');
    await thread.evaluate((node) =>
      node.addEventListener('focusin', () => node.setAttribute('data-test-editor-focused', 'true'))
    );
    for (const [tap, next] of [
      [reveal, hide],
      [hide, reveal],
    ] as const) {
      await idle.focus();
      await expect(idle).toBeFocused();
      await thread.evaluate((node) => node.removeAttribute('data-test-editor-focused'));
      await tap.tap();
      expect.soft(await thread.getAttribute('data-test-editor-focused')).toBeNull();
      await expect.soft(next).toBeFocused({ timeout: 1_000 });
    }

    await thread.tap();
    await page.keyboard.press('ControlOrMeta+a');
    await reveal.tap();
    await expect(thread).toBeFocused();
    await bold.tap();
    await expect(thread.locator('strong')).toHaveText('Blue compass');
    await hide.tap();
    await expect(thread).toBeFocused();
  } finally {
    await context.close();
  }
});

test('the pending Send swap keeps the beside thread unless focus already moved', async ({
  page,
}) => {
  const { room, thread, threadFooter } = await openBesideThread(page, 'sidecar_focus');
  const send = threadFooter.getByRole('button', { name: 'Send message', exact: true });
  const record = threadFooter.getByRole('button', { name: 'Record voice message', exact: true });
  const more = threadFooter.getByRole('button', { name: 'More actions', exact: true });
  const isUpload = (url: URL) => /\/media\/(?:v3|r0|v1)\/upload$/.test(url.pathname);
  const roomDraft = 'Room draft: keep the lantern.';
  for (const focusMoves of [false, true]) {
    await room.fill(roomDraft);
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      isUpload,
      async (route) => {
        await released;
        await route.continue();
      },
      { times: 1 }
    );
    try {
      await thread.fill(
        `Long thread note ${focusMoves}.\n${'Lotus chart compass. '.repeat(2_200)}`
      );
      const requested = page.waitForRequest((request) => isUpload(new URL(request.url())));
      await page.keyboard.press('Enter');
      await requested;
      await thread.fill('');
      await expect(send).toBeVisible();
      for (
        let i = 0;
        i < 12 && !(await send.evaluate((el) => el === document.activeElement));
        i++
      ) {
        await page.keyboard.press('Tab');
      }
      await expect(send).toBeFocused();
      if (focusMoves) await room.click();
      release();
      await expect(record).toBeVisible();
      if (focusMoves) {
        await expect(room).toBeFocused();
      } else {
        expect.soft(await more.evaluate((el) => el === document.activeElement)).toBe(true);
        await page.keyboard.type('Thread followup');
        await expect.soft(thread).toHaveText('Thread followup', { timeout: 1_000 });
        await expect.soft(room).toHaveText(roomDraft, { timeout: 1_000 });
      }
    } finally {
      release();
    }
  }
});

for (const input of ['keyboard', 'mouse'] as const) {
  test(`Send and Record keep follow-up typing in the thread (${input})`, async ({
    page,
    context,
  }) => {
    await context.grantPermissions(['microphone']);
    const { room, thread, threadFooter } = await openBesideThread(page, `trailing_${input}`);
    const column = page.getByTestId('thread-column');
    const send = threadFooter.getByRole('button', { name: 'Send message', exact: true });
    const record = threadFooter.getByRole('button', {
      name: 'Record voice message',
      exact: true,
    });
    const roomDraft = 'Check the room notes.';
    const tabTo = async (action: Locator) => {
      if (!(await thread.evaluate((editor) => editor === document.activeElement)))
        await thread.click();
      for (let i = 0; i < 12; i++) {
        if (await action.evaluate((button) => button === document.activeElement)) break;
        await page.keyboard.press('Tab');
      }
      await expect(action).toBeFocused();
    };

    await thread.fill('The chalk is ready.');
    await room.fill(roomDraft);
    if (input === 'keyboard') {
      await tabTo(send);
      await page.keyboard.press('Space');
    } else {
      await expect(room).toBeFocused();
      await send.click();
    }
    await expect(column.getByText('The chalk is ready.', { exact: true })).toBeVisible();
    await expect(record).toBeEnabled();
    await page.keyboard.type('Quartz followup');
    await expect.soft(thread).toHaveText('Quartz followup', { timeout: 2_000 });
    await expect.soft(room).toHaveText(roomDraft, { timeout: 2_000 });

    await thread.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await expect(record).toBeEnabled();
    await room.fill(roomDraft);
    const discard = column.getByRole('button', { name: 'Discard voice recording', exact: true });
    if (input === 'keyboard') {
      await tabTo(record);
      await page.keyboard.down('Enter');
      try {
        await expect(column.getByText('0:01', { exact: true })).toBeVisible();
        // A held Enter repeats in the editor after Record is replaced by Send.
        await page.keyboard.down('Enter');
        await expect(discard).toBeVisible();
      } finally {
        await page.keyboard.up('Enter');
      }
    } else {
      await expect(room).toBeFocused();
      await record.click();
      await expect(discard).toBeVisible();
    }
    await page.keyboard.type('Caption followup');
    await expect.soft(thread).toHaveText('Caption followup', { timeout: 2_000 });
    await expect.soft(room).toHaveText(roomDraft, { timeout: 2_000 });

    await discard.click();
    await thread.fill('A draft with a recording.');
    const more = threadFooter.getByRole('button', { name: 'More actions', exact: true });
    const menu = page.getByRole('menu', { name: 'More actions', exact: true });
    const recordFromMenu = menu.getByRole('menuitem', {
      name: 'Record voice message',
      exact: true,
    });
    let fileChoosers = 0;
    let sends = 0;
    page.on('filechooser', () => {
      fileChoosers += 1;
    });
    page.on('request', (request) => {
      if (request.method() === 'PUT' && request.url().includes('/send/m.room.message/')) sends += 1;
    });
    if (input === 'keyboard') {
      await tabTo(more);
      await page.keyboard.press('Enter');
      for (let i = 0; i < 12; i += 1) {
        if (await recordFromMenu.evaluate((item) => item === document.activeElement)) break;
        await page.keyboard.press('ArrowDown');
      }
      await expect(recordFromMenu).toBeFocused();
      const reopened: string[] = [];
      await page.keyboard.down('Enter');
      try {
        await expect(column.getByText('0:01', { exact: true })).toBeVisible();
        for (let i = 0; i < 4; i += 1) {
          await page.keyboard.down('Enter');
          if (await menu.isVisible()) reopened.push('More actions');
          await page.waitForTimeout(65);
        }
      } finally {
        await page.keyboard.up('Enter');
      }
      expect.soft(reopened).toEqual([]);
    } else {
      await openComposerMenu(page, threadFooter);
      await recordFromMenu.click();
      await expect(discard).toBeVisible();
    }
    await expect.soft(thread).toBeFocused({ timeout: 1_000 });
    await page.keyboard.press('Space');
    await page.keyboard.type('Caption');
    await expect.soft(thread).toHaveText('A draft with a recording. Caption', { timeout: 2_000 });
    await expect.soft(room).toHaveText(roomDraft, { timeout: 2_000 });
    await expect(discard).toBeVisible();
    expect(fileChoosers).toBe(0);
    expect(sends).toBe(0);
  });
}

for (const where of ['room', 'thread'] as const) {
  test(`inline formatting targets the ${where} draft beside another draft`, async ({ page }) => {
    const { room, roomFooter, thread, threadFooter } = await openBesideThread(
      page,
      `format_${where}`
    );
    const target = where === 'room' ? room : thread;
    const opposite = where === 'room' ? thread : room;
    const footer = where === 'room' ? roomFooter : threadFooter;
    const targetDraft = where === 'room' ? 'Room draft.' : 'Thread draft.';
    const oppositeDraft = where === 'room' ? 'Thread draft.' : 'Room draft.';
    await target.fill(targetDraft);
    await opposite.fill(oppositeDraft);
    await expect(opposite).toBeFocused();

    await footer.getByRole('button', { name: 'Formatting', exact: true }).click();
    await expect(target).toBeFocused();
    await footer.getByRole('button', { name: 'Bold', exact: true }).click();
    await page.keyboard.type('Harbor');

    await expect(target).toBeFocused();
    await expect(target).toHaveText(`${targetDraft}Harbor`);
    await expect(target.locator('strong')).toHaveText('Harbor');
    await expect(opposite).toHaveText(oppositeDraft);

    await opposite.focus();
    await expect(opposite).toBeFocused();
    await footer.getByRole('button', { name: 'Italic', exact: true }).click();
    await page.keyboard.type('Pilot');

    await expect(target).toBeFocused();
    await expect(target).toHaveText(`${targetDraft}HarborPilot`);
    await expect(target.locator('i')).toHaveText('Pilot');
    await expect(opposite).toHaveText(oppositeDraft);
  });
}

test('a paste on the timeline goes into the composer', async ({ page }) => {
  await pastesIntoComposer(page, 'paste_room', 'room');
});

test("a paste in an open thread goes into the thread's composer", async ({ page }) => {
  await pastesIntoComposer(page, 'paste_thread', 'thread');
});

test('a pasted image is staged in the composer as a file', async ({ context, page }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { composer, message } = await openRoom(page, 'paste_image');
  // A 1x1 PNG, as a screenshot copied to the clipboard would be.
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!png) throw new Error('No PNG');
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  });
  await message.click();
  await page.keyboard.press('ControlOrMeta+v');
  await expect(composer).toBeFocused();
  // The composer stages the file (its card names it) and puts no text in the draft.
  await expect(page.locator('[title="image.png"]')).toBeVisible({ timeout: 10_000 });
  await page.screenshot({ path: test.info().outputPath('paste-image.png') });
  await expect(composer.locator('[data-slate-string]')).toHaveCount(0);
});

for (const where of ['room', 'thread'] as const) {
  test(`a paste goes into the composer in the ${where} (WebKit)`, async ({ baseURL }) => {
    test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
    test.setTimeout(180_000);
    await onWebKitPage({ viewport: VIEWPORT, baseURL }, (page) =>
      pastesIntoComposer(page, `webkit_paste_${where}`, where)
    );
  });
}
