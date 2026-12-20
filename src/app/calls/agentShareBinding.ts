import { ConnectionState, type RemoteParticipant, type Room as MediaRoom } from 'livekit-client';
import { SyncState, type MatrixClient, type Room } from 'matrix-js-sdk';
import type { MatrixRTCSession } from 'matrix-js-sdk/lib/matrixrtc';
import { JoinRule, StateEvent } from '../matrix/types/room';
import { activeMemberships, membershipIdentity } from './callMemberships';

type Audience = {
  mx: MatrixClient;
  room: Room;
  session: MatrixRTCSession;
  media: MediaRoom;
  agent: string;
  pinnedDevice?: string;
  mediaReadiness: (peer?: RemoteParticipant) => boolean | 'waiting';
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

export const admitsCamera = (binding: ReturnType<typeof agentShareBinding>) =>
  !!binding &&
  binding !== 'waiting' &&
  binding.peer.nativeVideo === true &&
  binding.peer.nativeCamera === true;
