import { type MouseEventHandler, type ReactNode, useMemo, useState } from 'react';
import { atom, useAtomValue } from 'jotai';
import { Avatar, Box, Text, config, type RectCords } from 'folds';
import { useTranslation } from 'react-i18next';
import {
  EventTimeline,
  KnownMembership,
  RoomType,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from 'matrix-js-sdk';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import { makeNavCategoryId } from '../../ui/nav/closedNavCategories';
import { NavItem, NavItemContent, NavLink } from '../../ui/nav/NavItem';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { RoomIcon } from '../../avatars/RoomAvatar';
import { Menu } from '../../ui/glass/GlassPrimitives';
import { MenuGroup } from '../../ui/MenuEntry';
import { useListRoomsRefusal } from '../../rooms/create/useListRoomsRefusal';
import { useRoomActionDialog } from '../../room/useRoomActionDialog';
import { TakeOffParentEntry } from '../../room/TakeOffParentEntry';
import { RoomRowOptions } from './RoomRowOptions';
import { knownPreviewName, previewAlias, previewName } from '../../rooms/roomPreviewName';
import { RoomSummaryLoader } from '../../rooms/RoomSummaryLoader';
import { AsyncStatus } from '../../lib/hooks/useAsyncCallback';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useStateEvents } from '../../matrix/hooks/useStateEvents';
import { isRoomId } from '../../matrix/matrix';
import { StateEvent, type RoomToParents } from '../../matrix/types/room';
import { withSearchParam } from '../../routes/pathUtils';
import { navigationRoomToUnreadAtom } from '../../notifications/navigationUnread';
import { getCollapsedSectionUnread } from '../../navigation/spaceRoomSections';
import { QuietHighlightDot, QuietUnreadDot } from '../ListNavigation.css';
import { RoomContent, RoomGlyph, RoomRow } from './RoomNavItem.css';
import { renderBranchAccessIcon } from './RoomNavItemAvatar';
import { BranchUnread, SubRoomBranch, SubRoomItem } from './SubRoomRows.css';

export const makeSubRoomCategoryId = (roomId: string) => makeNavCategoryId('subrooms', roomId);

/** A section's rooms: the ones it shows on their own, and the sub-rooms under each room. */
export type SubRoomTree = { top: string[]; children: ReadonlyMap<string, string[]> };

/**
 * Nests the sub-rooms of a sidebar section under the rooms that list them (`roomToParentsAtom`).
 * `roomIds` are the rooms the section may show, in its order, and `topRoomIds` those of them it
 * shows on their own. A room shows once: under the first of its
 * parents in the section, else on its own when it is one of `topRoomIds` or a sub-room whose chat
 * rooms (`chatRoomParentsAtom`) the section does not show, such as an archived one. Of rooms that
 * list each other in a loop, the first shows on its own.
 */
export const nestSubRooms = (
  topRoomIds: string[],
  roomIds: string[],
  roomToParents: RoomToParents,
  chatRooms: ReadonlySet<string>
): SubRoomTree => {
  const inSection = new Set(roomIds);
  const parentsInSection = (roomId: string) =>
    [...(roomToParents.get(roomId) ?? [])].filter((id) => id !== roomId && inSection.has(id));
  const ownTop = new Set(topRoomIds);
  const isOrphan = (roomId: string) => {
    const rooms = [...(roomToParents.get(roomId) ?? [])].filter((id) => chatRooms.has(id));
    return rooms.length > 0 && rooms.every((id) => !inSection.has(id));
  };
  const candidates = roomIds.filter((roomId) => ownTop.has(roomId) || isOrphan(roomId));
  const listedUnder = new Map<string, string[]>();
  roomIds.forEach((roomId) =>
    parentsInSection(roomId).forEach((parentId) =>
      listedUnder.set(parentId, [...(listedUnder.get(parentId) ?? []), roomId])
    )
  );

  const placed = new Set<string>();
  const children = new Map<string, string[]>();
  const place = (roomId: string) => {
    placed.add(roomId);
    const under = (listedUnder.get(roomId) ?? []).filter((id) => !placed.has(id));
    under.forEach((id) => placed.add(id));
    if (under.length > 0) children.set(roomId, under);
    under.forEach(place);
  };
  const top = new Set(candidates.filter((roomId) => parentsInSection(roomId).length === 0));
  top.forEach(place);
  candidates.forEach((roomId) => {
    if (placed.has(roomId)) return;
    top.add(roomId);
    place(roomId);
  });
  return { top: candidates.filter((roomId) => top.has(roomId)), children };
};

