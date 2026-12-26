import { useOpenDestination } from '../navigation/destinationContext';
import type { DestinationBinding } from '../destinations/destinationRegistry';
import { lazy, useEffect, useId, type ComponentType } from 'react';
import type { ParseKeys } from 'i18next';
import { useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { KnownMembership, type MatrixClient, type Room } from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import { Box, Icon, Icons, Spinner, Text } from 'folds';
import { MenuEntry, MenuSwitchEntry } from '../ui/MenuEntry';
import { MarkRoomReadMenuItem } from '../notifications/MarkRoomReadMenuItem';
import { RoomNotificationModeSwitcher } from '../notifications/RoomNotificationSwitcher';
import {
  getRoomNotificationMode,
  getRoomNotificationModeIcon,
  useRoomsNotificationPreferencesContext,
  type RoomNotificationMode,
} from '../matrix/hooks/useRoomsNotificationPreferences';
import { ArchiveRoomMenuItem } from '../rooms/archive/ArchiveRoomMenuItem';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { usePowerLevels } from '../matrix/hooks/usePowerLevels';
import { useRoomCreators } from '../matrix/hooks/useRoomCreators';
import { useRoomMembers } from '../matrix/hooks/useRoomMembers';
import { useRoomName } from '../matrix/hooks/useRoomMeta';
import { useRoomPermissions } from '../matrix/hooks/useRoomPermissions';
import { hasActiveRoomMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { useAgentTrustVersion } from '../matrix/hooks/useAgentTrustVersion';
import { useToolCallsShown } from '../messages/toolCallVisibility';
import { useStateEvent } from '../matrix/hooks/useStateEvent';
import { StateEvent } from '../matrix/types/room';
import { roomToParentsAtom } from '../matrix/state/roomToParents';
import { isInSpace } from '../matrix/state/spaceAncestors';
import { useOffersSubRooms, useParentRooms } from '../matrix/state/subRooms';
import { useListRoomsRefusal } from '../rooms/create/useListRoomsRefusal';
import { knownPreviewName } from '../rooms/roomPreviewName';
import { RoomSettingsPage } from '../navigation/roomSettingsState';
import { useOpenRoomSettings } from '../navigation/useRoomSettingsState';
import { useSelectedRoom } from '../navigation/useSelectedRoom';
import {
  invalidateRoomMindroomAgent,
  useRoomHasMindroomAgent,
} from '../navigation/useRoomViewMode';
import { MindroomIcon } from '../ui/branding/MindroomIcon';
import { getCanonicalAliasOrRoomId, isRoomAlias } from '../matrix/matrix';
import { getMatrixToRoom } from '../matrix/matrix-to';
import { getViaServers } from '../matrix/via-servers';
import { copyToClipboard } from '../lib/dom';
import { desktopBridge } from '../lib/nativeShell';
import { matchesEnum } from '../lib/matchesEnum';
import { revealDirectionControls } from '../ui/directional';
import { removeSpaceChild } from '../spaces/lobby/spaceChildren';
import { useMeetingCapture } from '../calls/transcription/meetingCaptureState';
import { useMindroomDeploymentRoute } from '../computer/useMindroomDeploymentRoute';
import { hasJoinedRoutingAgent } from '../computer/useRoomMindroomServer';
import { TakeOffParentEntry } from './TakeOffParentEntry';
import type { RoomActionDialog } from './useRoomActionDialog';

// Each room row has a menu: its dialogs load the first time someone opens one.
const LeaveRoomPrompt = lazy(() =>
  import('../rooms/LeaveRoomPrompt').then((module) => ({ default: module.LeaveRoomPrompt }))
);

/** What every entry of a room menu gets: the room, where the menu opened, and its controls. */
export type RoomActionProps = {
  room: Room;
  /** The space the room is listed or open in, which its search and new sub-rooms stay in. */
  spaceId?: string;
  /** The immediate space listing this row in the sidebar; offers `Remove from <space>` when permitted. */
  removeFromSpaceId?: string;
  /** The thread open in the room (the room header's menu), which Jump to Time stays in. */
  threadId?: string;
  /** The side an entry's own menu opens on (the notification modes), away from the screen edge. */
  submenuSide: 'Left' | 'Right';
  /** Closes the room menu. */
  close: () => void;
  /** Shows a dialog, which stays after the menu has closed. */
  showDialog: (dialog: RoomActionDialog) => void;
};

/**
 * One entry of the room menu. Its component draws the entry's row, or nothing for a room that
 * has no such action. An action the room has but the person cannot use here keeps its row,
 * disabled, and says why (`MenuEntry`'s `disabledReason`), so every room's menu has the same
 * shape.
 */
export type RoomAction = {
  id: string;
  Entry: ComponentType<RoomActionProps>;
  destination: DestinationBinding;
};

/** One section of the room menu, with an optional overline heading. */
export type RoomActionGroup = {
  id: string;
  labelKey?: ParseKeys;
  actions: readonly RoomAction[];
};

const NOTIFICATION_MODE_LABELS: Record<`${RoomNotificationMode}`, ParseKeys> = {
  unset: 'sharedUi.roomNotificationSwitcher.option0',
  all_messages: 'featureUi.roomActions.notificationModeAll',
  special_messages: 'featureUi.roomActions.notificationModeMentions',
  mute: 'sharedUi.roomNotificationSwitcher.option3',
};

function MarkReadEntry({ room, close }: RoomActionProps) {
  return <MarkRoomReadMenuItem room={room} onClose={close} />;
}

/** The room's notification mode, with its bell; it opens the mode menu beside the entry. */
function NotificationsEntry({ room, close, submenuSide }: RoomActionProps) {
  const { t } = useTranslation();
  const modeId = useId();
  const mode = getRoomNotificationMode(useRoomsNotificationPreferencesContext(), room.roomId);
  const modeLabel = t(NOTIFICATION_MODE_LABELS[mode]);
  return (
    <RoomNotificationModeSwitcher
      roomId={room.roomId}
      value={mode}
      onChange={close}
      side={submenuSide}
    >
      {(handleOpen, opened, changing) => (
        <MenuEntry
          label={t('mindroomUi.threads.mindroomRoomViewHeader.notifications')}
          after={
            changing ? (
              <Spinner size="100" variant="Secondary" />
            ) : (
              <Box as="span" alignItems="Center" gap="200">
                <Text id={modeId} as="span" size="T200" priority="300" aria-hidden="true">
                  {modeLabel}
                </Text>
                <Icon size="100" src={getRoomNotificationModeIcon(mode)} aria-hidden="true" />
              </Box>
            )
          }
          aria-describedby={changing ? undefined : modeId}
          fill={opened ? 'Soft' : 'None'}
          aria-haspopup="menu"
          aria-expanded={opened}
          onSelect={handleOpen}
        />
      )}
    </RoomNotificationModeSwitcher>
  );
}

/** Shows or hides agent tool calls for this room, over the default in Settings. */
function ToolCallsEntry({ room }: RoomActionProps) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const members = useRoomMembers(client, room.roomId);
  const [showToolCalls, setShowToolCalls] = useToolCallsShown(room.roomId);
  useAgentTrustVersion(room.roomId);
  if (!hasActiveRoomMindroomAgent(room, members)) return null;
  return (
    <MenuSwitchEntry
      label={t('mindroomUi.messages.showToolCalls')}
      checked={showToolCalls}
      onToggle={() => setShowToolCalls(!showToolCalls)}
      data-tool-calls-toggle=""
    />
  );
}

function InviteEntry({ room, threadId, close }: RoomActionProps) {
  const openDestination = useOpenDestination();
  const { t } = useTranslation();
  const client = useMatrixClient();
  const permissions = useRoomPermissions(useRoomCreators(room), usePowerLevels(room));
  const allowed = permissions.action('invite', client.getSafeUserId());
  return (
    <MenuEntry
      icon={Icons.UserPlus}
      label={t('mindroomUi.threads.mindroomRoomViewHeader.invite')}
      disabledReason={allowed ? undefined : t('featureUi.roomActions.noInvitePermission')}
      onSelect={() => {
        close();
        openDestination({
          destination: 'room/dialog/invite',
          source: { roomId: room.roomId, threadId },
        });
      }}
    />
  );
}

/** Opens New Sub-room in a room that takes sub-rooms. */
function NewSubRoomEntry({ room, threadId, close }: RoomActionProps) {
  const openDestination = useOpenDestination();
  const { t } = useTranslation();
  const refusal = useListRoomsRefusal(room);
  const offered = useOffersSubRooms(room);
  if (!offered) return null;
  return (
    <MenuEntry
      icon={Icons.Plus}
      label={t('featureUi.subRooms.newSubRoom')}
      disabledReason={refusal}
      onSelect={() => {
        close();
        openDestination({
          destination: 'room/dialog/new-sub-room',
          source: { roomId: room.roomId, threadId },
        });
      }}
    />
  );
}

function ListedRoomAction({ parent, ...props }: RoomActionProps & { parent: Room }) {
  const refusal = useListRoomsRefusal(parent);
  return (
    <TakeOffParentEntry
      {...props}
      parent={parent}
      roomId={props.room.roomId}
      roomLabel={knownPreviewName(props.room)}
      refusal={refusal}
    />
  );
}

/** Removes `room` from the space section listing it when the user may edit `m.space.child` there. */
function RemoveFromSpaceEntry({
  room,
  parentSpace,
  close,
}: {
  room: Room;
  parentSpace: Room;
  close: () => void;
}) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const permissions = useRoomPermissions(useRoomCreators(parentSpace), usePowerLevels(parentSpace));
  const parentName = useRoomName(parentSpace);
  if (!permissions.stateEvent(StateEvent.SpaceChild, client.getSafeUserId())) return null;
  return (
    <MenuEntry
      icon={Icons.Delete}
      critical
      label={t('featureUi.subRooms.takeOff', { name: revealDirectionControls(parentName) })}
      onSelect={() => {
        close();
        void removeSpaceChild(client, parentSpace.roomId, room.roomId);
      }}
    />
  );
}

