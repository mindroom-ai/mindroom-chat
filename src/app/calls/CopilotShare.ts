import { RoomEvent, Track, type LocalTrackPublication } from 'livekit-client';
import { ClientEvent, RoomStateEvent } from 'matrix-js-sdk';
import type { ReceivedToDeviceMessage } from 'matrix-js-sdk/lib/sync-accumulator';
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api';
import {
  isCurrentModelRuntime,
  parseOlmToDeviceResponse,
  signedModelDevices,
  type ModelRuntime,
} from '../matrix/runtimeDeviceTrust';
import type { CopilotCaptureBridge, CopilotCaptureMode } from '../lib/desktopBridge';
import type { LiveShare } from '../lib/liveDesktop';
import { desktopBridge } from '../lib/nativeShell';
import { AgentCameraCapture } from './AgentCameraCapture';
import { admitsCamera, agentShareBinding } from './agentShareBinding';
import {
  parseScreenReply,
  sendScreenConsent,
  visualTrackSid,
  type ScreenConsent,
} from './callKeyProvider';

export type VisualSource = 'window' | 'display' | 'camera';

export type CopilotStatus =
  | 'selecting'
  | 'publishing'
  | 'permission'
  | 'unavailable'
  | 'no-windows'
  | 'unverified'
  | 'protected'
  | 'agent'
  | 'camera-unavailable'
  | 'camera-stopped'
  | 'live-unconfirmed'
  | 'stopped';

const pickerFailure = (code: string | boolean) => {
  if (code === 'live-timeout') return 'live-unconfirmed';
  return code === 'no-windows' || code === 'unverified' ? code : 'unavailable';
};

type Options = Parameters<typeof agentShareBinding>[0] & {
  capture?: CopilotCaptureBridge;
  encrypted: boolean;
  pinScreenPeer: (device: string) => void;
  publishing: (mode: CopilotCaptureMode, source?: VisualSource) => void;
  preview: (stream: MediaStream | undefined, facingMode?: string) => void;
  started: (binding: LiveShare) => void;
  ended: (reason?: CopilotStatus) => void;
};

type ManualFrames = { requestFrame?: () => void };

/** One locally approved source, one existing MatrixRTC media room and one generated track. */
export class CopilotShare {
  private closed = false;
  private stamp?: string;
  private id?: string;
  private consent?: ScreenConsent;
  private nativeVideoSelected = false;
  private publication?: LocalTrackPublication;
  private runtime?: ModelRuntime;
  private readiness: 'waiting' | 'checking' | 'verified' = 'waiting';
  private consentSent = false;
  private ack: 'waiting' | 'checking' | 'verified' = 'waiting';
  private deadline = Infinity;
  private startupFailure: 'agent' | 'live-unconfirmed' = 'agent';
  private timeout?: number;
  private retry?: number;
  private timer?: number;
  private unsubscribe?: () => void;
  private shellOff?: () => void;
  private readonly canvas = document.createElement('canvas');
  private output?: { track: MediaStreamTrack; requestFrame: () => void };
  private camera?: AgentCameraCapture;
  private wholeDisplay = false;
  private lastImage?: string;
  private drawnAt = -Infinity;

  constructor(private readonly options: Options) {}

  check = (): boolean => {
    if (this.closed) return false;
    if (performance.now() >= this.deadline) {
      this.stop(this.startupFailure);
      return false;
    }
    const pub = this.publication;
    const source = this.trackSource;
    const track = this.output?.track;
    try {
      const pair = agentShareBinding(this.options);
      if (
        pair &&
        pair !== 'waiting' &&
        pair.stamp === this.stamp &&
        // Recheck the hint until authenticated readiness takes over.
        (this.camera
          ? admitsCamera(pair)
          : !this.nativeVideoSelected || this.readiness === 'verified' || pair.peer.nativeVideo) &&
        (!pub ||
          (pub.isEncrypted === this.options.encrypted &&
            !pub.isMuted &&
            pub.track?.mediaStreamTrack === track &&
            track?.readyState === 'live' &&
            !track.muted &&
            visualTrackSid.test(pub.trackSid) &&
            (!this.consent || pub.trackSid === this.consent.trackSid) &&
            pub.source === source &&
            pub.trackName === this.trackName &&
            this.options.media.localParticipant.getTrackPublication(source) === pub))
      )
        return true;
    } catch {
      /* A torn-down Matrix session is not an audience. */
    }
    this.stop('unavailable');
    return false;
  };