/** `roomIds` with the sub-rooms of each after it, in the order the section shows them. */
const withSubRooms = (roomIds: readonly string[], tree: SubRoomTree): string[] =>
  roomIds.flatMap((roomId) => [roomId, ...withSubRooms(tree.children.get(roomId) ?? [], tree)]);

/** Joined room traversal in rendered order, retaining only the selection below a fold. */
const collectVisibleSubRoomIds = (
  orderedTop: readonly string[],
  tree: SubRoomTree,
  closedCategories: ReadonlySet<string>,
  selectedRoomId: string | undefined
) => {
  const visible: string[] = [];
  let retainedRoomIndex: number | undefined;
  const visit = (roomId: string) => {
    visible.push(roomId);
    const children = tree.children.get(roomId);
    if (!children) return;
    if (closedCategories.has(makeSubRoomCategoryId(roomId))) {
      if (selectedRoomId !== undefined && withSubRooms(children, tree).includes(selectedRoomId)) {
        retainedRoomIndex = visible.length;
        visible.push(selectedRoomId);
      }
    } else children.forEach(visit);
  };
  orderedTop.forEach(visit);
  return { visibleRoomIds: visible, retainedRoomIndex };
};

/**
 * Computes a section's room tree and rendered lists without hooks: `shownRoomIds` has all rooms
 * in expanded rendered order (ordered top rooms with their nested sub-rooms after each), and
 * `visibleRoomIds` accounts for branch folds, while `listedRoomIds` holds the top-level rows rendered (only the lone selected room while collapsed).
 */
export const buildSubRoomList = (
  topRoomIds: string[],
  roomIds: string[],
  roomToParents: RoomToParents,
  chatRooms: ReadonlySet<string>,
  orderTop: (top: readonly string[], tree: SubRoomTree) => string[],
  closed: boolean,
  selectedRoomId: string | undefined,
  closedCategories: ReadonlySet<string>
) => {
  const tree = nestSubRooms(topRoomIds, roomIds, roomToParents, chatRooms);
  const orderedTop = orderTop(tree.top, tree);
  const shownRoomIds = withSubRooms(orderedTop, tree);
  const listedRoomIds = closed
    ? shownRoomIds.filter((roomId) => roomId === selectedRoomId)
    : orderedTop;
  const visibility = closed
    ? { visibleRoomIds: listedRoomIds }
    : collectVisibleSubRoomIds(orderedTop, tree, closedCategories, selectedRoomId);
  return { tree, orderedTop, shownRoomIds, listedRoomIds, ...visibility };
};

type PreviewChild = { roomId: string; viaServers: string[] };
type PreviewGroup = { rooms: PreviewChild[]; parent?: Room };

const canPreview = (room: Room | null) =>
  room?.getMyMembership() !== KnownMembership.Join && !room?.isSpaceRoom();

const previewChildOf = (client: MatrixClient, event: MatrixEvent): PreviewChild | undefined => {
  const roomId = event.getStateKey() ?? '';
  const { via } = event.getContent<{ via?: unknown }>();
  const viaServers = Array.isArray(via)
    ? via.filter((server): server is string => typeof server === 'string')
    : [];
  if (isRoomId(roomId) && viaServers.length > 0 && canPreview(client.getRoom(roomId))) {
    return { roomId, viaServers };
  }
  return undefined;
};

// Folded listing rooms are not mounted: look up only the selected preview's state key.
const findRetainedPreviewGroup = (
  client: MatrixClient,
  descendants: string[],
  roomId: string,
  parent: Room,
  direct?: PreviewChild
): PreviewGroup | undefined => {
  if (!isRoomId(roomId) || !canPreview(client.getRoom(roomId))) return undefined;
  let found: PreviewGroup | undefined = direct && { rooms: [direct], parent };
  for (const id of descendants) {
    const listing = client.getRoom(id);
    if (!listing) continue;
    const event = listing
      .getLiveTimeline()
      .getState(EventTimeline.FORWARDS)
      ?.getStateEvents(StateEvent.SpaceChild, roomId);
    const preview = event && previewChildOf(client, event);
    if (!preview) continue;
    // The folded row doesn't say which of two equally hidden listings it represents.
    if (found) return { rooms: found.rooms };
    found = { rooms: [preview], parent: listing };
  }
  return found;
};

