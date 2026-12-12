import type { Room } from 'matrix-js-sdk';
import { isTrustedMindroomResponder } from './agentTrustStore';
import { getDirectActiveMemberCount, getDirectPartnerId } from '../room';
import { getMDirectPartnerId, readMDirectContent } from '../state/mDirectList';

/**
 * Other active participant in a 1:1 direct room, checking avatar fallback member, loaded active
 * members, and finally `m.direct` account data (for lazy-loaded rooms before members hydrate).
 */
export const getDirectPartnerUserId = (
  room: Room,
  mDirect?: Record<string, unknown>
): string | undefined => {
  const fallback = getDirectPartnerId(room);
  if (fallback && fallback !== room.myUserId) return fallback;
  const activeMember = room
    .getMembers?.()
    .find(
      (member) =>
        member.userId !== room.myUserId &&
        (member.membership === 'join' || member.membership === 'invite')
    );
  if (activeMember) return activeMember.userId;
  const fromMDirect = getMDirectPartnerId(mDirect, room.roomId, room.myUserId);
  return fromMDirect && fromMDirect !== room.myUserId ? fromMDirect : undefined;
};

/**
 * Partner user ID if `room` is a 1:1 agent DM (<= 2 active members, excluding self-DMs and the
 * router owner account, with a trusted agent as its partner), else `undefined`.
 */
export const getOneToOneAgentPartnerId = (
  room: Room,
  mDirect?: Record<string, unknown>
): string | undefined => {
  const activeMembers = getDirectActiveMemberCount(room);
  if (activeMembers > 2 || activeMembers === 1) return undefined;
  const partnerId = getDirectPartnerUserId(room, mDirect);
  return isTrustedMindroomResponder(partnerId, room.myUserId, room) ? partnerId : undefined;
};

/** Whether the account catalog marks this room as a direct conversation with an agent. */
export const isAgentDirectRoom = (room: Room, mDirect = readMDirectContent(room.client)): boolean =>
  Boolean(
    getMDirectPartnerId(mDirect, room.roomId, room.myUserId) &&
    getOneToOneAgentPartnerId(room, mDirect)
  );
