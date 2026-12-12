import type { TFunction } from 'i18next';
import { atom } from 'jotai';
import {
  EventType,
  KnownMembership,
  MatrixError,
  type MatrixClient,
  type Room,
} from 'matrix-js-sdk';
import { isTrustedMindroomResponder } from '../../matrix/protocol/agentTrustStore';
import {
  isAnchoredRoomRosterMember,
  isRoomOwnerUserId,
} from '../../matrix/protocol/roomAgentTrust';
import { MINDROOM_ROUTER_STATE_EVENT } from '../../matrix/protocol/routerBinding';
import {
  MODERATOR_LEVEL,
  parsePowerLevels,
  readPowerLevel,
  type IPowerLevels,
} from '../../matrix/protocol/powerLevels';
import { getRoomCreators } from '../../matrix/hooks/useRoomCreators';
import { getRoomPermissionsAPI } from '../../matrix/hooks/useRoomPermissions';
import { getStateEvent } from '../../matrix/room';
import { StateEvent } from '../../matrix/types/room';
import type { PowerLevelTags } from '../usePowerLevelTags';

export type DetachedGrantError = { readonly message: string };

/** Non-blocking alert shown at shell level if a dialog-submitted grant fails after unmount. */
export const detachedGrantErrorAtom = atom<DetachedGrantError | undefined>(undefined);

// Room versions 10+ require integer power levels; v1-9 allow legacy integer strings.
const hasIntegerPowerLevels = (version: string): boolean =>
  /^\d+$/.test(version) && Number(version) >= 10;

// S2 (io.mindroom.accounts) trust excludes departed agents via isMemberJoinedOrUnloaded,
// even if the roster still lists them. S3 discovery expires cached rosters when failures
// outlast MAX_STALE_ROSTER_MS since the last successful fetch.
const isEligibleAgent = (userId: string, viewerId: string, room: Room): boolean => {
  const membership = room.getMember(userId)?.membership;
  if (membership === KnownMembership.Ban) return false;
  return (
    isTrustedMindroomResponder(userId, viewerId, room) ||
    // Keep anchored S2 agents eligible after invite() and before they join.
    (room.myUserId === viewerId &&
      membership === KnownMembership.Invite &&
      isAnchoredRoomRosterMember(room, userId, viewerId) &&
      !isRoomOwnerUserId(room, userId))
  );
};

const powerOf = (userId: string, levels: IPowerLevels, creators: ReadonlySet<string>) =>
  creators.has(userId) ? Infinity : readPowerLevel.user(levels, userId);

const requiredModeratorLevel = (levels: IPowerLevels): number =>
  Math.max(MODERATOR_LEVEL, readPowerLevel.state(levels, MINDROOM_ROUTER_STATE_EVENT));

const canViewerGrantLevel = (
  viewerId: string,
  levels: IPowerLevels,
  creators: ReadonlySet<string>,
  level: number
): boolean =>
  getRoomPermissionsAPI(creators, levels).stateEvent(StateEvent.RoomPowerLevels, viewerId) &&
  powerOf(viewerId, levels, creators) >= level;

export type RoomModeratorGrantDecision =
  { readonly kind: 'grant'; readonly level: number } | { readonly kind: 'forbidden' };

/** Evaluates whether `viewerId` can grant agent moderator rights in a v10+ non-Space room. */
export const evaluateRoomModeratorGrant = (
  room: Pick<Room, 'isSpaceRoom' | 'getVersion'>,
  viewerId: string,
  levels: IPowerLevels,
  creators: ReadonlySet<string>
): RoomModeratorGrantDecision => {
  if (room.isSpaceRoom() || !hasIntegerPowerLevels(room.getVersion())) return { kind: 'forbidden' };
  const level = requiredModeratorLevel(levels);
  return canViewerGrantLevel(viewerId, levels, creators, level)
    ? { kind: 'grant', level }
    : { kind: 'forbidden' };
};

type ModeratorGrantDecision =
  | { readonly kind: 'grant'; readonly level: number }
  | { readonly kind: 'levelRaised'; readonly level: number }
  | { readonly kind: 'alreadySatisfied' }
  | { readonly kind: 'forbidden' };

/** Evaluates whether `viewerId` can grant `targetId` moderator rights in a v10+ non-Space room. */
export const evaluateModeratorGrant = (
  room: Room,
  targetId: string,
  viewerId: string,
  levels: IPowerLevels,
  creators: ReadonlySet<string>,
  maxLevel?: number
): ModeratorGrantDecision => {
  if (
    room.isSpaceRoom() ||
    !hasIntegerPowerLevels(room.getVersion()) ||
    !isEligibleAgent(targetId, viewerId, room)
  ) {
    return { kind: 'forbidden' };
  }
  const level = requiredModeratorLevel(levels);
  if (powerOf(targetId, levels, creators) >= level) return { kind: 'alreadySatisfied' };
  if (maxLevel !== undefined && level > maxLevel) return { kind: 'levelRaised', level };
  return canViewerGrantLevel(viewerId, levels, creators, level)
    ? { kind: 'grant', level }
    : { kind: 'forbidden' };
};

