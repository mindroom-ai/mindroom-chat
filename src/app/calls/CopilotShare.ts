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
import { abortDeadline } from '../lib/combineAbortSignals';
import type { CopilotCaptureBridge, CopilotCaptureMode } from '../lib/desktopBridge';
import type { LiveShare } from '../lib/liveDesktop';
import { desktopBridge } from '../lib/nativeShell';
import { AgentCameraCapture, type CameraLoss } from './AgentCameraCapture';
import { AgentScreenSender, type AgentScreenOptions } from './AgentScreenSender';
import { AgentVideoCanvas, matchesAgentCanvas, publishAgentCanvas } from './AgentVideoCanvas';
import { membershipIdentity } from './callMemberships';
import type { IosScreenSource } from './nativeScreenShare';
import { admitsAgentVisual, agentShareBinding } from './agentShareBinding';
import {
  cameraStartRetryDelay,
  parseScreenReply,
  sendCallKey,
  sendScreenConsent,
  validMediaKeyIndex,
  visualTrackSid,
  type ScreenConsent,
} from './callKeyProvider';

export type VisualSource = 'window' | 'display' | 'camera' | IosScreenSource;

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
  | 'camera-paused'
  | 'live-unconfirmed'
  | 'stopped';

const CONSENT_STARTUP_MS = 15_000;

const pickerFailure = (code: string | boolean) => {
  if (code === 'live-timeout') return 'live-unconfirmed';
  return code === 'no-windows' || code === 'unverified' ? code : 'unavailable';
};

export type ShareEndCause =
  CameraLoss | 'binding_or_publication' | 'peer_refusal' | 'stop' | 'hidden';

export type CopilotShareOptions = Parameters<typeof agentShareBinding>[0] & {
  capture?: CopilotCaptureBridge;
  ios?: AgentScreenOptions;
  nativeCamera?: { runtime: ModelRuntime; current: () => boolean; denied: () => void };
  encrypted: boolean;
  pinScreenPeer: (device: string) => void;
  publishing: (mode: CopilotCaptureMode, source?: VisualSource) => void;
  preview: (stream: MediaStream | undefined, facingMode?: string) => void;
  started: (binding: LiveShare) => void;
  ended: (reason?: CopilotStatus, cause?: ShareEndCause) => void;
};

/** One locally approved source, one existing MatrixRTC media room and one generated track. */
export class CopilotShare {
  private closed = false;
  private stamp?: string;
  private id?: string;
  private consent?: ScreenConsent;
  private nativeVideoSelected = false;
  private publication?: LocalTrackPublication;
  private sender?: AgentScreenSender;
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
  private output?: AgentVideoCanvas;
  private camera?: AgentCameraCapture;
  private wholeDisplay = false;
  private sourceAdmission: 'waiting' | 'admitting' | 'admitted' = 'waiting';

  private sending?: Promise<void>;
  private readonly nativeStart?: AbortController;
  released?: Promise<unknown>;

  constructor(private readonly options: CopilotShareOptions) {
    if (options.nativeCamera) this.nativeStart = new AbortController();
  }

  check = (): boolean => {
    if (this.closed || (this.options.nativeCamera && !this.options.nativeCamera.current()))
      return false;
    if (performance.now() >= this.deadline) {
      this.stop(this.startupFailure, 'timeout');
      return false;
    }
    const pub = this.publication;
    try {
      const pair = this.options.nativeCamera
        ? undefined
        : agentShareBinding({ ...this.options, iosPublisher: this.sender?.binding });
      if (
        (this.options.nativeCamera ||
          (pair &&
            pair !== 'waiting' &&
            pair.stamp === this.stamp &&
            // Recheck the hint until authenticated readiness takes over.
            (this.camera
              ? admitsAgentVisual(pair, 'nativeCamera')
              : this.sender
                ? admitsAgentVisual(pair, 'nativeIosScreen')
                : !this.nativeVideoSelected ||
                  this.readiness === 'verified' ||
                  pair.peer.nativeVideo))) &&
        (!this.sender ||
          !this.sender.binding.trackSid ||
          !this.consent ||
          this.sender.binding.trackSid === this.consent.trackSid) &&
        (!pub ||
          matchesAgentCanvas(
            this.options.media.localParticipant,
            pub,
            this.output?.track,
            this.trackSource,
            this.trackName,
            this.options.encrypted,
            this.consent?.trackSid
          ))
      )
        return true;
    } catch {
      /* A torn-down Matrix session is not an audience. */
    }
    this.stop('unavailable');
    return false;
  };

