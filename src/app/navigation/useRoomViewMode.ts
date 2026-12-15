import { useAtom, useAtomValue, type useStore } from 'jotai';
import { KnownMembership, RoomMemberEvent, type MatrixClient } from 'matrix-js-sdk';
import { useCallback, useState, useSyncExternalStore } from 'react';
import { AccountDataEvent, type MDirectContent } from '../matrix/types/accountData';
import { useInitialClientCatchup } from '../matrix/hooks/useInitialClientCatchup';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useMemberListSettled } from '../matrix/hooks/useMemberListSettled';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { createSessionId } from '../matrix/session/sessions';
import { getAccountData } from '../matrix/room';
import {
  getAgentTrustVersion,
  isTrustedMindroomAgent,
  isTrustedMindroomResponder,
  subscribeRoomAgentTrust,
} from '../matrix/protocol/agentTrustStore';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { subscribeStateEvents } from '../matrix/hooks/useStateEventCallback';
import {
  getRoomDefaultViewMode,
  ROOM_DEFAULT_VIEW_MODE_EVENT,
} from '../matrix/protocol/roomDefaultViewMode';
import { getRoomThreadMode, ROOM_THREAD_MODE_EVENT } from '../matrix/protocol/roomThreadMode';
import {
  getAvailableRoomViewModes,
  getStoredRoomViewMode,
  roomViewModeAtomFamily,
  type RoomViewMode,
} from './roomViewMode';

type AgentPresence = { agent: boolean; responder: boolean };

// Thread lists render a card per thread, so one client listener serves every room's hooks.
type RoomMembershipWatch = {
  listeners: Map<string, Set<() => void>>;
  agents: Map<
    string,
    {
      room: unknown;
      state: unknown;
      directs: unknown;
      loaded: boolean | undefined;
      trust: number;
      value: AgentPresence;
    }
  >;
};
const membershipWatches = new WeakMap<MatrixClient, RoomMembershipWatch>();

const getMembershipWatch = (mx: MatrixClient): RoomMembershipWatch => {
  let watch = membershipWatches.get(mx);
  if (!watch) {
    const created: RoomMembershipWatch = { listeners: new Map(), agents: new Map() };
    mx.on?.(RoomMemberEvent.Membership, (_event, member) => {
      if (!isTrustedMindroomAgent(member.userId, mx.getUserId(), mx.getRoom?.(member.roomId)))
        return;
      created.agents.delete(member.roomId);
      created.listeners.get(member.roomId)?.forEach((listener) => listener());
    });
    membershipWatches.set(mx, created);
    watch = created;
  }
  return watch;
};

const subscribeRoomMembership = (mx: MatrixClient, roomId: string, onChange: () => void) => {
  const rooms = getMembershipWatch(mx).listeners;
  const listeners = rooms.get(roomId) ?? new Set();
  rooms.set(roomId, listeners);
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
    if (listeners.size === 0) rooms.delete(roomId);
  };
};

/**
 * Drops the cached MindRoom-agent lookup for `roomId` and notifies subscribers, e.g. after
 * `room.loadMembersIfNeeded()` populates `room.currentState` without emitting a membership event.
 */
export const invalidateRoomMindroomAgent = (mx: MatrixClient, roomId: string): void => {
  const watch = membershipWatches.get(mx);
  if (!watch) return;
  watch.agents.delete(roomId);
  watch.listeners.get(roomId)?.forEach((listener) => listener());
};

const getDirectAccountData = (mx: MatrixClient) =>
  typeof mx.getAccountData === 'function' ? getAccountData(mx, AccountDataEvent.Direct) : undefined;

/** Cache one member scan for both the broad agent UI and the answering-agent view rule. */
const getAgentPresence = (mx: MatrixClient, roomId: string): AgentPresence => {
  const { agents } = getMembershipWatch(mx);
  const room = mx.getRoom?.(roomId);
  const state = room?.currentState;
  const directs = getDirectAccountData(mx);
  const loaded = room?.membersLoaded?.();
  const trust = getAgentTrustVersion(roomId);
  const cached = agents.get(roomId);
  if (
    cached &&
    cached.room === room &&
    cached.state === state &&
    cached.directs === directs &&
    cached.loaded === loaded &&
    cached.trust === trust
  ) {
    return cached.value;
  }
  const viewer = room?.myUserId ?? mx.getSafeUserId();
  let agent = false;
  const isResponder = (userId: string) => {
    if (!isTrustedMindroomAgent(userId, viewer, room)) return false;
    agent = true;
    return isTrustedMindroomResponder(userId, viewer, room);
  };
  const responder =
    room
      ?.getMembers?.()
      .some(
        ({ userId, membership }) =>
          (membership === KnownMembership.Join || membership === KnownMembership.Invite) &&
          isResponder(userId)
      ) ||
    Object.entries(directs?.getContent<MDirectContent>() ?? {}).some(([userId, roomIds]) => {
      if (!Array.isArray(roomIds) || !roomIds.includes(roomId)) return false;
      // The direct partner may not have loaded yet. Only a known leave or ban ends it.
      const membership = room?.getMember?.(userId)?.membership;
      return (
        membership !== KnownMembership.Leave &&
        membership !== KnownMembership.Ban &&
        isResponder(userId)
      );
    });
  const value = { agent, responder };
  agents.set(roomId, { room, state, directs, loaded, trust, value });
  return value;
};

