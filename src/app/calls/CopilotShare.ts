import {
  ConnectionState,
  RoomEvent,
  Track,
  type LocalTrackPublication,
  type Room as MediaRoom,
  type RemoteParticipant,
} from 'livekit-client';
import {
  ClientEvent,
  RoomStateEvent,
  SyncState,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import type { MatrixRTCSession } from 'matrix-js-sdk/lib/matrixrtc';
import type { ReceivedToDeviceMessage } from 'matrix-js-sdk/lib/sync-accumulator';
import { CryptoEvent } from 'matrix-js-sdk/lib/crypto-api';
import { isRecord } from '../lib/isRecord';
import {
  isCurrentModelRuntime,
  parseOlmToDeviceResponse,
  signedModelDevices,
  type ModelRuntime,
} from '../matrix/runtimeDeviceTrust';
import type { CopilotCaptureBridge } from '../lib/desktopBridge';
import type { LiveShare } from '../lib/liveDesktop';
import { desktopBridge } from '../lib/nativeShell';
import { JoinRule, StateEvent } from '../matrix/types/room';
import { activeMemberships, membershipIdentity } from './callMemberships';
import { sendScreenConsent, type ScreenConsent } from './callKeyProvider';

export type CopilotStatus =
  | 'selecting'
  | 'publishing'
  | 'permission'
  | 'unavailable'
  | 'no-windows'
  | 'unverified'
  | 'protected'
  | 'agent'
  | 'live-unconfirmed'
  | 'stopped';

const pickerFailure = (code: string | boolean) => {
  if (code === 'live-timeout') return 'live-unconfirmed';
  return code === 'no-windows' || code === 'unverified' ? code : 'unavailable';
};

type Audience = {
  mx: MatrixClient;
  room: Room;
  session: MatrixRTCSession;
  media: MediaRoom;
  agent: string;
  pinnedDevice?: string;
  mediaReadiness: (peer?: RemoteParticipant) => boolean | 'waiting';
};

type Options = Audience & {
  capture: CopilotCaptureBridge;
  encrypted: boolean;
  pinScreenPeer: (device: string) => void;
  publishing: () => void;
  started: (binding: LiveShare) => void;
  ended: (reason?: CopilotStatus) => void;
};

/** Never infer the intended audience from display names, SFU metadata or folded call tiles. */
export function agentShareBinding({
  mx,
  room,
  session,
  media,
  agent,
  pinnedDevice,
  mediaReadiness,
}: Audience) {
  const me = mx.getSafeUserId();
  const device = mx.getDeviceId();
  const members = activeMemberships(session);
  const own = members.find((m) => m.userId === me && m.deviceId === device);
  const peer = members.find((m) => m.userId === agent);
  const event = room.currentState.getStateEvents(StateEvent.MindroomAgentCall, '');
  const call = event?.getContent();
  const rules = room.currentState.getStateEvents(StateEvent.RoomJoinRules, '')?.getContent();
  const agentMembership = room.getMember(agent)?.membership;
  const joined = room.getJoinedMemberCount();
  const awaitingInvite =
    agentMembership === 'invite' && joined === 1 && room.getInvitedMemberCount() === 1;
  if (
    document.hidden ||
    !mx.clientRunning ||
    mx.getSyncState() !== SyncState.Syncing ||
    mx.getRoom(room.roomId) !== room ||
    !room.isCallRoom() ||
    rules?.join_rule !== JoinRule.Invite ||
    event?.getSender() !== me ||
    call?.creator_user_id !== me ||
    call.agent_user_id !== agent ||
    call.version !== 1 ||
    room.getMyMembership() !== 'join' ||
    (!awaitingInvite && (agentMembership !== 'join' || joined !== 2)) ||
    !session.isJoined() ||
    !device ||
    members.length !== Number(!!own) + Number(!!peer) ||
    own?.screenOnly ||
    (peer && (!peer.deviceId || peer.deviceId !== pinnedDevice || peer.screenOnly)) ||
    me === agent ||
    media.state !== ConnectionState.Connected ||
    media.localParticipant.identity !== membershipIdentity({ userId: me, deviceId: device }) ||
    media.remoteParticipants.size > 1
  )
    return undefined;

  const [identity, remote] = media.remoteParticipants.entries().next().value ?? [];
  if (identity !== undefined) {
    const expected = membershipIdentity({ userId: agent, deviceId: pinnedDevice ?? '' });
    // Before the Matrix echo, a plausible SFU identity can only keep the picker waiting.
    const plausible =
      pinnedDevice === undefined
        ? identity.startsWith(expected) && identity.length > expected.length
        : identity === expected;
    if (!plausible || remote?.identity !== identity) return undefined;
  }
  const readiness = mediaReadiness(remote);
  if (!readiness) return undefined;
  if (awaitingInvite || readiness === 'waiting' || !own || !peer || !remote) return 'waiting';
  return {
    device,
    peer,
    stamp: JSON.stringify([me, device, own.createdTs, peer.deviceId, peer.createdTs]),
  };
}

/** One native approval, one existing MatrixRTC media room and one generated video track. */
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
  private track?: CanvasCaptureMediaStreamTrack;
  private readonly canvas = document.createElement('canvas');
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
    try {
      const pair = agentShareBinding(this.options);
      if (
        pair &&
        pair !== 'waiting' &&
        pair.stamp === this.stamp &&
        // Recheck the hint until authenticated readiness takes over.
        (!this.nativeVideoSelected || this.readiness === 'verified' || pair.peer.nativeVideo) &&
        (!pub ||
          (pub.isEncrypted === this.options.encrypted &&
            !pub.isMuted &&
            pub.track?.mediaStreamTrack === this.track &&
            this.track?.readyState === 'live' &&
            !this.track.muted &&
            pub.trackSid &&
            (!this.consent || pub.trackSid === this.consent.trackSid) &&
            pub.source === Track.Source.ScreenShare &&
            pub.trackName === `mindroom.screen.v1:${this.id}` &&
            this.options.media.localParticipant.getTrackPublication(Track.Source.ScreenShare) ===
              pub))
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

  async start() {
    const { mx, room, media, agent, capture, encrypted } = this.options;
    try {
      const pair = agentShareBinding(this.options);
      if (pair === 'waiting') return this.stop();
      if (!pair || media.localParticipant.isScreenShareEnabled) return this.lost();
      this.options.pinScreenPeer(pair.peer.deviceId);
      this.stamp = pair.stamp;
      mx.on(ClientEvent.Sync, this.check);
      room.on(RoomStateEvent.Events, this.check);
      room.on(RoomStateEvent.Members, this.check);
      media.on(RoomEvent.TrackPublished, this.check);
      media.on(RoomEvent.TrackUnpublished, this.check);
      media.on(RoomEvent.SignalReconnecting, this.lost);
      media.on(RoomEvent.ParticipantEncryptionStatusChanged, this.encryptionChanged);
      this.unsubscribe = capture.onStop((id, reason) => {
        if (this.id === id) this.stop(reason ? pickerFailure(reason) : undefined);
      });
      this.shellOff = desktopBridge()?.onShellEvent((event) => {
        if (event.type === 'window-hidden') this.stop();
      });
      const offered = capture.nativeVideo === true && pair.peer.nativeVideo === true;
      const picker = await capture.start({
        agentId: agent,
        mediaE2EE: encrypted,
        ...(offered && { nativeVideo: true }),
      });
      if (!picker.ok)
        return this.stop(picker.code === 'SCREEN_PERMISSION' ? 'permission' : 'unavailable');
      if (this.closed) {
        void capture.stop(picker.value).catch(() => undefined);
        return;
      }
      this.id = picker.value;
      const selected = await capture.ready(this.id);
      if (!selected.ok) return this.stop(pickerFailure(selected.code));
      if (selected.value === false) return this.stop();
      if (
        selected.value !== true &&
        selected.value !== 'stills' &&
        selected.value !== 'openai_live_video'
      )
        return this.lost();
      const mode = selected.value === 'openai_live_video' ? selected.value : undefined;
      if (mode && !offered) return this.lost();
      this.nativeVideoSelected = !!mode;
      if (!this.check()) return;
      this.deadline = performance.now() + 15_000;
      if (mode) this.startupFailure = 'live-unconfirmed';
      this.timeout = window.setTimeout(() => this.stop(this.startupFailure), 15_000);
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
      this.canvas.width = 1280;
      this.canvas.height = 720;
      // Create the drawing context before Chromium initializes its canvas track.
      if (!this.canvas.getContext('2d', { alpha: false })) return this.lost();
      const [video] = this.canvas.captureStream(0).getVideoTracks();
      if (!video) return this.lost();
      this.track = video as CanvasCaptureMediaStreamTrack;
      video.addEventListener('ended', this.lost);
      const publication = await media.localParticipant.publishTrack(video, {
        source: Track.Source.ScreenShare,
        name: `mindroom.screen.v1:${this.id}`,
        videoCodec: 'h264',
        backupCodec: false,
        simulcast: false,
        screenShareEncoding: { maxBitrate: 1_500_000, maxFramerate: 5 },
      });
      if (this.closed) {
        this.unpublish(publication);
        return;
      }
      this.publication = publication;
      if (!this.check()) return;
      this.consent = {
        roomId: room.roomId,
        deviceId: pair.device,
        mediaE2EE: encrypted,
        ...(mode && { mode }),
        shareId: this.id,
        trackSid: publication.trackSid,
        to: { userId: agent, deviceId: pair.peer.deviceId },
        active: true,
      };
      mx.on(ClientEvent.ReceivedToDeviceMessage, this.onReply);
      await this.sendConsent();
      if (this.check()) {
        this.consentSent = true;
        this.options.publishing();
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
      (data) =>
        isRecord(data) &&
        Object.keys(data).length === (mode ? 7 : 6) &&
        data.v === (mode ? 2 : 1) &&
        data.mode === mode &&
        data.room_id === consent.roomId &&
        data.device_id === runtime.deviceId &&
        data.share_id === consent.shareId &&
        data.track_sid === consent.trackSid &&
        (ready ? data.active === true : typeof data.active === 'boolean')
          ? data.active
          : undefined,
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
          if (this.lastImage) this.activate(consent);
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
    const { track, consent, canvas } = this;
    if (!track || !consent) return this.lost();
    const reply = await capture.frame(consent.shareId);
    if (!reply.ok || !this.check()) return this.lost();
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return this.lost();
    if (!reply.value) {
      if (consent.mode) return this.stop('protected');
      ctx.fillStyle = '#111827';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      track.requestFrame();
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
        image.height > 1280
      )
        return this.lost();
      if (canvas.width !== image.width || canvas.height !== image.height) {
        canvas.width = image.width;
        canvas.height = image.height;
      }
      ctx.drawImage(image, 0, 0);
      track.requestFrame();
      const first = !this.lastImage;
      this.lastImage = reply.value;
      this.drawnAt = performance.now();
      if (first && this.ack === 'verified') this.activate(consent);
    } finally {
      image.close();
    }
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
    this.track?.stop();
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
    if (this.id) void capture.stop(this.id).catch(() => undefined);
    ended(reason);
    if (this.publication) this.unpublish(this.publication);
    if (this.consent)
      void sendScreenConsent(mx, { ...this.consent, active: false }).catch(() => undefined);
  }
}
