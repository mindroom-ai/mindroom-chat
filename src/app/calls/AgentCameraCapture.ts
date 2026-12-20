import { recordDeepTraceEvent } from '../diagnostics/deepTrace';

// Below the server's 3-second freshness cutoff, with time for frame cadence and transport.
const INTERRUPTION_MS = 2000;
type Interruption = { deadline: number; timer: number; frame?: number };
export type CameraLoss = 'ended' | 'input_error' | 'muted' | 'timeout' | 'hidden';

/** Local capture only. CopilotShare owns the canvas, consent, publication and frame clock. */
export class AgentCameraCapture {
  private readonly video = document.createElement('video');
  private stream?: MediaStream;
  private closed = false;
  private opening = false;
  private timeout?: number;
  private interruption?: Interruption;

  constructor(
    private readonly lost: (reason: CameraLoss) => void,
    private readonly mayInterrupt: () => boolean
  ) {
    this.video.playsInline = true;
    this.video.muted = true;
    this.video.autoplay = true;
    this.video.addEventListener('error', this.inputError);
  }

  private inputError = () => this.lost('input_error');
  private ended = () => this.lost('ended');

  private mute = () => {
    if (
      this.opening ||
      !this.mayInterrupt() ||
      typeof this.video.requestVideoFrameCallback !== 'function'
    )
      return this.lost('muted');
    if (document.visibilityState !== 'visible') return this.lost('hidden');
    if (this.interruption) {
      if (this.checkInterruption()) this.cancelRecovery(this.interruption);
      return; // A second mute invalidates the frame request, not the original deadline.
    }
    const pause: Interruption = {
      deadline: performance.now() + INTERRUPTION_MS,
      timer: window.setTimeout(() => {
        if (this.interruption === pause) this.lost('timeout');
      }, INTERRUPTION_MS),
    };
    this.interruption = pause;
    recordDeepTraceEvent('calls.agent_camera.interrupted');
  };

  private unmute = () => {
    const { interruption, video } = this;
    const track = this.stream?.getVideoTracks()[0];
    if (!interruption || !track || !this.checkInterruption() || track.muted) return;
    const unmutedAt = performance.now();
    this.cancelRecovery(interruption);
    const waitForFrame = () => {
      const frame = video.requestVideoFrameCallback((_now, { captureTime, presentationTime }) => {
        if (this.interruption !== interruption || interruption.frame !== frame) return;
        if (!this.checkInterruption()) return;
        if (track.readyState !== 'live') return this.ended();
        if (track.muted) return;
        // A queued pre-unmute frame can be presented afterward. Require a source timestamp.
        if (
          captureTime === undefined ||
          !(unmutedAt < captureTime && captureTime <= presentationTime)
        )
          return waitForFrame();
        this.clearInterruption();
        recordDeepTraceEvent('calls.agent_camera.recovered');
      });
      interruption.frame = frame;
    };
    waitForFrame();
  };

  private checkInterruption(): boolean {
    if (!this.interruption) return true;
    if (document.visibilityState !== 'visible') this.lost('hidden');
    else if (performance.now() >= this.interruption.deadline) this.lost('timeout');
    else return true;
    return false;
  }

  private cancelRecovery(interruption: Interruption) {
    const { frame } = interruption;
    interruption.frame = undefined;
    if (frame !== undefined) this.video.cancelVideoFrameCallback?.(frame);
  }

  private clearInterruption() {
    const { interruption } = this;
    if (!interruption) return;
    this.interruption = undefined;
    window.clearTimeout(interruption.timer);
    this.cancelRecovery(interruption);
  }

  async open(selection: MediaTrackConstraints, strictFacing = false) {
    if (this.opening || this.closed || !this.checkInterruption()) return undefined;
    const { facingMode } = selection;
    const exact =
      typeof facingMode === 'object' && 'exact' in facingMode ? facingMode.exact : undefined;
    const requested = exact === 'user' || exact === 'environment' ? exact : undefined;
    // A browser can silently ignore a constraint it does not support.
    if (requested && navigator.mediaDevices?.getSupportedConstraints?.().facingMode !== true) {
      this.inputError();
      return undefined;
    }
    this.opening = true;
    this.timeout = window.setTimeout(() => this.lost('timeout'), this.stream ? 15_000 : 60_000);
    try {
      // Some phones can only open one camera at a time. No new pixels until the swap is ready.
      this.release();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: selection });
      const [track] = stream.getVideoTracks();
      if (this.closed || !track || track.readyState !== 'live') {
        stream.getTracks().forEach((input) => input.stop());
        if (!this.closed) this.inputError();
        return undefined;
      }
      this.stream = stream;
      track.addEventListener('ended', this.ended);
      track.addEventListener('mute', this.mute);
      track.addEventListener('unmute', this.unmute);
      this.video.srcObject = stream;
      await this.video.play();
      if (this.closed) return undefined;
      const settings = track.getSettings();
      const actual = settings.facingMode;
      if (requested && (strictFacing || actual !== undefined) && actual !== requested) {
        this.inputError();
        return undefined;
      }
      return { stream, settings, facing: actual ?? requested };
    } catch {
      if (!this.closed) this.inputError();
      return undefined;
    } finally {
      window.clearTimeout(this.timeout);
      this.opening = false;
    }
  }

  /** Called only after verified Ready. Bounds both landscape and portrait without cropping. */
  draw(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D): boolean {
    const { video, interruption, stream } = this;
    if (interruption) {
      this.checkInterruption();
      return false;
    }
    if (this.opening || !stream) return false;
    if (this.mayInterrupt()) {
      const [track] = stream.getVideoTracks();
      if (track?.muted) {
        // A replacement track can arrive muted before its listeners are attached.
        if (track.readyState === 'live') this.mute();
        else this.ended();
        return false;
      }
    }
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return false;
    const { videoWidth, videoHeight } = video;
    if (!videoWidth || !videoHeight) return false;
    const scale = Math.min(1, 1280 / videoWidth, 720 / videoHeight);
    const even = (extent: number) => Math.max(2, 2 * Math.floor((extent * scale) / 2));
    const width = even(videoWidth);
    const height = even(videoHeight);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.drawImage(video, 0, 0, width, height);
    return true;
  }

  private release() {
    this.clearInterruption();
    this.stream?.getTracks().forEach((track) => {
      track.removeEventListener('ended', this.ended);
      track.removeEventListener('mute', this.mute);
      track.removeEventListener('unmute', this.unmute);
      track.stop();
    });
    this.stream = undefined;
    this.video.srcObject = null;
  }

  stop() {
    this.closed = true;
    window.clearTimeout(this.timeout);
    this.video.removeEventListener('error', this.inputError);
    this.release();
  }
}
