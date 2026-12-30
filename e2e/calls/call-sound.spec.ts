import { randomUUID } from 'node:crypto';
import { devices, expect, test, type Browser, type Page } from '@playwright/test';
import { loginWithPassword } from '../helpers/auth';
import {
  DISPOSABLE_HOMESERVER as HOMESERVER,
  registerDisposableUser,
  type DisposableUser,
} from '../helpers/disposableAccounts';
import { joinRoom, matrixFetch } from '../helpers/matrix';

// Run with scripts/e2e-rtc.sh. The only input is a synthetic test signal, and headless Chromium
// mutes its output device. No microphone, camera, or browser permissions are used.
test.use({
  launchOptions: {
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  },
  trace: 'off',
  screenshot: 'off',
  video: 'off',
});

type SoundProbe = {
  setHidden(hidden: boolean): void;
  allowPlayback(): void;
  inboundAudioTracks(): Promise<number>;
  detachedOutput(): boolean;
  restarts: number;
  unmutedStarts: number;
};
type ProbeWindow = typeof window & {
  soundProbe: SoundProbe;
  setSyntheticSignal(frequency: number, gain?: number): void;
};

const installSyntheticMedia = (listener: boolean) => {
  let frequency = 500;
  let amplitude = 0.1;
  const inputs: { signal: OscillatorNode; gain: GainNode }[] = [];
  (window as ProbeWindow).setSyntheticSignal = (hz, level = 0.1) => {
    frequency = hz;
    amplitude = level;
    inputs.forEach(({ signal, gain }) => {
      signal.frequency.value = frequency;
      gain.gain.value = amplitude;
    });
  };
  navigator.mediaDevices.enumerateDevices = async () => [];
  navigator.mediaDevices.getUserMedia = async (constraints) => {
    if (!constraints?.audio || constraints.video)
      throw new Error('Only synthetic audio is allowed');
    const audio = new AudioContext();
    const input = audio.createMediaStreamDestination();
    const signal = audio.createOscillator();
    const gain = audio.createGain();
    signal.frequency.value = frequency;
    gain.gain.value = amplitude;
    inputs.push({ signal, gain });
    signal.connect(gain).connect(input);
    signal.start();
    await audio.resume();
    return input.stream;
  };

  if (!listener) return;
  const receivers = new Set<RTCRtpReceiver>();
  const played = new Set<HTMLAudioElement>();
  window.RTCPeerConnection = class extends RTCPeerConnection {
    constructor(config?: RTCConfiguration) {
      super(config);
      this.addEventListener('track', ({ track, receiver }) => {
        if (track.kind === 'audio') receivers.add(receiver);
      });
    }
  };
  let hidden = false;
  let blocked = true;
  const probe: SoundProbe = {
    setHidden(value) {
      hidden = value;
      document.dispatchEvent(new Event('visibilitychange'));
    },
    allowPlayback() {
      blocked = false;
    },
    async inboundAudioTracks() {
      // Observe receipt independently of whether Chat attached a playback element.
      const receiving = await Promise.all(
        [...receivers].map(async (receiver) => {
          const reports = await receiver.getStats();
          return [...reports.values()].some(
            (report: RTCInboundRtpStreamStats) =>
              report.type === 'inbound-rtp' && (report.packetsReceived ?? 0) > 0
          );
        })
      );
      return receiving.filter(Boolean).length;
    },
    detachedOutput() {
      return [...played].some(
        (element) => !element.isConnected && !element.paused && !element.muted && element.volume > 0
      );
    },
    restarts: 0,
    unmutedStarts: 0,
  };
  (window as ProbeWindow).soundProbe = probe;
  Object.defineProperty(document, 'hidden', { get: () => hidden });
  Object.defineProperty(document, 'visibilityState', {
    get: () => (hidden ? 'hidden' : 'visible'),
  });
  const { play } = HTMLMediaElement.prototype;
  HTMLMediaElement.prototype.play = function playMedia(this: HTMLMediaElement) {
    if (this instanceof HTMLAudioElement && this.srcObject instanceof MediaStream) {
      if (this.id === 'livekit-dummy-audio-el') {
        // LiveKit plays its silent iOS element on each startAudio call, even without attached peers.
        probe.restarts += 1;
      } else {
        played.add(this);
        if (!this.muted) {
          if (blocked)
            return Promise.reject(new DOMException('Autoplay blocked', 'NotAllowedError'));
          probe.unmutedStarts += 1;
        }
      }
    }
    return play.call(this);
  };
};

