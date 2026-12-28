import { useCallback, useRef, useState } from 'react';
import { Avatar, Box, Icons, Spinner, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import type { Room } from 'matrix-js-sdk';
import { UserAvatar } from '../../avatars/UserAvatar';
import { nameInitials } from '../../lib/common';
import { useAlive } from '../../lib/hooks/useAlive';
import { useCapabilities } from '../../matrix/hooks/useCapabilities';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { useRoomActiveRuns } from '../../matrix/hooks/useRoomActiveRuns';
import {
  getRoomNotificationMode,
  type useRoomsNotificationPreferencesContext,
} from '../../matrix/hooks/useRoomsNotificationPreferences';
import { mxcUrlToHttp } from '../../matrix/matrix';
import type { RoomActionDialog } from '../../room/useRoomActionDialog';
import { useDestinationPageLink } from '../../destinations/destinationNavigator';
import { ownDirectionLine } from '../../ui/directional';
import { NavButton, NavCategory, NavItem, NavItemContent, NavLink } from '../../ui/nav/NavItem';
import { CompactTouchNavRows } from '../../ui/nav/NavItem.css';
import { RoomNavRow } from '../room-nav/RoomNavItem';
import { startDirectChat } from './homeAgents';
import type { HomeSidebarAgent } from './homeDirectSections';
import { HomeActionRowContent } from './HomeSectionChrome';
import * as css from './HomeSections.css';

const AGENT_AVATAR_SIZE = 96;
type RoomsNotificationPreferences = ReturnType<typeof useRoomsNotificationPreferencesContext>;

/** Small green dot overlaid on an agent's avatar while `useRoomActiveRuns` reports an active run. */
function AgentActiveRunDot({
  room,
  agentId,
  descriptionId,
}: {
  room: Room;
  agentId: string;
  descriptionId: string;
}) {
  const { t } = useTranslation();
  const { runs } = useRoomActiveRuns(room);
  const active = runs.some((run) => run.agentId === agentId);
  return (
    <>
      {active && (
        <span className={css.AgentActiveRunDot} data-agent-active-run="true" aria-hidden="true" />
      )}
      <span id={descriptionId} hidden>
        {active ? t('featureUi.homeNav.agentActive') : undefined}
      </span>
    </>
  );
}

/** Agent row for an agent without a live DM room yet; clicking opens or starts its 1:1 DM in Home. */
function HomeAgentStartRow({
  agent,
  onStart,
}: {
  agent: HomeSidebarAgent;
  onStart: (agent: HomeSidebarAgent) => Promise<void> | undefined;
}) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const alive = useAlive();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const startingRef = useRef(false);

  const avatarSrc = agent.avatarMxc
    ? (mxcUrlToHttp(
        client,
        agent.avatarMxc,
        useAuthentication,
        AGENT_AVATAR_SIZE,
        AGENT_AVATAR_SIZE,
        'crop'
      ) ?? undefined)
    : undefined;

  const handleSelect = () => {
    if (startingRef.current) return;
    const task = onStart(agent);
    if (!task) return;
    startingRef.current = true;
    setPending(true);
    setFailed(false);
    task
      .catch(() => {
        if (alive()) setFailed(true);
      })
      .finally(() => {
        startingRef.current = false;
        if (alive()) setPending(false);
      });
  };

  return (
    <>
      <NavItem radii="400" variant="Background">
        <NavButton
          data-home-agent-id={agent.userId}
          aria-busy={pending || undefined}
          onClick={handleSelect}
        >
          <NavItemContent>
            <Box as="span" grow="Yes" alignItems="Center" gap="200">
              <Avatar size="200" radii="400">
                <UserAvatar
                  userId={agent.userId}
                  src={avatarSrc}
                  alt={agent.name}
                  renderFallback={() => (
                    <Text as="span" size="H6">
                      {nameInitials(agent.name)}
                    </Text>
                  )}
                />
              </Avatar>
              <Box as="span" grow="Yes">
                <Text as="span" size="Inherit" priority="300" truncate {...ownDirectionLine}>
                  {agent.name}
                </Text>
              </Box>
              {pending && <Spinner size="100" />}
            </Box>
          </NavItemContent>
        </NavButton>
      </NavItem>
      {failed && (
        <Text as="p" size="T200" role="alert" className={css.AgentStartError}>
          {t('home.ask.directChatFailed', { name: agent.name })}
        </Text>
      )}
    </>
  );
}

