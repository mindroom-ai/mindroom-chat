import { Track, type LocalParticipant, type LocalTrackPublication } from 'livekit-client';
import type { CopilotCaptureBridge } from '../lib/desktopBridge';
import type { AgentCameraCapture } from './AgentCameraCapture';
import { visualTrackSid, type ScreenConsent } from './callKeyProvider';

type ManualFrames = { requestFrame?: () => void };

/** A canvas publishes only frames explicitly pushed after consent; WebKit must support this too. */
function manualVideoTrack({ canvas }: { canvas: HTMLCanvasElement }) {
  canvas.width = 1280;
  canvas.height = 720;
  // Create the drawing context before Chromium initializes its canvas track.
  if (!canvas.getContext('2d', { alpha: false })) return undefined;
  const stream: (MediaStream & ManualFrames) | undefined = canvas.captureStream?.(0);
  const track: (MediaStreamTrack & ManualFrames) | undefined = stream?.getVideoTracks()[0];
  if (!track) return undefined;
  // Firefox exposes manual frame requests on the stream, not the track.
  const receiver = typeof track.requestFrame === 'function' ? track : stream;
  if (typeof receiver?.requestFrame !== 'function') {
    track.stop();
    return undefined;
  }
  return { track, requestFrame: receiver.requestFrame.bind(receiver) };
}

/** The existence of captureStream alone does not prove WKWebView supports manual frames. */
export function supportsManualVideo(): boolean {
  const canvas = document.createElement('canvas');
  try {
    const output = manualVideoTrack({ canvas });
    output?.track.stop();
    return output !== undefined;
  } catch {
    return false;
  } finally {
    canvas.width = 0;
  }
}

async function drawDesktopFrame(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  jpeg: string,
  fullDisplay: boolean,
  current: () => boolean
) {
  const bytes = Uint8Array.from(atob(jpeg), (ch) => ch.charCodeAt(0));
  const image = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
  try {
    if (!current() || image.width > 1280 || image.height > (fullDisplay ? 720 : 1280)) return false;
    if (canvas.width !== image.width || canvas.height !== image.height) {
      // eslint-disable-next-line no-param-reassign -- resize the backing store of the published track
      canvas.width = image.width;
      // eslint-disable-next-line no-param-reassign -- resize the backing store of the published track
      canvas.height = image.height;
    }
    ctx.drawImage(image, 0, 0);
    return true;
  } finally {
    image.close();
  }
}

/** Owns only the web-side image buffer and frame clock. Consent and routing stay outside it. */
export class AgentVideoCanvas {
  private lastImage?: string;
  private drawnAt = -Infinity;

  private constructor(
    private readonly canvas: HTMLCanvasElement,
    readonly track: MediaStreamTrack,
    private readonly requestFrame: () => void
  ) {}

  static open() {
    const canvas = document.createElement('canvas');
    const output = manualVideoTrack({ canvas });
    return output && new AgentVideoCanvas(canvas, output.track, output.requestFrame);
  }

  async draw({
    camera,
    capture,
    consent,
    wholeDisplay,
    current,
    speaking,
    start,
  }: {
    camera?: AgentCameraCapture;
    capture?: CopilotCaptureBridge;
    consent: ScreenConsent;
    wholeDisplay: boolean;
    current: () => boolean;
    speaking: () => boolean;
    start: number;
  }): Promise<'drawn' | 'unchanged' | 'protected' | 'unavailable'> {
    const { canvas } = this;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return 'unavailable';
    if (camera) {
      if (!camera.draw(canvas, ctx)) return 'unchanged';
    } else {
      const reply = await capture?.frame(consent.shareId);
      if (!reply?.ok || !current()) return 'unavailable';
      if (!reply.value) {
        if (!consent.mode) {
          ctx.fillStyle = '#111827';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          this.requestFrame();
        }
        // A slate is not a fresh observation. Revoke now, not after delivery.
        return 'protected';
      }
      if (reply.value === this.lastImage && !speaking() && performance.now() - this.drawnAt < 1000)
        return 'unchanged';
      if (
        !(await drawDesktopFrame(
          canvas,
          ctx,
          reply.value,
          wholeDisplay,
          () => current() && performance.now() - start < 2000
        )) ||
        !current()
      )
        return 'unavailable';
      this.lastImage = reply.value;
    }
    this.requestFrame();
    this.drawnAt = performance.now();
    return 'drawn';
  }

  stop() {
    this.track.stop();
    this.lastImage = undefined;
    this.canvas.width = 0;
  }
}

export function publishAgentCanvas(
  local: LocalParticipant,
  track: MediaStreamTrack,
  source: Track.Source,
  name: string
) {
  return local.publishTrack(track, {
    source,
    name,
    videoCodec: 'h264',
    backupCodec: false,
    simulcast: false,
    [source === Track.Source.Camera ? 'videoEncoding' : 'screenShareEncoding']: {
      maxBitrate: 1_500_000,
      maxFramerate: 5,
    },
  });
}

export function matchesAgentCanvas(
  local: LocalParticipant,
  pub: LocalTrackPublication,
  track: MediaStreamTrack | undefined,
  source: Track.Source,
  name: string,
  encrypted: boolean,
  sid: string | undefined
) {
  return (
    pub.isEncrypted === encrypted &&
    !pub.isMuted &&
    pub.track?.mediaStreamTrack === track &&
    track?.readyState === 'live' &&
    !track.muted &&
    visualTrackSid.test(pub.trackSid) &&
    (!sid || pub.trackSid === sid) &&
    pub.source === source &&
    pub.trackName === name &&
    local.getTrackPublication(source) === pub
  );
}
