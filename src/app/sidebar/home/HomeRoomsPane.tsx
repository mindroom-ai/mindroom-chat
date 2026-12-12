import { useEffect, useState } from 'react';
import { Icon, Icons, Text } from 'folds';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { makeNavCategoryId } from '../../ui/nav/closedNavCategories';
import { NavCategory, NavEmptyLayout } from '../../ui/nav/NavItem';
import { makeNavScrollMemoryKey, useNavVirtualizer } from '../../ui/nav/navScrollMemory';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import {
  getRoomNotificationMode,
  useRoomsNotificationPreferencesContext,
} from '../../matrix/hooks/useRoomsNotificationPreferences';
import {
  useCreateSpaceModalState,
  useOpenCreateSpaceModal,
} from '../../navigation/useCreateSpaceModal';
import { getHomeCreatePath, getHomeRoomPath } from '../../routes/pathUtils';
import { useHomeCreateSelected } from '../../routes/useHomeSelected';
import { useOfferedRailButtons } from '../../settings/railButtons';
import { RoomNavItem } from '../room-nav/RoomNavItem';
import { SortableRoomGroup } from '../room-nav/SortableRoomList';
import { SpaceRoomSection } from '../space/SpaceRoomSection';
import * as spaceSectionCss from '../space/SpaceRoomSection.css';
import { HomeEmptyRoomAction, HomeNewSpaceRow, HomeSectionHeader, useHomeAddRoomsMenu } from './HomeSectionChrome';
import { HomeUnspacedRoomsSection } from './HomeUnspacedRoomsSection';
import type { useHomeRoomSections } from './useHomeRoomSections';

const ROOM_ROW_HEIGHT = 36;

type HomeRoomsPaneProps = {
  viewport: HTMLDivElement;
  rooms: ReturnType<typeof useHomeRoomSections>;
  isEmptyHome: boolean;
  selectedRoomId?: string;
  revealRoomId?: string;
  homeRoomPath: (roomId: string) => string;
  openJoin: (opener?: HTMLElement | null) => void;
};

