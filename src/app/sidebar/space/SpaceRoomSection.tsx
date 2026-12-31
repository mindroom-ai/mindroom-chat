import { type MouseEventHandler, useMemo, useReducer, useRef } from 'react';
import classNames from 'classnames';
import { useAtom, useAtomValue } from 'jotai';
import type { Room } from 'matrix-js-sdk';
import { NavCategory } from '../../ui/nav/NavItem';
import { useCategoryHandler } from '../../ui/nav/useCategoryHandler';
import { useClosedNavCategoriesAtom } from '../../ui/nav/useClosedNavCategories';
import { subspaceOrderKey, useRoomOrders } from '../room-nav/roomOrder';
import { createRoomActivityCache, useRoomActivityListener } from '../room-nav/roomActivity';
import {
  SortableRoomList,
  SortableRoomRow,
  SortableSubspaceList,
  useRoomSectionDrop,
} from '../room-nav/SortableRoomList';
import { RoomNavItem } from '../room-nav/RoomNavItem';
import { RoomBranch } from '../room-nav/SubRoomRows';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useVisibleRooms } from '../../matrix/state/archivedRooms';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { chatRoomParentsAtom, roomToParentsAtom } from '../../matrix/state/roomToParents';
import { getSpaceRoomPath } from '../../routes/pathUtils';
import { getSpaceSearchRooms } from '../../matrix/state/useSpaceSearchRooms';
import { sortRoomIdsByName } from '../../lib/nameOrder';
import { getDescendantSubspaces, getSpaceRoomSections } from '../../spaces/spaceRoomSections';
import {
  type SpaceSectionTreeNode,
  buildSpaceSectionTree,
  collectShortcutRoomIds,
  findSelectedDescendantSection,
} from '../../spaces/spaceSectionTree';
import {
  type RenderedSpaceRoomSection,
  buildRenderedSpaceSections,
  buildSpaceSortOptions,
  toActivityTrackedSection,
  useSpaceEditPermissions,
  useSpaceRoomDragMove,
} from './spaceSectionHelpers';
import { RetainedSpaceRoomRow, useSpaceRoomRowProps } from './RetainedSpaceRoomRow';
import { SpaceSectionHeader } from './SpaceSectionHeader';
import * as css from './SpaceRoomSection.css';

export type { RenderedSpaceRoomSection };

const EMPTY_CHILD_NODES: readonly SpaceSectionTreeNode<RenderedSpaceRoomSection>[] = [];

const walkChain = (
  start: string | undefined,
  exclude: string,
  nextOf: (id: string) => string | undefined
): string[] => {
  const chain: string[] = [];
  const seen = new Set<string>([exclude]);
  let cur = start;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    chain.push(cur);
    cur = nextOf(cur);
  }
  return chain;
};

/**
 * Derives a space's visible rooms, inline collapsible room/sub-space sections, shortcut order,
 * per-space and per-sub-space sort controls, live activity sorting, and drag-and-drop handlers.
 */
