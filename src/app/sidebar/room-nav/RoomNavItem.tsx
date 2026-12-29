import React, { useEffect, useId, useRef, useState } from 'react';
import { Icon, Icons, Text, Tooltip, config, toRem } from 'folds';
import type { RectCords } from 'folds';
import { useFocusWithin, useHover } from 'react-aria';
import { useTranslation } from 'react-i18next';
import type { Room } from 'matrix-js-sdk';
import { useInCall } from '../../calls/callStore';
import { useLongPress } from '../../lib/hooks/useLongPress';
import { useRoomBackgroundJobs } from '../../matrix/hooks/useRoomBackgroundJobs';
import { useRoomName } from '../../matrix/hooks/useRoomMeta';
import { RoomNotificationMode } from '../../matrix/hooks/useRoomsNotificationPreferences';
import { roomToUnreadAtom } from '../../matrix/state/roomToUnread';
import { useRoomUnread } from '../../matrix/state/useUnread';
import { RoomActionsMenu } from '../../room/RoomActionsMenu';
import { useRoomActionDialog, type RoomActionDialog } from '../../room/useRoomActionDialog';
import { PopOut, ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { NavItem, NavItemContent, NavLink } from '../../ui/nav/NavItem';
import { UnreadBadge, UnreadBadgeCenter } from '../../ui/UnreadBadge';
import {
  RoomDraftMark,
  RowMarkIcon,
  SelfDirectTag,
  useDirectMemberCount,
} from './DirectRoomRowExtras';
import { RoomActivityTime } from './RoomActivityTime';
import { RoomNavItemAvatar } from './RoomNavItemAvatar';
import { RoomNavCategoryButton } from './RoomNavCategoryButton';
import { CollapsedBranchUnread, type RoomBranchControl } from './SubRoomRows';
import { RoomRowOptions } from './RoomRowOptions';
import * as css from './RoomNavItem.css';

type AvatarBadgeRenderer = (descriptionId: string) => React.ReactNode;

type RoomNavItemProps = {
  room: Room;
  selected: boolean;
  /** Where the row links to. */
  linkPath: string;
} & Partial<{
  /** Muted rooms without unread messages show a muted mark; rows without a mode show none. */
  notificationMode: RoomNotificationMode;
  /** A direct message: shows partner avatar/group count/self tag and any unsent local draft mark. */
  direct: boolean;
  showAvatar: boolean;
  /** Display name shown instead of `useRoomName(room)` (e.g. an agent's resolved display name). */
  nameOverride: string;
  /** Fallback MXC avatar URL when a direct partner has no room-level avatar yet. */
  fallbackAvatarMxc: string;
  /** Optional corner badge rendered with an `aria-describedby` target ID. */
  avatarBadge: AvatarBadgeRenderer;
  /** The space whose list shows the row, which the room's settings and search stay in. */
  spaceId: string;
  /** The immediate space section listing this row; offers `Remove from <space>` when permitted. */
  removeFromSpaceId: string;
  /** A finger drags the row: its menu, which the finger's long press opened, closes. */
  dragging: boolean;
  /** The row sits under the room it is a sub-room of: its hash is framed. */
  subRoom: boolean;
  /** Use branch identity chrome instead of the standalone sub-room icon. */
  inBranch: boolean;
  branch: RoomBranchControl;
  /** Compact relative activity timestamp shown on quiet rows when activity times are enabled. */
  activityTimestamp: number;
}>;

/**
 * Whether the pointer is over the row or focus is inside it; the row swaps its badge for the
 * options button while either holds. The props go on the row element.
 */
const useRowEngagement = () => {
  const [hovering, setHovering] = useState(false);
  const [focusInside, setFocusInside] = useState(false);
  const { hoverProps } = useHover({ onHoverChange: setHovering });
  const { focusWithinProps } = useFocusWithin({ onFocusWithinChange: setFocusInside });
  const engaged = hovering || focusInside;
  return [engaged, { ...hoverProps, ...focusWithinProps }] as const;
};

/** How long the mouse rests on a row before a cut-off name shows in full, as on the rail. */
const NAME_TOOLTIP_DELAY_MS = 400;

/**
 * The whole name of a row whose name is cut off, in a tooltip beside the row while a mouse rests
 * on its link. Touch and pen leave it closed: a tap opens the room, and a tooltip would only
 * cover the list. Pressing the link closes it.
 */
const useCutOffNameTooltip = (
  rowRef: React.RefObject<HTMLElement | null>,
  nameRef: React.RefObject<HTMLElement | null>
) => {
  const [anchor, setAnchor] = useState<RectCords>();
  const timer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const close = () => {
    window.clearTimeout(timer.current);
    setAnchor(undefined);
  };
  const onPointerEnter = (event: React.PointerEvent) => {
    if (event.pointerType !== 'mouse') return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      // Revealing the options can change the name's available width after pointer entry.
      const nameLine = nameRef.current;
      if (!nameLine || nameLine.scrollWidth <= nameLine.clientWidth) return;
      const row = rowRef.current;
      if (row) setAnchor(row.getBoundingClientRect());
    }, NAME_TOOLTIP_DELAY_MS);
  };
  return [anchor, { onPointerEnter, onPointerLeave: close, onPointerDown: close }] as const;
};

