export type CameraLoss = 'ended' | 'input_error' | 'muted' | 'busy' | 'permission' | 'timeout';

/** Local capture only. CopilotShare owns the canvas, consent, publication and frame clock. */
export class AgentCameraCapture {
  private readonly video = document.createElement('video');
  private stream?: MediaStream;
  private closed = false;
  private opening = false;
  private timeout?: number;
  acquiring?: Promise<MediaStream>;

  constructor(
    private readonly lost: (reason: CameraLoss) => void,
    private readonly nativeIos: boolean
  ) {
    this.video.playsInline = true;
    this.video.muted = true;
    this.video.autoplay = true;
    this.video.addEventListener('error', this.inputError);
  }

  private inputError = () => this.lost('input_error');
  private ended = () => this.lost('ended');

  private mute = () => this.lost('muted');

  async open(selection: MediaTrackConstraints) {
    if (this.opening || this.closed) return undefined;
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
    // A native permission sheet can hold getUserMedia while the app is inactive.
    if (!this.nativeIos)
      this.timeout = window.setTimeout(() => this.lost('timeout'), this.stream ? 15_000 : 60_000);
    try {
      // Some phones can only open one camera at a time. No new pixels until the swap is ready.
      this.release();
      const stream = await (this.acquiring = navigator.mediaDevices.getUserMedia({
        audio: false,
        video: selection,
      })).catch((error: unknown) => {
        const name = error instanceof DOMException ? error.name : undefined;
        if (this.nativeIos && (name === 'NotAllowedError' || name === 'SecurityError'))
          this.lost('permission');
        else if (!this.closed) {
          if (
            this.nativeIos &&
            (name === 'NotReadableError' || name === 'AbortError' || name === 'NotFoundError')
          )
            this.lost('busy');
          else this.inputError();
        }
        return undefined;
      });
      this.acquiring = undefined;
      if (!stream) return undefined;
      const [track] = stream.getVideoTracks();
      if (this.closed || !track || track.readyState !== 'live') {
        stream.getTracks().forEach((input) => input.stop());
        if (!this.closed) {
          if (track) this.ended();
          else this.inputError();
        }
        return undefined;
      }
      this.stream = stream;
      if (track.muted && this.nativeIos) {
        this.mute();
        return undefined;
      }
      track.addEventListener('ended', this.ended);
      track.addEventListener('mute', this.mute);
      this.video.srcObject = stream;
      await this.video.play();
      if (this.closed) return undefined;
      if (track.muted && this.nativeIos) {
        this.mute();
        return undefined;
      }
      const settings = track.getSettings();
      const actual = settings.facingMode;
      if (requested && (this.nativeIos || actual !== undefined) && actual !== requested) {
        this.inputError();
        return undefined;
      }
      return { stream, settings, facing: actual ?? requested };
    } catch {
      // play() can reject while an interruption is retiring the stream. It is not a permission decision.
      if (!this.closed) this.inputError();
      return undefined;
    } finally {
      window.clearTimeout(this.timeout);
      this.opening = false;
    }
  }

  /** Called only after verified Ready. Bounds both landscape and portrait without cropping. */
  draw(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D): boolean {
    const { video, stream } = this;
    if (this.opening || !stream) return false;
    if (this.nativeIos) {
      const track = stream.getVideoTracks()[0];
      if (track?.readyState !== 'live') {
        this.ended();
        return false;
      }
      if (track.muted) {
        this.mute();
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
    this.stream?.getTracks().forEach((track) => {
      track.removeEventListener('ended', this.ended);
      track.removeEventListener('mute', this.mute);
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
