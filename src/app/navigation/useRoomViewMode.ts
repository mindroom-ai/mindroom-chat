import { useAtom, useAtomValue } from 'jotai';
import {
  KnownMembership,
  RoomMemberEvent,
  type MatrixClient,
  type Room,
  type RoomMember,
} from 'matrix-js-sdk';
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { AccountDataEvent, type MDirectContent } from '../matrix/types/accountData';
import { useClientSyncReadiness } from '../matrix/hooks/useInitialClientCatchup';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useMemberListSettled } from '../matrix/hooks/useMemberListSettled';
import { mDirectAtom } from '../matrix/state/mDirectList';
import { createSessionId } from '../matrix/session/sessions';
import { getAccountData } from '../matrix/room';
import {
  getAgentTrustVersion,
  getKnownMindroomAgents,
  isTrustedMindroomAgent,
  isTrustedMindroomResponder,
  subscribeRoomAgentTrust,
} from '../matrix/protocol/agentTrustStore';
import {
  isTrustedMindroomResponder as trustsResponder,
  roomBoundRoster,
  type TrustRoom,
} from '../matrix/protocol/roomAgentTrust';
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

// Sample membership, not classification: discovery can vouch for an existing participant later.
const readParticipants = (
  room: Room | null | undefined,
  roomId: string,
  directs: ReturnType<typeof getDirectAccountData>
) => {
  const participants = new Map<string, RoomMember['membership'] | undefined>();
  room?.getMembers?.().forEach(({ userId, membership }) => {
    if (membership === KnownMembership.Join || membership === KnownMembership.Invite)
      participants.set(userId, membership);
  });
  Object.entries(directs?.getContent<MDirectContent>() ?? {}).forEach(([userId, rooms]) => {
    if (!Array.isArray(rooms) || !rooms.includes(roomId) || participants.has(userId)) return;
    // A direct partner can be known before their member loads. Respect a known leave or ban.
    const membership = room?.getMember?.(userId)?.membership;
    if (membership !== KnownMembership.Leave && membership !== KnownMembership.Ban)
      participants.set(userId, membership);
  });
  return participants;
};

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
  const responder = [...readParticipants(room, roomId, directs).keys()].some(isResponder);
  const value = { agent, responder };
  agents.set(roomId, { room, state, directs, loaded, trust, value });
  return value;
};

/** Read on navigation without subscribing every room in a history list. No default is Classic. */
export const isRoomInClassicView = (mx: MatrixClient, roomId: string, direct: boolean): boolean =>
  getStoredRoomViewMode(createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId()), roomId) ===
    'classic' &&
  (!direct || getAgentPresence(mx, roomId).responder);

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

type VisitDefaults = {
  room: Room;
  hadChoice: boolean;
  presentation: ReturnType<typeof getRoomDefaultViewMode>;
  participants: ReturnType<typeof readParticipants>;
};

const hasVisitResponder = (room: Room, participants: VisitDefaults['participants']) => {
  // For presentation only: apply the real trust checks to the members at entry, but read the
  // router binding and roster from current state. No fabricated membership escapes this check.
  const atEntry: TrustRoom = {
    roomId: room.roomId,
    myUserId: room.myUserId,
    currentState: room.currentState,
    getMember: (userId) => {
      const membership = participants.get(userId);
      return membership ? { membership } : null;
    },
  };
  const known = getKnownMindroomAgents(room.myUserId);
  const bound = roomBoundRoster(room) ?? null;
  return [...participants.keys()].some((userId) =>
    trustsResponder(userId, room.myUserId, atEntry, known, () => bound)
  );
};

/** Only the open Room samples presentation inputs for the duration of a visit. */
export const useRoomViewMode = (
  roomId: string,
  { active = false, viewOverride }: { active?: boolean; viewOverride?: RoomViewMode } = {}
) => {
  const mx = useMatrixClient();
  const direct = useAtomValue(mDirectAtom).has(roomId);
  const sessionId = createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId());
  const viewModeAtom = roomViewModeAtomFamily(sessionId, roomId);
  const [storedViewMode, setViewMode] = useAtom(viewModeAtom);
  const room = mx.getRoom(roomId);
  const sync = useClientSyncReadiness(active ? mx : undefined);
  const [sample, setSample] = useState<VisitDefaults>();
  // A reset (including storage updates from another tab) takes a fresh sample.
  const chosen = storedViewMode !== undefined;
  const visit = sample?.room === room && !(sample.hadChoice && !chosen) ? sample : undefined;
  useMemberListSettled(active && !visit ? room : null);
  if (visit) {
    if (chosen && !visit.hadChoice) setSample({ ...visit, hadChoice: true });
  } else {
    // Neither a cache-only sync nor a failed member load is a settled entry. Paint provisionally.
    if (active && sync === 'live' && room?.membersLoaded?.()) {
      setSample({
        room,
        hadChoice: chosen,
        presentation: getRoomDefaultViewMode(room),
        participants: readParticipants(room, roomId, getDirectAccountData(mx)),
      });
    } else if (sample) setSample(undefined);
  }

  const participants = visit?.participants;
  const responder = useMemo(() => {
    if (!room || !participants) return () => getAgentPresence(mx, roomId).responder;
    let lastTrust: number | undefined;
    let value = false;
    return () => {
      const trust = getAgentTrustVersion(roomId);
      if (trust !== lastTrust) {
        value = hasVisitResponder(room, participants);
        lastTrust = trust;
      }
      return value;
    };
  }, [mx, participants, room, roomId]);

  const subscribe = useCallback(
    (onChange: () => void) => {
      if (viewOverride || (!direct && chosen)) return () => undefined;
      const unwatchMembers = visit ? undefined : subscribeRoomMembership(mx, roomId, onChange);
      const unwatchTrust = subscribeRoomAgentTrust(roomId, onChange, mx);
      const unwatchState = chosen
        ? undefined
        : subscribeStateEvents(mx, (event) => {
            if (
              event.getRoomId() === roomId &&
              event.getStateKey() === '' &&
              (event.getType() === ROOM_THREAD_MODE_EVENT ||
                (!visit && event.getType() === ROOM_DEFAULT_VIEW_MODE_EVENT))
            )
              onChange();
          });
      return () => {
        unwatchMembers?.();
        unwatchTrust();
        unwatchState?.();
      };
    },
    [chosen, direct, mx, roomId, viewOverride, visit]
  );
  const latest = useSyncExternalStore(subscribe, () => {
    if (viewOverride) return viewOverride;
    if (direct && !responder()) return 'human-direct';
    if (storedViewMode) return storedViewMode;
    const presentation = visit ? visit.presentation : getRoomDefaultViewMode(room);
    return (
      presentation ?? (getRoomThreadMode(room) !== 'room' && responder() ? 'compact' : 'threaded')
    );
  });
  const humanDirect = latest === 'human-direct';
  const viewMode: RoomViewMode = humanDirect ? 'threaded' : latest;

  return {
    availableViewModes: getAvailableRoomViewModes(humanDirect),
    setViewMode,
    storedViewMode,
    viewMode,
  };
};
