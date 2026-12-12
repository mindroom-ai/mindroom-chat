import { useCallback, useLayoutEffect, useMemo, useReducer, useRef } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { sortRoomIdsByName } from '../../lib/nameOrder';
import { EventTimeline, type Room } from 'matrix-js-sdk';
import { useStateEventCallback } from '../../matrix/hooks/useStateEventCallback';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useVisibleRooms } from '../../matrix/state/archivedRooms';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { chatRoomParentsAtom, roomToParentsAtom } from '../../matrix/state/roomToParents';
import { isOrdinaryRoom } from '../../matrix/state/useHomeRooms';
import { useOrderedSidebarSpaces } from '../../navigation/sidebarSpaces';
import { makeNavCategoryId } from '../../ui/nav/closedNavCategories';
import { useCategoryHandler } from '../../ui/nav/useCategoryHandler';
import { useClosedNavCategoriesAtom } from '../../ui/nav/useClosedNavCategories';
import { orderRoomsForMode, useRoomActivityListener } from '../room-nav/roomActivity';
import {
  HOME_ROOM_LIST,
  type RoomOrder,
  type RoomSortMode,
  useRoomOrders,
} from '../room-nav/roomOrder';
import { buildSubRoomList } from '../room-nav/SubRoomRows';
import {
  type RenderedSpaceRoomSection,
  buildRenderedSpaceSections,
  toActivityTrackedSection,
  useSpaceEditPermissions,
  useSpaceRoomDragMove,
} from '../space/spaceSectionHelpers';
import { getHomeSpaceSections } from '../../spaces/spaceRoomSections';
import {
  buildSpaceSectionTree,
  collectShortcutRoomIds,
  type ShortcutRoomEntry,
} from '../../spaces/spaceSectionTree';

const BRIDGE_INFO_TYPES = ['m.bridge', 'uk.half-shot.bridge'];
const SPACES_CATEGORY = makeNavCategoryId('home', 'spaces');
const BRIDGES_CATEGORY = makeNavCategoryId('home', 'bridges');

/** Standard/legacy bridge-info state on a space, not its display name, alias or members. */
export const hasSpaceBridgeInfo = (space: Room | undefined) => {
  const state = space?.getLiveTimeline().getState(EventTimeline.FORWARDS);
  return BRIDGE_INFO_TYPES.some((type) =>
    state?.getStateEvents(type)?.some((event) => {
      const { protocol, bridgebot } = event.getContent<{
        protocol?: { id?: unknown };
        bridgebot?: unknown;
      }>();
      return (
        typeof protocol?.id === 'string' &&
        protocol.id.trim().length > 0 &&
        typeof bridgebot === 'string' &&
        /^@[^:]+:.+/.test(bridgebot)
      );
    })
  );
};

/**
 * Derives Home's unspaced Rooms list and ordered Space sections from one `useRoomOrders`
 * subscription and one `useRoomActivityListener`.
 */
