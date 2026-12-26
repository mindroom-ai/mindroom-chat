import { useOpenDestination } from '../../navigation/destinationContext';
import { useEffect, useLayoutEffect, useState } from 'react';
import classNames from 'classnames';
import { Icon, Icons, Text } from 'folds';
import { defaultRangeExtractor, type Range } from '@tanstack/react-virtual';
import { useTranslation } from 'react-i18next';
import { makeNavCategoryId } from '../../ui/nav/closedNavCategories';
import { NavCategory, NavEmptyLayout } from '../../ui/nav/NavItem';
import { makeNavScrollMemoryKey, useNavVirtualizer } from '../../ui/nav/navScrollMemory';
import { revealCurrentNavLink } from '../../ui/nav/useRevealCurrentNavLink';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { findSelectedDescendantSection } from '../../spaces/spaceSectionTree';
import {
  useCreateSpaceModalState,
  useOpenCreateSpaceModal,
} from '../../navigation/useCreateSpaceModal';
import { getHomeRoomPath } from '../../routes/pathUtils';
import { useOfferedRailButtons } from '../../settings/railButtons';
import { SortableRoomGroup } from '../room-nav/SortableRoomList';
import { RetainedSpaceRoomRow } from '../space/RetainedSpaceRoomRow';
import { SpaceRoomSection } from '../space/SpaceRoomSection';
import { RoomListRowSize, SpaceSectionStack } from '../space/SpaceRoomSection.css';
import { HomeEmptyRoomAction, HomeSectionHeader, useHomeAddRoomsMenu } from './HomeSectionChrome';
import { HomeUnspacedRoomsSection } from './HomeUnspacedRoomsSection';
import type { useHomeRoomSections } from './useHomeRoomSections';

const ROOM_ROW_HEIGHT = 36;

type HomeRoomsPaneProps = {
  viewport: HTMLDivElement;
  rooms: ReturnType<typeof useHomeRoomSections>;
  isEmptyHome: boolean;
  createSelected: boolean;
  selectedRoomId?: string;
  revealRoomId?: string;
  homeRoomPath: (roomId: string) => string;
  openJoin: (opener?: HTMLElement | null) => void;
};

/** The Rooms pane owns its virtualizer and one sortable context across all its sections. */
export function HomeRoomsPane({
  viewport,
  rooms,
  isEmptyHome,
  createSelected,
  selectedRoomId,
  revealRoomId,
  homeRoomPath,
  openJoin,
}: HomeRoomsPaneProps) {
  const client = useMatrixClient();
  const openDestination = useOpenDestination();
  const { t } = useTranslation();
  const {
    roomsCategoryId,
    roomsClosed,
    listedRoomIds,
    unspacedShownRoomIds,
    tree,
    roomOrder,
    sections,
    spaceGroups,
    closedCategories,
    onCategoryClick,
    onReorder,
  } = rooms;
  const selectedRoom = selectedRoomId ? client.getRoom(selectedRoomId) : undefined;
  const { createSpace: canCreateSpace } = useOfferedRailButtons();
  const openCreateSpace = useOpenCreateSpaceModal();
  const handleCreateSpace = () => openCreateSpace(undefined, { navigateOnCreate: false });
  const addRoomsMenu = useHomeAddRoomsMenu({
    onCreate: () => openDestination({ destination: 'page/create-room' }),
    onJoin: openJoin,
    onCreateSpace: canCreateSpace ? handleCreateSpace : undefined,
  });

  const includesRevealRoom = (roomId: string): boolean =>
    roomId === revealRoomId || (tree.children.get(roomId)?.some(includesRevealRoom) ?? false);
  const revealIndex = revealRoomId ? listedRoomIds.findIndex(includesRevealRoom) : -1;
  const virtualizer = useNavVirtualizer(makeNavScrollMemoryKey(client.getSafeUserId(), 'home'), {
    getScrollElement: () => viewport,
    initialRect: { width: viewport.clientWidth, height: viewport.clientHeight },
    count: listedRoomIds.length,
    getItemKey: (index) => listedRoomIds[index] ?? index,
    estimateSize: () => ROOM_ROW_HEIGHT,
    overscan: 10,
    // A sub-room lives inside its parent's tile. Render that tile for the reveal, even offscreen.
    rangeExtractor:
      revealIndex === -1
        ? defaultRangeExtractor
        : (range: Range) => {
            const indexes = defaultRangeExtractor(range);
            return indexes.includes(revealIndex)
              ? indexes
              : [...indexes, revealIndex].sort((a, b) => a - b);
          },
  });
  useLayoutEffect(() => {
    if (revealRoomId === undefined) return;
    const link = viewport.querySelector('a[aria-current="page"]');
    if (!link) return;
    revealCurrentNavLink(viewport);
    if (revealIndex === -1) return;
    // The first scroll brings the surrounding tiles into range. Their measurements may move
    // the destination past the viewport edge before paint; reveal the same attached row again.
    requestAnimationFrame(() => {
      if (viewport.isConnected && viewport.contains(link) && link.matches('[aria-current="page"]'))
        revealCurrentNavLink(viewport);
    });
  }, [revealIndex, revealRoomId, viewport]);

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
                  onSelect={() => openDestination({ destination: 'page/create-room' })}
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
          <div className={classNames(SpaceSectionStack, RoomListRowSize)}>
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
              closedCategories={closedCategories}
              onCategoryClick={onCategoryClick}
              roomPath={homeRoomPath}
            />
            {spaceGroups.map(({ id, kind, closed, roomIds, nodes }) => {
              const createHere = kind === 'spaces' && canCreateSpace;
              if (!nodes.length && !createHere) return null;
              return (
                <NavCategory key={id}>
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
                    addAction={
                      createHere
                        ? {
                            action: 'new-space',
                            label: t('featureUi.createSpace.createSpaceModal.newSpace'),
                            onClick: handleCreateSpace,
                          }
                        : undefined
                    }
                  />
                  {closed && selectedRoom && roomIds.includes(selectedRoom.roomId) && (
                    <RetainedSpaceRoomRow
                      room={selectedRoom}
                      owner={findSelectedDescendantSection(nodes, selectedRoomId)}
                      roomPath={getHomeRoomPath}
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
                        closedCategories={closedCategories}
                        onCategoryClick={onCategoryClick}
                        onReorder={onReorder}
                        roomPath={getHomeRoomPath}
                        showOverview
                        quietUnread
                        pinMode="toggle"
                      />
                    ))}
                </NavCategory>
              );
            })}
          </div>
        )}
      </SortableRoomGroup>
    </>
  );
}
