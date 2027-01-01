import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { ClientEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { ALL_THREADS_SCOPE_KEY } from '../../composer/roomInputDrafts';
import { getOneToOneAgentPartnerId } from '../../matrix/protocol/agentDirectRoom';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { isEmojiRoom, isSpace } from '../../matrix/room';
import { navigationRoomsAtom } from '../../matrix/state/archivedRooms';
import { getAncestorSpaceIds, isInSpace } from '../../matrix/state/spaceAncestors';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { revealDirectionControls } from '../../ui/directional';

export type AllThreadsScope = { kind: 'all' } | { kind: 'space'; space: Room };
export const ALL_THREADS_SCOPE = { kind: 'all' } as const satisfies AllThreadsScope;

export const getAllThreadsScopeKey = (scope: AllThreadsScope): string =>
  scope.kind === 'space' ? scope.space.roomId : ALL_THREADS_SCOPE_KEY;

export type SpaceRoomItem = { room: Room; name: string; kind: 'room' | 'dm' | 'agent-dm' };

export type ThreadRoomItem = SpaceRoomItem & {
  badgeLabel: string;
  hasTrailingDisambiguator?: boolean;
  ancestorSpaceIds: readonly string[];
  searchNames?: readonly string[];
};

type MDirect = Record<string, unknown>;
export const getThreadRoomKind = (
  room: Room,
  isDirect: boolean,
  mDirect?: MDirect
): ThreadRoomItem['kind'] =>
  !isDirect ? 'room' : getOneToOneAgentPartnerId(room, mDirect) ? 'agent-dm' : 'dm';

type Parents = ReadonlyMap<string, ReadonlySet<string>>;
const displayName = (room: Room) => revealDirectionControls(room.name || room.roomId);

const searchNamesOf = (room: Room, ancestors: readonly Room[]) =>
  [
    room.name,
    ...ancestors.map((space) => space.name),
    ...[room, ...ancestors].flatMap((candidate) => [
      candidate.getCanonicalAlias?.(),
      ...(candidate.getAltAliases?.() ?? []),
    ]),
  ].filter((name): name is string => !!name);

/** Check mutable SDK presentation without rebuilding labels or walking the Space graph. */
export const isRoomCatalogCurrent = (
  mx: MatrixClient,
  catalog: ReadonlyMap<string, ThreadRoomItem>,
  directIds: ReadonlySet<string>,
  mDirect?: MDirect
) => {
  for (const [id, item] of catalog) {
    const { room, name, kind, searchNames } = item;
    if (name !== displayName(room) || kind !== getThreadRoomKind(room, directIds.has(id), mDirect))
      return false;
    const ancestors = item.ancestorSpaceIds.flatMap((id) => mx.getRoom(id) ?? []);
    const names = searchNamesOf(room, ancestors);
    if (names.length !== searchNames?.length || names.some((name, i) => name !== searchNames[i]))
      return false;
  }
  return true;
};

type ConversationRoomsOptions = {
  mx: MatrixClient;
  visibleIds: readonly string[];
  directIds: ReadonlySet<string>;
  parents: Parents;
  spaceId?: string;
};

const conversationRoom = (
  { mx, directIds, parents, spaceId }: ConversationRoomsOptions,
  id: string
) => {
  if (spaceId && (directIds.has(id) || !isInSpace(parents, id, spaceId))) return undefined;
  const room = mx.getRoom(id);
  return room && !isSpace(room) && !isEmojiRoom(room) ? room : undefined;
};

export const getConversationRooms = (options: ConversationRoomsOptions): Room[] =>
  options.visibleIds.flatMap((id) => conversationRoom(options, id) ?? []);

const countLabels = (labels: readonly string[]): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>();
  labels.forEach((label) => counts.set(label, (counts.get(label) ?? 0) + 1));
  return counts;
};

