import {
  ConnectionState,
  Track,
  type RemoteParticipant,
  type Room as MediaRoom,
  type TrackPublication,
} from 'livekit-client';
import { SyncState, type MatrixClient, type Room } from 'matrix-js-sdk';
import type { MatrixRTCSession } from 'matrix-js-sdk/lib/matrixrtc';
import { JoinRule, StateEvent } from '../matrix/types/room';
import { activeMemberships, membershipIdentity, type CallMember } from './callMemberships';
import { visualTrackSid } from './callKeyProvider';

export type IosPublisherBinding = {
  identity: string;
  trackName: string;
  trackSid?: string;
  encrypted: boolean;
  backgroundApproved: boolean;
};

type Audience = {
  mx: MatrixClient;
  room: Room;
  session: MatrixRTCSession;
  media?: MediaRoom;
  agent: string;
  pinnedDevice?: string;
  iosPublisher?: IosPublisherBinding;
  retainedCamera?: { peer: CallMember; rejoining: boolean };
  mediaReadiness: (peer?: RemoteParticipant) => boolean | 'waiting';
};

export const isShareDocumentHidden = () => document.hidden || document.visibilityState === 'hidden';

/** Never infer the intended audience from display names, SFU metadata or folded call tiles. */
export function agentShareBinding({
  mx,
  room,
  session,
  media,
  agent,
  pinnedDevice,
  iosPublisher,
  retainedCamera,
  mediaReadiness,
}: Audience) {
  const me = mx.getSafeUserId();
  const device = mx.getDeviceId();
  const members = activeMemberships(session);
  const own = members.find((m) => m.userId === me && m.deviceId === device);
  const peer = members.find((m) => m.userId === agent);
  const event = room.currentState.getStateEvents(StateEvent.MindroomAgentCall, '');
  const call = event?.getContent();
  const sync = mx.getSyncState();
  const joinedRtc = session.isJoined();
  const rules = room.currentState.getStateEvents(StateEvent.RoomJoinRules, '')?.getContent();
  const agentMembership = room.getMember(agent)?.membership;
  const joined = room.getJoinedMemberCount();
  const awaitingInvite =
    agentMembership === 'invite' && joined === 1 && room.getInvitedMemberCount() === 1;
  if (
    (isShareDocumentHidden() && !iosPublisher?.backgroundApproved && !retainedCamera) ||
    !mx.clientRunning ||
    (retainedCamera ? !sync || sync === SyncState.Stopped : sync !== SyncState.Syncing) ||
    mx.getRoom(room.roomId) !== room ||
    !room.isCallRoom() ||
    rules?.join_rule !== JoinRule.Invite ||
    event?.getSender() !== me ||
    call?.creator_user_id !== me ||
    call.agent_user_id !== agent ||
    call.version !== 1 ||
    room.getMyMembership() !== 'join' ||
    (!awaitingInvite && (agentMembership !== 'join' || joined !== 2)) ||
    (!joinedRtc && !retainedCamera?.rejoining) ||
    !device ||
    members.length !== Number(!!own) + Number(!!peer) ||
    own?.screenOnly ||
    (peer && (!peer.deviceId || peer.deviceId !== pinnedDevice || peer.screenOnly)) ||
    me === agent
  )
    return undefined;

  if (
    retainedCamera &&
    (awaitingInvite ||
      peer?.deviceId !== retainedCamera.peer.deviceId ||
      peer.createdTs !== retainedCamera.peer.createdTs ||
      !peer.nativeVideo ||
      !peer.nativeCamera)
  )
    return undefined;
  if (retainedCamera?.rejoining && (!joinedRtc || media?.state !== ConnectionState.Connected))
    return 'waiting';

  const reconnecting = media && mediaReconnecting(media);
  if (
    !media ||
    (media.state !== ConnectionState.Connected && !(retainedCamera && reconnecting)) ||
    media.localParticipant.identity !== membershipIdentity({ userId: me, deviceId: device })
  )
    return undefined;

  let remote: RemoteParticipant | undefined;
  let ownSenderSeen = false;
  const expected = membershipIdentity({ userId: agent, deviceId: pinnedDevice ?? '' });
  for (const [identity, participant] of media.remoteParticipants) {
    if (participant.identity !== identity) return undefined;
    if (iosPublisher && identity === iosPublisher.identity) {
      ownSenderSeen = true;
      // The native connection can join before publishing, and the publication event can race
      // our bridge reply. Lock its first observed SID and never allow another track or source.
      const tracks = [...participant.trackPublications.values()];
      const [track] = tracks;
      if (
        tracks.length > 1 ||
        (!track && iosPublisher.trackSid !== undefined) ||
        (track &&
          (track.kind !== Track.Kind.Video ||
            track.source !== Track.Source.ScreenShare ||
            track.isEncrypted !== iosPublisher.encrypted ||
            track.isMuted ||
            !visualTrackSid.test(track.trackSid) ||
            track.trackName !== iosPublisher.trackName ||
            (iosPublisher.trackSid !== undefined && track.trackSid !== iosPublisher.trackSid)))
      )
        return undefined;
      if (track) iosPublisher.trackSid ??= track.trackSid;
    } else {
      const plausible =
        pinnedDevice === undefined
          ? identity.startsWith(expected) && identity.length > expected.length
          : identity === expected;
      if (!plausible || remote) return undefined;
      remote = participant;
    }
  }
  if (iosPublisher) {
    if (iosPublisher.trackSid && !ownSenderSeen) return undefined;
    const voiceOnly = (tracks: ReadonlyMap<string, TrackPublication>) =>
      tracks.size <= 1 &&
      [...tracks.values()].every(
        (p) => p.kind === Track.Kind.Audio && p.source === Track.Source.Microphone
      );
    if (
      !voiceOnly(media.localParticipant.trackPublications) ||
      (remote && !voiceOnly(remote.trackPublications))
    )
      return undefined;
  }
  const readiness = mediaReadiness(remote);
  if (!readiness) return undefined;
  if (retainedCamera && (reconnecting || sync !== SyncState.Syncing)) return 'waiting';
  // MatrixRTC can republish the caller on the same media; only a publication pins its stamp.
  if (awaitingInvite || readiness === 'waiting' || !own || !peer || !remote) return 'waiting';
  const stamp = JSON.stringify([me, device, own.createdTs, peer.deviceId, peer.createdTs]);
  return { device, peer, stamp };
}

export const mediaReconnecting = (media: MediaRoom): boolean =>
  media.state === ConnectionState.Reconnecting ||
  media.state === ConnectionState.SignalReconnecting;

export const admitsAgentVisual = (
  binding: ReturnType<typeof agentShareBinding>,
  capability: 'nativeCamera' | 'nativeIosScreen'
) =>
  !!binding &&
  binding !== 'waiting' &&
  binding.peer.nativeVideo === true &&
  binding.peer[capability] === true;
