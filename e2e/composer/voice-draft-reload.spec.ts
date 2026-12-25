import { openComposerMenu } from '../helpers/attachFiles';
import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import { matrixFetch, sendRoomMessage } from '../helpers/matrix';
import { launchWebKit, WEBKIT_EXECUTABLE } from '../helpers/webkit';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
} from '../helpers/disposableAccounts';

// A voice message whose upload fails says "Your recording is still saved", with Retry and Discard.
// It stays saved across a reload: the reloaded room shows the same failure with Retry, and Retry
// sends one voice message. Desktop (1280 by 800, light) and phone (390 by 844 with touch, dark), in
// Chromium and, when PLAYWRIGHT_WEBKIT_EXECUTABLE names Playwright's WebKit, in WebKit, against the
// disposable homeserver of `just hs-up` or of a slot of scripts/e2e-slot.sh. The microphone is a
// tone made in the page: WebKit's mock capture device never got the recorder past 0:00.
const PASSWORD = 'voice-draft-reload-spec-password';
const RUN = Date.now().toString(36);

type Layout = { name: 'desktop' | 'phone'; options: BrowserContextOptions };

const LAYOUTS: Layout[] = [
  { name: 'desktop', options: { viewport: { width: 1280, height: 800 }, colorScheme: 'light' } },
  {
    name: 'phone',
    options: {
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      colorScheme: 'dark',
    },
  },
];

test.use({
  launchOptions: {
    // The other launch options repeat playwright.config.ts; the scrollbars stay visible.
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: [
      '--disable-features=IsolateSandboxedIframes',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
    ],
    ignoreDefaultArgs: ['--hide-scrollbars'],
  },
});

/**
 * The page's microphone plays a 440 Hz tone, so the recorder has real audio in any engine. Its
 * audio starts on the first touch, click or key, as a phone's browser only lets it start then.
 */
const toneMicrophone = () => {
  const devices = navigator.mediaDevices as MediaDevices | undefined;
  if (!devices) return;
  let audio: AudioContext | undefined;
  const wake = (): AudioContext => {
    audio ??= new AudioContext();
    audio.resume().catch(() => undefined);
    return audio;
  };
  ['pointerdown', 'touchstart', 'mousedown', 'keydown'].forEach((type) =>
    window.addEventListener(type, wake, { capture: true })
  );
  const original = devices.getUserMedia.bind(devices);
  devices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
    if (!constraints?.audio || constraints.video) return original(constraints);
    const context = wake();
    const tone = context.createOscillator();
    tone.frequency.value = 440;
    const microphone = context.createMediaStreamDestination();
    tone.connect(microphone);
    tone.start();
    return microphone.stream;
  };
};

const seed = async (name: string) => {
  const session = await registerDisposableUser(`vdr_${name}_${RUN}`, PASSWORD);
  const roomId = await createRoom(HOMESERVER, session.accessToken, {
    name: `Field notes ${name}`,
  });
  const rootId = await sendRoomMessage(HOMESERVER, session.accessToken, roomId, {
    msgtype: 'm.text',
    body: 'I will send the dock report as a voice message after the inspection.',
  });
  return { session, roomId, rootId };
};

const voiceEvents = async (world: Awaited<ReturnType<typeof seed>>) => {
  type Event = {
    type: string;
    content: { msgtype?: string; info?: { duration?: number }; url?: string };
  };
  const page = await matrixFetch<{ chunk: Event[] }>(
    HOMESERVER,
    `/rooms/${encodeURIComponent(world.roomId)}/messages?dir=b&limit=100`,
    { accessToken: world.session.accessToken }
  );
  return page.chunk.filter(
    (event) => event.type === 'm.room.message' && event.content.msgtype === 'm.audio'
  );
};
const voiceMessages = async (world: Awaited<ReturnType<typeof seed>>) =>
  (await voiceEvents(world)).length;

const captureJournalCount = (page: Page) =>
  page.evaluate(async () => {
    // Don't create the database before the app can initialize its schema.
    const name = 'mindroom-voice-journal';
    if (!(await indexedDB.databases()).some((db) => db.name === name)) return 0;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open(name);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      return await new Promise<number>((resolve, reject) => {
        const count = db.transaction('recordings').objectStore('recordings').count();
        count.onsuccess = () => resolve(count.result);
        count.onerror = () => reject(count.error);
      });
    } finally {
      db.close();
    }
  });

const voiceLabel = 'Record voice message';
const recordVoice = (page: Page) => page.getByRole('button', { name: voiceLabel, exact: true });