export function useSpaceRoomSections(
  spaceId: string,
  selectedRoomId: string | undefined,
  parentSpaceId?: string,
  { reuseActivityTimestamps = false }: { reuseActivityTimestamps?: boolean } = {}
) {
  const client = useMatrixClient();
  const joinedRoomIds = useAtomValue(allRoomsAtom);
  const visibleJoinedRoomIds = useVisibleRooms(joinedRoomIds);
  const directRoomIds = useAtomValue(mDirectAtom);
  const roomToParents = useAtomValue(roomToParentsAtom);
  const chatRooms = useAtomValue(chatRoomParentsAtom);
  const closedCategoriesAtom = useClosedNavCategoriesAtom();
  const [closedCategories, setClosedCategories] = useAtom(closedCategoriesAtom);
  const isCategoryClosed = (categoryId: string) => closedCategories.has(categoryId);
  const onCategoryClick = useCategoryHandler(setClosedCategories, isCategoryClosed);

  const joinedRoomSet = useMemo(() => new Set(joinedRoomIds), [joinedRoomIds]);
  const descendantSubspaces = useMemo(
    () => getDescendantSubspaces(client, spaceId, joinedRoomIds, roomToParents),
    [client, spaceId, joinedRoomIds, roomToParents]
  );
  const trackedSpaceIds = useMemo(
    () => new Set([spaceId, ...descendantSubspaces]),
    [spaceId, descendantSubspaces]
  );
  const canEditSpace = useSpaceEditPermissions(trackedSpaceIds, joinedRoomSet);

  const spaceRoomsByName = useMemo(
    () =>
      sortRoomIdsByName(
        client,
        getSpaceSearchRooms(client, spaceId, visibleJoinedRoomIds, directRoomIds, roomToParents)
      ),
    [client, spaceId, visibleJoinedRoomIds, directRoomIds, roomToParents]
  );
  const rawSections = useMemo(
    () =>
      getSpaceRoomSections(
        client,
        spaceId,
        joinedRoomIds,
        visibleJoinedRoomIds,
        spaceRoomsByName,
        directRoomIds,
        roomToParents,
        chatRooms,
        canEditSpace
      ),
    [
      client,
      spaceId,
      joinedRoomIds,
      visibleJoinedRoomIds,
      spaceRoomsByName,
      directRoomIds,
      roomToParents,
      chatRooms,
      canEditSpace,
    ]
  );
  const roomOrders = useRoomOrders();
  const [activityVersion, bumpActivity] = useReducer((count: number) => count + 1, 0);
  const rootAncestors = useMemo(
    () =>
      walkChain(parentSpaceId, spaceId, (id) =>
        [...(roomToParents.get(id) ?? [])].find(
          (parentId) =>
            joinedRoomSet.has(parentId) && Boolean(client.getRoom(parentId)?.isSpaceRoom())
        )
      ),
    [client, joinedRoomSet, parentSpaceId, roomToParents, spaceId]
  );

  const sectionsRef = useRef<RenderedSpaceRoomSection[]>([]);
  // Room times belong to the pane's structural scope, not to the current folds or selection.
  const { activity, buildSections } = useMemo(() => {
    const activity = reuseActivityTimestamps ? createRoomActivityCache() : undefined;
    const buildSections = (
      closedCategories: ReadonlySet<string>,
      selectedRoomId: string | undefined
    ) =>
      buildRenderedSpaceSections({
        client,
        rawSections,
        rootAncestors,
        closedCategories,
        roomToParents,
        chatRooms,
        roomOrders,
        selectedRoomId,
        sectionsRef,
        readActivity: activity?.read,
      });
    return { activity, buildSections };
  }, [
    reuseActivityTimestamps,
    client,
    rawSections,
    rootAncestors,
    roomToParents,
    chatRooms,
    roomOrders,
  ]);

  const sections = useMemo(() => {
    void activityVersion;
    return buildSections(closedCategories, selectedRoomId);
  }, [activityVersion, buildSections, closedCategories, selectedRoomId]);

  const sectionTree = useMemo(() => {
    type Node = SpaceSectionTreeNode<RenderedSpaceRoomSection>;
    // Order the visual siblings only after the graph walk and attachment have assigned ownership.
    const orderSiblings = (nodes: Node[], parentId: string): Node[] => {
      const roots = nodes.filter((node) => node.section.isRoot);
      const byId = new Map(
        nodes.filter((node) => !node.section.isRoot).map((node) => [node.section.spaceId, node])
      );
      const ids = roomOrders.orderOf(subspaceOrderKey(parentId), [...byId.keys()]);
      return [
        ...roots,
        ...ids.map((id) => {
          const node = byId.get(id)!;
          // Hidden children still determine the retained room's owner in attachment order.
          return node.section.closed
            ? node
            : { ...node, children: orderSiblings(node.children, id) };
        }),
      ];
    };
    return orderSiblings(buildSpaceSectionTree(sections), spaceId);
  }, [sections, spaceId, roomOrders]);

  const trackedSections = useMemo(() => sections.map(toActivityTrackedSection), [sections]);
  useRoomActivityListener(trackedSections, bumpActivity, { cache: activity });

  const shortcutRoomIds = useMemo(
    () => collectShortcutRoomIds(sectionTree, selectedRoomId),
    [sectionTree, selectedRoomId]
  );

  sectionsRef.current = sections;
  const { canMoveRoom, onMoveRoom } = useSpaceRoomDragMove({
    client,
    joinedRoomIds,
    roomToParents,
    canEditSpace,
    roomOrders,
    sectionsRef,
  });

  const rootInheritFrom = rootAncestors.length > 0 ? rootAncestors : undefined;
  const rootSection = sections.find((section) => section.isRoot);
  const sort = buildSpaceSortOptions({
    spaceId,
    inheritFrom: rootInheritFrom,
    roomOrders,
    orderedTop: rootSection?.orderedTop,
    sectionsRef,
  });

  return {
    sections,
    sectionTree,
    shortcutRoomIds,
    sort,
    closedCategories,
    onCategoryClick,
    onReorder: roomOrders.save,
    onReorderSubspaces: roomOrders.saveSubspaces,
    canMoveRoom,
    onMoveRoom,
  };
}