export const hasModeratorMindroomAgent = (
  room: Room,
  viewerId: string,
  levels: IPowerLevels,
  creators: ReadonlySet<string>,
  level: number
): boolean =>
  room
    .getMembers()
    .some(
      ({ membership, userId }) =>
        (membership === KnownMembership.Join || membership === KnownMembership.Invite) &&
        isEligibleAgent(userId, viewerId, room) &&
        powerOf(userId, levels, creators) >= level
    );

export const grantRoleName = (tags: PowerLevelTags, level: number, t: TFunction): string => {
  const name = tags[level]?.name;
  if (!name) return t('sharedUi.powerLevels.team', { power: level });
  return level > MODERATOR_LEVEL
    ? t('sharedUi.inviteUserPrompt.roleWithLevel', { role: name, level })
    : name;
};

export type GrantFailure =
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'levelRaised'; readonly level: number }
  | { readonly kind: 'failed'; readonly detail: string };

const roomGrantQueues = new WeakMap<MatrixClient, Map<string, Promise<void>>>();

const enqueueRoomGrant = <T>(
  client: MatrixClient,
  roomId: string,
  task: () => Promise<T>
): Promise<T> => {
  const queues = roomGrantQueues.get(client) ?? new Map<string, Promise<void>>();
  roomGrantQueues.set(client, queues);
  const result = (queues.get(roomId) ?? Promise.resolve()).then(task, task);
  const tail = result.then(
    () => undefined,
    () => undefined
  );
  queues.set(roomId, tail);
  void tail.finally(() => {
    if (queues.get(roomId) === tail) queues.delete(roomId);
  });
  return result;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isNotFoundError = (error: unknown): boolean =>
  error instanceof MatrixError
    ? error.errcode === 'M_NOT_FOUND'
    : isRecord(error) && error.errcode === 'M_NOT_FOUND';

const clonePowerLevelsContent = (content: Record<string, unknown>): Record<string, unknown> => ({
  ...content,
  ...(isRecord(content.events) ? { events: { ...content.events } } : {}),
  ...(isRecord(content.notifications) ? { notifications: { ...content.notifications } } : {}),
  users: isRecord(content.users) ? { ...content.users } : {},
});

const errorDetail = (error: unknown): string =>
  error instanceof Error && error.message ? error.message : String(error);

/** Serializes moderator grants per room and merges against live power_levels before writing. */
export const grantRoomModeratorRights = (
  client: MatrixClient,
  room: Room,
  targetId: string,
  maxLevel: number
): Promise<GrantFailure | null> =>
  enqueueRoomGrant(client, room.roomId, async () => {
    const createEvent = getStateEvent(room, StateEvent.RoomCreate);
    const creators = createEvent ? getRoomCreators(createEvent) : new Set<string>();

    let liveContent: Record<string, unknown> | undefined;
    try {
      const fetched = await client.getStateEvent(room.roomId, StateEvent.RoomPowerLevels, '');
      liveContent = isRecord(fetched) ? fetched : {};
    } catch (error) {
      if (!isNotFoundError(error)) return { kind: 'failed', detail: errorDetail(error) };
    }

    const levels = parsePowerLevels(liveContent);
    const decision = evaluateModeratorGrant(
      room,
      targetId,
      client.getSafeUserId(),
      levels,
      creators,
      maxLevel
    );
    if (decision.kind === 'alreadySatisfied') return null;
    if (decision.kind !== 'grant') return decision;

    const nextContent = clonePowerLevelsContent(liveContent ?? {});
    (nextContent.users as Record<string, number>)[targetId] = decision.level;
    try {
      await client.sendStateEvent(room.roomId, EventType.RoomPowerLevels, nextContent, '');
      return null;
    } catch (error) {
      return { kind: 'failed', detail: errorDetail(error) };
    }
  });

export const formatGrantFailure = (
  failure: GrantFailure,
  user: string,
  displayedLevel: number,
  tags: PowerLevelTags,
  t: TFunction
): string => {
  let error: string;
  if (failure.kind === 'forbidden') error = t('errors.forbidden');
  else if (failure.kind === 'levelRaised') {
    error = t('sharedUi.inviteUserPrompt.roleRequirementChanged', {
      role: grantRoleName(tags, failure.level, t),
    });
  } else {
    error = failure.detail || t('errors.unknown');
  }
  return t('sharedUi.inviteUserPrompt.roleFailed', {
    user,
    role: grantRoleName(tags, displayedLevel, t),
    error,
  });
};