/** A phone after the room's name while this device is in a call there. */
function CallMark({ id, label }: { id: string; label: string }) {
  return (
    <>
      <RowMarkIcon src={Icons.Phone} label={label} />
      <span id={id} hidden>
        {label}
      </span>
    </>
  );
}

type RoomNavTrailingProps = {
  room: Room;
  callStatus?: string;
  callStatusId: string;
  showDraft: boolean;
  draftStatusId: string;
  status: React.ReactNode;
  hasDisclosure: boolean;
  showOptions: boolean;
};

/**
 * Trailing marks and status slot. Isolates `useRoomBackgroundJobs` in a leaf component and
 * reserves `UnreadBadgeCenter` at rest while marks show so clocks and calls align across rows.
 */
function RoomNavTrailing({
  room,
  callStatus,
  callStatusId,
  showDraft,
  draftStatusId,
  status,
  hasDisclosure,
  showOptions,
}: RoomNavTrailingProps) {
  const { t } = useTranslation();
  const hasActiveWork = useRoomBackgroundJobs(room).activeTotal > 0;
  const hasMarks = hasActiveWork || Boolean(callStatus);
  const reserveStatusSlot = Boolean(status) || (hasMarks && !showOptions && !hasDisclosure);
  const jobsLabel = hasActiveWork ? t('mindroomUi.backgroundJobs.inRoom') : undefined;
  return (
    <>
      {showDraft && (
        <RoomDraftMark room={room} descriptionId={draftStatusId} showIcon={!showOptions} />
      )}
      {jobsLabel && <RowMarkIcon src={Icons.Clock} label={jobsLabel} labelled />}
      {callStatus && <CallMark id={callStatusId} label={callStatus} />}
      {reserveStatusSlot && (
        <UnreadBadgeCenter reserveSpace={!hasDisclosure}>{status}</UnreadBadgeCenter>
      )}
    </>
  );
}

type RoomNavLinkProps = {
  to: string;
  room: Room;
  name: string;
  personAvatar: boolean;
  groupMemberCount?: number;
  maybeSelfDirect: boolean;
  fallbackAvatarMxc?: string;
  avatarBadge?: AvatarBadgeRenderer;
  showDraft: boolean;
  selected: boolean;
  hasUnread: boolean;
  /** Unread badge or muted mark at the end of the row. */
  status: React.ReactNode;
  hasDisclosure: boolean;
  showOptions: boolean;
  /** The line holding the name, to tell whether it is cut off. */
  nameRef: React.Ref<HTMLSpanElement>;
  /** Pointer handlers that show the cut-off name in full. */
  pointerProps: React.HTMLAttributes<HTMLElement>;
  subRoom: boolean;
  inBranch: boolean;
};

/** The link of a room row: avatar, name (stronger with unread messages), job clock, draft mark, and status. */
function RoomNavLink({
  to,
  room,
  name,
  personAvatar,
  groupMemberCount,
  maybeSelfDirect,
  fallbackAvatarMxc,
  avatarBadge,
  showDraft,
  selected,
  hasUnread,
  status,
  hasDisclosure,
  showOptions,
  nameRef,
  pointerProps,
  subRoom,
  inBranch,
}: RoomNavLinkProps) {
  const { t } = useTranslation();
  const inCall = useInCall(room.roomId);
  const callStatusId = useId();
  const groupCountId = useId();
  const draftStatusId = useId();
  const avatarBadgeDescId = useId();
  const callStatus = inCall ? t('featureUi.calls.transcription.inCall') : undefined;
  const badgeNode = avatarBadge?.(avatarBadgeDescId);
  const describedBy =
    [
      inCall ? callStatusId : undefined,
      groupMemberCount !== undefined ? groupCountId : undefined,
      showDraft ? draftStatusId : undefined,
      avatarBadge ? avatarBadgeDescId : undefined,
    ]
      .filter(Boolean)
      .join(' ') || undefined;

  return (
    <NavLink to={to} {...pointerProps} aria-describedby={describedBy}>
      <NavItemContent className={css.RoomContent}>
        <RoomNavItemAvatar
          room={room}
          name={name}
          personAvatar={personAvatar}
          groupMemberCount={groupMemberCount}
          groupCountDescriptionId={groupCountId}
          fallbackAvatarMxc={fallbackAvatarMxc}
          avatarBadge={badgeNode}
          selected={selected}
          quiet={!hasUnread}
          nested={subRoom}
          inBranch={inBranch}
        />
        <span className={css.NameRow}>
          <Text
            ref={nameRef}
            as="span"
            size="Inherit"
            priority={hasUnread ? '500' : '300'}
            className={css.RoomLabel}
            truncate
            {...ownDirectionLine}
          >
            {name}
          </Text>
          {maybeSelfDirect && <SelfDirectTag room={room} />}
        </span>
        <RoomNavTrailing
          room={room}
          callStatus={callStatus}
          callStatusId={callStatusId}
          showDraft={showDraft}
          draftStatusId={draftStatusId}
          status={status}
          hasDisclosure={hasDisclosure}
          showOptions={showOptions}
        />
      </NavItemContent>
    </NavLink>
  );
}