export const buildRoomCatalog = ({
  mx,
  rooms,
  directIds,
  parents,
  visibleIds,
  mDirect,
  dmLabel,
  agentLabel,
}: {
  mx: MatrixClient;
  rooms: readonly Room[];
  directIds: ReadonlySet<string>;
  parents: Parents;
  visibleIds: ReadonlySet<string>;
  mDirect?: MDirect;
  dmLabel: (name: string) => string;
  agentLabel: (name: string) => string;
}): ReadonlyMap<string, ThreadRoomItem> => {
  const items = rooms.map((room) => {
    const ancestors = getAncestorSpaceIds(parents, room.roomId).flatMap((id) => {
      const space = visibleIds.has(id) && mx.getRoom(id);
      return space && isSpace(space) ? [space] : [];
    });
    return {
      room,
      kind: getThreadRoomKind(room, directIds.has(room.roomId), mDirect),
      name: displayName(room),
      ancestors,
      searchNames: searchNamesOf(room, ancestors),
    };
  });
  const names = countLabels(items.filter(({ kind }) => kind === 'room').map(({ name }) => name));
  const labels = items.map(({ kind, name, ancestors: [parent] }) => {
    if (kind === 'agent-dm') return agentLabel(name);
    if (kind === 'dm') return dmLabel(name);
    const parentName = (names.get(name) ?? 0) > 1 && parent && displayName(parent);
    return parentName ? `${parentName} / ${name}` : name;
  });
  const pathCounts = countLabels(labels);
  const aliases = items.map(({ room }, index) => {
    const label = labels[index]!;
    if ((pathCounts.get(label) ?? 0) <= 1) return label;
    const aliasOrId = revealDirectionControls(room.getCanonicalAlias?.() || room.roomId);
    return `${label} (${aliasOrId})`;
  });
  const aliasCounts = countLabels(aliases);
  return new Map(
    items.map(({ ancestors, ...item }, index) => {
      const alias = aliases[index]!;
      const badgeLabel =
        (aliasCounts.get(alias) ?? 0) > 1 ? `${alias} (${item.room.roomId})` : alias;
      const hasTrailingDisambiguator = badgeLabel !== labels[index];
      const ancestorSpaceIds = ancestors.map((space) => space.roomId);
      return [
        item.room.roomId,
        { ...item, badgeLabel, hasTrailingDisambiguator, ancestorSpaceIds },
      ];
    })
  );
};

export const useConversationRooms = (scope: AllThreadsScope) => {
  const mx = useMatrixClient();
  const visibleIds = useAtomValue(navigationRoomsAtom);
  const directIds = useAtomValue(mDirectAtom);
  const parents = useAtomValue(roomToParentsAtom);
  const spaceId = scope.kind === 'space' ? scope.space.roomId : undefined;
  const options = useMemo(
    () => ({ mx, visibleIds, directIds, parents, spaceId }),
    [mx, visibleIds, directIds, parents, spaceId]
  );
  const [revision, refreshRooms] = useState(0);
  const nextRooms = useMemo(() => {
    void revision;
    return getConversationRooms(options);
  }, [options, revision]);
  const lastRooms = useRef(nextRooms);
  const previous = lastRooms.current;
  // Space links and direct classifications can change without changing the checkpoint's rooms.
  // Compare ordered SDK Room objects, not IDs: a new room instance needs a new checkpoint read.
  const rooms =
    previous === nextRooms ||
    (previous.length === nextRooms.length && nextRooms.every((room, i) => room === previous[i]))
      ? previous
      : nextRooms;
  useLayoutEffect(() => {
    lastRooms.current = rooms;
    const tracked = new Map(rooms.map((room) => [room.roomId, room]));
    const changed = (id: string) => tracked.get(id) !== conversationRoom(options, id);
    const onRoom = ({ roomId }: Room) => {
      if (visibleIds.includes(roomId) && changed(roomId)) refreshRooms((n) => n + 1);
    };
    mx.on(ClientEvent.Room, onRoom);
    // Activity can miss an SDK replacement while its effects are disconnected.
    if (visibleIds.some(changed)) refreshRooms((n) => n + 1);
    return () => {
      mx.removeListener(ClientEvent.Room, onRoom);
    };
  }, [mx, options, rooms, visibleIds]);
  return { rooms, visibleIds, directIds, parents };
};
