import { readFileSync } from 'node:fs';
import { expect, test, type BrowserContext } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import { createRoom } from '../helpers/createRoom';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  disposableHomeserverIsUp,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import { createThreadFixture } from '../helpers/matrix';

// Streaming voice-to-composer dictation: plays a real spoken recording through the AudioWorklet
// and Silero VAD against mocked /api/dictation/v1/* routes, proving an early segment upload
// fires before Finish is clicked, text appears editable in the composer on Finish, and zero
// Matrix voice media uploads occur.
const PASSWORD = 'dictation-spec-password';
const RUN = Date.now().toString(36);
const MINDROOM_API = 'http://127.0.0.1:41999';
const SPEECH_BASE64 = readFileSync(
  new URL('../fixtures/agent-call-question.wav', import.meta.url)
).toString('base64');

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'Authorization, Content-Type, Accept',
};

test.use({
  launchOptions: {
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: [
      '--autoplay-policy=no-user-gesture-required',
      '--disable-features=IsolateSandboxedIframes',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
    ],
  },
});

/**
 * Replaces getUserMedia audio with a stream playing the real spoken WAV clip followed by silence,
 * so Silero VAD detects natural speech start and pause end deterministically in headless Chromium.
 */
const installSpokenMicrophone = (speechBase64: string) => {
  const devices = navigator.mediaDevices as MediaDevices | undefined;
  if (!devices) return;
  const original = devices.getUserMedia.bind(devices);
  devices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
    if (!constraints?.audio || constraints.video) return original(constraints);
    const context = new AudioContext();
    await context.resume().catch(() => undefined);
    const bytes = Uint8Array.from(atob(speechBase64), (ch) => ch.charCodeAt(0));
    const decoded = await context.decodeAudioData(bytes.buffer.slice(0));
    const destination = context.createMediaStreamDestination();
    // Keep the MediaStream active with a silent oscillator after the spoken clip ends.
    const silentOsc = context.createOscillator();
    const zeroGain = context.createGain();
    zeroGain.gain.value = 0;
    silentOsc.connect(zeroGain);
    zeroGain.connect(destination);
    silentOsc.start();

    const source = context.createBufferSource();
    source.buffer = decoded;
    source.connect(destination);
    source.start(context.currentTime + 0.25);

    const stream = destination.stream;
    const [track] = stream.getAudioTracks();
    const origStop = track?.stop.bind(track);
    if (track && origStop) {
      track.stop = () => {
        try {
          source.stop();
          silentOsc.stop();
        } catch {
          // Ignore already stopped sources.
        }
        origStop();
        void context.close().catch(() => undefined);
      };
    }
    return stream;
  };
};

type TranscribeRecord = {
  roomId: string | null;
  contentType: string;
  bodyText: string;
};