export type SpaceRoomSectionProps = {
  section: RenderedSpaceRoomSection;
  /** Nested descendant sub-space tree nodes under this section. */
  childNodes?: readonly SpaceSectionTreeNode<RenderedSpaceRoomSection>[];
  /** Deduplicated room membership across this section and all descendants (for collapsed unread roll-up). */
  subtreeShownRoomIds?: readonly string[];
  /** Nesting depth (0 for top-level Home spaces and direct Space sub-spaces). */
  depth?: number;
  spaceId: string;
  spaceIdOrAlias: string;
  selectedRoomId: string | undefined;
  closedCategories: ReadonlySet<string>;
  onCategoryClick: MouseEventHandler<HTMLElement>;
  onReorder: (spaceId: string, order: string[]) => void;
  /** Custom path builder (e.g. `getHomeRoomPath` on Home); keeps room actions in that view. */
  roomPath?: (roomIdOrAlias: string) => string;
  /** Use calm quiet dots for collapsed unread state (Home sidebar). */
  quietUnread?: boolean;
};

/** One collapsible room section (and its nested sub-spaces) in a Space or Home sidebar. */
export function SpaceRoomSection({
  section,
  childNodes = EMPTY_CHILD_NODES,
  subtreeShownRoomIds,
  depth = 0,
  spaceId,
  spaceIdOrAlias,
  selectedRoomId,
  closedCategories,
  onCategoryClick,
  onReorder,
  roomPath,
  quietUnread = false,
}: SpaceRoomSectionProps) {
  const client = useMatrixClient();
  const previewPath = roomPath ?? ((roomId: string) => getSpaceRoomPath(spaceIdOrAlias, roomId));
  const rowProps = useSpaceRoomRowProps(previewPath, roomPath ? undefined : spaceId);
  const spaceRoomProps = (room: Room) =>
    rowProps(room, room.roomId === selectedRoomId, section.showTimes, section.readActivity);
  const sectionDrop = useRoomSectionDrop(section.spaceId);
  const sectionSpace = client.getRoom(section.spaceId) ?? undefined;
  if (!sectionSpace) return null;
  const parentSpace = section.parentSpaceId
    ? (client.getRoom(section.parentSpaceId) ?? undefined)
    : undefined;

  const { className: sectionDropClassName, ...sectionDropProps } = sectionDrop;
  const selectedDescendantOwner =
    section.closed &&
    selectedRoomId !== undefined &&
    !section.listedRoomIds.includes(selectedRoomId)
      ? findSelectedDescendantSection(childNodes, selectedRoomId)
      : undefined;
  const selectedDescendantRoom =
    selectedDescendantOwner && selectedRoomId !== undefined
      ? (client.getRoom(selectedRoomId) ?? undefined)
      : undefined;
  const visibleChildren = section.closed ? EMPTY_CHILD_NODES : childNodes;
  const unreadShownRoomIds = subtreeShownRoomIds ?? section.shownRoomIds;

  // A retained active room from a collapsed descendant renders as a plain non-draggable row so
  // releasing a drag inside this collapsed parent cannot drop it onto the parent space.
  const roomRows =
    section.closed && selectedDescendantOwner && selectedDescendantRoom ? (
      <RetainedSpaceRoomRow
        room={selectedDescendantRoom}
        owner={selectedDescendantOwner}
        roomPath={previewPath}
        spaceId={roomPath ? undefined : spaceId}
      />
    ) : (
      <SortableRoomList
        listId={section.spaceId}
        roomIds={section.listedRoomIds}
        onReorder={(order) => onReorder(section.spaceId, order)}
        reorderDisabled={section.mode === 'recent'}
      >
        {section.listedRoomIds.map((roomId) => {
          const room = client.getRoom(roomId);
          if (!room) return null;
          return (
            <RoomBranch
              key={roomId}
              parent={room}
              showBranch={!section.closed}
              tree={section.tree}
              selectedRoomId={selectedRoomId}
              closedCategories={closedCategories}
              onCategoryClick={onCategoryClick}
              previewPath={previewPath}
              renderRow={(child, inBranch, branch) => {
                const Row = inBranch ? RoomNavItem : SortableRoomRow;
                return (
                  <Row
                    {...spaceRoomProps(child)}
                    inBranch={inBranch || undefined}
                    branch={branch}
                    removeFromSpaceId={inBranch ? undefined : section.spaceId}
                  />
                );
              }}
            />
          );
        })}
      </SortableRoomList>
    );

  const hasRoomRows = section.listedRoomIds.length > 0 || selectedDescendantRoom !== undefined;
  const hasNestedBody = hasRoomRows || visibleChildren.length > 0;

  return (
    <NavCategory
      {...sectionDropProps}
      className={classNames(sectionDropClassName, !section.isRoot && css.SpaceSectionNode)}
      data-depth={section.isRoot ? undefined : depth}
      data-expanded={!section.isRoot && !section.closed ? 'true' : undefined}
    >
      <SpaceSectionHeader
        space={sectionSpace}
        parentSpace={parentSpace}
        isRoot={section.isRoot}
        isEmpty={section.isEmpty && childNodes.length === 0}
        categoryId={section.categoryId}
        closed={section.closed}
        shownRoomIds={unreadShownRoomIds}
        selectedRoomId={selectedRoomId}
        onCategoryClick={onCategoryClick}
        sort={section.sort}
        quietUnread={quietUnread}
        headingLevel={3 + depth}
      />
      {section.isRoot
        ? roomRows
        : hasNestedBody && (
            <div className={css.NestedChildren}>
              {hasRoomRows && roomRows}
              <SortableSubspaceList
                parentId={section.spaceId}
                spaceIds={visibleChildren.map((child) => child.section.spaceId)}
              >
                {visibleChildren.map((child) => (
                  <SpaceRoomSection
                    key={child.section.categoryId}
                    section={child.section}
                    childNodes={child.children}
                    subtreeShownRoomIds={child.subtreeShownRoomIds}
                    depth={depth + 1}
                    spaceId={roomPath ? child.section.spaceId : spaceId}
                    spaceIdOrAlias={roomPath ? child.section.spaceId : spaceIdOrAlias}
                    selectedRoomId={selectedRoomId}
                    closedCategories={closedCategories}
                    onCategoryClick={onCategoryClick}
                    onReorder={onReorder}
                    roomPath={roomPath}
                    quietUnread={quietUnread}
                  />
                ))}
              </SortableSubspaceList>
            </div>
          )}
    </NavCategory>
  );
}