const isJoinedSpaceRoom = (room: Room | null): room is Room =>
  Boolean(room && room.isSpaceRoom() && matchesEnum(room.getMyMembership(), KnownMembership.Join));

/**
 * Resolves the immediate joined space `roomId` may be unlinked from: explicit `removeFromSpaceId`
 * (sidebar row section) when it is a direct parent, else `spaceId` (room header) when direct, or
 * the unique direct joined sub-space reaching `spaceId` upward.
 */
const resolveRemoveFromSpaceId = (
  client: MatrixClient,
  roomId: string,
  roomToParents: ReadonlyMap<string, ReadonlySet<string>>,
  removeFromSpaceId: string | undefined,
  spaceId: string | undefined
): string | undefined => {
  const directParents = roomToParents.get(roomId);
  if (!directParents || directParents.size === 0) return undefined;
  if (removeFromSpaceId)
    return directParents.has(removeFromSpaceId) ? removeFromSpaceId : undefined;
  if (!spaceId) return undefined;
  if (directParents.has(spaceId)) return spaceId;
  const matches = [...directParents].filter(
    (parentId) =>
      isJoinedSpaceRoom(client.getRoom(parentId)) && isInSpace(roomToParents, parentId, spaceId)
  );
  return matches.length === 1 ? matches[0] : undefined;
};