export function useHomeRoomSections(selectedRoomId: string | undefined) {
  const client = useMatrixClient();
  const joinedRoomIds = useAtomValue(allRoomsAtom);
  const visibleRoomIds = useVisibleRooms(joinedRoomIds);
  const directRoomIds = useAtomValue(mDirectAtom);
  const roomToParents = useAtomValue(roomToParentsAtom);
  const chatRooms = useAtomValue(chatRoomParentsAtom);
  const { orderedSpaceIds, joinedSpaces } = useOrderedSidebarSpaces();

  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());
  const onCategoryClick = useCategoryHandler(setClosedCategories, (id) => closedCategories.has(id));

  const joinedRoomSet = useMemo(() => new Set(joinedRoomIds), [joinedRoomIds]);
  const joinedSpaceSet = useMemo(() => new Set(joinedSpaces.keys()), [joinedSpaces]);
  const canEditSpace = useSpaceEditPermissions(joinedSpaceSet, joinedRoomSet);

  const allVisibleHomeRooms = useMemo(
    () =>
      sortRoomIdsByName(
        client,
        visibleRoomIds.filter((roomId) => isOrdinaryRoom(client, roomId, directRoomIds))
      ),
    [client, visibleRoomIds, directRoomIds]
  );

  const { unspacedByName, sections: rawSections } = useMemo(
    () =>
      getHomeSpaceSections(
        client,
        orderedSpaceIds,
        joinedRoomIds,
        visibleRoomIds,
        allVisibleHomeRooms,
        directRoomIds,
        roomToParents,
        chatRooms
      ),
    [
      client,
      orderedSpaceIds,
      joinedRoomIds,
      visibleRoomIds,
      allVisibleHomeRooms,
      directRoomIds,
      roomToParents,
      chatRooms,
    ]
  );

  const roomOrders = useRoomOrders();
  const [activityVersion, bumpActivity] = useReducer((count: number) => count + 1, 0);

  const roomsCategoryId = makeNavCategoryId('home', 'room');
  const roomsClosed = closedCategories.has(roomsCategoryId);
  const unspacedMode = roomOrders.modeOf(HOME_ROOM_LIST);
  const unspacedShowTimes = roomOrders.showTimesOf(HOME_ROOM_LIST);

  const unspacedList = useMemo(() => {
    void activityVersion;
    return buildSubRoomList(
      unspacedByName,
      unspacedByName,
      roomToParents,
      chatRooms,
      (top, tree) =>
        orderRoomsForMode(
          client,
          unspacedMode,
          top,
          (ids) => roomOrders.orderOf(HOME_ROOM_LIST, ids),
          tree
        ),
      roomsClosed,
      selectedRoomId
    );
  }, [
    activityVersion,
    client,
    unspacedByName,
    roomToParents,
    chatRooms,
    unspacedMode,
    roomOrders,
    roomsClosed,
    selectedRoomId,
  ]);

  const roomOrder = useMemo<RoomOrder>(
    () => ({
      mode: unspacedMode,
      showTimes: unspacedShowTimes,
      hasSavedOrder: roomOrders.hasSavedOrder(HOME_ROOM_LIST),
      save: (order: string[]) => roomOrders.save(HOME_ROOM_LIST, order),
      setMode: (nextMode: RoomSortMode) =>
        roomOrders.setMode(HOME_ROOM_LIST, nextMode, unspacedList.orderedTop),
      setShowTimes: (show: boolean) => roomOrders.setShowTimes(HOME_ROOM_LIST, show),
    }),
    [roomOrders, unspacedMode, unspacedShowTimes, unspacedList.orderedTop]
  );

  const sectionsRef = useRef<RenderedSpaceRoomSection[]>([]);
  const sections = useMemo<RenderedSpaceRoomSection[]>(() => {
    void activityVersion;
    return buildRenderedSpaceSections({
      client,
      rawSections,
      closedCategories,
      roomToParents,
      chatRooms,
      roomOrders,
      selectedRoomId,
      sectionsRef,
    });
  }, [
    activityVersion,
    client,
    rawSections,
    closedCategories,
    roomToParents,
    chatRooms,
    roomOrders,
    selectedRoomId,
  ]);
  sectionsRef.current = sections;
  const topRoomIdsRef = useRef(unspacedList.tree.top);
  topRoomIdsRef.current = unspacedList.tree.top;
  const unspaced = useMemo(
    () => ({ listId: HOME_ROOM_LIST, joinedSpaceSet, chatRooms, topRoomIdsRef }),
    [joinedSpaceSet, chatRooms]
  );
  const { canMoveRoom, onMoveRoom } = useSpaceRoomDragMove({
    client,
    joinedRoomIds,
    roomToParents,
    canEditSpace,
    roomOrders,
    sectionsRef,
    unspaced,
  });

  const sectionTree = useMemo(() => buildSpaceSectionTree(sections), [sections]);

  const spaceCategoryIds = useMemo(
    () => rawSections.map((section) => section.categoryId),
    [rawSections]
  );
  const shouldDefaultCloseSpaces = unspacedByName.length > 0 || sectionTree.length > 1;
  useLayoutEffect(() => {
    setClosedCategories({
      type: 'INIT_CLOSED',
      categoryIds: shouldDefaultCloseSpaces ? spaceCategoryIds : [],
    });
  }, [shouldDefaultCloseSpaces, spaceCategoryIds, setClosedCategories]);

  const trackedSections = useMemo(
    () => [
      toActivityTrackedSection({
        mode: unspacedMode,
        showTimes: unspacedShowTimes,
        ...unspacedList,
      }),
      ...sections.map(toActivityTrackedSection),
    ],
    [unspacedMode, unspacedShowTimes, unspacedList, sections]
  );
  useRoomActivityListener(trackedSections, bumpActivity);

  const [bridgeVersion, bumpBridgeVersion] = useReducer((count: number) => count + 1, 0);
  useStateEventCallback(
    client,
    useCallback(
      (event) => {
        if (!BRIDGE_INFO_TYPES.includes(event.getType())) return;
        const roomId = event.getRoomId();
        if (roomId && joinedSpaces.has(roomId)) {
          bumpBridgeVersion();
        }
      },
      [joinedSpaces]
    )
  );

  const spaceGroups = useMemo(() => {
    void bridgeVersion;
    const ordinary: typeof sectionTree = [];
    const bridges: typeof sectionTree = [];
    sectionTree.forEach((node) => {
      (hasSpaceBridgeInfo(joinedSpaces.get(node.section.spaceId)) ? bridges : ordinary).push(
        node
      );
    });
    return [
      { id: SPACES_CATEGORY, nodes: ordinary, kind: 'spaces' as const },
      { id: BRIDGES_CATEGORY, nodes: bridges, kind: 'bridges' as const },
    ].flatMap(({ id, nodes, kind }) => {
      if (nodes.length === 0) return [];
      const closed = closedCategories.has(id);
      return [
        {
          id,
          closed,
          kind,
          roomIds: [...new Set(nodes.flatMap((node) => node.subtreeShownRoomIds))],
          nodes,
        },
      ];
    });
  }, [bridgeVersion, sectionTree, joinedSpaces, closedCategories, selectedRoomId]);

  const shortcutRoomIds = useMemo(
    () =>
      collectShortcutRoomIds(
        [
          {
            closed: roomsClosed,
            listedRoomIds: unspacedList.listedRoomIds,
            shownRoomIds: unspacedList.shownRoomIds,
          },
          ...spaceGroups.flatMap<ShortcutRoomEntry>(({ closed, nodes, roomIds }) =>
            !closed
              ? nodes
              : [
                  {
                    closed,
                    listedRoomIds:
                      selectedRoomId && roomIds.includes(selectedRoomId)
                        ? [selectedRoomId]
                        : [],
                    shownRoomIds: roomIds,
                  },
                ]
          ),
        ],
        selectedRoomId
      ),
    [roomsClosed, unspacedList, spaceGroups, selectedRoomId]
  );

  return {
    allVisibleHomeRooms,
    unspaced: unspacedByName,
    closedCategories,
    roomsCategoryId,
    roomsClosed,
    unspacedShownRoomIds: unspacedList.shownRoomIds,
    tree: unspacedList.tree,
    listedRoomIds: unspacedList.listedRoomIds,
    roomOrder,
    sections,
    sectionTree,
    spaceGroups,
    shortcutRoomIds,
    onCategoryClick,
    onReorder: roomOrders.save,
    canMoveRoom,
    onMoveRoom,
  };
}
