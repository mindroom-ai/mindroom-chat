import { type MouseEventHandler, useCallback, useEffect, useState } from 'react';
import classNames from 'classnames';
import type { RectCords } from 'folds';
import type { Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  getRoomNotificationMode,
  useRoomsNotificationPreferencesContext,
} from '../../matrix/hooks/useRoomsNotificationPreferences';
import { getHomeRoomPath } from '../../routes/pathUtils';
import { NavCategory } from '../../ui/nav/NavItem';
import type { useNavVirtualizer } from '../../ui/nav/navScrollMemory';
import { VirtualTile } from '../../ui/VirtualTile';
import { SectionMenuPopOut } from '../SectionMenuPopOut';
import { RoomNavItem } from '../room-nav/RoomNavItem';
import { getRoomActivityTimestamp } from '../room-nav/roomActivity';
import { HOME_ROOM_LIST, type RoomOrder } from '../room-nav/roomOrder';
import { RoomSortMenuContent } from '../room-nav/RoomSortMenuContent';
import {
  SortableRoomList,
  SortableRoomRow,
  useRoomSectionDrop,
} from '../room-nav/SortableRoomList';
import { RoomBranch, type SubRoomTree } from '../room-nav/SubRoomRows';
import * as spaceSectionCss from '../space/SpaceRoomSection.css';
import { type HomeAddRoomsMenu, HomeSectionHeader } from './HomeSectionChrome';

type HomeUnspacedRoomsSectionProps = {
  roomsCategoryId: string;
  roomsClosed: boolean;
  listedRoomIds: string[];
  shownRoomIds: string[];
  selectedRoomId: string | undefined;
  tree: SubRoomTree;
  roomOrder: Omit<RoomOrder, 'setShowTimes'>;
  virtualizer: ReturnType<typeof useNavVirtualizer<HTMLDivElement, Element>>;
  addRoomsMenu: HomeAddRoomsMenu;
  closedCategories: ReadonlySet<string>;
  onCategoryClick: MouseEventHandler<HTMLElement>;
  roomPath: (roomId: string) => string;
};

/** Home's unspaced Rooms section, registered as a droppable boundary inside Home's SortableRoomGroup. */
export function HomeUnspacedRoomsSection({
  roomsCategoryId,
  roomsClosed,
  listedRoomIds,
  shownRoomIds,
  selectedRoomId,
  tree,
  roomOrder,
  virtualizer,
  addRoomsMenu,
  closedCategories,
  onCategoryClick,
  roomPath,
}: HomeUnspacedRoomsSectionProps) {
  const client = useMatrixClient();
  const { t } = useTranslation();
  const [sortMenu, setSortMenu] = useState<{ anchor: RectCords; opener: HTMLButtonElement }>();
  const closeSortMenu = useCallback(() => setSortMenu(undefined), []);
  const sectionLabel = t('featureUi.homeNav.outsideSpaces');
  const optionsLabel = t('featureUi.spaceNav.subspaceOptions', { name: sectionLabel });
  const hasRooms = shownRoomIds.length > 0;
  useEffect(() => {
    if (!hasRooms) setSortMenu(undefined);
  }, [hasRooms]);
  const { className: sectionDropClassName, ...sectionDropProps } =
    useRoomSectionDrop(HOME_ROOM_LIST);
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  const rowProps = (room: Room) => ({
    room,
    linkPath: roomPath(room.roomId),
    selected: room.roomId === selectedRoomId,
    notificationMode: getRoomNotificationMode(notificationPreferences, room.roomId),
    activityTimestamp: roomOrder.showTimes
      ? getRoomActivityTimestamp(room) || undefined
      : undefined,
  });

  return (
    <NavCategory
      data-testid="room-nav-category"
      {...sectionDropProps}
      className={classNames(sectionDropClassName, spaceSectionCss.SpaceSectionNode)}
      data-depth="0"
      data-expanded={!roomsClosed || listedRoomIds.length > 0 ? 'true' : undefined}
    >
      <HomeSectionHeader
        label={sectionLabel}
        categoryId={roomsCategoryId}
        closed={roomsClosed}
        roomIds={shownRoomIds}
        selectedRoomId={selectedRoomId}
        onCategoryClick={onCategoryClick}
        addAction={{
          action: 'add',
          label: t('featureUi.homeNav.addRooms'),
          menuOpen: addRoomsMenu.isOpen,
          onClick: addRoomsMenu.open,
        }}
        optionsAction={
          hasRooms
            ? {
                label: optionsLabel,
                menuOpen: Boolean(sortMenu),
                onClick: ({ currentTarget }) =>
                  setSortMenu({
                    anchor: currentTarget.getBoundingClientRect(),
                    opener: currentTarget,
                  }),
              }
            : undefined
        }
      />
      {hasRooms && sortMenu && (
        <SectionMenuPopOut
          anchor={sortMenu.anchor}
          align="End"
          returnFocusTo={sortMenu.opener}
          onClose={closeSortMenu}
          menuRole="menu"
          label={optionsLabel}
        >
          <RoomSortMenuContent
            mode={roomOrder.mode}
            hasSavedOrder={roomOrder.hasSavedOrder}
            onModeChange={roomOrder.setMode}
            onClose={closeSortMenu}
            collapsible={false}
          />
        </SectionMenuPopOut>
      )}
      <SortableRoomList
        listId={HOME_ROOM_LIST}
        roomIds={listedRoomIds}
        onReorder={roomOrder.save}
        reorderDisabled={roomOrder.mode === 'recent'}
      >
        <div style={{ position: 'relative', height: virtualizer.getTotalSize() }}>
          {virtualizer.getVirtualItems().map((item) => {
            const roomId = listedRoomIds[item.index];
            const room = client.getRoom(roomId);
            if (!room) return null;
            return (
              <VirtualTile
                // By room, so a row's open prompt stays with its room when the list shifts.
                key={roomId}
                virtualItem={item}
                ref={virtualizer.measureElement}
              >
                {roomsClosed ? (
                  <SortableRoomRow {...rowProps(room)} />
                ) : (
                  <RoomBranch
                    parent={room}
                    tree={tree}
                    selectedRoomId={selectedRoomId}
                    closedCategories={closedCategories}
                    onCategoryClick={onCategoryClick}
                    previewPath={getHomeRoomPath}
                    renderRow={(child, inBranch, branch) =>
                      inBranch ? (
                        <RoomNavItem {...rowProps(child)} subRoom inBranch branch={branch} />
                      ) : (
                        <SortableRoomRow {...rowProps(child)} branch={branch} />
                      )
                    }
                  />
                )}
              </VirtualTile>
            );
          })}
        </div>
      </SortableRoomList>
    </NavCategory>
  );
}