/** Remove from, for each chat room the room is a sub-room of and the space listing it directly. */
function TakeOffEntry(props: RoomActionProps) {
  const { room, spaceId, removeFromSpaceId, close } = props;
  const client = useMatrixClient();
  const parentRooms = useParentRooms(room);
  const roomToParents = useAtomValue(roomToParentsAtom);
  const targetSpaceId = resolveRemoveFromSpaceId(
    client,
    room.roomId,
    roomToParents,
    removeFromSpaceId,
    spaceId
  );
  const candidateSpace = targetSpaceId ? client.getRoom(targetSpaceId) : null;
  const parentSpace = isJoinedSpaceRoom(candidateSpace) ? candidateSpace : undefined;
  return (
    <>
      {parentRooms.map((parent) => (
        <ListedRoomAction key={parent.roomId} {...props} parent={parent} />
      ))}
      {parentSpace && <RemoveFromSpaceEntry room={room} parentSpace={parentSpace} close={close} />}
    </>
  );
}

/** A matrix.to link, which opens the room in any Matrix client. */
function CopyLinkEntry({ room, close }: RoomActionProps) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const copy = () => {
    const target = getCanonicalAliasOrRoomId(client, room.roomId);
    const via = isRoomAlias(target) ? undefined : getViaServers(room);
    void copyToClipboard(getMatrixToRoom(target, via));
  };
  return (
    <MenuEntry
      icon={Icons.Link}
      label={t('mindroomUi.threads.mindroomRoomViewHeader.copyLink')}
      onSelect={() => {
        close();
        copy();
      }}
    />
  );
}