const press = async (page: Page, layout: Layout, name: string) => {
  const button = page.getByRole('button', { name, exact: true });
  if (name === voiceLabel) await expect(button).toBeEnabled();
  if (layout.name === 'phone') await button.tap();
  else await button.click();
};

const failedRecordingSurvivesReload = async (browser: Browser, layout: Layout, label: string) => {
  const world = await seed(label);
  const context = await browser.newContext({ ...layout.options, serviceWorkers: 'block' });
  await context.addInitScript(toneMicrophone);
  try {
    // Chromium's fake microphone needs the permission; WebKit refuses its name and its mock
    // capture device needs none.
    if (browser.browserType().name() === 'chromium') {
      await context.grantPermissions(['microphone']);
    }
    const page = await context.newPage();
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: world.session.username,
      password: PASSWORD,
    });
    await page.evaluate(
      (id) => localStorage.setItem(`roomViewMode:${id}`, JSON.stringify('threaded')),
      world.roomId
    );
    await page.goto(`/home/${encodeURIComponent(world.roomId)}`);
    await expect(page.locator('[data-editable-name="RoomInput"]')).toBeVisible({
      timeout: 60_000,
    });

    // The first upload fails on the server.
    let uploads = 0;
    // Media uploads only, not the encryption keys' /keys/upload.
    const isMediaUpload = (url: URL) =>
      /\/media\/(v3|r0)\/upload$|\/v1\/media\/upload$/.test(url.pathname);
    await page.route(isMediaUpload, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      uploads += 1;
      if (uploads === 1) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ errcode: 'M_UNKNOWN', error: 'injected' }),
        });
        return;
      }
      await route.continue();
    });

    await press(page, layout, 'Record voice message');
    const recording = page.getByRole('button', { name: 'Discard voice recording' });
    const recordingError = page.getByText('Voice Recording Error', { exact: true });
    await expect(recording.or(recordingError).first()).toBeVisible({ timeout: 15_000 });
    test.skip(await recordingError.isVisible(), 'This browser offers no microphone to record from');
    await page.waitForTimeout(1_500);
    if (layout.name === 'phone') {
      const pause = page.getByRole('button', { name: 'Pause voice recording', exact: true });
      await Promise.all(
        [recording, pause].map(async (control) => {
          await expect.soft(control).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
          await expect.soft(control.locator('svg')).toHaveCSS('width', '20px');
          expect
            .soft(
              await control.evaluate((button) => {
                const { left, top, width, height } = button.getBoundingClientRect();
                return [-21, 21].every((offset) =>
                  button.contains(
                    document.elementFromPoint(left + width / 2, top + height / 2 + offset)
                  )
                );
              })
            )
            .toBe(true);
        })
      );
      await page.screenshot({
        path: test.info().outputPath(`phone-${browser.browserType().name()}-recording.png`),
      });
    }
    await press(page, layout, 'Send message');

    const failed = page.getByText('Voice send failed', { exact: true });
    await expect(failed).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Your recording is still saved.', { exact: true })).toBeVisible();
    expect(await voiceMessages(world)).toBe(0);

    await page.reload();
    await expect(page.locator('[data-editable-name="RoomInput"]')).toBeVisible({
      timeout: 60_000,
    });
    // Still saved: the room shows the same failure, with Retry.
    await expect(failed).toBeVisible({ timeout: 30_000 });
    await press(page, layout, 'Retry');
    await expect.poll(() => voiceMessages(world), { timeout: 45_000 }).toBe(1);
    await expect(failed).toHaveCount(0);
  } finally {
    await context.close();
  }
};

const openVoiceRoom = async (context: BrowserContext, world: Awaited<ReturnType<typeof seed>>) => {
  const page = await context.newPage();
  await loginWithPassword(page, {
    homeserver: HOMESERVER,
    username: world.session.username,
    password: PASSWORD,
    showToolCalls: false,
  });
  await page.evaluate(
    (id) => localStorage.setItem(`roomViewMode:${id}`, JSON.stringify('threaded')),
    world.roomId
  );
  await page.goto(`/home/${encodeURIComponent(world.roomId)}`);
  await expect(page.locator('[data-editable-name="RoomInput"]')).toBeVisible({ timeout: 60_000 });
  return page;
};