const openCall = async (
  browser: Browser,
  baseURL: string,
  user: DisposableUser,
  roomId: string,
  { listener = false, startMuted = listener }: { listener?: boolean; startMuted?: boolean } = {}
) => {
  const context = await browser.newContext({
    baseURL,
    ...(listener && { userAgent: devices['iPhone 13'].userAgent }),
  });
  await context.addInitScript(installSyntheticMedia, listener);
  const page = await context.newPage();
  await loginWithPassword(page, { homeserver: HOMESERVER, ...user });
  await page.goto(`/home/${encodeURIComponent(roomId)}/`);
  await page.locator('[data-room-call-button]').click({ timeout: 60_000 });
  const panel = page.getByTestId('call-panel');
  if (startMuted) {
    await panel.getByRole('button', { name: 'Turn Off Microphone', exact: true }).click();
  }
  await panel.getByRole('button', { name: 'Join', exact: true }).click();
  return { page, panel };
};

const audioElements = (page: Page) => page.locator('[data-call-audio] audio');

const output = (page: Page) =>
  audioElements(page).evaluateAll((elements) =>
    elements.map((element) => {
      if (!(element instanceof HTMLAudioElement)) throw new Error('Expected audio');
      return { muted: element.muted, playing: !element.paused && element.volume > 0 };
    })
  );

// Sample the synthetic signal only from elements that are actually playing and not muted.
const playingSignal = (page: Page) =>
  page.evaluate(async () => {
    const elements = document.querySelectorAll<HTMLAudioElement>('[data-call-audio] audio');
    const context = new AudioContext();
    try {
      const meters = Array.from(elements).flatMap((element) => {
        if (
          element.muted ||
          element.paused ||
          !element.volume ||
          !(element.srcObject instanceof MediaStream)
        )
          return [];
        const analyser = context.createAnalyser();
        context.createMediaStreamSource(element.srcObject).connect(analyser);
        return [analyser];
      });
      if (!meters.length) return [];
      await context.resume();
      await new Promise((resolve) => setTimeout(resolve, 100));
      return meters.map((meter) => {
        const samples = new Float32Array(meter.fftSize);
        meter.getFloatTimeDomainData(samples);
        return samples.some((sample) => Math.abs(sample) > 0.01);
      });
    } finally {
      await context.close();
    }
  });

const probeState = (page: Page) =>
  page.evaluate(() => {
    const { restarts, unmutedStarts } = (window as ProbeWindow).soundProbe;
    return { restarts, unmutedStarts };
  });