function SettingsEntry({ room, close }: RoomActionProps) {
  const { t } = useTranslation();
  const openRoomSettings = useOpenRoomSettings();
  return (
    <MenuEntry
      icon={Icons.Setting}
      label={t('mindroomUi.threads.mindroomRoomViewHeader.roomSettings')}
      onSelect={() => {
        close();
        openRoomSettings(room.roomId);
      }}
    />
  );
}

function TranscribeMeetingEntry(props: RoomActionProps) {
  return desktopBridge()?.meetingCapture ? <DesktopMeetingEntry {...props} /> : null;
}

function DesktopMeetingEntry({ room, close }: RoomActionProps) {
  const { t } = useTranslation();
  const selected = useSelectedRoom() === room.roomId;
  const { state, controller } = useMeetingCapture();
  const client = useMatrixClient();
  const deployment = useMindroomDeploymentRoute(client);
  const members = useRoomMembers(
    client,
    selected && controller && !deployment ? room.roomId : undefined
  );
  const encrypted = useStateEvent(room, StateEvent.RoomEncryption);
  if (
    !selected ||
    !controller ||
    !state?.status?.supported ||
    (!deployment && !hasJoinedRoutingAgent(members, client.getSafeUserId())) ||
    room.isSpaceRoom() ||
    room.getMyMembership() !== 'join' ||
    encrypted ||
    room.hasEncryptionStateEvent()
  )
    return null;
  return (
    <MenuEntry
      icon={Icons.Mic}
      label={t('featureUi.calls.meeting.start')}
      disabledReason={
        state.pending || state.prompting || state.recording || state.finishing
          ? t('featureUi.calls.meeting.busy')
          : undefined
      }
      onSelect={() => {
        close();
        void controller.start(room.roomId);
      }}
    />
  );
}

function MindroomSettingsEntry({ room, close }: RoomActionProps) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const openRoomSettings = useOpenRoomSettings();
  const space = room.isSpaceRoom();
  const hasMindroomAgent = useRoomHasMindroomAgent(room.roomId, !space);

  useEffect(() => {
    if (
      space ||
      hasMindroomAgent ||
      room.membersLoaded?.() ||
      typeof room.loadMembersIfNeeded !== 'function'
    ) {
      return undefined;
    }
    let disposed = false;
    void room
      .loadMembersIfNeeded()
      .then(() => {
        invalidateRoomMindroomAgent(client, room.roomId);
      })
      .catch((error: unknown) => {
        if (!disposed) {
          logger.warn('[MindroomSettingsEntry] Failed to load room members', error);
        }
      });
    return () => {
      disposed = true;
    };
  }, [client, hasMindroomAgent, room, space]);

  if (space || !hasMindroomAgent) return null;
  return (
    <MenuEntry
      icon={MindroomIcon}
      label={t('mindroomUi.threads.mindroomRoomViewHeader.mindroomSettings')}
      onSelect={() => {
        close();
        openRoomSettings(room.roomId, RoomSettingsPage.MindroomPage);
      }}
    />
  );
}

