import { atom } from 'jotai';
import { KnownMembership, type Room } from 'matrix-js-sdk';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { isRestrictedTriState } from '../../event-store/threads/threadCrossRoomFilters';
import { isRecord } from '../../lib/isRecord';
import { isRoomId } from '../../lib/matrixIds';
import {
  atomWithLocalStorage,
  getLocalStorageItem,
  setLocalStorageItem,
} from '../../lib/state/atomWithLocalStorage';
import { createUserScopedAtomRegistry } from '../../lib/state/userScopedAtomRegistry';
import { isMindroomResponderForViewer } from '../../matrix/protocol/agentIdentity';
import { roomTrustedAgents } from '../../matrix/protocol/agentRoomState';
import type { RecentRoomItem } from '../../navigation/recentRooms';
import { ALL_THREADS_SCOPE_KEY, type ThreadRoomItem } from './roomCatalog';

const storeKey = (userId: string): string => `allThreadsLastDestination:${userId}`;
const readLastDestinations = (key: string): Record<string, string> => {
  const stored = getLocalStorageItem<unknown>(key, null);
  if (!isRecord(stored)) return {};
  const destinations: Record<string, string> = {};
  for (const [scopeKey, roomId] of Object.entries(stored)) {
    if (
      (scopeKey === ALL_THREADS_SCOPE_KEY || isRoomId(scopeKey)) &&
      typeof roomId === 'string' &&
      isRoomId(roomId)
    ) {
      destinations[scopeKey] = roomId;
    }
  }
  return destinations;
};

const registry = createUserScopedAtomRegistry({
  getStorageKey: storeKey,
  create: (userId) => {
    const saved = atomWithLocalStorage(storeKey(userId), readLastDestinations, setLocalStorageItem);
    return atom(
      (get) => get(saved),
      (get, set, { scopeKey, roomId }: { scopeKey: string; roomId: string }) => {
        set(saved, { ...get(saved), [scopeKey]: roomId });
      }
    );
  },
});

export const getAllThreadsLastDestinationAtom = registry.getOrCreate;
export const clearAllThreadsLastDestinationStore = registry.clear;

const hasRoomResponder = (room: Room, viewerUserId: string): boolean => {
  const trusted = roomTrustedAgents(room);
  const isResponder = (id: string) => isMindroomResponderForViewer(id, viewerUserId, trusted);
  for (const id of trusted) if (isResponder(id)) return true;
  return (room.getMembers?.() ?? []).some(
    ({ membership, userId }) =>
      (membership === KnownMembership.Join || membership === KnownMembership.Invite) &&
      isResponder(userId)
  );
};

type RankOptions = {
  rooms: readonly ThreadRoomItem[];
  agentFilter?: ThreadFilterState['agent'];
  viewerUserId: string;
  matchedRoomIds?: ReadonlySet<string>;
  roomLatestActivityTs?: ReadonlyMap<string, number>;
  lastPostedRoomId?: string;
  recentRooms?: readonly RecentRoomItem[];
};

const validTs = (ts: number | undefined): number =>
  ts !== undefined && Number.isFinite(ts) && ts > 0 ? ts : 0;

export const rankComposerDestinations = ({
  rooms,
  agentFilter,
  viewerUserId,
  matchedRoomIds,
  roomLatestActivityTs,
  lastPostedRoomId,
  recentRooms = [],
}: RankOptions): ThreadRoomItem[] => {
  const recentOrder = new Map(recentRooms.map(({ roomId }, index) => [roomId, index]));
  const tierFor = ({ room, kind }: ThreadRoomItem) => {
    if (!isRestrictedTriState(agentFilter) || matchedRoomIds?.has(room.roomId)) return 0;
    if (agentFilter === 'include') {
      return kind === 'agent-dm' || hasRoomResponder(room, viewerUserId) ? 0 : 1;
    }
    if (kind === 'agent-dm') return 2;
    return hasRoomResponder(room, viewerUserId) ? 1 : 0;
  };
  return rooms
    .map((item) => {
      const { room } = item;
      const id = room.roomId;
      return {
        item,
        id,
        tier: tierFor(item),
        lastPosted: Number(id !== lastPostedRoomId),
        recent: recentOrder.get(id) ?? recentRooms.length,
        activity: Math.max(
          roomLatestActivityTs?.get(id) ?? 0,
          validTs(room.getLastActiveTimestamp?.())
        ),
      };
    })
    .sort(
      (left, right) =>
        left.tier - right.tier ||
        left.lastPosted - right.lastPosted ||
        left.recent - right.recent ||
        right.activity - left.activity ||
        left.item.badgeLabel.localeCompare(right.item.badgeLabel) ||
        left.id.localeCompare(right.id)
    )
    .map(({ item }) => item);
};