  private watchAudience(operation: 'on' | 'off') {
    const { mx, room, media } = this.options;
    mx[operation](ClientEvent.Sync, this.check);
    room[operation](RoomStateEvent.Events, this.check);
    room[operation](RoomStateEvent.Members, this.check);
    media[operation](RoomEvent.TrackPublished, this.check);
    media[operation](RoomEvent.TrackUnpublished, this.check);
    media[operation](RoomEvent.SignalReconnecting, this.lost);
    media[operation](RoomEvent.ParticipantEncryptionStatusChanged, this.encryptionChanged);
  }

  private lost = () => this.stop('unavailable');
  private hidden = () => this.stop(undefined, 'hidden');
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
    const selected = await this.camera.open(selection);
    if (!selected || !this.check()) return undefined;
    this.options.preview(selected.stream, selected.facing);
    return selected.settings;
  }

  private prepareCanvas() {
    const output = AgentVideoCanvas.open();
    output?.track.addEventListener('ended', this.lost);
    return (this.output = output);
  }

  get iosPublisherIdentity() {
    return this.sender?.binding.identity;
  }

  visibilityChanged(hidden: boolean) {
    if (hidden && !this.sender?.binding.backgroundApproved) this.hidden();
    else if (this.check() && !hidden) this.sender?.renew(this.lost);
  }

  async start(cameraSelection?: MediaTrackConstraints) {
    const { mx, room, media, agent, capture, encrypted, ios, nativeCamera } = this.options;
    try {
      const pair = agentShareBinding(this.options);
      if (pair === 'waiting') return this.stop(undefined, 'binding_or_publication');
      if (
        !pair ||
        media.localParticipant.isScreenShareEnabled ||
        media.localParticipant.isCameraEnabled ||
        (nativeCamera && media.localParticipant.getTrackPublication(Track.Source.Camera)) ||
        (cameraSelection && !admitsAgentVisual(pair, 'nativeCamera')) ||
        (ios && !admitsAgentVisual(pair, 'nativeIosScreen'))
      )
        return this.lost();
      this.options.pinScreenPeer(pair.peer.deviceId);
      this.stamp = pair.stamp;
      if (!nativeCamera) {
        this.watchAudience('on');
        if (ios) window.addEventListener('pagehide', this.lost);
        this.shellOff = desktopBridge()?.onShellEvent((event) => {
          if (event.type === 'window-hidden' || event.type === 'window-backgrounded') this.hidden();
        });
      }
      let mode: CopilotCaptureMode;
      let kind: VisualSource | undefined;
      if (ios) {
        this.id = crypto.randomUUID();
        this.sender = new AgentScreenSender(this.id, media.localParticipant.identity, encrypted);
        mode = 'openai_live_video';
        kind = ios.source;
      } else if (cameraSelection) {
        if (!this.prepareCanvas()) return this.stop('camera-unavailable');
        this.camera = new AgentCameraCapture((cause) => {
          if (cause === 'permission' && nativeCamera) nativeCamera.denied();
          else if (!nativeCamera || this.check()) this.stop('camera-unavailable', cause);
        }, !!nativeCamera);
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
      if (this.nativeVideoSelected) this.startupFailure = 'live-unconfirmed';
      this.setDeadline(ios ? 60_000 : CONSENT_STARTUP_MS);
      this.options.publishing(mode, kind);
      // Discovering a previously untracked agent can itself emit device and trust updates.
      // Pin the signed device, then recheck it under the listeners before publishing.
      if (nativeCamera) this.runtime = nativeCamera.runtime;
      else {
        const devices = await signedModelDevices(mx, [agent]).catch(() => []);
        if (!this.check()) return;
        this.runtime = devices.find((device) => device.deviceId === pair.peer.deviceId);
        if (!this.runtime) return this.stop('agent');
        mx.on(CryptoEvent.DevicesUpdated, this.devicesChanged);
        mx.on(CryptoEvent.UserTrustStatusChanged, this.trustChanged);
      }
      if (!(await isCurrentModelRuntime(mx, this.runtime))) return this.stop('agent');
      if (!this.check()) return;
      const trackSid =
        ios && this.sender
          ? await this.sender.start(
              mx,
              room.roomId,
              pair.device,
              membershipIdentity(pair.peer),
              ios,
              this.check,
              (cancelled) => this.stop(cancelled ? undefined : 'unavailable')
            )
          : await this.publishCanvas();
      if (!this.check()) return;
      if (!trackSid || !visualTrackSid.test(trackSid)) return this.lost();
      if (ios) this.setDeadline(CONSENT_STARTUP_MS);
      const consent = {
        roomId: room.roomId,
        deviceId: pair.device,
        mediaE2EE: encrypted,
        shareId: this.id,
        trackSid,
        to: { userId: agent, deviceId: pair.peer.deviceId },
        active: true,
      };
      const request: ScreenConsent =
        mode === 'openai_live_video'
          ? {
              ...consent,
              mode,
              source: ios?.source ?? (this.camera ? 'camera' : undefined),
              ...(ios?.parentKey && { parentKeyIndex: ios.parentKey.index }),
            }
          : consent;
      // An undelivered Start does not consume the peer confirmation window.
      if (nativeCamera) this.setDeadline(Infinity);
      await this.sendConsent(request);
    } catch {
      this.lost();
    }
  }

  private setDeadline(ms: number) {
    window.clearTimeout(this.timeout);
    this.deadline = performance.now() + ms;
    if (ms === Infinity) return;
    this.timeout = window.setTimeout(() => {
      if (this.options.nativeCamera) this.check();
      else this.stop(this.startupFailure, 'timeout');
    }, ms);
  }

  private async publishCanvas() {
    // A blank manual canvas can announce a SID before any consent-owned pixels exist.
    const video = (this.output ?? this.prepareCanvas())?.track;
    if (!video) return undefined;
    const publication = await publishAgentCanvas(
      this.options.media.localParticipant,
      video,
      this.trackSource,
      this.trackName
    );
    if (this.closed) {
      const release = this.unpublish(publication);
      if (this.options.nativeCamera) await release;
      return undefined;
    }
    this.publication = publication;
    return publication.trackSid;
  }

  // A call membership may precede the agent's vision handler. Retransmit the
  // identical tuple, never a new approval, serially until the first sample.
  private async sendConsent(consent: ScreenConsent, backoff = 2000) {
    const current = () => this.ack === 'waiting' && this.check();
    const { mx, media, ios, encrypted } = this.options;
    if (!current()) return;
    let retryIn = 2000;
    const delivery = this.nativeStart && abortDeadline(5000, this.nativeStart.signal);
    try {
      if (ios && encrypted && this.readiness === 'waiting') {
        const { runtime } = this;
        const { parentKey } = ios;
        if (
          !runtime ||
          !parentKey ||
          !validMediaKeyIndex(parentKey.index) ||
          !(await isCurrentModelRuntime(mx, runtime))
        )
          return this.stop('agent');
        // A key sent before the agent reconciles a renewed caller membership can be dropped.
        // Retry the same key before Start, but only until the first matching Ready arrives.
        const keyCurrent = () => this.readiness === 'waiting' && current();
        if (keyCurrent()) {
          await sendCallKey(
            mx,
            {
              roomId: consent.roomId,
              memberId: media.localParticipant.identity,
              key: parentKey.key,
              keyIndex: parentKey.index,
              to: consent.to,
            },
            keyCurrent
          ).catch((error: unknown) => {
            if (keyCurrent()) throw error;
          });
        }
        if (!current()) return;
      }
      // Before first key delivery no Start has been attempted, so there is nothing to revoke.
      if (!this.consent) {
        this.consent = consent;
        mx.on(ClientEvent.ReceivedToDeviceMessage, this.onReply);
      }
      await (this.sending = delivery
        ? sendScreenConsent(mx, consent, current, delivery.signal)
        : sendScreenConsent(mx, consent, current));
      if (!this.consentSent && this.check()) this.confirmDelivery();
    } catch (error) {
      if (!current()) return;
      const base = this.consentSent ? retryIn : backoff;
      const delay = delivery && (delivery.expired() ? base : cameraStartRetryDelay(error, base));
      if (delay === undefined) return this.stop('agent');
      retryIn = delay;
    } finally {
      delivery?.stop();
    }
    const nextBackoff = Math.min(2 * backoff, 15_000);
    if (current())
      this.retry = window.setTimeout(() => void this.sendConsent(consent, nextBackoff), retryIn);
  }

  private confirmDelivery() {
    if (!this.consentSent && this.nativeStart) this.setDeadline(CONSENT_STARTUP_MS);
    this.consentSent = true;
    this.pull();
  }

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
      return this.stop(this.deadline === Infinity ? 'agent' : this.startupFailure, 'peer_refusal');
    if (!this.check()) return;
    if (ready) {
      if (this.readiness !== 'waiting') return;
      this.readiness = 'checking';
    } else {
      // A live acknowledgement is for a sample, never permission to start capture.
      if (
        this.ack !== 'waiting' ||
        (mode && !this.canPull()) ||
        ((this.sender || this.options.nativeCamera) && this.sourceAdmission === 'waiting')
      )
        return;
      this.ack = 'checking';
      window.clearTimeout(this.retry);
    }
    void isCurrentModelRuntime(this.options.mx, runtime)
      .then((valid) => {
        if (!valid) return this.stop('agent');
        if (!this.check()) return;
        if (ready) {
          this.readiness = 'verified';
          if (this.nativeStart) this.confirmDelivery();
          else this.pull();
        } else {
          this.ack = 'verified';
          this.maybeActivate();
        }
      })
      .catch(this.lost);
  };

  private maybeActivate() {
    const { consent } = this;
    if (
      !consent ||
      this.ack !== 'verified' ||
      this.sourceAdmission !== 'admitted' ||
      this.deadline === Infinity ||
      !this.check()
    )
      return;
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
    if (this.sender && this.consent) {
      if (this.sourceAdmission === 'waiting') {
        this.sourceAdmission = 'admitting';
        void this.sender
          .ready(this.consent.trackSid)
          .then(() => {
            if (!this.check()) return;
            this.sourceAdmission = 'admitted';
            this.maybeActivate();
          })
          .catch(this.lost);
      }
      return;
    }
    const start = performance.now();
    this.draw(start)
      .then(() => {
        if (!this.closed)
          this.timer = window.setTimeout(this.pull, Math.max(0, start + 250 - performance.now()));
      })
      .catch(this.lost);
  };

  private async draw(start: number) {
    const { consent, output, camera } = this;
    const { capture, media } = this.options;
    if (!consent || !output) return this.lost();
    const result = await output.draw({
      camera,
      capture,
      consent,
      wholeDisplay: this.wholeDisplay,
      current: this.check,
      speaking: () => media.localParticipant.isSpeaking,
      start,
    });
    if (result === 'unavailable' || !this.check()) return this.lost();
    if (result === 'protected') return this.stop('protected');
    if (result === 'drawn' && this.sourceAdmission === 'waiting') {
      this.sourceAdmission = 'admitted';
      this.maybeActivate();
    }
  }

  private unpublish(pub: LocalTrackPublication) {
    if (pub.track)
      return this.options.media.localParticipant.unpublishTrack(pub.track).catch(() => undefined);
    return undefined;
  }

  stop(reason?: CopilotStatus, cause?: ShareEndCause) {
    if (this.closed) return;
    this.closed = true;
    this.sender?.stop();
    const { mx, capture, ended } = this.options;
    window.clearTimeout(this.timer);
    window.clearTimeout(this.retry);
    window.clearTimeout(this.timeout);
    this.output?.track.removeEventListener('ended', this.lost);
    this.output?.stop();
    this.output = undefined;
    this.camera?.stop();
    this.unsubscribe?.();
    this.shellOff?.();
    if (!this.options.nativeCamera) this.watchAudience('off');
    mx.off(ClientEvent.ReceivedToDeviceMessage, this.onReply);
    mx.off(CryptoEvent.DevicesUpdated, this.devicesChanged);
    mx.off(CryptoEvent.UserTrustStatusChanged, this.trustChanged);
    window.removeEventListener('pagehide', this.lost);
    if (this.id && !this.camera && !this.sender) void capture?.stop(this.id).catch(() => undefined);
    const release = this.publication && this.unpublish(this.publication);
    const revoke = this.revokeConsent().catch(() => undefined);
    if (this.options.nativeCamera) this.released = Promise.all([release, revoke]);
    ended(reason, cause);
  }

  private async revokeConsent() {
    if (!this.consent) return;
    const { mx } = this.options;
    const { parentKeyIndex: _index, ...consent } = this.consent;
    const revoke = { ...consent, active: false };
    if (!this.nativeStart) return sendScreenConsent(mx, revoke);

    // Cancel Start before Stop so it cannot dispatch later from Olm or token refresh.
    // The agent tombstones Stop's exact tuple even if an already-dispatched Start is in flight.
    this.nativeStart.abort();
    await this.sending?.catch(() => undefined);
    const deadline = abortDeadline(3000);
    try {
      await sendScreenConsent(mx, revoke, undefined, deadline.signal);
    } finally {
      deadline.stop();
    }
  }
}