/** The Rooms pane owns its virtualizer and one sortable context across all its sections. */
export function HomeRoomsPane({ viewport, rooms, isEmptyHome, selectedRoomId, revealRoomId, homeRoomPath, openJoin }: HomeRoomsPaneProps) {
  const client = useMatrixClient();
  const navigate = useNavigate();
  const { t } = useTranslation();
  const createSelected = useHomeCreateSelected();
  const notificationPreferences = useRoomsNotificationPreferencesContext();
  const { roomsCategoryId, roomsClosed, listedRoomIds, unspacedShownRoomIds, tree, roomOrder, sections, spaceGroups, onCategoryClick, onReorder } = rooms;
  const selectedRoom = selectedRoomId ? client.getRoom(selectedRoomId) : undefined;
  const { createSpace: canCreateSpace } = useOfferedRailButtons();
  const openCreateSpace = useOpenCreateSpaceModal();
  const handleCreateSpace = () => openCreateSpace(undefined, { navigateOnCreate: false });
  const addRoomsMenu = useHomeAddRoomsMenu({
    onCreate: () => void navigate(getHomeCreatePath()),
    onJoin: openJoin,
    onCreateSpace: canCreateSpace ? handleCreateSpace : undefined,
  });

  const virtualizer = useNavVirtualizer(makeNavScrollMemoryKey(client.getSafeUserId(), 'home'), {
    getScrollElement: () => viewport,
    count: listedRoomIds.length,
    getItemKey: (index) => listedRoomIds[index] ?? index,
    estimateSize: () => ROOM_ROW_HEIGHT,
    overscan: 10,
  });
  useEffect(() => {
    if (!revealRoomId) return;
    const row = viewport.querySelector('a[aria-current="page"]');
    if (row) row.scrollIntoView?.({ block: 'nearest' });
    else {
      const index = listedRoomIds.indexOf(revealRoomId);
      if (index !== -1) virtualizer.scrollToIndex(index, { align: 'start' });
    }
    // Sort and sync must not replay a route's reveal while the user is browsing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealRoomId, viewport]);

  const [pendingCreatedSpaceId, setPendingCreatedSpaceId] = useState<string>();
  const createSpaceModalOpen = useCreateSpaceModalState() !== undefined;
  const readyCreatedSpaceId =
    pendingCreatedSpaceId &&
    !createSpaceModalOpen &&
    sections.some((section) => section.spaceId === pendingCreatedSpaceId)
      ? pendingCreatedSpaceId
      : undefined;
  useEffect(() => {
    if (!readyCreatedSpaceId) return;
    // Let the dialog's own restoration run first if its opener survived the initial sync.
    const timer = window.setTimeout(() => {
      setPendingCreatedSpaceId(undefined);
      const { activeElement, body } = viewport.ownerDocument;
      if (activeElement && activeElement !== body && activeElement.isConnected) return;
      const categoryId = makeNavCategoryId('home', 'space', readyCreatedSpaceId);
      const targets = [
        ...viewport.querySelectorAll<HTMLElement>(
          'button[data-category-id^="home|space|"], [data-home-room-action="new-space"]'
        ),
      ];
      const target =
        targets.find((element) => element.dataset.categoryId === categoryId) ?? targets[0];
      const name = target?.parentElement?.querySelector<HTMLElement>('[data-space-focus]');
      (name ?? target)?.focus({ preventScroll: true });
    }, 0);
    return () => window.clearTimeout(timer);
  }, [readyCreatedSpaceId, viewport]);

  return (
    <>
      {addRoomsMenu.popover}
    <SortableRoomGroup canMoveRoom={rooms.canMoveRoom} onMoveRoom={rooms.onMoveRoom}>
      {isEmptyHome ? (
        <NavEmptyLayout
          icon={<Icon size="600" src={Icons.Hash} />}
          title={
            <Text size="H5" align="Center">
              {t('nav.noRooms')}
            </Text>
          }
          content={
            <Text size="T300" align="Center">
              {t('nav.noRoomsDescription')}
            </Text>
          }
          options={
            <NavCategory>
              <HomeEmptyRoomAction
                action="create"
                icon={Icons.Plus}
                label={t('nav.createRoom')}
                selected={createSelected}
                onSelect={() => void navigate(getHomeCreatePath())}
              />
              <HomeEmptyRoomAction
                action="join"
                icon={Icons.Link}
                label={t('sharedUi.joinAddressPrompt.joinARoom')}
                onSelect={() => openJoin()}
              />
              {canCreateSpace && (
                <HomeEmptyRoomAction
                  action="create-space"
                  icon={Icons.SpacePlus}
                  label={t('nav.createSpace')}
                  onSelect={() =>
                    openCreateSpace(undefined, {
                      navigateOnCreate: false,
                      onCreated: setPendingCreatedSpaceId,
                    })
                  }
                />
              )}
            </NavCategory>
          }
        />
      ) : (
        <div className={spaceSectionCss.SpaceSectionStack}>
          <HomeUnspacedRoomsSection
            roomsCategoryId={roomsCategoryId}
            roomsClosed={roomsClosed}
            listedRoomIds={listedRoomIds}
            shownRoomIds={unspacedShownRoomIds}
            selectedRoomId={selectedRoomId}
            tree={tree}
            roomOrder={roomOrder}
            virtualizer={virtualizer}
            addRoomsMenu={addRoomsMenu}
            onCategoryClick={onCategoryClick}
            roomPath={homeRoomPath}
          />
          {spaceGroups.map(({ id, kind, closed, roomIds, nodes }) => (
            <NavCategory key={id} className={spaceSectionCss.SpaceSectionStack}>
              <HomeSectionHeader
                label={
                  kind === 'spaces'
                    ? t('commandPalette.sections.spaces')
                    : t('featureUi.homeNav.chatBridges')
                }
                categoryId={id}
                closed={closed}
                roomIds={roomIds}
                selectedRoomId={selectedRoomId}
                onCategoryClick={onCategoryClick}
              />
              {closed && selectedRoom && roomIds.includes(selectedRoom.roomId) && (
                <RoomNavItem
                  room={selectedRoom}
                  selected
                  linkPath={homeRoomPath(selectedRoom.roomId)}
                  notificationMode={getRoomNotificationMode(
                    notificationPreferences,
                    selectedRoom.roomId
                  )}
                />
              )}
              {!closed &&
                nodes.map((node) => (
                  <SpaceRoomSection
                    key={node.section.categoryId}
                    section={node.section}
                    childNodes={node.children}
                    subtreeShownRoomIds={node.subtreeShownRoomIds}
                    spaceId={node.section.spaceId}
                    spaceIdOrAlias={node.section.spaceId}
                    selectedRoomId={selectedRoomId}
                    onCategoryClick={onCategoryClick}
                    onReorder={onReorder}
                    roomPath={getHomeRoomPath}
                    showOverview
                    quietUnread
                    pinMode="toggle"
                  />
                ))}
            </NavCategory>
          ))}
          {canCreateSpace && <HomeNewSpaceRow onCreateSpace={handleCreateSpace} />}
        </div>
      )}
    </SortableRoomGroup>
    </>
  );
}