const recordingSurvivesClosedPage = async (browser: Browser, layout: Layout, label: string) => {
  const world = await seed(label);
  const context = await browser.newContext({ ...layout.options, serviceWorkers: 'block' });
  await context.addInitScript(toneMicrophone);
  try {
    if (browser.browserType().name() === 'chromium') await context.grantPermissions(['microphone']);
    const page = await openVoiceRoom(context, world);
    const room = page.url();
    await press(page, layout, 'Record voice message');
    // Close without running a Stop, Discard or Send handler in the page.
    await expect(page.getByText('0:05', { exact: true })).toBeVisible({ timeout: 30_000 });
    await page.waitForTimeout(600);
    await page.close();
    expect(await voiceMessages(world)).toBe(0);

    const next = await context.newPage();
    await next.goto(room);
    const recovered = next.getByText(/^Recovered recording · 0:0[456]$/);
    await expect(recovered).toBeVisible({ timeout: 60_000 });
    await expect(next.getByRole('button', { name: 'Discard voice recording' })).toBeVisible();
    if (layout.name === 'phone') {
      await expect(recordVoice(next)).toBeDisabled();
    } else {
      await expect(recordVoice(next)).toHaveCount(0);
      const menu = await openComposerMenu(next);
      await expect(menu.getByRole('menuitem', { name: voiceLabel, exact: true })).toBeDisabled();
      await next.keyboard.press('Escape');
    }
    await press(next, layout, 'Send message');
    await expect.poll(() => voiceMessages(world), { timeout: 45_000 }).toBe(1);
    await expect(recovered).toHaveCount(0);

    const [voice] = await voiceEvents(world);
    expect(voice?.content.info?.duration).toBeGreaterThanOrEqual(3_900);
    expect(voice?.content.info?.duration).toBeLessThan(7_500);
    const media = voice!.content.url!.slice('mxc://'.length);
    const download = await fetch(`${HOMESERVER}/_matrix/client/v1/media/download/${media}`, {
      headers: { Authorization: `Bearer ${world.session.accessToken}` },
    });
    expect(download.ok).toBe(true);
    const file = Buffer.from(await download.arrayBuffer()).toString('base64');
    const duration = await next.evaluate(async (base64) => {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const audio = new AudioContext();
      try {
        return (await audio.decodeAudioData(bytes.buffer)).duration;
      } finally {
        await audio.close();
      }
    }, file);
    expect(duration).toBeGreaterThan(3.9);
    expect(duration).toBeLessThan(7.5);

    await next.reload();
    await expect(recordVoice(next)).toBeEnabled({ timeout: 60_000 });
    await expect(next.getByText(/Recovered recording/)).toHaveCount(0);
    await expect(next.getByText('Voice send failed', { exact: true })).toHaveCount(0);
    expect(await voiceMessages(world)).toBe(1);
  } finally {
    await context.close();
  }
};

test.beforeEach(async () => {
  test.skip(!(await disposableHomeserverIsUp()), `No homeserver at ${HOMESERVER}`);
});

const TITLE = 'a voice message whose send failed is still saved after a reload';
const CLOSED = 'a recording survives closing the page without stopping';
const desktop = LAYOUTS[0]!;

for (const first of ['Send message', voiceLabel] as const) {
  test(`a rapid second touch cannot activate the action replacing ${first}`, async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const recordFirst = first === voiceLabel;
    const world = await seed(recordFirst ? 'repeat_record' : 'repeat_send');
    const context = await browser.newContext({
      ...desktop.options,
      hasTouch: true,
      serviceWorkers: 'block',
    });
    await context.addInitScript(toneMicrophone);
    await context.grantPermissions(['microphone']);
    try {
      const page = await openVoiceRoom(context, world);
      const record = recordVoice(page);
      const send = page.getByRole('button', { name: 'Send message', exact: true });
      const discard = page.getByRole('button', { name: 'Discard voice recording', exact: true });
      if (!recordFirst)
        await page.locator('[data-editable-name="RoomInput"]').fill('The forecast is clear.');
      const initial = recordFirst ? record : send;
      await expect(initial).toBeEnabled();
      await page.evaluate(() => {
        const clicks: Array<[string | null, number]> = [];
        document.addEventListener(
          'click',
          (event) => {
            if (!(event.target instanceof Element)) return;
            clicks.push([
              event.target.closest('button')?.getAttribute('aria-label') ?? null,
              event.detail,
            ]);
            document.body.dataset.trailingClicks = JSON.stringify(clicks);
          },
          true
        );
      });
      const { x, y, width, height } = (await initial.boundingBox())!;
      await page.touchscreen.tap(x + width / 2, y + height / 2);
      await page.touchscreen.tap(x + width / 2, y + height / 2);
      await expect(page.locator('body')).toHaveAttribute(
        'data-trailing-clicks',
        JSON.stringify([
          [first, 1],
          [recordFirst ? 'Send message' : voiceLabel, 2],
        ])
      );

      if (recordFirst) {
        await expect(page.getByText('0:01', { exact: true })).toBeVisible();
        await expect(discard).toBeVisible();
        expect(await voiceMessages(world)).toBe(0);
        await send.click();
        await expect.poll(() => voiceMessages(world)).toBe(1);
      } else {
        await expect(page.getByText('The forecast is clear.', { exact: true })).toBeVisible();
        await expect(discard).toHaveCount(0);
      }
      await expect(record).toBeEnabled();
    } finally {
      await context.close();
    }
  });
}