/** Searches the room's messages; the server cannot read an encrypted room's. */
function SearchEntry({ room, spaceId, close }: RoomActionProps) {
  const { t } = useTranslation();
  const open = useOpenDestination();
  const client = useMatrixClient();
  const encrypted = useStateEvent(room, StateEvent.RoomEncryption) !== undefined;
  return (
    <MenuEntry
      icon={Icons.Search}
      label={t('nav.messageSearch')}
      disabledReason={encrypted ? t('featureUi.roomActions.searchEncrypted') : undefined}
      onSelect={() => {
        close();
        open({
          destination: 'page/search',
          params: { room: room.roomId },
          searchSpaceId: spaceId ? getCanonicalAliasOrRoomId(client, spaceId) : undefined,
        });
      }}
    />
  );
}

function JumpToTimeEntry({ room, threadId, close }: RoomActionProps) {
  const openDestination = useOpenDestination();
  const { t } = useTranslation();
  return (
    <MenuEntry
      icon={Icons.RecentClock}
      label={t('featureUi.room.jumpToTime.jumpToTime')}
      onSelect={() => {
        close();
        openDestination({
          destination: 'room/dialog/jump-to-time',
          source: { roomId: room.roomId, threadId },
        });
      }}
    />
  );
}

function ArchiveEntry({ room, close }: RoomActionProps) {
  return <ArchiveRoomMenuItem room={room} onClose={close} />;
}

function LeaveEntry({ room, close, showDialog }: RoomActionProps) {
  const { t } = useTranslation();
  return (
    <MenuEntry
      critical
      directional
      icon={Icons.ArrowGoLeft}
      label={t('mindroomUi.threads.mindroomRoomViewHeader.leaveRoom')}
      onSelect={() => {
        close();
        showDialog((done) => (
          <LeaveRoomPrompt roomId={room.roomId} requestClose={done} onLeft={done} />
        ));
      }}
    />
  );
}

/**
 * Every room menu's entries, in groups that a line divides. The room's sidebar row (its More
 * Options button, and a right-click or a long press that fires one) and the open room's header
 * show these, in this order; an entry added here appears in each of them. The header's menu puts
 * what only works inside the open room in a section of its own, before these.
 */
export const ROOM_ACTIONS: readonly RoomActionGroup[] = [
  {
    id: 'reading',
    actions: [
      { id: 'markRead', destination: { excluded: 'mutation' }, Entry: MarkReadEntry },
      { id: 'search', destination: { id: 'page/search' }, Entry: SearchEntry },
      { id: 'jumpToTime', destination: { id: 'room/dialog/jump-to-time' }, Entry: JumpToTimeEntry },
    ],
  },
  {
    id: 'room',
    labelKey: 'featureUi.roomActions.roomSection',
    actions: [
      { id: 'invite', destination: { id: 'room/dialog/invite' }, Entry: InviteEntry },
      { id: 'newSubRoom', destination: { id: 'room/dialog/new-sub-room' }, Entry: NewSubRoomEntry },
      { id: 'copyLink', destination: { excluded: 'mutation' }, Entry: CopyLinkEntry },
      {
        id: 'transcribeMeeting',
        destination: { excluded: 'sensitive' },
        Entry: TranscribeMeetingEntry,
      },
      { id: 'settings', destination: { id: 'room/settings' }, Entry: SettingsEntry },
      {
        id: 'mindroomSettings',
        destination: { id: 'room/settings/mindroom' },
        Entry: MindroomSettingsEntry,
      },
    ],
  },
  {
    id: 'preferences',
    labelKey: 'featureUi.roomActions.preferencesSection',
    actions: [
      { id: 'notifications', destination: { excluded: 'mutation' }, Entry: NotificationsEntry },
      { id: 'toolCalls', destination: { excluded: 'mutation' }, Entry: ToolCallsEntry },
    ],
  },
  {
    id: 'exit',
    actions: [
      { id: 'takeOff', destination: { excluded: 'mutation' }, Entry: TakeOffEntry },
      { id: 'archive', destination: { excluded: 'mutation' }, Entry: ArchiveEntry },
      { id: 'leave', destination: { excluded: 'mutation' }, Entry: LeaveEntry },
    ],
  },
];