/** Read on navigation without subscribing every room in a history list. No default is Classic. */
export const isRoomInClassicView = (
  mx: MatrixClient,
  roomId: string,
  direct: boolean,
  store?: Pick<ReturnType<typeof useStore>, 'get'>
): boolean => {
  const sessionId = createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId());
  const choice = store
    ? store.get(roomViewModeAtomFamily(sessionId, roomId))
    : getStoredRoomViewMode(sessionId, roomId);
  return choice === 'classic' && (!direct || getAgentPresence(mx, roomId).responder);
};

/**
 * Whether a MindRoom agent is in the room, watched while `watch` holds (default `true`).
 * Re-reads partners on membership changes and `m.direct` updates.
 */
export const useRoomHasMindroomAgent = (roomId: string, watch = true): boolean => {
  const mx = useMatrixClient();
  // `mDirectAtom` changes on every `m.direct` update, which re-reads the partners.
  useAtomValue(mDirectAtom);
  useAgentTrustVersion(roomId);
  const subscribe = useCallback(
    (onChange: () => void) =>
      watch ? subscribeRoomMembership(mx, roomId, onChange) : () => undefined,
    [mx, roomId, watch]
  );

  return useSyncExternalStore(subscribe, () => watch && getAgentPresence(mx, roomId).agent);
};

const readViewMode = (
  mx: MatrixClient,
  roomId: string,
  direct: boolean,
  choice: RoomViewMode | undefined
): RoomViewMode | 'human-direct' => {
  if (direct && !getAgentPresence(mx, roomId).responder) return 'human-direct';
  if (choice) return choice;
  const room = mx.getRoom(roomId);
  return (
    getRoomDefaultViewMode(room) ??
    (getRoomThreadMode(room) === 'room' || !getAgentPresence(mx, roomId).responder
      ? 'threaded'
      : 'compact')
  );
};

/** Only the open Room pins its inferred layout for the duration of a visit. */
export const useRoomViewMode = (
  roomId: string,
  { active = false, viewOverride }: { active?: boolean; viewOverride?: RoomViewMode } = {}
) => {
  const mx = useMatrixClient();
  const direct = useAtomValue(mDirectAtom).has(roomId);
  const sessionId = createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId());
  const viewModeAtom = roomViewModeAtomFamily(sessionId, roomId);
  const [storedViewMode, setViewMode] = useAtom(viewModeAtom);
  const chosen = storedViewMode !== undefined;
  const readDefault = !chosen && viewOverride === undefined;
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (!direct && !readDefault) return () => undefined;
      const unwatchMembers = subscribeRoomMembership(mx, roomId, onChange);
      const unwatchTrust = subscribeRoomAgentTrust(roomId, onChange, mx);
      const unwatchState = !readDefault
        ? undefined
        : subscribeStateEvents(mx, (event) => {
            if (
              event.getRoomId() === roomId &&
              event.getStateKey() === '' &&
              (event.getType() === ROOM_DEFAULT_VIEW_MODE_EVENT ||
                event.getType() === ROOM_THREAD_MODE_EVENT)
            )
              onChange();
          });
      return () => {
        unwatchMembers();
        unwatchTrust();
        unwatchState?.();
      };
    },
    [direct, mx, readDefault, roomId]
  );
  const latest = useSyncExternalStore(subscribe, () =>
    readViewMode(mx, roomId, direct, viewOverride ?? storedViewMode)
  );
  const humanDirect = latest === 'human-direct';
  let viewMode = humanDirect ? 'threaded' : latest;
  const catchingUp = useInitialClientCatchup(active ? mx : undefined);
  const membersSettled = useMemberListSettled(active ? mx.getRoom(roomId) : null);
  const [visit, setVisit] = useState<{ key: typeof viewModeAtom; mode?: RoomViewMode }>();
  if (active) {
    // Paint immediately, but a restored room's state and lazy members are provisional. Once
    // pinned, later sync and membership changes do not move the reader to a different layout.
    const pinned = visit?.key === viewModeAtom ? visit.mode : undefined;
    const mode = chosen
      ? undefined
      : ((humanDirect && pinned ? 'threaded' : pinned) ??
        (!catchingUp && membersSettled ? viewMode : undefined));
    if (visit?.key !== viewModeAtom || visit.mode !== mode) setVisit({ key: viewModeAtom, mode });
    viewMode = mode ?? viewMode;
  }

  return {
    availableViewModes: getAvailableRoomViewModes(humanDirect),
    setViewMode,
    storedViewMode,
    viewMode,
  };
};