const serveDictationApi = async (
  context: BrowserContext,
  user: DisposableUser,
  onTranscribe: (record: TranscribeRecord) => void,
  resolveTranscript?: (record: TranscribeRecord) => Promise<string>
) => {
  await context.route('**/config.json', async (route) => {
    const response = await route.fetch();
    const config = (await response.json()) as Record<string, Record<string, unknown>>;
    await route.fulfill({
      response,
      json: {
        ...config,
        homeserverList: [HOMESERVER],
        defaultHomeserver: 0,
        mindroom: { ...config.mindroom, computers: { apiUrl: MINDROOM_API } },
      },
    });
  });

  await context.route(`${MINDROOM_API}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: CORS });
      return;
    }
    if (url.pathname === '/api/client-sessions/health') {
      await route.fulfill({
        status: 200,
        headers: CORS,
        json: { status: 'ok', service: 'mindroom' },
      });
      return;
    }
    if (url.pathname === '/api/client-sessions') {
      await route.fulfill({
        headers: CORS,
        json: {
          session_token: `dictation-${RUN}`,
          user_id: user.userId,
          expires_at: Math.floor(Date.now() / 1000) + 3600,
        },
      });
      return;
    }
    if (url.pathname === '/api/dictation/v1/status') {
      await route.fulfill({
        headers: CORS,
        json: { enabled: true, maxSegmentSeconds: 30, maxSegmentBytes: 1_000_000 },
      });
      return;
    }
    if (url.pathname === '/api/dictation/v1/transcribe') {
      const buf = request.postDataBuffer();
      const record: TranscribeRecord = {
        roomId: url.searchParams.get('room_id'),
        contentType: request.headers()['content-type'] ?? '',
        bodyText: buf ? buf.toString('latin1') : '',
      };
      onTranscribe(record);
      const text = resolveTranscript
        ? await resolveTranscript(record)
        : 'Ship the dictation feature today.';
      await route.fulfill({
        headers: CORS,
        json: { text, seconds: 4.3 },
      });
      return;
    }
    await route.fulfill({ status: 404, headers: CORS, json: { error: 'Not found' } });
  });
};

test('uploads a speech segment before Finish, inserts editable text, and makes no Matrix voice upload', async ({
  browser,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), 'needs the disposable homeserver (just hs-up)');

  const user = await registerDisposableUser(`dict_${RUN}`, PASSWORD);
  const roomId = await createRoom(HOMESERVER, user.accessToken, { name: `Dictation ${RUN}` });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
  });
  await context.grantPermissions(['microphone']);
  await context.addInitScript(installSpokenMicrophone, SPEECH_BASE64);
  // A segment upload can also come from the RMS fallback. Require a real worker speech score.
  await context.addInitScript(() => {
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        if (!String(url).includes('sileroVadWorker')) return;
        this.addEventListener(
          'message',
          ({ data }: MessageEvent<{ ok?: boolean; type?: string; prob?: number }>) => {
            if (data.ok && data.type === 'score' && (data.prob ?? 0) >= 0.5) {
              document.documentElement.dataset.e2eSileroScoredSpeech = 'true';
            }
          }
        );
      }
    };
  });

  const transcribeCalls: TranscribeRecord[] = [];
  let matrixMediaUploads = 0;

  try {
    await serveDictationApi(context, user, (record) => transcribeCalls.push(record));
    const page = await context.newPage();

    await page.route(
      (url) => /\/media\/(v3|r0)\/upload$|\/v1\/media\/upload$/.test(url.pathname),
      async (route) => {
        if (route.request().method() === 'POST') matrixMediaUploads += 1;
        await route.continue();
      }
    );

    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: user.username,
      password: PASSWORD,
    });
    await page.goto(`/home/${encodeURIComponent(roomId)}`);

    const composer = page.locator('[data-editable-name="RoomInput"]');
    await expect(composer).toBeVisible({ timeout: 60_000 });

    const dictateButton = page.getByRole('button', { name: 'Dictate' });
    await expect(dictateButton).toBeVisible({ timeout: 30_000 });
    await dictateButton.click();

    const finishButton = page.getByRole('button', { name: 'Finish into composer' });
    await expect(finishButton).toBeVisible({ timeout: 15_000 });
    // Direct Finish & Send is enabled on the composer Send button while dictating.
    await expect(page.getByRole('button', { name: 'Finish and send' })).toBeEnabled();

    // Opaque glass mode still leaves the secondary capsule controls flat and full-sized.
    await page.emulateMedia({ contrast: 'more' });
    await page.mouse.move(0, 0);
    const moreGlyph = page
      .getByRole('button', { name: 'More actions', exact: true })
      .locator('svg');
    const glyphWidth = await moreGlyph.evaluate((el) => getComputedStyle(el).width);
    const labels = ['Cancel dictation', 'Pause dictation', 'Finish into composer'];
    await Promise.all(
      labels.map(async (name) => {
        const control = page.getByRole('button', { name, exact: true });
        await expect(control).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
        await expect(control.locator('svg')).toHaveCSS('width', glyphWidth);
      })
    );
    await page.emulateMedia({ contrast: null });

    // Early segment upload must fire after the natural pause BEFORE Finish is clicked.
    await expect.poll(() => transcribeCalls.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
    await expect(page.locator('html')).toHaveAttribute('data-e2e-silero-scored-speech', 'true');
    expect(transcribeCalls[0]?.roomId).toBe(roomId);
    expect(transcribeCalls[0]?.contentType).toContain('multipart/form-data');
    expect(transcribeCalls[0]?.bodyText).toContain('filename="speech.wav"');

    // Live preview shows the completed segment while the editor is NOT mutated mid-dictation.
    await expect(page.getByTestId('dictation-preview')).toContainText(
      'Ship the dictation feature today.'
    );
    await expect(composer).not.toContainText('Ship the dictation feature today.');

    await finishButton.click();
    await expect(finishButton).toHaveCount(0, { timeout: 15_000 });
    await expect(composer).toContainText('Ship the dictation feature today.');
    // Dictation started without focusing the composer, so Finish must not focus it.
    await expect(composer).not.toBeFocused();

    // Inserted text is editable in the composer.
    await composer.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' Ready to test.');
    await expect(composer).toContainText('Ship the dictation feature today. Ready to test.');

    // Zero Matrix voice uploads occurred.
    expect(matrixMediaUploads).toBe(0);
  } finally {
    await context.close();
  }
});

test('Finish and send survives immediate switch to another room while transcription is in flight', async ({
  browser,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), 'needs the disposable homeserver (just hs-up)');

  const user = await registerDisposableUser(`dict_send_${RUN}`, PASSWORD);
  const roomAName = `Dictation A ${RUN}`;
  const roomBName = `Dictation B ${RUN}`;
  const roomAId = await createRoom(HOMESERVER, user.accessToken, { name: roomAName });
  const roomBId = await createRoom(HOMESERVER, user.accessToken, { name: roomBName });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
  });
  await context.grantPermissions(['microphone']);
  await context.addInitScript(installSpokenMicrophone, SPEECH_BASE64);

  const transcribeCalls: TranscribeRecord[] = [];
  let releaseTranscribe!: (text: string) => void;
  const transcribeGate = new Promise<string>((resolve) => {
    releaseTranscribe = resolve;
  });

  try {
    await serveDictationApi(
      context,
      user,
      (record) => transcribeCalls.push(record),
      () => transcribeGate
    );
    const page = await context.newPage();
    const sentMessages: Array<{ roomId: string; body: string }> = [];
    await page.route(
      (url) =>
        /\/_matrix\/client\/(v3|r0)\/rooms\/[^/]+\/send\/m\.room\.message\//.test(url.pathname),
      async (route) => {
        const req = route.request();
        if (req.method() === 'PUT') {
          const match = /\/rooms\/([^/]+)\/send\/m\.room\.message\//.exec(
            new URL(req.url()).pathname
          );
          const payload = req.postDataJSON() as { body?: string } | null;
          if (match?.[1] && typeof payload?.body === 'string') {
            sentMessages.push({ roomId: decodeURIComponent(match[1]), body: payload.body });
          }
        }
        await route.continue();
      }
    );

    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: user.username,
      password: PASSWORD,
    });
    await page.goto(`/home/${encodeURIComponent(roomAId)}`);

    const composer = page.locator('[data-editable-name="RoomInput"]');
    await expect(composer).toBeVisible({ timeout: 60_000 });

    const dictateButton = page.getByRole('button', { name: 'Dictate' });
    await expect(dictateButton).toBeVisible({ timeout: 30_000 });
    await dictateButton.click();

    const finishAndSend = page.getByRole('button', { name: 'Finish and send' });
    await expect(finishAndSend).toBeEnabled({ timeout: 15_000 });
    // Wait until a speech segment is actively in flight to /transcribe.
    await expect.poll(() => transcribeCalls.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);

    // Click Finish and send, then immediately switch to Room B before /transcribe resolves.
    await finishAndSend.click();
    await page.getByRole('link', { name: new RegExp(roomBName) }).click();
    await expect.poll(() => decodeURIComponent(page.url())).toContain(roomBId);
    // Dictation ownership was released immediately, so Room B can dictate right away.
    await expect(page.getByRole('button', { name: 'Dictate' })).toBeEnabled({ timeout: 15_000 });

    // Nothing is sent to Matrix while /transcribe is still held open.
    expect(sentMessages).toEqual([]);

    // Resolve /transcribe now that we are in Room B.
    const sentText = 'Delivered to room A after switch.';
    releaseTranscribe(sentText);

    // Wait deterministically for the Matrix m.room.message PUT to land for Room A.
    await expect
      .poll(() => sentMessages.some((m) => m.roomId === roomAId && m.body === sentText), {
        timeout: 30_000,
      })
      .toBe(true);
    // Room B stays completely untouched.
    expect(sentMessages.filter((m) => m.roomId === roomBId)).toEqual([]);
    await expect(page.getByText(sentText)).toHaveCount(0);
    await expect(composer).not.toContainText(sentText);

    // Switch back to Room A and verify the dictated message arrived in Room A's timeline, not composer.
    await page.getByRole('link', { name: new RegExp(roomAName) }).click();
    await expect.poll(() => decodeURIComponent(page.url())).toContain(roomAId);
    await expect(page.getByText(sentText)).toBeVisible({ timeout: 30_000 });
    await expect(composer).not.toContainText(sentText);
  } finally {
    await context.close();
  }
});

test('Enter finishes and sends dictation once while reading the thread', async ({ browser }) => {
  test.skip(!(await disposableHomeserverIsUp()), 'needs the disposable homeserver (just hs-up)');
  test.slow();

  const user = await registerDisposableUser(`dict_enter_${RUN}`, PASSWORD);
  const { roomId, rootId, replyBody } = await createThreadFixture(HOMESERVER, user.accessToken, {
    name: `Thread dictation ${RUN}`,
    rootBody: 'Thread for dictation',
    replyBody: 'An existing reply to read',
  });
  const context = await browser.newContext({
    viewport: { width: 1600, height: 900 },
    serviceWorkers: 'block',
  });
  try {
    await context.grantPermissions(['microphone']);
    await context.addInitScript(installSpokenMicrophone, SPEECH_BASE64);
    await context.addInitScript(() =>
      localStorage.setItem('mindroom.threadColumn.layout', '"beside"')
    );
    await serveDictationApi(context, user, () => {});
    const page = await context.newPage();
    const sent: unknown[] = [];
    page.on('request', (request) => {
      if (
        request.method() === 'PUT' &&
        new URL(request.url()).pathname.includes('/send/m.room.message/')
      ) {
        sent.push(request.postDataJSON());
      }
    });
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: user.username,
      password: PASSWORD,
    });
    await page.goto(`/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(rootId)}`);

    const thread = page.getByTestId('thread-column');
    const composer = page.locator('[data-editable-name="RoomInput"]:visible');
    await expect(composer).toHaveCount(2, { timeout: 45_000 });
    await thread.getByRole('button', { name: 'Dictate', exact: true }).click({ timeout: 30_000 });
    const transcript = 'Ship the dictation feature today.';
    await expect(thread.getByTestId('dictation-preview')).toContainText(transcript, {
      timeout: 30_000,
    });

    await thread.getByText(replyBody, { exact: true }).click();
    await expect(
      thread.locator('[data-message-reading-row]').filter({ hasText: replyBody })
    ).toBeFocused();
    await page.keyboard.press('Shift+Enter');
    await expect(thread.getByRole('button', { name: 'Finish and send' })).toBeEnabled();
    await page.keyboard.press('Enter');

    await expect(thread.getByTestId('dictation-preview')).toHaveCount(0);
    await expect(thread.getByText(transcript, { exact: true })).toBeVisible();
    await expect
      .poll(() => sent)
      .toMatchObject([
        { body: transcript, 'm.relates_to': { rel_type: 'm.thread', event_id: rootId } },
      ]);
  } finally {
    await context.close();
  }
});

test('Enter in a thread with a failed dictation send leaves room dictation live', async ({
  browser,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), 'needs the disposable homeserver (just hs-up)');
  test.slow();

  const user = await registerDisposableUser(`dict_enter_blocked_${RUN}`, PASSWORD);
  const { roomId, rootId, replyBody } = await createThreadFixture(HOMESERVER, user.accessToken, {
    name: `Blocked thread dictation ${RUN}`,
    rootBody: 'Thread for a failed dictation send',
    replyBody: 'A reply in the blocked thread',
  });
  const context = await browser.newContext({
    viewport: { width: 1600, height: 900 },
    serviceWorkers: 'block',
  });
  try {
    await context.grantPermissions(['microphone']);
    await context.addInitScript(installSpokenMicrophone, SPEECH_BASE64);
    await context.addInitScript(() =>
      localStorage.setItem('mindroom.threadColumn.layout', '"beside"')
    );
    await serveDictationApi(context, user, () => {});
    const page = await context.newPage();
    const transcribeUrl = (url: URL) =>
      url.origin === MINDROOM_API && url.pathname === '/api/dictation/v1/transcribe';
    await page.route(transcribeUrl, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      await route.fulfill({ status: 400, headers: CORS, json: { error: 'Transcription failed' } });
    });
    let messageSends = 0;
    page.on('request', (request) => {
      if (
        request.method() === 'PUT' &&
        new URL(request.url()).pathname.includes('/send/m.room.message/')
      ) {
        messageSends += 1;
      }
    });
    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: user.username,
      password: PASSWORD,
    });
    await page.goto(`/home/${encodeURIComponent(roomId)}?threadId=${encodeURIComponent(rootId)}`);

    const thread = page.getByTestId('thread-column');
    const roomFooter = page.locator('[data-footer-of="room"]:visible');
    await Promise.all([
      page.waitForResponse(
        (response) => transcribeUrl(new URL(response.url())) && response.status() === 400,
        { timeout: 30_000 }
      ),
      thread.getByRole('button', { name: 'Dictate', exact: true }).click({ timeout: 30_000 }),
    ]);
    await thread.getByRole('button', { name: 'Finish and send' }).click();
    const retry = thread.getByRole('button', { name: 'Retry and send' });
    await expect(retry).toBeEnabled();
    await page.unroute(transcribeUrl);

    await roomFooter.getByRole('button', { name: 'Dictate', exact: true }).click();
    const roomFinish = roomFooter.getByRole('button', { name: 'Finish and send' });
    await expect(roomFinish).toBeEnabled();
    await expect(roomFooter.getByTestId('dictation-preview')).toContainText(
      'Ship the dictation feature today.',
      { timeout: 30_000 }
    );

    await thread.getByText(replyBody, { exact: true }).click();
    await expect(
      thread.locator('[data-message-reading-row]').filter({ hasText: replyBody })
    ).toBeFocused();
    await page.keyboard.press('Enter');

    await expect(roomFinish).toBeEnabled();
    await expect(retry).toBeEnabled();
    expect(messageSends).toBe(0);
  } finally {
    await context.close();
  }
});

test('cancels a hanging dictation send and sends the new composer draft instead', async ({
  browser,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), 'needs the disposable homeserver (just hs-up)');

  const user = await registerDisposableUser(`dict_cancel_${RUN}`, PASSWORD);
  const roomId = await createRoom(HOMESERVER, user.accessToken, { name: `Sample Room ${RUN}` });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
  });
  await context.grantPermissions(['microphone']);
  await context.addInitScript(installSpokenMicrophone, SPEECH_BASE64);

  try {
    let transcribeStarted = false;
    const hangingTranscript = new Promise<string>(() => undefined);
    await serveDictationApi(
      context,
      user,
      () => {
        transcribeStarted = true;
      },
      () => hangingTranscript
    );
    const page = await context.newPage();
    const sentMessages: string[] = [];
    page.on('request', (request) => {
      if (
        request.method() === 'PUT' &&
        new URL(request.url()).pathname.includes('/send/m.room.message/')
      ) {
        sentMessages.push((request.postDataJSON() as { body: string }).body);
      }
    });

    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: user.username,
      password: PASSWORD,
    });
    await page.goto(`/home/${encodeURIComponent(roomId)}`);
    const composer = page.locator('[data-editable-name="RoomInput"]');
    const mic = page.getByRole('button', { name: 'Dictate', exact: true });
    await expect(mic).toBeEnabled({ timeout: 30_000 });
    await mic.click();
    await expect.poll(() => transcribeStarted, { timeout: 30_000 }).toBe(true);
    await page.getByRole('button', { name: 'Finish and send' }).click();

    const sending = page.getByRole('status').filter({ hasText: 'Finishing and sending...' });
    await expect(sending).toBeVisible();
    const placeholder = 'Sample follow-up message';
    await composer.fill(placeholder);
    const send = page.getByRole('button', { name: 'Send message', exact: true });
    await expect(mic).toBeDisabled();
    await expect(send).toBeDisabled();
    await page.getByRole('button', { name: 'Cancel dictation', exact: true }).click();
    await expect(sending).toHaveCount(0);
    await expect(mic).toBeEnabled();
    await expect(send).toBeEnabled();
    await expect(composer).toHaveText(placeholder);
    expect(sentMessages).toEqual([]);

    await send.click();
    await expect(composer).not.toContainText(placeholder);
    await expect(page.getByText(placeholder, { exact: true })).toBeVisible();
    await expect.poll(() => sentMessages).toEqual([placeholder]);
  } finally {
    await context.close();
  }
});

test('discards short dictation immediately, confirms long dictation, and keeps dictation across rooms', async ({
  browser,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), 'needs the disposable homeserver (just hs-up)');

  test.setTimeout(120_000);
  const user = await registerDisposableUser(`dict_nav_${RUN}`, PASSWORD);
  const roomAName = `Room Alpha ${RUN}`;
  const roomBName = `Room Beta ${RUN}`;
  const roomAId = await createRoom(HOMESERVER, user.accessToken, { name: roomAName });
  const roomBId = await createRoom(HOMESERVER, user.accessToken, { name: roomBName });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
  });
  await context.grantPermissions(['microphone']);
  await context.addInitScript(installSpokenMicrophone, SPEECH_BASE64);

  const transcribeCalls: TranscribeRecord[] = [];
  const transcript = 'Cross room dictation works.';

  try {
    await serveDictationApi(
      context,
      user,
      (record) => transcribeCalls.push(record),
      async () => transcript
    );
    const page = await context.newPage();

    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: user.username,
      password: PASSWORD,
    });
    await page.goto(`/home/${encodeURIComponent(roomAId)}`);

    const composer = page.locator('[data-editable-name="RoomInput"]');
    await expect(composer).toBeVisible({ timeout: 60_000 });

    const dictateButton = page.getByRole('button', { name: 'Dictate' });
    await expect(dictateButton).toBeVisible({ timeout: 30_000 });
    const finishButton = page.getByRole('button', { name: 'Finish into composer' });
    const discardButton = page.getByRole('button', { name: 'Cancel dictation' });
    const confirmDialog = page.getByRole('dialog', { name: 'Discard dictation?' });
    await dictateButton.click();
    await expect(finishButton).toBeVisible({ timeout: 15_000 });
    await discardButton.click();
    await expect(finishButton).toHaveCount(0);
    await expect(confirmDialog).toHaveCount(0);

    await dictateButton.click();
    await expect(finishButton).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => transcribeCalls.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
    await expect(page.getByTestId('dictation-preview')).toContainText(transcript);

    // Open Settings: live capture indicator appears inside Settings with dictation status + timer.
    await page.keyboard.press('ControlOrMeta+,');
    const settings = page.getByRole('dialog', { name: 'Settings' });
    await expect(settings).toBeVisible({ timeout: 30_000 });
    const indicator = settings.getByTestId('live-dictation-indicator');
    await expect(indicator).toBeVisible();
    await expect(indicator).toHaveText(/^Dictating (?:0:[1-5]\d|[1-9]\d*:\d\d)$/, {
      timeout: 15_000,
    });

    // Discard asks for confirmation; cancelling keeps dictation live.
    await indicator.getByRole('button', { name: 'Discard dictation' }).click();
    await expect(confirmDialog).toBeVisible();
    await confirmDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(confirmDialog).toHaveCount(0);
    await expect(indicator).toBeVisible();

    // Close Settings, switch to Room B, and finish dictation into Room B's composer.
    await page.keyboard.press('Escape');
    await expect(settings).toHaveCount(0);
    await expect(page.getByTestId('live-dictation-indicator')).toHaveCount(0);

    await page.getByRole('link', { name: new RegExp(roomBName) }).click();
    await expect.poll(() => decodeURIComponent(page.url())).toContain(roomBId);
    await expect(finishButton).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('dictation-preview')).toContainText(transcript);

    await finishButton.click();
    await expect(finishButton).toHaveCount(0, { timeout: 15_000 });
    await expect(composer).toContainText(transcript);

    // Confirming the discard of a long capture erases it, but keeps the editor's text.
    await dictateButton.click();
    await expect(page.getByText(/^0:[1-5]\d$/)).toBeVisible({ timeout: 20_000 });
    await discardButton.click();
    await confirmDialog.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect(confirmDialog).toHaveCount(0);
    await expect(finishButton).toHaveCount(0);
    await expect(composer).toContainText(transcript);
  } finally {
    await context.close();
  }
});

test('recovers paused dictation with preview text after browser reload and inserts on Finish', async ({
  browser,
}) => {
  test.skip(!(await disposableHomeserverIsUp()), 'needs the disposable homeserver (just hs-up)');

  const user = await registerDisposableUser(`dict_reload_${RUN}`, PASSWORD);
  const roomId = await createRoom(HOMESERVER, user.accessToken, { name: `Room Reload ${RUN}` });

  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    serviceWorkers: 'block',
  });
  await context.grantPermissions(['microphone']);
  await context.addInitScript(installSpokenMicrophone, SPEECH_BASE64);

  const transcribeCalls: TranscribeRecord[] = [];
  const transcript = 'Survived browser reload.';

  try {
    await serveDictationApi(
      context,
      user,
      (record) => transcribeCalls.push(record),
      async () => transcript
    );
    const page = await context.newPage();

    await loginWithPassword(page, {
      homeserver: HOMESERVER,
      username: user.username,
      password: PASSWORD,
    });
    await page.goto(`/home/${encodeURIComponent(roomId)}`);

    const composer = page.locator('[data-editable-name="RoomInput"]');
    await expect(composer).toBeVisible({ timeout: 60_000 });

    const dictateButton = page.getByRole('button', { name: 'Dictate' });
    await expect(dictateButton).toBeVisible({ timeout: 30_000 });
    await dictateButton.click();

    const finishButton = page.getByRole('button', { name: 'Finish into composer' });
    await expect(finishButton).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => transcribeCalls.length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
    await expect(page.getByTestId('dictation-preview')).toContainText(transcript);

    // Wait for the completed transcript checkpoint to flush to IndexedDB before reloading.
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              new Promise<boolean>((resolve) => {
                const req = indexedDB.open('mindroom-voice-journal', 1);
                req.onerror = () => resolve(false);
                req.onsuccess = () => {
                  const db = req.result;
                  if (!db.objectStoreNames.contains('recordings')) {
                    db.close();
                    resolve(false);
                    return;
                  }
                  const tx = db.transaction('recordings', 'readonly');
                  const all = tx.objectStore('recordings').getAll();
                  all.onerror = () => {
                    db.close();
                    resolve(false);
                  };
                  all.onsuccess = () => {
                    const rows = all.result as Array<{
                      kind?: string;
                      segments?: Array<{ status?: string }>;
                    }>;
                    db.close();
                    resolve(
                      rows.some(
                        (row) =>
                          row.kind === 'dictation' &&
                          row.segments?.some((seg) => seg.status === 'completed')
                      )
                    );
                  };
                };
              })
          ),
        { timeout: 15_000 }
      )
      .toBe(true);

    await page.reload();
    await expect(composer).toBeVisible({ timeout: 60_000 });

    // Dictation recovers paused with "Recovered · ..." and preserves the transcribed preview.
    await expect(page.getByText(/Recovered · \d+:\d{2}/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('button', { name: 'Resume dictation' })).toBeVisible();
    await expect(page.getByTestId('dictation-preview')).toContainText(transcript);

    await finishButton.click();
    await expect(finishButton).toHaveCount(0, { timeout: 15_000 });
    await expect(composer).toContainText(transcript);
  } finally {
    await context.close();
  }
});