// A finger resting on the row opens its menu, so the browser selects nothing and shows no link
// preview.
const pressableRow: React.CSSProperties = {
  userSelect: 'none',
  WebkitUserSelect: 'none',
  WebkitTouchCallout: 'none',
};

/** Ignore the branch disclosure and events React bubbles from outside the row via portals. */
const isRoomMenuTarget = ({ currentTarget, target }: React.SyntheticEvent) =>
  target instanceof Element &&
  currentTarget.contains(target) &&
  !target.closest('button[data-category-id]');

/** The menu opens where the pointer was right-clicked, like a context menu. */
const pointerAnchor = (event: React.MouseEvent): RectCords => ({
  x: event.clientX,
  y: event.clientY,
  width: 0,
  height: 0,
});

/** Reveal the button before the dialog's focus return runs, even after hover and focus have left. */
const revealRoomOptionsForFocus = (opener: HTMLButtonElement) => {
  requestAnimationFrame(() => {
    const { activeElement, body } = opener.ownerDocument;
    if (activeElement !== body || !opener.isConnected || opener.closest('[inert]')) return;
    const endReveal = () => opener.removeAttribute('data-restoring-room-options-focus');
    opener.setAttribute('data-restoring-room-options-focus', '');
    requestAnimationFrame(() => {
      // The row shows the button for the focus in it only some frames later, and hiding it before
      // then would drop the focus again.
      if (opener.ownerDocument.activeElement !== opener) endReveal();
      else opener.addEventListener('blur', endReveal, { once: true });
    });
  });
};

/**
 * One room in the sidebar: avatar or privacy icon, name, unread badge, a mark
 * for a call, local draft or agent background jobs, and a menu on hover or focus, by right-click
 * or by a long press, which phones need: they show no options button and iOS fires no contextmenu.
 */
export function RoomNavItem(props: RoomNavItemProps) {
  const { dialog, showDialog } = useRoomActionDialog();
  // Reset room interactions on replacement without closing a dialog that captured the old room.
  return (
    <>
      <RoomNavRow key={props.room.roomId} {...props} showDialog={showDialog} />
      {dialog}
    </>
  );
}