  private lost = () => this.stop('unavailable');
  private encryptionChanged = (enabled: boolean) => {
    if (enabled !== this.options.encrypted) this.lost();
  };

  private devicesChanged = (users: string[]) => {
    if (users.includes(this.options.agent)) this.lost();
  };

  private trustChanged = (user: string) => {
    if (user === this.options.agent) this.lost();
  };

  private get trackSource() {
    return this.camera ? Track.Source.Camera : Track.Source.ScreenShare;
  }

  private get trackName() {
    return `mindroom.${this.camera ? 'camera' : 'screen'}.v1:${this.id ?? ''}`;
  }

  private async pickScreen(offered: boolean) {
    const { capture, agent, encrypted } = this.options;
    if (!capture) return undefined;
    this.unsubscribe = capture.onStop((id, reason) => {
      if (this.id === id) this.stop(reason ? pickerFailure(reason) : undefined);
    });
    const picker = await capture.start({
      agentId: agent,
      mediaE2EE: encrypted,
      ...(offered && { nativeVideo: true }),
    });
    if (!picker.ok) {
      this.stop(picker.code === 'SCREEN_PERMISSION' ? 'permission' : 'unavailable');
      return undefined;
    }
    if (this.closed) {
      void capture.stop(picker.value).catch(() => undefined);
      return undefined;
    }
    this.id = picker.value;
    const selected = await capture.ready(this.id);
    if (!selected.ok) {
      this.stop(pickerFailure(selected.code));
      return undefined;
    }
    const value = selected.value;
    const mode = typeof value === 'object' ? value.mode : value === true ? 'stills' : value;
    const kind = typeof value === 'object' ? value.kind : undefined;
    if (mode === false) this.stop();
    else if (
      (mode !== 'stills' && (mode !== 'openai_live_video' || !offered)) ||
      (kind !== undefined && kind !== 'window' && kind !== 'display')
    )
      this.lost();
    else return { mode, kind };
    return undefined;
  }

  async switchCamera(selection: MediaTrackConstraints) {
    if (!this.camera || !this.check()) return undefined;
    const { facingMode } = selection;
    const exact =
      typeof facingMode === 'object' && 'exact' in facingMode ? facingMode.exact : undefined;
    const requested = exact === 'user' || exact === 'environment' ? exact : undefined;
    // A browser can silently ignore a constraint it does not support.
    if (requested && navigator.mediaDevices?.getSupportedConstraints?.().facingMode !== true)
      return this.stop('camera-unavailable');
    const stream = await this.camera.open(selection);
    if (!stream || !this.check()) return undefined;
    const settings = stream.getVideoTracks()[0]?.getSettings();
    const actual = settings?.facingMode;
    if (requested && actual !== undefined && actual !== requested)
      return this.stop('camera-unavailable');
    this.options.preview(stream, actual ?? requested);
    return settings;
  }

  private prepareCanvas() {
    const { canvas } = this;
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
    track.addEventListener('ended', this.lost);
    return (this.output = { track, requestFrame: receiver.requestFrame.bind(receiver) });
  }