test('Sound Off stays silent with a live remote waveform through unlock, tab return and another speaker', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(180_000);
  const service = process.env.E2E_LIVEKIT_SERVICE_URL;
  test.skip(!service, 'needs scripts/e2e-rtc.sh');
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

  const { page, panel } = await openCall(browser, baseURL, listener, roomId, { listener: true });
  const { page: firstPage } = await openCall(browser, baseURL, first, roomId);
  const unlock = panel.getByRole('button', { name: 'Play sound', exact: true });
  await expect(unlock).toBeVisible({ timeout: 60_000 });
  await panel.getByRole('button', { name: 'Turn Off Sound' }).click();
  const expectSilence = async (after: string) => {
    expect(
      (await output(page)).every(({ muted, playing }) => muted || !playing),
      after
    ).toBe(true);
    expect(await playingSignal(page), after).toEqual([]);
    expect((await probeState(page)).unmutedStarts, after).toBe(0);
    expect(
      await page.evaluate(() => (window as ProbeWindow).soundProbe.detachedOutput()),
      after
    ).toBe(false);
  };

  await page.evaluate(() => (window as ProbeWindow).soundProbe.allowPlayback());
  await unlock.click();
  await expect(unlock).toBeHidden();
  const inboundAudioTracks = () =>
    page.evaluate(() => (window as ProbeWindow).soundProbe.inboundAudioTracks());
  const remoteBars = panel.locator('[data-call-voice-bars][data-audio-source="remote"]');
  const expectRemoteBand = async (band: number, after: string) => {
    // A new dominant band proves the rendered FFT sampled new audio, not a stale active flag.
    await expect
      .poll(
        () =>
          remoteBars.evaluateAll(([bars]) => {
            if (!(bars instanceof HTMLElement) || bars.dataset.audioActive !== 'true') return -1;
            const scales = Array.from(
              bars.querySelectorAll<HTMLElement>('[data-call-voice-bar]'),
              (bar) => Number(bar.style.transform.match(/^scaleY\(([^)]+)\)$/)?.[1])
            );
            const peak = Math.max(...scales);
            return peak > 0.5 ? scales.indexOf(peak) : -1;
          }),
        { message: `Remote waveform ${after}`, timeout: 15_000 }
      )
      .toBe(band);
  };
  await expect.poll(inboundAudioTracks).toBe(1);
  await expectSilence('after Play sound');
  await firstPage.evaluate(() => (window as ProbeWindow).setSyntheticSignal(160));
  await expectRemoteBand(0, 'after Play sound with audio packets and no playback');
  await expectSilence('with the first remote waveform active');

  let { restarts } = await probeState(page);
  await page.evaluate(() => (window as ProbeWindow).soundProbe.setHidden(true));
  await firstPage.evaluate(() => (window as ProbeWindow).setSyntheticSignal(2500));
  await page.evaluate(() => (window as ProbeWindow).soundProbe.setHidden(false));
  await expect.poll(async () => (await probeState(page)).restarts).toBeGreaterThan(restarts);
  await expectRemoteBand(3, 'after the tab is visible again');
  await expectSilence('after the tab is visible again');

  ({ restarts } = await probeState(page));
  await panel.getByRole('button', { name: 'Turn On Microphone' }).click();
  await expect.poll(async () => (await probeState(page)).restarts).toBeGreaterThan(restarts);
  await expectSilence('after LiveKit acquired audio input');

  // Joining and publishing are separate: let the second speaker connect with their mic off.
  const { page: secondPage, panel: secondPanel } = await openCall(
    browser,
    baseURL,
    second,
    roomId,
    {
      startMuted: true,
    }
  );
  await expect(panel.locator('[data-call-tile][data-connected="true"]')).toHaveCount(3, {
    timeout: 60_000,
  });
  await expect.poll(inboundAudioTracks).toBe(1);
  await secondPage.evaluate(() => (window as ProbeWindow).setSyntheticSignal(900));
  await firstPage.evaluate(() => (window as ProbeWindow).setSyntheticSignal(2500, 0));
  await secondPanel.getByRole('button', { name: 'Turn On Microphone' }).click();
  await expect.poll(inboundAudioTracks, { timeout: 30_000 }).toBe(2);
  await expectSilence('after receiving audio from the new speaker');
  await expectRemoteBand(2, 'after receiving audio from the new speaker');
  await expectSilence('with the new remote waveform active');
  await firstPage.evaluate(() => (window as ProbeWindow).setSyntheticSignal(2500));
  await panel.getByRole('button', { name: 'Turn On Sound' }).click();
  await expect
    .poll(() => output(page))
    .toEqual([
      { muted: false, playing: true },
      { muted: false, playing: true },
    ]);
  await expect.poll(() => playingSignal(page)).toEqual([true, true]);
});