function PreviewOptions({
  parent,
  roomId,
  roomLabel,
}: {
  parent: Room;
  roomId: string;
  roomLabel: string;
}) {
  const [anchor, setAnchor] = useState<RectCords>();
  const { dialog, showDialog } = useRoomActionDialog();
  return (
    <>
      <RoomRowOptions
        anchor={anchor}
        onAnchorChange={setAnchor}
        renderMenu={(close) => (
          <Menu>
            <MenuGroup>
              <TakeOffParentEntry
                parent={parent}
                roomId={roomId}
                roomLabel={roomLabel}
                close={close}
                showDialog={showDialog}
              />
            </MenuGroup>
          </Menu>
        )}
      />
      {dialog}
    </>
  );
}

type RoomToJoinRowProps = PreviewChild & { to: string; selected: boolean; listingParent?: Room };

/**
 * A room listed under a room the user is in, but not joined: its name from the room's summary,
 * linking to its preview, which joins it.
 */
function RoomToJoinRow({ roomId, viaServers, listingParent, to, selected }: RoomToJoinRowProps) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  return (
    <RoomSummaryLoader roomIdOrAlias={roomId} viaServers={viaServers}>
      {(state) => {
        const summary = state.status === AsyncStatus.Success ? state.data : undefined;
        const name =
          previewName(summary?.name) ??
          knownPreviewName(client.getRoom(roomId)) ??
          previewAlias(summary?.canonical_alias) ??
          t('sharedUi.roomCard.unnamedRoom');
        const space = summary?.room_type === RoomType.Space;
        const glyph = space ? (
          <RoomIcon joinRule={summary?.join_rule} space />
        ) : (
          renderBranchAccessIcon(summary?.join_rule)
        );
        return (
          <NavItem
            variant="Background"
            radii="400"
            className={RoomRow}
            aria-selected={selected}
            data-sub-room-to-join={roomId}
          >
            <NavLink to={to}>
              <NavItemContent className={RoomContent}>
                {glyph && (
                  <Avatar
                    size="200"
                    radii="400"
                    className={RoomGlyph}
                    style={{ opacity: config.opacity.P300 }}
                  >
                    {glyph}
                  </Avatar>
                )}
                <Box as="span" grow="Yes">
                  <Text as="span" size="Inherit" priority="300" truncate {...ownDirectionLine}>
                    {revealDirectionControls(name)}
                  </Text>
                </Box>
                <Text as="span" size="T200" priority="300">
                  {t('featureUi.lobby.roomItem.join')}
                </Text>
              </NavItemContent>
            </NavLink>
            {listingParent && (
              <PreviewOptions parent={listingParent} roomId={roomId} roomLabel={name} />
            )}
          </NavItem>
        );
      }}
    </RoomSummaryLoader>
  );
}

export type RoomBranchControl = {
  categoryId: string;
  closed: boolean;
  onToggle: MouseEventHandler<HTMLElement>;
  hiddenDescendantRoomIds: readonly string[];
};

/** The only subscriber to hidden descendants' unread state, mounted while they are folded. */
export function CollapsedBranchUnread({
  roomIds,
  descriptionId,
  name,
}: {
  roomIds: readonly string[];
  descriptionId: string;
  name: string;
}) {
  const { t } = useTranslation();
  const unreadAtom = useMemo(
    () =>
      atom((get) =>
        getCollapsedSectionUnread(true, roomIds, undefined, get(navigationRoomToUnreadAtom))
      ),
    [roomIds]
  );
  const unread = useAtomValue(unreadAtom);
  return (
    <>
      <span id={descriptionId} hidden>
        {unread && t('featureUi.spaceNav.subspaceUnread', { name })}
      </span>
      {unread && (
        <span className={BranchUnread} aria-hidden="true" data-branch-unread>
          <span className={unread.highlight ? QuietHighlightDot : QuietUnreadDot} />
        </span>
      )}
    </>
  );
}

