/** Local capture only. CopilotShare owns the canvas, consent, publication and frame clock. */
export class AgentCameraCapture {
  private readonly video = document.createElement('video');
  private stream?: MediaStream;
  private closed = false;
  private opening = false;
  private timeout?: number;

  constructor(private readonly lost: () => void) {
    this.video.playsInline = true;
    this.video.muted = true;
    this.video.autoplay = true;
    this.video.addEventListener('error', lost);
  }

  async open(selection: MediaTrackConstraints, strictFacing = false) {
    if (this.opening || this.closed) return undefined;
    const { facingMode } = selection;
    const exact =
      typeof facingMode === 'object' && 'exact' in facingMode ? facingMode.exact : undefined;
    const requested = exact === 'user' || exact === 'environment' ? exact : undefined;
    // A browser can silently ignore a constraint it does not support.
    if (requested && navigator.mediaDevices?.getSupportedConstraints?.().facingMode !== true) {
      this.lost();
      return undefined;
    }
    this.opening = true;
    this.timeout = window.setTimeout(this.lost, this.stream ? 15_000 : 60_000);
    try {
      // Some phones can only open one camera at a time. No new pixels until the swap is ready.
      this.release();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: selection });
      const [track] = stream.getVideoTracks();
      if (this.closed || !track || track.readyState !== 'live') {
        stream.getTracks().forEach((input) => input.stop());
        if (!this.closed) this.lost();
        return undefined;
      }
      this.stream = stream;
      track.addEventListener('ended', this.lost);
      track.addEventListener('mute', this.lost);
      this.video.srcObject = stream;
      await this.video.play();
      if (this.closed) return undefined;
      const settings = track.getSettings();
      const actual = settings.facingMode;
      if (requested && (strictFacing || actual !== undefined) && actual !== requested) {
        this.lost();
        return undefined;
      }
      return { stream, settings, facing: actual ?? requested };
    } catch {
      if (!this.closed) this.lost();
      return undefined;
    } finally {
      window.clearTimeout(this.timeout);
      this.opening = false;
    }
  }

  /** Called only after verified Ready. Bounds both landscape and portrait without cropping. */
  draw(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D): boolean {
    const { video } = this;
    if (this.opening || !this.stream || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA)
      return false;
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
      track.removeEventListener('ended', this.lost);
      track.removeEventListener('mute', this.lost);
      track.stop();
    });
    this.stream = undefined;
    this.video.srcObject = null;
  }

  stop() {
    this.closed = true;
    window.clearTimeout(this.timeout);
    this.video.removeEventListener('error', this.lost);
    this.release();
  }
}