type HomePeopleSectionProps = {
  selectedRoomId: string | undefined;
  homeRoomPath: (roomId: string) => string;
  notificationPreferences: RoomsNotificationPreferences;
  filtered: boolean;
  showDialog: (dialog: RoomActionDialog) => void;
};

function EmptyPeopleList({ filtered, hasItems }: { filtered: boolean; hasItems: boolean }) {
  const { t } = useTranslation();
  return hasItems ? null : (
    <Text as="p" size="T300" priority="300">
      {filtered ? t('commandPalette.noResults') : t('featureUi.homeNav.noPeople')}
    </Text>
  );
}

export function HomeDirectSection({
  visibleRooms,
  selectedRoomId,
  homeRoomPath,
  notificationPreferences,
  filtered,
  showDialog,
}: HomePeopleSectionProps & { visibleRooms: readonly Room[] }) {
  const { t } = useTranslation();
  const newDirect = useDestinationPageLink('page/direct-create');
  return (
    <NavCategory className={CompactTouchNavRows} data-testid="home-direct-section">
      <EmptyPeopleList filtered={filtered} hasItems={visibleRooms.length > 0} />
      {visibleRooms.map((room) => (
        <RoomNavRow
          key={room.roomId}
          room={room}
          linkPath={homeRoomPath(room.roomId)}
          selected={room.roomId === selectedRoomId}
          notificationMode={getRoomNotificationMode(notificationPreferences, room.roomId)}
          showDialog={showDialog}
          direct
          showAvatar
        />
      ))}
      <NavItem radii="400" variant="Background">
        <NavLink data-home-dm-action="new" {...newDirect}>
          <HomeActionRowContent
            icon={Icons.Plus}
            label={t('featureUi.homeNav.newDirectMessage')}
            tintedTile
          />
        </NavLink>
      </NavItem>
    </NavCategory>
  );
}

/** Opens or starts each agent's 1:1 DM while staying in Home. */
export function HomeAgentsSection({
  visibleAgents,
  selectedRoomId,
  homeRoomPath,
  notificationPreferences,
  filtered,
  showDialog,
}: HomePeopleSectionProps & { visibleAgents: readonly HomeSidebarAgent[] }) {
  const client = useMatrixClient();
  const navigate = useNavigate();
  const alive = useAlive();
  const roomVersion = useCapabilities()['m.room_versions']?.default;

  // Navigation lives on the section so a live m.direct sync swapping HomeAgentStartRow for
  // RoomNavRow before startDirectChat resolves does not cancel navigation.
  const handleStartAgent = useCallback(
    (agent: HomeSidebarAgent): Promise<void> | undefined => {
      if (agent.directRoomId) {
        void navigate(homeRoomPath(agent.directRoomId));
        return undefined;
      }
      return startDirectChat(client, agent.userId, roomVersion).then((roomId) => {
        if (alive()) void navigate(homeRoomPath(roomId));
      });
    },
    [alive, client, homeRoomPath, navigate, roomVersion]
  );

  return (
    <NavCategory className={CompactTouchNavRows} data-testid="home-agents-section">
      <EmptyPeopleList filtered={filtered} hasItems={visibleAgents.length > 0} />
      {visibleAgents.map((agent) => {
        const { dmRoom } = agent;
        if (!dmRoom) {
          return <HomeAgentStartRow key={agent.userId} agent={agent} onStart={handleStartAgent} />;
        }
        return (
          <RoomNavRow
            key={dmRoom.roomId}
            room={dmRoom}
            linkPath={homeRoomPath(dmRoom.roomId)}
            selected={dmRoom.roomId === selectedRoomId}
            notificationMode={getRoomNotificationMode(notificationPreferences, dmRoom.roomId)}
            showDialog={showDialog}
            direct
            showAvatar
            nameOverride={agent.name}
            fallbackAvatarMxc={agent.avatarMxc}
            avatarBadge={(descriptionId) => (
              <AgentActiveRunDot
                room={dmRoom}
                agentId={agent.userId}
                descriptionId={descriptionId}
              />
            )}
          />
        );
      })}
    </NavCategory>
  );
}
