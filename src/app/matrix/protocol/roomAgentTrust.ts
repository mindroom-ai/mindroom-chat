import type { MatrixEvent, Room } from 'matrix-js-sdk';
import { getMxIdServer, isUserId } from '../../lib/matrixIds';
import { StateEvent } from '../types/room';
import { isMindroomAgentUserIdForViewer, isMindroomOwnerUserId } from './agentIdentity';
import { parsePowerLevels } from './powerLevels';
import { readRoomCreators } from './roomCreators';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
  readBoundRoomAccounts,
  trustedRouterUserId,
} from './routerBinding';

type TrustRoom = Pick<Room, 'roomId' | 'myUserId' | 'getMember' | 'currentState'>;

const stateEvent = (room: TrustRoom, type: string, key: string): MatrixEvent | undefined =>
  room.currentState
    ?.getStateEvents(type)
    ?.find((event) => event.getStateKey() === key && !event.isRedacted?.());

type BoundRoster = { boundUserId: string; roster: ReadonlySet<string>; ownerUserId?: string };

/** A privileged self-binding and its roster. Display consumers may use this without an anchor. */
export const roomBoundRoster = (room: TrustRoom): BoundRoster | undefined => {
  const binding = stateEvent(room, MINDROOM_ROUTER_STATE_EVENT, '');
  if (!binding) return undefined;
  const levels = stateEvent(room, StateEvent.RoomPowerLevels, '')?.getWireContent();
  const create = stateEvent(room, StateEvent.RoomCreate, '');
  const creators = create
    ? readRoomCreators(create.getWireContent(), create.getSender())
    : undefined;
  const boundUserId = trustedRouterUserId(binding, parsePowerLevels(levels), creators, levels);
  if (!boundUserId) return undefined;
  const roster = stateEvent(room, MINDROOM_ACCOUNTS_STATE_EVENT, boundUserId);
  return { boundUserId, ...readBoundRoomAccounts(boundUserId, roster) };
};

export const isAgentTrustStateEvent = (type: string): boolean =>
  type === MINDROOM_ROUTER_STATE_EVENT ||
  type === MINDROOM_ACCOUNTS_STATE_EVENT ||
  type === (StateEvent.RoomPowerLevels as string) ||
  type === (StateEvent.RoomCreate as string);

export const isMemberJoinedOrUnloaded = (room: TrustRoom, userId: string): boolean => {
  const member = room.getMember(userId);
  return !member || member.membership === 'join';
};

export const isRoomOwnerUserId = (room: TrustRoom | null | undefined, userId: unknown): boolean =>
  typeof userId === 'string' &&
  (isMindroomOwnerUserId(userId) || (!!room && isAnchoredRoomOwner(room, userId)));

const isAnchoredRoomOwner = (room: TrustRoom, userId: string): boolean => {
  const bound = roomBoundRoster(room);
  return (
    bound?.ownerUserId === userId &&
    isMindroomAgentUserIdForViewer(bound.boundUserId, room.myUserId)
  );
};

/** The anchored roster vouches for the identity, independently of membership. */
export const isAnchoredRoomRosterMember = (
  room: TrustRoom,
  userId: string,
  viewerId = room.myUserId,
  bound = roomBoundRoster(room)
): boolean =>
  !!bound &&
  isMindroomAgentUserIdForViewer(bound.boundUserId, viewerId) &&
  isUserId(userId) &&
  getMxIdServer(userId) === getMxIdServer(viewerId) &&
  bound.roster.has(userId);

export const isAnchoredRoomAgent = (
  room: TrustRoom,
  userId: string,
  viewerId = room.myUserId,
  bound = roomBoundRoster(room)
): boolean =>
  isAnchoredRoomRosterMember(room, userId, viewerId, bound) &&
  isMemberJoinedOrUnloaded(room, userId);

/** T2: only same-homeserver prefix, anchored room roster, or viewer-authenticated discovery. */
export const isTrustedMindroomAgent = (
  userId: unknown,
  viewerId: string | null | undefined,
  room?: TrustRoom | null,
  knownAgentIds?: ReadonlySet<string>,
  isAnchored = isAnchoredRoomAgent
): boolean =>
  typeof userId === 'string' &&
  isUserId(userId) &&
  !!viewerId &&
  getMxIdServer(userId) === getMxIdServer(viewerId) &&
  (isMindroomAgentUserIdForViewer(userId, viewerId) ||
    knownAgentIds?.has(userId) === true ||
    (!!room && room.myUserId === viewerId && isAnchored(room, userId, viewerId)));

export const isTrustedMindroomResponder = (
  userId: unknown,
  viewerId: string | null | undefined,
  room?: TrustRoom | null,
  knownAgentIds?: ReadonlySet<string>,
  isAnchored = isAnchoredRoomAgent
): boolean =>
  isTrustedMindroomAgent(userId, viewerId, room, knownAgentIds, isAnchored) &&
  !isRoomOwnerUserId(room?.myUserId === viewerId ? room : undefined, userId);