  async start(cameraSelection?: MediaTrackConstraints) {
    const { mx, room, media, agent, capture, encrypted } = this.options;
    try {
      const pair = agentShareBinding(this.options);
      if (pair === 'waiting') return this.stop();
      if (
        !pair ||
        media.localParticipant.isScreenShareEnabled ||
        media.localParticipant.isCameraEnabled ||
        (cameraSelection && !admitsCamera(pair))
      )
        return this.lost();
      this.options.pinScreenPeer(pair.peer.deviceId);
      this.stamp = pair.stamp;
      mx.on(ClientEvent.Sync, this.check);
      room.on(RoomStateEvent.Events, this.check);
      room.on(RoomStateEvent.Members, this.check);
      media.on(RoomEvent.TrackPublished, this.check);
      media.on(RoomEvent.TrackUnpublished, this.check);
      media.on(RoomEvent.SignalReconnecting, this.lost);
      media.on(RoomEvent.ParticipantEncryptionStatusChanged, this.encryptionChanged);
      this.shellOff = desktopBridge()?.onShellEvent((event) => {
        if (event.type === 'window-hidden' || event.type === 'window-backgrounded') this.stop();
      });
      let mode: CopilotCaptureMode;
      let kind: VisualSource | undefined;
      if (cameraSelection) {
        if (!this.prepareCanvas()) return this.stop('camera-unavailable');
        this.camera = new AgentCameraCapture(() => this.stop('camera-unavailable'));
        await this.switchCamera(cameraSelection);
        if (!this.check()) return;
        this.id = crypto.randomUUID();
        mode = 'openai_live_video';
        kind = 'camera';
      } else {
        const selected = await this.pickScreen(
          capture?.nativeVideo === true && pair.peer.nativeVideo === true
        );
        if (!selected) return;
        ({ mode, kind } = selected);
      }
      this.wholeDisplay = kind === 'display';
      this.nativeVideoSelected = mode === 'openai_live_video';
      if (!this.id || !this.check()) return;
      this.deadline = performance.now() + 15_000;
      if (this.nativeVideoSelected) this.startupFailure = 'live-unconfirmed';
      this.timeout = window.setTimeout(() => this.stop(this.startupFailure), 15_000);
      this.options.publishing(mode, kind);
      // Discovering a previously untracked agent can itself emit device and trust updates.
      // Pin the signed device, then recheck it under the listeners before publishing.
      const devices = await signedModelDevices(mx, [agent]).catch(() => []);
      if (!this.check()) return;
      this.runtime = devices.find((device) => device.deviceId === pair.peer.deviceId);
      if (!this.runtime) return this.stop('agent');
      mx.on(CryptoEvent.DevicesUpdated, this.devicesChanged);
      mx.on(CryptoEvent.UserTrustStatusChanged, this.trustChanged);
      if (!(await isCurrentModelRuntime(mx, this.runtime))) return this.stop('agent');
      if (!this.check()) return;
      // No capture until Olm Start is sent; live viewing also needs the agent's
      // authenticated readiness before we can request pixels from the helper.
      const video = (this.output ?? this.prepareCanvas())?.track;
      if (!video) return this.lost();
      const publication = await media.localParticipant.publishTrack(video, {
        source: this.trackSource,
        name: this.trackName,
        videoCodec: 'h264',
        backupCodec: false,
        simulcast: false,
        [this.camera ? 'videoEncoding' : 'screenShareEncoding']: {
          maxBitrate: 1_500_000,
          maxFramerate: 5,
        },
      });
      if (this.closed) {
        this.unpublish(publication);
        return;
      }
      this.publication = publication;
      if (!this.check()) return;
      const consent = {
        roomId: room.roomId,
        deviceId: pair.device,
        mediaE2EE: encrypted,
        shareId: this.id,
        trackSid: publication.trackSid,
        to: { userId: agent, deviceId: pair.peer.deviceId },
        active: true,
      };
      this.consent =
        mode === 'openai_live_video'
          ? { ...consent, mode, ...(this.camera && { source: 'camera' }) }
          : consent;
      mx.on(ClientEvent.ReceivedToDeviceMessage, this.onReply);
      await this.sendConsent();
      if (this.check()) {
        this.consentSent = true;
        this.pull();
      }
    } catch {
      this.lost();
    }
  }

  // A call membership may precede the agent's vision handler. Retransmit the
  // identical tuple, never a new approval, serially until the first sample.
  private sendConsent = async () => {
    const current = () => this.ack === 'waiting' && this.check();
    if (!this.consent || !current()) return;
    try {
      await sendScreenConsent(this.options.mx, this.consent, current);
      if (current()) this.retry = window.setTimeout(() => void this.sendConsent(), 2000);
    } catch {
      if (current()) this.stop('agent');
    }
  };

  private onReply = (event: ReceivedToDeviceMessage) => {
    const { consent, runtime } = this;
    if (!consent || !runtime) return;
    const { mode } = consent;
    const ready = !!mode && event.message.type === 'io.mindroom.screen_share_ready.v2';
    const reply = parseOlmToDeviceResponse(
      event,
      ready
        ? 'io.mindroom.screen_share_ready.v2'
        : mode
          ? 'io.mindroom.screen_share_ack.v2'
          : 'io.mindroom.screen_share_ack.v1',
      (data) => parseScreenReply(data, consent, ready),
      { requireSenderDevice: true }
    );
    if (!reply?.matchRuntime([runtime])) return;
    // A pinned refusal revokes the tuple even if the track is already gone.
    if (reply.response === false)
      return this.stop(this.deadline === Infinity ? 'agent' : this.startupFailure);
    if (!this.check()) return;
    if (ready) {
      if (this.readiness !== 'waiting') return;
      this.readiness = 'checking';
    } else {
      // A live acknowledgement is for a sample, never permission to start capture.
      if (this.ack !== 'waiting' || (mode && !this.canPull())) return;
      this.ack = 'checking';
      window.clearTimeout(this.retry);
    }
    void isCurrentModelRuntime(this.options.mx, runtime)
      .then((valid) => {
        if (!valid) return this.stop('agent');
        if (!this.check()) return;
        if (ready) {
          this.readiness = 'verified';
          this.pull();
        } else {
          this.ack = 'verified';
          if (this.drawnAt !== -Infinity) this.activate(consent);
        }
      })
      .catch(this.lost);
  };

