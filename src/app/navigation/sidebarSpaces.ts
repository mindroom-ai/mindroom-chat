import { useMemo } from 'react';
import { useAtomValue } from 'jotai';
import { EventTimeline, EventType, type MatrixClient, type Room } from 'matrix-js-sdk';
import { AccountDataEvent } from '../matrix/types/accountData';
import { useAccountData } from '../matrix/hooks/useAccountData';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../matrix/state/roomList';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import { isSpace } from '../matrix/room';

export type SidebarFolder = {
  id: string;
  name?: string;
  content: string[];
};

export type SidebarItem = string | SidebarFolder;

/** `io.mindroom.spaces.sidebar` stores explicit rail shortcuts, ordered with optional folders. */

type SidebarContent = { sidebar?: unknown; [key: string]: unknown };

const isFolder = (item: SidebarItem): item is SidebarFolder => typeof item !== 'string';

const asStrings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

/** The saved entries, with anything malformed dropped. */
export const parseSidebarItems = (content: SidebarContent | undefined): SidebarItem[] => {
  const raw = content?.sidebar;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): SidebarItem[] => {
    if (typeof entry === 'string') return [entry];
    if (!entry || typeof entry !== 'object') return [];
    const { id, name, content: spaces } = entry as Record<string, unknown>;
    if (typeof id !== 'string') return [];
    return [{ id, ...(typeof name === 'string' ? { name } : {}), content: asStrings(spaces) }];
  });
};

/** When the room was made, by its create event; a room without one sorts last. */
const createdAt = (room: Room | null): number =>
  room
    ?.getLiveTimeline()
    .getState(EventTimeline.FORWARDS)
    ?.getStateEvents(EventType.RoomCreate, '')
    ?.getTs() ?? Number.POSITIVE_INFINITY;

/**
 * Space IDs, oldest space first. The client gets rooms in whatever order a start brings them (by
 * room ID from the server's first sync, then as they come), so a new space sat last until the next
 * start or device put it elsewhere.
 */
export const sortSpacesByAge = (client: MatrixClient, spaceIds: string[]): string[] => {
  const age = new Map(spaceIds.map((roomId) => [roomId, createdAt(client.getRoom(roomId))]));
  return [...spaceIds].sort(
    (a, b) => (age.get(a) ?? 0) - (age.get(b) ?? 0) || (a < b ? -1 : a > b ? 1 : 0)
  );
};

/** The saved sidebar entries, following account data changes. */
export const useSavedSidebarItems = (): SidebarItem[] => {
  const event = useAccountData(AccountDataEvent.MindroomSpaces);
  return useMemo(() => parseSidebarItems(event?.getContent<SidebarContent>()), [event]);
};

const flattenSidebarSpaceIds = (items: SidebarItem[]): string[] =>
  items.flatMap((item) => (isFolder(item) ? item.content : [item]));

/** The rail shows only saved, joined spaces. Hidden entries stay in the saved account data. */
export const getPinnedSidebarItems = ({
  saved,
  isJoinedSpace,
}: {
  saved: SidebarItem[];
  isJoinedSpace: (roomId: string) => boolean;
}): SidebarItem[] => {
  const seen = new Set<string>();
  const keep = (id: string) => {
    if (seen.has(id) || !isJoinedSpace(id)) return false;
    seen.add(id);
    return true;
  };
  return saved.flatMap((item): SidebarItem[] => {
    if (!isFolder(item)) return keep(item) ? [item] : [];
    const content = item.content.filter(keep);
    return content.length > 0 ? [{ ...item, content }] : [];
  });
};

/**
 * Order seeds for discovery: joined saved entries first, then unsaved top-level spaces in age
 * order. The shared space traversal also walks descendants and sweeps any remaining joined
 * spaces, regardless of shortcuts.
 */
export const getSidebarSpaceOrder = (
  saved: SidebarItem[],
  topLevelSpaces: readonly string[],
  isJoinedSpace: (roomId: string) => boolean
): string[] => {
  const ordered = flattenSidebarSpaceIds(getPinnedSidebarItems({ saved, isJoinedSpace }));
  const seen = new Set(ordered);
  topLevelSpaces.forEach((id) => {
    if (seen.has(id) || !isJoinedSpace(id)) return;
    seen.add(id);
    ordered.push(id);
  });
  return ordered;
};