test('tablet Record and Send keep the thread without waking an idle editor', async ({
  browser,
}) => {
  test.setTimeout(90_000);
  const world = await seed('tablet_inline_focus');
  const context = await browser.newContext({
    viewport: { width: 1180, height: 820 },
    isMobile: true,
    hasTouch: true,
    userAgent:
      'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    serviceWorkers: 'block',
  });
  await context.addInitScript(toneMicrophone);
  await context.addInitScript(() =>
    localStorage.setItem('mindroom.threadColumn.layout', '"beside"')
  );
  await context.grantPermissions(['microphone']);
  try {
    const page = await openVoiceRoom(context, world);
    await page.goto(
      `/home/${encodeURIComponent(world.roomId)}?threadId=${encodeURIComponent(world.rootId)}`
    );
    const column = page.getByTestId('thread-column');
    await expect(column.getByRole('separator')).toBeVisible({ timeout: 30_000 });
    expect(
      await page.evaluate(() => ({
        tablet: /Android.*Tablet/.test(navigator.userAgent),
        coarse: matchMedia('(pointer: coarse)').matches,
      }))
    ).toEqual({ tablet: true, coarse: true });
    const footer = column.locator('[data-footer-of="thread"]');
    const editor = footer.locator('[data-editable-name="RoomInput"]');
    const roomFooter = page.locator('[data-footer-of="room"]');
    const room = roomFooter.locator('[data-editable-name="RoomInput"]');
    const idleAnchor = roomFooter.getByRole('button', { name: 'More actions', exact: true });
    const more = footer.getByRole('button', { name: 'More actions', exact: true });
    const record = footer.getByRole('button', { name: voiceLabel, exact: true });
    const discard = column.getByRole('button', { name: 'Discard voice recording', exact: true });
    const send = footer.getByRole('button', { name: 'Send message', exact: true });
    const roomDraft = 'Room draft: blue notebook.';
    await room.tap();
    await page.keyboard.type(roomDraft);
    await expect(room).toHaveText(roomDraft);

    // Desktop Chromium cannot display Android's IME. Check even transient editable focus changes.
    await editor.evaluate((element) => {
      for (const type of ['focusin', 'focusout']) {
        element.addEventListener(type, () => element.setAttribute(`data-test-${type}`, 'true'));
      }
    });
    const resetFocusEvents = () =>
      editor.evaluate((element) => {
        element.removeAttribute('data-test-focusin');
        element.removeAttribute('data-test-focusout');
      });
    const expectIdle = async () => {
      await expect.soft(more).toBeFocused({ timeout: 1_000 });
      expect.soft(await editor.getAttribute('data-test-focusin')).toBeNull();
    };
    const startIdle = async () => {
      // Settle any Slate selection work from the preceding edit before testing an idle tap.
      await expect
        .poll(() =>
          idleAnchor.evaluate(async (button) => {
            button.focus();
            await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
            return document.activeElement === button;
          })
        )
        .toBe(true);
    };

    for (const mode of ['inline idle', 'menu idle', 'inline editing'] as const) {
      await test.step(`Record ${mode}`, async () => {
        await expect(record).toBeEnabled();
        if (mode === 'inline editing') {
          await editor.tap();
          await expect(editor).toBeFocused();
        } else await startIdle();
        await resetFocusEvents();
        if (mode === 'menu idle') {
          await more.tap();
          await page.getByRole('menuitem', { name: voiceLabel, exact: true }).tap();
        } else await record.tap();
        if (mode === 'inline editing') {
          await expect.soft(editor).toBeFocused();
          expect.soft(await editor.getAttribute('data-test-focusout')).toBeNull();
        } else await expectIdle();
        await expect(column.getByText(/^0:(?:0[1-9]|[1-5]\d)$/)).toBeVisible();
        if (mode !== 'inline editing') await expectIdle();
        if (mode === 'inline idle') {
          const pause = footer.getByRole('button', { name: 'Pause voice recording', exact: true });
          await expect(pause).toBeEnabled();
          const capsule = pause.locator('xpath=../..');
          await expect(capsule).toHaveCSS('height', '44px');
          await expect(capsule.locator('..')).toHaveCSS('margin-block-end', '8px');
          const { x, y, width } = (await pause.boundingBox())!;
          // Tap above the visible button, inside the extended touch target.
          await page.touchscreen.tap(x + width / 2, y - 2);
          const resume = footer.getByRole('button', {
            name: 'Resume voice recording',
            exact: true,
          });
          await expect(resume).toHaveAttribute('aria-pressed', 'true');
        }
        await discard.tap();
        await expect(discard).toHaveCount(0);
      });
    }

    await editor.tap();
    await page.keyboard.type('Bring the chart.');
    await expect(send).toBeEnabled();
    await startIdle();
    await resetFocusEvents();
    await send.tap();
    await expect(column.getByText('Bring the chart.', { exact: true })).toBeVisible();
    await expect(editor).not.toBeFocused();
    expect(await editor.getAttribute('data-test-focusin')).toBeNull();
    await page.keyboard.type('Bring the compass.');
    await expect(editor).toHaveText('Bring the compass.');
    await resetFocusEvents();
    await send.tap();
    await expect(editor).toBeFocused();
    await expect(editor).not.toHaveAttribute('data-test-focusout', 'true');
    await expect(column.getByText('Bring the compass.', { exact: true })).toBeVisible();
    await expect(room).toHaveText(roomDraft);
    expect(await voiceMessages(world)).toBe(0);
  } finally {
    await context.close();
  }
});

