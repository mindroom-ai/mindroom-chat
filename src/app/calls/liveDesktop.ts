import {
  ConnectionState,
  DataPacket_Kind,
  Encryption_Type,
  RoomEvent,
  Track,
  type Room,
  type RoomEventCallbacks,
} from 'livekit-client';
import {
  LIVE_NOT_STARTED,
  LIVE_OPEN_TIMEOUT_MS,
  isLivePacket,
  liveCallRequest,
  type LiveRequest,
  type LiveShare,
} from '../lib/liveDesktop';
import { desktopBridge } from '../lib/nativeShell';
import { activeMemberships, membershipIdentity } from './callMemberships';
import type { RoomCall } from './RoomCall';

const TOPIC = 'mindroom.desktop.live.v1';
const decode = (data: Uint8Array, shareId: string) => {
  if (data.byteLength > 12800) return undefined;
  try {
    const msg: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    if (
      typeof msg === 'object' &&
      msg !== null &&
      Object.keys(msg).length === 3 &&
      'v' in msg &&
      msg.v === 1 &&
      'share_id' in msg &&
      msg.share_id === shareId &&
      'packet' in msg &&
      isLivePacket(msg.packet)
    )
      return msg.packet;
  } catch {
    // Invalid UTF-8 and JSON are not packets.
  }
  return undefined;
};

export type LiveState = 'connecting' | 'on' | 'stopping' | 'unconfirmed' | 'stopped';

/** A single protected publication. No second room, generic share or alternate transport. */
export function startLiveDesktop(
  call: RoomCall,
  media: Room,
  share: LiveShare,
  update: (state: LiveState | undefined) => void
) {
  const ipc = desktopBridge()?.liveDesktop;
  const { mx, session } = call;
  const { shareId, agentUserId, agentDeviceId, trackSid } = share;
  const open = liveCallRequest('open', mx, call.room.roomId, share);
  if (!ipc || !open) return undefined;
  const { userId, deviceId, roomId } = open;
  const identity = membershipIdentity({ userId: agentUserId, deviceId: agentDeviceId });
  const peer = media.remoteParticipants.get(identity);
  const local = media.localParticipant;
  const track = local.getTrackPublication(Track.Source.ScreenShare);
  const roster = () => {
    const members = activeMemberships(session);
    if (members.length !== 2 || members.some((m) => m.screenOnly)) return undefined;
    const self = members.find((m) => m.userId === userId && m.deviceId === deviceId);
    const agent = members.find((m) => m.userId === agentUserId && m.deviceId === agentDeviceId);
    return self && agent ? `${self.createdTs}/${agent.createdTs}` : undefined;
  };
  const membership = roster();
  const current = () => {
    const { phase, copilotShare } = call.getState();
    return (
      phase === 'connected' &&
      call.room.roomId === roomId &&
      session.isJoined() &&
      mx.getUserId() === userId &&
      mx.getDeviceId() === deviceId &&
      agentUserId !== userId &&
      copilotShare?.shareId === shareId &&
      copilotShare.trackSid === trackSid &&
      copilotShare.agentUserId === agentUserId &&
      copilotShare.agentDeviceId === agentDeviceId &&
      membership &&
      membership === roster() &&
      media.state === ConnectionState.Connected &&
      local.identity === call.identity &&
      media.remoteParticipants.size === 1 &&
      media.remoteParticipants.get(identity) === peer &&
      peer?.identity === identity &&
      call.matchesShareMedia(media, peer) &&
      local.getTrackPublication(Track.Source.ScreenShare) === track &&
      track?.trackSid === trackSid &&
      track.trackName === `mindroom.screen.v1:${shareId}` &&
      track.isEncrypted === call.encrypted &&
      !track.isMuted &&
      track.track?.mediaStreamTrack.readyState === 'live'
    );
  };
  if (!current()) return undefined;

  let closed = false;
  let pending = 0;
  const finish = (state?: 'stopped' | 'stopping') => {
    if (closed) return;
    closed = true;
    clearTimeout(startup);
    unsubscribe();
    unlisten();
    media.off(RoomEvent.DataReceived, receive);
    update(state);
  };
  const stop = () => {
    if (closed) return;
    finish('stopping');
    // Main bounds the helper close. Its reply belongs to this attempt even after capture ends.
    void ipc
      .request({ kind: 'stop', shareId })
      .catch(() => undefined)
      .then((result) => {
        const live = call.getState().liveDesktop;
        if (live?.shareId === shareId && live.state === 'stopping')
          update(result?.ok ? 'stopped' : 'unconfirmed');
      });
  };
  const check = () => {
    if (!closed && !current()) stop();
    return !closed;
  };
  const request = async (msg: LiveRequest) => {
    if (!check()) return;
    if (++pending > 18) {
      stop();
      return;
    }
    try {
      const result = await ipc.request(msg);
      if (!result.ok) {
        if (msg.kind === 'open' && result.code === LIVE_NOT_STARTED) finish();
        else stop();
      } else if (check() && msg.kind === 'open') {
        clearTimeout(startup);
        update('on');
      }
    } catch {
      stop();
    } finally {
      pending -= 1;
    }
  };
  const receive: RoomEventCallbacks['dataReceived'] = (
    data,
    from,
    kind,
    topic,
    encryption,
    sender
  ) => {
    // Only the outer LiveKit layer follows the call mode. The paired helper and agent
    // independently encrypt and authenticate commands and replies in both modes.
    if (
      topic !== TOPIC ||
      kind !== DataPacket_Kind.RELIABLE ||
      encryption !== (call.encrypted ? Encryption_Type.GCM : Encryption_Type.NONE) ||
      from !== peer ||
      sender !== identity ||
      !check()
    )
      return;
    const packet = decode(data, shareId);
    if (packet) void request({ kind: 'packet', shareId, packet });
  };
  const startup = window.setTimeout(() => stop(), LIVE_OPEN_TIMEOUT_MS);
  const unsubscribe = call.subscribe(check);
  const unlisten = ipc.listen((event) => {
    if (event.shareId !== shareId || !check()) return;
    const { packet } = event;
    if (!isLivePacket(packet)) {
      if (event.closed === true) finish('stopped');
      else stop();
      return;
    }
    const data = new TextEncoder().encode(JSON.stringify({ v: 1, share_id: shareId, packet }));
    void local
      .publishData(data, { reliable: true, destinationIdentities: [identity], topic: TOPIC })
      .then(() => request({ kind: 'ack', shareId }))
      .catch(() => stop());
  });
  media.on(RoomEvent.DataReceived, receive);
  update('connecting');
  void request(open);
  return { stop, check };
}