const useJoinedSpaces = (): Map<string, Room> => {
  const client = useMatrixClient();
  const joinedRoomIds = useAtomValue(allRoomsAtom);
  return useMemo(() => {
    const spaces = new Map<string, Room>();
    joinedRoomIds.forEach((roomId) => {
      const room = client.getRoom(roomId);
      if (room && isSpace(room)) spaces.set(roomId, room);
    });
    return spaces;
  }, [client, joinedRoomIds]);
};

/** Shortcut projection for the rail, plus the unfiltered account data for reordering it. */
export const usePinnedSidebarItems = () => {
  const saved = useSavedSidebarItems();
  const joinedSpaces = useJoinedSpaces();
  const items = useMemo(
    () => getPinnedSidebarItems({ saved, isJoinedSpace: (roomId) => joinedSpaces.has(roomId) }),
    [saved, joinedSpaces]
  );
  return { items, saved, joinedSpaces };
};

/** Ordering inputs and complete membership for discovery, independent of rail visibility. */
export const useOrderedSidebarSpaces = () => {
  const client = useMatrixClient();
  const saved = useSavedSidebarItems();
  const joinedSpaces = useJoinedSpaces();
  const parentsByRoom = useAtomValue(roomToParentsAtom);
  const topLevelSpaces = useMemo(
    () =>
      sortSpacesByAge(
        client,
        [...joinedSpaces.keys()].filter(
          (roomId) => (parentsByRoom.get(roomId)?.size ?? 0) === 0
        )
      ),
    [client, joinedSpaces, parentsByRoom]
  );
  const orderedSpaceIds = useMemo(
    () => getSidebarSpaceOrder(saved, topLevelSpaces, (roomId) => joinedSpaces.has(roomId)),
    [saved, topLevelSpaces, joinedSpaces]
  );
  return { orderedSpaceIds, joinedSpaces };
};

const pendingSaves = new WeakMap<MatrixClient, Promise<void>>();

/** Serialize shortcut edits and reorders against the account data echoed by sync. */
export const updateSavedSidebarItems = (
  client: MatrixClient,
  update: (saved: SidebarItem[] | undefined) => SidebarItem[] | undefined
): Promise<void> => {
  const run = async () => {
    const current = client
      .getAccountData(AccountDataEvent.MindroomSpaces as never)
      ?.getContent<SidebarContent>();
    const items = update(Array.isArray(current?.sidebar) ? parseSidebarItems(current) : undefined);
    if (!items) return;
    await client.setAccountData(
      AccountDataEvent.MindroomSpaces as never,
      { ...(current ?? {}), sidebar: items } as never
    );
  };
  const previous = pendingSaves.get(client);
  const save = previous ? previous.then(run, run) : run();
  pendingSaves.set(client, save);
  const cleanup = () => {
    if (pendingSaves.get(client) === save) pendingSaves.delete(client);
  };
  void save.then(cleanup, cleanup);
  return save;
};

/** Whether the saved entries name `spaceId`, on its own or in a folder. */
export const isSpaceInSidebar = (items: SidebarItem[], spaceId: string): boolean =>
  flattenSidebarSpaceIds(items).includes(spaceId);

/** Appends one explicit shortcut without adding any other space. */
export const pinSpaceToSidebar = (client: MatrixClient, spaceId: string): Promise<void> =>
  updateSavedSidebarItems(client, (items = []) =>
    isSpaceInSidebar(items, spaceId) ? undefined : [...items, spaceId]
  );

/** Takes `spaceId` out of the saved entries, folders included; folders it empties go too. */
export const unpinSpaceFromSidebar = (client: MatrixClient, spaceId: string): Promise<void> =>
  updateSavedSidebarItems(client, (items = []) => {
    if (!isSpaceInSidebar(items, spaceId)) return undefined;
    return items.flatMap((item): SidebarItem[] => {
      if (!isFolder(item)) return item === spaceId ? [] : [item];
      if (!item.content.includes(spaceId)) return [item];
      const content = item.content.filter((id) => id !== spaceId);
      return content.length > 0 ? [{ ...item, content }] : [];
    });
  });