for (const confirm of [false, true]) {
  test(`a ${confirm ? 'long' : 'short'} discarded recording does not recover after reload`, async ({
    browser,
  }) => {
    test.setTimeout(180_000);
    const world = await seed(confirm ? 'confirmed_discard' : 'instant_discard');
    const context = await browser.newContext({ ...desktop.options, serviceWorkers: 'block' });
    await context.addInitScript(toneMicrophone);
    await context.grantPermissions(['microphone']);
    try {
      const page = await openVoiceRoom(context, world);
      await press(page, desktop, 'Record voice message');
      await expect.poll(() => captureJournalCount(page)).toBe(1);
      const timer = page.getByText(confirm ? /^0:[1-5]\d$/ : /^0:0[2-9]$/);
      await expect(timer).toBeVisible({ timeout: 30_000 });
      const prompt = page.getByRole('dialog', { name: 'Discard voice recording?' });
      await press(page, desktop, 'Discard voice recording');
      if (confirm) {
        const cancel = prompt.getByRole('button', { name: 'Cancel', exact: true });
        const discard = prompt.getByRole('button', { name: 'Discard', exact: true });
        await expect(prompt).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(discard).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(cancel).toBeFocused();
        const time = await timer.innerText();
        await expect(timer).not.toHaveText(time);
        await page.keyboard.press('Enter');
        await expect(prompt).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Pause voice recording' })).toBeEnabled();
        await press(page, desktop, 'Discard voice recording');
        await press(page, desktop, 'Discard');
      }
      await expect(prompt).toHaveCount(0);
      await expect(recordVoice(page)).toBeEnabled();
      await expect.poll(() => captureJournalCount(page)).toBe(0);
      await page.reload();
      await expect(recordVoice(page)).toBeEnabled({ timeout: 60_000 });
      await expect(page.getByText(/Recovered recording/)).toHaveCount(0);
      expect(await voiceMessages(world)).toBe(0);
    } finally {
      await context.close();
    }
  });
}

test(`${CLOSED} (Chromium)`, async ({ browser }) => {
  test.setTimeout(180_000);
  await recordingSurvivesClosedPage(browser, desktop, 'kill_c');
});

test(`${CLOSED} (WebKit)`, async () => {
  test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
  test.setTimeout(180_000);
  const browser = await launchWebKit();
  try {
    await recordingSurvivesClosedPage(browser, desktop, 'kill_w');
  } finally {
    await browser.close();
  }
});

for (const layout of LAYOUTS) {
  test(`${TITLE} (Chromium, ${layout.name})`, async ({ browser }) => {
    test.setTimeout(180_000);
    await failedRecordingSurvivesReload(browser, layout, `c${layout.name[0]}`);
  });

  test(`${TITLE} (WebKit, ${layout.name})`, async () => {
    test.skip(!WEBKIT_EXECUTABLE, 'Set PLAYWRIGHT_WEBKIT_EXECUTABLE to Playwright’s WebKit');
    test.setTimeout(180_000);
    const browser = await launchWebKit();
    try {
      await failedRecordingSurvivesReload(browser, layout, `w${layout.name[0]}`);
    } finally {
      await browser.close();
    }
  });
}