/** The room-bound row and menu; the caller owns any dialog their actions open. */
export function RoomNavRow({
  room,
  selected,
  linkPath,
  notificationMode,
  direct,
  showAvatar,
  nameOverride,
  fallbackAvatarMxc,
  avatarBadge,
  spaceId,
  removeFromSpaceId,
  dragging,
  subRoom = false,
  inBranch = false,
  branch,
  activityTimestamp,
  showDialog,
}: RoomNavItemProps & { showDialog: (dialog: RoomActionDialog) => void }) {
  const { t } = useTranslation();
  const [engaged, engagementProps] = useRowEngagement();
  const [options, setOptions] = useState<{ anchor: RectCords; opener?: HTMLButtonElement }>();
  const optionsAnchor = options?.anchor;
  const opener = options?.opener;
  const roomName = useRoomName(room);
  // Direction controls in the name show as code points, so they cannot reorder it.
  const name = revealDirectionControls(nameOverride ?? roomName);
  const unread = useRoomUnread(room.roomId, roomToUnreadAtom);
  const directMemberCount = useDirectMemberCount(room, Boolean(direct));
  const rowRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLSpanElement>(null);
  const branchUnreadId = useId();
  const branchUnread = branch?.closed && branch.hiddenDescendantRoomIds.length > 0;
  const [nameAnchor, namePointerProps] = useCutOffNameTooltip(rowRef, nameRef);

  const personAvatar = Boolean(direct && showAvatar);
  const groupMemberCount = personAvatar && directMemberCount > 2 ? directMemberCount : undefined;
  const showOptions = engaged || optionsAnchor !== undefined;
  const mutedMark = notificationMode === RoomNotificationMode.Mute && !unread;

  let status: React.ReactNode = null;
  if (!showOptions && unread) {
    status = <UnreadBadge highlight={unread.highlight > 0} count={unread.total ?? 0} dm={direct} />;
  } else if (!showOptions && mutedMark) {
    status = (
      <Icon
        size="50"
        src={Icons.Message}
        aria-label={t('sharedUi.powerLevels.muted')}
        style={{ opacity: config.opacity.P300 }}
      />
    );
  } else if (!showOptions && activityTimestamp) {
    status = <RoomActivityTime timestamp={activityTimestamp} />;
  }

  // A long press opens the menu at the row, below or above it.
  const openAtRow = () => {
    const rowElement = rowRef.current;
    if (rowElement) setOptions({ anchor: rowElement.getBoundingClientRect() });
  };
  const longPress = useLongPress(openAtRow, isRoomMenuTarget);
  useEffect(() => {
    if (dragging) setOptions(undefined);
  }, [dragging]);

  const openContextMenu = (event: React.MouseEvent) => {
    if (!isRoomMenuTarget(event)) return;
    event.preventDefault();
    // Android fires contextmenu for the same long press: the menu stays at the row.
    if ((event.nativeEvent as Partial<PointerEvent>).pointerType === 'touch') openAtRow();
    else setOptions({ anchor: pointerAnchor(event) });
  };

  const showMenuDialog = (dialog: RoomActionDialog) => {
    if (!opener) return showDialog(dialog);
    return showDialog((close) =>
      dialog(() => {
        close();
        // Queue the reveal before roomActionDialogs queues its focus return.
        revealRoomOptionsForFocus(opener);
      })
    );
  };

  const row = (
    <NavItem
      ref={rowRef}
      {...engagementProps}
      {...longPress}
      className={css.RoomRow}
      style={pressableRow}
      data-menu-open={optionsAnchor ? 'true' : undefined}
      onContextMenu={openContextMenu}
      onKeyDown={(event) => {
        if (
          !isRoomMenuTarget(event) ||
          event.defaultPrevented ||
          (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        const target = event.target as HTMLElement;
        setOptions({
          anchor: target.getBoundingClientRect(),
          opener: target instanceof HTMLButtonElement ? target : undefined,
        });
      }}
      highlight={Boolean(unread)}
      aria-selected={selected}
      variant="Background"
      radii="400"
    >
      <RoomNavLink
        to={linkPath}
        room={room}
        name={name}
        personAvatar={personAvatar}
        groupMemberCount={groupMemberCount}
        maybeSelfDirect={Boolean(direct) && directMemberCount === 1}
        fallbackAvatarMxc={fallbackAvatarMxc}
        avatarBadge={avatarBadge}
        showDraft={Boolean(direct)}
        selected={selected}
        hasUnread={Boolean(unread)}
        status={status}
        hasDisclosure={branch !== undefined}
        showOptions={showOptions}
        nameRef={nameRef}
        pointerProps={namePointerProps}
        subRoom={subRoom}
        inBranch={inBranch}
      />
      {/* Mounted while hidden too, so the button can leave as smoothly as it came. */}
      <RoomRowOptions
        shown={showOptions}
        buttonAnchorRef={branch ? rowRef : undefined}
        anchor={optionsAnchor}
        onAnchorChange={(anchor, button) => setOptions(anchor && { anchor, opener: button })}
        renderMenu={(close) => (
          <RoomActionsMenu
            room={room}
            spaceId={spaceId}
            removeFromSpaceId={removeFromSpaceId}
            opener={opener}
            submenuSide="Right"
            close={close}
            showDialog={showMenuDialog}
          />
        )}
      />
      {branch && (
        <RoomNavCategoryButton
          className={css.RoomDisclosure}
          closed={branch.closed}
          data-category-id={branch.categoryId}
          aria-label={t('featureUi.spaceNav.toggleSpaceRooms', { name })}
          aria-describedby={branchUnread ? branchUnreadId : undefined}
          // Pointer activation must not hold the row's options open. Tab focus stays native.
          onMouseDown={(event) => event.preventDefault()}
          onClick={branch.onToggle}
          after={
            branchUnread && (
              <CollapsedBranchUnread
                roomIds={branch.hiddenDescendantRoomIds}
                descriptionId={branchUnreadId}
                name={name}
              />
            )
          }
        />
      )}
    </NavItem>
  );

  return (
    <>
      {row}
      {/* folds' PopOut layer covers the screen; as a tooltip it lets the pointer through. */}
      <PopOut
        style={{ pointerEvents: 'none' }}
        anchor={nameAnchor}
        position="Right"
        align="Center"
        offset={8}
        content={
          <Tooltip role="tooltip" style={{ maxWidth: toRem(320) }}>
            <Text size="T300" {...ownDirectionLine}>
              {name}
            </Text>
          </Tooltip>
        }
      />
    </>
  );
}