  private activate(consent: ScreenConsent) {
    this.deadline = Infinity;
    window.clearTimeout(this.timeout);
    this.options.started({
      shareId: consent.shareId,
      trackSid: consent.trackSid,
      agentUserId: consent.to.userId,
      agentDeviceId: consent.to.deviceId,
    });
  }

  private canPull() {
    return this.consentSent && (!this.consent?.mode || this.readiness === 'verified');
  }

  private pull = () => {
    if (!this.canPull() || !this.check()) return;
    const start = performance.now();
    this.draw(start)
      .then(() => {
        if (!this.closed)
          this.timer = window.setTimeout(this.pull, Math.max(0, start + 250 - performance.now()));
      })
      .catch(this.lost);
  };

  private async draw(start: number) {
    const { capture } = this.options;
    const { output, consent, canvas } = this;
    if (!output || !consent) return this.lost();
    const { requestFrame } = output;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return this.lost();
    if (this.camera) {
      if (this.camera.draw(canvas, ctx)) this.frameDrawn(requestFrame, consent);
      return;
    }
    if (!capture) return this.lost();
    const reply = await capture.frame(consent.shareId);
    if (!reply.ok || !this.check()) return this.lost();
    if (!reply.value) {
      if (consent.mode) return this.stop('protected');
      ctx.fillStyle = '#111827';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      requestFrame();
      // A slate is not a fresh observation. Revoke now, not after delivery.
      return this.stop('protected');
    }
    if (
      reply.value === this.lastImage &&
      !this.options.media.localParticipant.isSpeaking &&
      performance.now() - this.drawnAt < 1000
    )
      return;
    const bytes = Uint8Array.from(atob(reply.value), (ch) => ch.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    try {
      if (
        !this.check() ||
        performance.now() - start >= 2000 ||
        image.width > 1280 ||
        image.height > (this.wholeDisplay ? 720 : 1280)
      )
        return this.lost();
      if (canvas.width !== image.width || canvas.height !== image.height) {
        canvas.width = image.width;
        canvas.height = image.height;
      }
      ctx.drawImage(image, 0, 0);
      this.lastImage = reply.value;
      this.frameDrawn(requestFrame, consent);
    } finally {
      image.close();
    }
  }

  private frameDrawn(requestFrame: () => void, consent: ScreenConsent) {
    requestFrame();
    const first = this.drawnAt === -Infinity;
    this.drawnAt = performance.now();
    if (first && this.ack === 'verified') this.activate(consent);
  }

  private unpublish(pub: LocalTrackPublication) {
    if (pub.track)
      void this.options.media.localParticipant.unpublishTrack(pub.track).catch(() => undefined);
  }

  stop(reason?: CopilotStatus) {
    if (this.closed) return;
    this.closed = true;
    const { mx, room, media, capture, ended } = this.options;
    window.clearTimeout(this.timer);
    window.clearTimeout(this.retry);
    window.clearTimeout(this.timeout);
    const track = this.output?.track;
    this.output = undefined;
    track?.removeEventListener('ended', this.lost);
    track?.stop();
    this.camera?.stop();
    this.lastImage = undefined;
    this.canvas.width = 0;
    this.unsubscribe?.();
    this.shellOff?.();
    mx.off(ClientEvent.Sync, this.check);
    mx.off(ClientEvent.ReceivedToDeviceMessage, this.onReply);
    mx.off(CryptoEvent.DevicesUpdated, this.devicesChanged);
    mx.off(CryptoEvent.UserTrustStatusChanged, this.trustChanged);
    room.off(RoomStateEvent.Events, this.check);
    room.off(RoomStateEvent.Members, this.check);
    media.off(RoomEvent.TrackPublished, this.check);
    media.off(RoomEvent.TrackUnpublished, this.check);
    media.off(RoomEvent.SignalReconnecting, this.lost);
    media.off(RoomEvent.ParticipantEncryptionStatusChanged, this.encryptionChanged);
    if (this.id && !this.camera) void capture?.stop(this.id).catch(() => undefined);
    if (this.publication) this.unpublish(this.publication);
    if (this.consent)
      void sendScreenConsent(mx, { ...this.consent, active: false }).catch(() => undefined);
    ended(reason);
  }
}