type BranchScope = {
  tree: SubRoomTree;
  selectedRoomId: string | undefined;
  closedCategories: ReadonlySet<string>;
  onCategoryClick: MouseEventHandler<HTMLElement>;
  renderRow: (room: Room, inBranch: boolean, branch?: RoomBranchControl) => ReactNode;
  previewPath: (roomId: string) => string;
};

/** Owns one room's listing, including unjoined previews that cannot name their parent back. */
export function RoomBranch({
  parent,
  inBranch = false,
  showBranch = true,
  ...scope
}: BranchScope & { parent: Room; inBranch?: boolean; showBranch?: boolean }) {
  const client = useMatrixClient();
  const listed = useStateEvents(showBranch ? parent : undefined, StateEvent.SpaceChild);
  const { tree, selectedRoomId, closedCategories, onCategoryClick, renderRow } = scope;
  const childIds = showBranch ? tree.children.get(parent.roomId) : undefined;
  const joined = (childIds ?? []).flatMap((roomId) => client.getRoom(roomId) ?? []);
  const toJoin = listed.flatMap((event) => previewChildOf(client, event) ?? []);
  const categoryId = makeSubRoomCategoryId(parent.roomId);
  const closed = closedCategories.has(categoryId);
  const { descendants, retainedId, hiddenDescendantRoomIds } = useMemo(() => {
    const descendants = closed && childIds ? withSubRooms(childIds, tree) : [];
    const retainedId = descendants.find((id) => id === selectedRoomId);
    return {
      descendants,
      retainedId,
      hiddenDescendantRoomIds: retainedId
        ? descendants.filter((id) => id !== retainedId)
        : descendants,
    };
  }, [childIds, closed, selectedRoomId, tree]);
  const retained = retainedId ? client.getRoom(retainedId) : undefined;
  const retainedPreview =
    closed && selectedRoomId && !retainedId
      ? findRetainedPreviewGroup(
          client,
          descendants,
          selectedRoomId,
          parent,
          toJoin.find(({ roomId }) => roomId === selectedRoomId)
        )
      : undefined;
  const hasChildren = joined.length > 0 || toJoin.length > 0;
  const branch =
    showBranch && hasChildren
      ? {
          categoryId,
          closed,
          onToggle: onCategoryClick,
          hiddenDescendantRoomIds,
        }
      : undefined;

  return (
    <>
      {renderRow(parent, inBranch, branch)}
      {showBranch && (
        <SubRoomRows
          parentId={parent.roomId}
          scope={scope}
          closed={closed}
          joined={closed ? (retained ? [retained] : []) : joined}
          previews={
            closed ? retainedPreview : toJoin.length ? { rooms: toJoin, parent } : undefined
          }
        />
      )}
    </>
  );
}

/** One permission check for a listing, not one subscription per preview row. */
function ListingPreviews({
  parent,
  render,
}: {
  parent: Room;
  render: (allowed?: Room) => ReactNode;
}) {
  const refusal = useListRoomsRefusal(parent);
  return render(!refusal && !parent.isSpaceRoom() && isJoinedRoom(parent) ? parent : undefined);
}

/** The joined trees, followed by previews; a folded branch can show only its active row. */
function SubRoomRows({
  parentId,
  scope,
  closed,
  joined,
  previews,
}: {
  parentId: string;
  scope: BranchScope;
  closed: boolean;
  joined: Room[];
  previews?: PreviewGroup;
}) {
  if (joined.length === 0 && !previews) return null;
  const renderPreviews = (listingParent?: Room) =>
    previews?.rooms.map(({ roomId, viaServers }) => (
      <div key={roomId} className={SubRoomItem}>
        <RoomToJoinRow
          roomId={roomId}
          viaServers={viaServers}
          listingParent={listingParent}
          to={withSearchParam(scope.previewPath(roomId), { viaServers: viaServers.join(',') })}
          selected={roomId === scope.selectedRoomId}
        />
      </div>
    ));
  return (
    <div data-sub-rooms-of={parentId} className={SubRoomBranch}>
      {joined.map((room) => (
        <div key={room.roomId} className={SubRoomItem}>
          <RoomBranch parent={room} inBranch showBranch={!closed} {...scope} />
        </div>
      ))}
      {previews?.parent ? (
        <ListingPreviews parent={previews.parent} render={renderPreviews} />
      ) : (
        renderPreviews()
      )}
    </div>
  );
}
