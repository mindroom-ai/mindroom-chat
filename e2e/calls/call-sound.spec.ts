import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, matrixFetch } from '../helpers/matrix';

// Run with scripts/e2e-rtc.sh.
// Chromium supplies synthetic microphone input and mutes its output device.
test.use({
  launchOptions: {
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: [
      '--disable-features=IsolateSandboxedIframes',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--mute-audio',
    ],
  },
  trace: 'off',
  screenshot: 'off',
  video: 'off',
});

type ProbeWindow = typeof window & {
  playbackProbe: { allowed: boolean; unmutedStarts: number };
};

const installPlaybackProbe = () => {
  const probe = { allowed: false, unmutedStarts: 0 };
  (window as ProbeWindow).playbackProbe = probe;
  const { play } = HTMLMediaElement.prototype;
  HTMLMediaElement.prototype.play = function playMedia(this: HTMLMediaElement) {
    if (this instanceof HTMLAudioElement && this.srcObject instanceof MediaStream && !this.muted) {
      if (!probe.allowed)
        return Promise.reject(new DOMException('Autoplay blocked', 'NotAllowedError'));
      probe.unmutedStarts += 1;
    }
    return play.call(this);
  };
};

const openCall = async (
  browser: Browser,
  baseURL: string,
  user: DisposableUser,
  roomId: string,
  listener = false
) => {
  const context = await browser.newContext({ baseURL });
  if (listener) await context.addInitScript(installPlaybackProbe);
  const page = await context.newPage();
  await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  await page.locator('[data-room-call-button]').click({ timeout: 60_000 });
  const panel = page.getByTestId('call-panel');
  if (listener) {
    await panel.getByRole('button', { name: 'Turn Off Microphone', exact: true }).click();
  }
  await panel.getByRole('button', { name: 'Join', exact: true }).click();
  return { page, panel };
};

const CALL_AUDIO = '[data-call-audio] audio';

const playback = (page: Page) =>
  page.evaluate(
    (selector) =>
      Array.from(document.querySelectorAll<HTMLAudioElement>(selector), (element) => ({
        playing: !element.muted && !element.paused && element.volume > 0,
        time: element.currentTime,
      })),
    CALL_AUDIO
  );

const expectRemoteWaveform = async (page: Page) => {
  await page.bringToFront();
  // Check each frame so we can see the brief beeps from Chromium's fake microphone.
  await page.waitForFunction(
    () =>
      document.querySelector(
        '[data-call-voice-bars][data-audio-source="remote"][data-audio-active="true"]'
      ) !== null,
    undefined,
    { timeout: 15_000 }
  );
};

test.afterEach(async ({ browser }) => {
  await Promise.all(browser.contexts().map((context) => context.close()));
});

test('Sound Off stays silent through playback unlock and a new speaker', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  test.skip(!process.env.E2E_LIVEKIT_SERVICE_URL, 'needs scripts/e2e-rtc.sh');
  if (!baseURL) throw new Error('Expected the Chat server URL');
  const suffix = randomUUID().slice(0, 8);
  const [listener, first, second] = await Promise.all(
    ['listener', 'first', 'second'].map((role) =>
      registerDisposableUser(`${role}_${suffix}`, 'call-sound-test-password')
    )
  );
  if (!listener || !first || !second) throw new Error('Expected three disposable users');
  const { room_id: roomId } = await matrixFetch<{ room_id: string }>(HOMESERVER, '/createRoom', {
    method: 'POST',
    accessToken: listener.accessToken,
    body: JSON.stringify({
      name: 'Sound check',
      preset: 'private_chat',
      invite: [first.userId, second.userId],
      power_level_content_override: { events: { 'org.matrix.msc3401.call.member': 0 } },
    }),
  });
  await Promise.all(
    [first, second].map(({ accessToken }) => joinRoom(HOMESERVER, accessToken, roomId))
  );

  const { page, panel } = await openCall(browser, baseURL, listener, roomId, true);
  const { panel: firstPanel } = await openCall(browser, baseURL, first, roomId);
  const unlock = panel.getByRole('button', { name: 'Play sound', exact: true });
  const expectSilence = async () => {
    await expect(page.locator(CALL_AUDIO)).toHaveCount(0);
    expect(await page.evaluate(() => (window as ProbeWindow).playbackProbe.unmutedStarts)).toBe(0);
  };

  await expect(unlock).toBeVisible({ timeout: 60_000 });
  await panel.getByRole('button', { name: 'Turn Off Sound' }).click();
  await page.evaluate(() => {
    (window as ProbeWindow).playbackProbe.allowed = true;
  });
  await unlock.click();
  await expect(unlock).toBeHidden();
  await expectSilence();
  await expectRemoteWaveform(page);

  await firstPanel.getByRole('button', { name: 'Turn Off Microphone' }).click();
  await expect(firstPanel.getByRole('button', { name: 'Turn On Microphone' })).toBeVisible();
  await expect(panel.locator('[data-call-voice-bars]')).toHaveAttribute(
    'data-audio-source',
    'none'
  );
  await openCall(browser, baseURL, second, roomId);
  await expectRemoteWaveform(page);
  await expectSilence();

  await firstPanel.getByRole('button', { name: 'Turn On Microphone' }).click();
  await panel.getByRole('button', { name: 'Turn On Sound' }).click();
  await expect(page.locator(CALL_AUDIO)).toHaveCount(2);
  const before = await playback(page);
  await expect
    .poll(async () =>
      (await playback(page)).map(
        ({ playing, time }, index) => playing && time > (before[index]?.time ?? Infinity)
      )
    )
    .toEqual([true, true]);
});
