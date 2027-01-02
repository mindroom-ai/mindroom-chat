import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { Avatar, Box, Icon, Icons, Spinner, Text, color, config } from 'folds';
import { Trans, useTranslation } from 'react-i18next';
import { type Location, Navigate, useLocation, useNavigate } from 'react-router-dom';
import {
  ClientEvent,
  EventType,
  JoinRule,
  Method,
  type Room,
  RoomEvent,
  RoomType,
  type RoomSummary,
  SyncState,
} from 'matrix-js-sdk';
import { KitButton } from '../../ui/kit/Button';
import { Page, PageHeader } from '../../ui/page/Page';
import { PhoneBackButton } from '../../ui/page/PhoneBackButton';
import { RoomAvatar } from '../../avatars/RoomAvatar';
import { RoomSummaryLoader, type RoomSummaryState } from '../RoomSummaryLoader';
import { knownPreviewName, previewAlias, previewName } from '../roomPreviewName';
import { useLocalRoomSummary } from '../useLocalRoomSummary';
import { RoomAccessControl } from '../RoomAccessControl';
import { summaryRequiresInvite } from '../summaryRequiresInvite';
import { JoinFailure } from '../JoinFailure';
import * as roomCardCss from '../RoomCard.css';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useSyncState } from '../../matrix/hooks/useSyncState';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { CanonicalRoomLinkRedirect } from '../../navigation/CanonicalRoomLinkRedirect';
import { AsyncStatus } from '../../lib/hooks/useAsyncCallback';
import { isRoomAlias, isRoomId } from '../../lib/matrixIds';
import { mxcUrlToHttp } from '../../matrix/mediaUrl';
import { nameInitials } from '../../lib/common';
import { Membership } from '../../matrix/types/room';
import { getMemberDisplayName } from '../../matrix/room';
import { getHomePath } from '../../routes/pathUtils';
import { previousHistoryOrigin, showsRoom } from '../../routes/historyStack';
import { sectionPathOf, useForgetRoom, usePendingRoomExit } from '../../navigation/useRoomExit';
import { routeSegment } from '../../navigation/useRoomRouteParams';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import { useSelectedSpace } from '../../navigation/useSelectedSpace';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { declineInvite } from '../../notifications/inbox/declineInvite';
import { useAlive } from '../../lib/hooks/useAlive';
import { isRecord } from '../../lib/isRecord';
import { revealDirectionControls } from '../../ui/directional';

type JoinBeforeNavigateProps = {
  roomIdOrAlias: string;
  eventId?: string;
  /** The thread the link opens, kept once the room is joined. */
  threadId?: string;
  viaServers?: string[];
  /** Whether the preview came from a /room link rather than an in-app room route. */
  redirectToCanonical?: boolean;
  /** The route segment its owner could not resolve, if any. */
  unresolvedAlias?: { location: Location; segment: number };
};

type SummaryData = Omit<Partial<RoomSummary>, 'join_rule'> & {
  room_id: string;
  canonical_alias?: string;
  join_rule?: string;
  membership?: string;
};

/** Opens what was joined: a space at its space path, a room at its room path and thread. */
function JoinedNavigation({
  roomId,
  eventId,
  threadId,
  isSpace,
}: {
  roomId: string;
  eventId?: string;
  threadId?: string;
  isSpace: boolean;
}) {
  const { navigateRoom, navigateRoomThreadDirect, navigateSpace } = useRoomNavigate();
  useEffect(() => {
    if (isSpace) navigateSpace(roomId, { replace: true });
    else if (threadId) navigateRoomThreadDirect(roomId, threadId, eventId, { replace: true });
    else navigateRoom(roomId, eventId, { replace: true });
  }, [navigateRoom, navigateRoomThreadDirect, navigateSpace, roomId, eventId, threadId, isSpace]);
  return null;
}

/** This account's membership of a room it knows, following changes from sync. */
const useMyMembership = (roomId: string): { room: Room | null; membership?: string } => {
  const client = useMatrixClient();
  const [, setVersion] = useState(0);
  useEffect(() => {
    const refresh = (room: Room) => {
      if (room.roomId === roomId) setVersion((version) => version + 1);
    };
    const dropped = (droppedId: string) => {
      if (droppedId === roomId) setVersion((version) => version + 1);
    };
    client.on(RoomEvent.MyMembership, refresh);
    client.on(ClientEvent.DeleteRoom, dropped);
    return () => {
      client.removeListener(RoomEvent.MyMembership, refresh);
      client.removeListener(ClientEvent.DeleteRoom, dropped);
    };
  }, [client, roomId]);
  const room = client.getRoom(roomId);
  return { room, membership: room?.getMyMembership() };
};

/** Who invited this account, above the way in, when the room's invite is pending. */
function InvitedBy({ roomId }: { roomId: string }) {
  const client = useMatrixClient();
  const { room, membership } = useMyMembership(roomId);
  if (!room || membership !== Membership.Invite) return null;
  const sender = room.getMember(client.getSafeUserId())?.events.member?.getSender();
  const senderName = (sender && getMemberDisplayName(room, sender)) || sender;
  if (!senderName) return null;
  return (
    <Text size="T200">
      <Trans
        i18nKey="sharedUi.invites.from"
        values={{ sender: senderName }}
        components={{ b: <b title={sender} /> }}
      />
    </Text>
  );
}

/**
 * Where this account stands with a room it knows but has not joined: an invite it may turn down,
 * or a room it left or was removed from, which it may forget.
 */
function KnownRoomActions({
  roomId,
  address,
  controls,
}: {
  roomId: string;
  address: string;
  controls?: { disabled: boolean; busy: [boolean, (busy: boolean) => void] };
}) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const { navigatePath } = useRoomNavigate();
  const forgetRoom = useForgetRoom();
  const pending = usePendingRoomExit();
  const alive = useAlive();
  const localBusy = useState(false);
  const [busy, setBusy] = controls?.busy ?? localBusy;
  const [failed, setFailed] = useState(false);
  const { membership } = useMyMembership(roomId);

  const run = (request: () => Promise<unknown>) => {
    if (busy || controls?.disabled) return;
    setBusy(true);
    setFailed(false);
    void request()
      .catch(() => {
        if (alive()) setFailed(true);
      })
      .finally(() => {
        if (controls || alive()) setBusy(false);
      });
  };

  let action: { label: string; critical: boolean; onClick: () => void } | undefined;
  if (membership === Membership.Invite) {
    action = {
      label: t('sharedUi.invites.decline'),
      critical: true,
      // A declined invite leaves nothing to show; the room is forgotten with it.
      onClick: () =>
        run(async () => {
          await declineInvite(client, roomId);
          if (alive()) navigatePath(getHomePath());
        }),
    };
  } else if (membership === Membership.Leave || membership === Membership.Ban) {
    action = {
      label: t('sharedUi.roomCard.forget'),
      critical: false,
      onClick: () => run(() => forgetRoom(roomId, address)),
    };
  }
  if (!action) return null;

  return (
    <Box direction="Column" gap="200">
      <KitButton
        className={roomCardCss.ActionButton}
        tone={action.critical ? 'critical' : 'neutral'}
        size="lg"
        disabled={
          controls?.disabled ||
          busy ||
          (!action.critical && pending?.preview && pending.roomId === roomId)
        }
        onClick={action.onClick}
      >
        <Text as="span" size="B400">
          {action.label}
        </Text>
      </KitButton>
      {failed && (
        <Text size="T200" role="alert" style={{ color: color.Critical.Main }}>
          {t(action.critical ? 'sharedUi.invites.actionFailed' : 'sharedUi.roomCard.forgetFailed')}
        </Text>
      )}
    </Box>
  );
}

/** Who removed this account from the room (`name`) and why, when the removal says. */
function RemovalLines({
  by,
  name,
  reason,
}: {
  by: 'bannedBy' | 'kickedBy';
  name?: string;
  reason: unknown;
}) {
  const bold = { b: <b /> };
  const shownReason =
    typeof reason === 'string' && reason.trim() !== '' ? revealDirectionControls(reason) : '';
  if (!name && !shownReason) return null;
  return (
    <Box direction="Column" gap="100">
      {name && (
        <Text size="T200">
          <Trans
            i18nKey={`sharedUi.userModeration.${by}` as const}
            values={{ name }}
            components={bold}
          />
        </Text>
      )}
      {shownReason && (
        <Text size="T200">
          <Trans
            i18nKey="sharedUi.userModeration.reason"
            values={{ reason: shownReason }}
            components={bold}
          />
        </Text>
      )}
    </Box>
  );
}

/** Who removed this account from the room, and why, from its own member event. */
function RemovalNote({ room }: { room: Room }) {
  const own = room.getMember(room.myUserId);
  const event = own?.events.member;
  const sender = event?.getSender();
  if (!own || !event || !sender || sender === own.userId) return null;
  return (
    <RemovalLines
      by={own.membership === Membership.Ban ? 'bannedBy' : 'kickedBy'}
      name={getMemberDisplayName(room, sender) ?? sender}
      reason={event.getContent().reason}
    />
  );
}

/** A ban as the account's own member event in the room tells it: who banned it, and why. */
type Ban = { sender?: string; reason?: unknown };

/**
 * The account's member event in a room it is banned from, as the server keeps it: a banned former
 * member may read the room's state as of its ban. The full event names who banned it (servers
 * that ignore `format=event` answer the content alone). Undefined while it loads or when the
 * server will not say.
 */
const useServerBan = (roomId: string, skip: boolean): Ban | undefined => {
  const client = useMatrixClient();
  const [ban, setBan] = useState<Ban>();
  useEffect(() => {
    if (skip) return undefined;
    let current = true;
    const path = `/rooms/${encodeURIComponent(roomId)}/state/${encodeURIComponent(
      EventType.RoomMember
    )}/${encodeURIComponent(client.getSafeUserId())}`;
    client.http
      .authedRequest<unknown>(Method.Get, path, { format: 'event' })
      .then((answer) => {
        if (!current || !isRecord(answer)) return;
        const content = isRecord(answer.content) ? answer.content : answer;
        if (content.membership !== Membership.Ban) return;
        setBan({
          sender: typeof answer.sender === 'string' ? answer.sender : undefined,
          reason: content.reason,
        });
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [client, roomId, skip]);
  return ban;
};

/**
 * Why there is no way in for an account banned from the room: it says so, and who banned it and
 * why, from the room this device kept, else from the server.
 */
function BanNote({ roomId }: { roomId: string }) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const { room } = useMyMembership(roomId);
  const kept = room?.getMember(client.getSafeUserId())?.membership === Membership.Ban;
  const fromServer = useServerBan(roomId, kept);
  return (
    <Box direction="Column" gap="200">
      <Text size="T300" style={{ color: color.Critical.Main }}>
        {t('sharedUi.roomCard.banned')}
      </Text>
      {room && kept ? (
        <RemovalNote room={room} />
      ) : (
        fromServer && (
          <RemovalLines by="bannedBy" name={fromServer.sender} reason={fromServer.reason} />
        )
      )}
    </Box>
  );
}

/**
 * A room whose summary the server would not give: one this account left or was removed from
 * shows its name, who removed it and why, and Forget (asking again would fail the same way);
 * anything else offers to try again.
 */
function UnreachableRoom({
  address,
  roomId,
  retry,
}: {
  address: string;
  roomId: string;
  retry: () => void;
}) {
  const { t } = useTranslation();
  const { room, membership } = useMyMembership(roomId);
  const retryButton = (
    <KitButton onClick={retry}>
      <Text as="span" size="B300">
        {t('sharedUi.roomCard.retryRoomInfo')}
      </Text>
    </KitButton>
  );
  const banned = membership === Membership.Ban;
  const left = membership === Membership.Leave || banned;
  const name = knownPreviewName(room);
  if (!room || !left) {
    return (
      <Box direction="Column" alignItems="Center" gap="300">
        <Text size="T300" align="Center">
          {t('sharedUi.roomCard.unavailableDescription')}
        </Text>
        {retryButton}
      </Box>
    );
  }
  return (
    <Box
      className={roomCardCss.RoomCardBase}
      direction="Column"
      gap="300"
      style={{ maxWidth: '28rem', margin: '0 auto' }}
    >
      <Box gap="300" alignItems="Center">
        <Avatar size="500" radii="400">
          <RoomAvatar
            roomId={room.roomId}
            alt={name ?? ''}
            renderFallback={() => <Icon size="300" src={Icons.Hash} />}
          />
        </Avatar>
        <Text size="H4" truncate>
          {revealDirectionControls(name ?? t('sharedUi.roomCard.unavailableTitle'))}
        </Text>
      </Box>
      <RemovalNote room={room} />
      {(banned || !name) && (
        <Text size="T300" style={banned ? { color: color.Critical.Main } : undefined}>
          {t(banned ? 'sharedUi.roomCard.banned' : 'sharedUi.roomCard.unavailableDescription')}
        </Text>
      )}
      {!name && !banned && retryButton}
      <KnownRoomActions roomId={room.roomId} address={address} />
    </Box>
  );
}

/** What the link points at, plus the summary the server gave for it. */
type SummaryCardProps = JoinBeforeNavigateProps & { summary: SummaryData; verifiedRoomId?: string };

function SummaryCard({
  summary,
  verifiedRoomId,
  roomIdOrAlias,
  viaServers,
  eventId,
  threadId,
  redirectToCanonical,
  unresolvedAlias,
}: SummaryCardProps) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const roomId = summary.room_id;
  // Direction controls in the name and topic show as code points, so they cannot reorder them.
  const name = revealDirectionControls(
    previewName(summary.name) ??
      previewAlias(summary.canonical_alias) ??
      previewAlias(roomIdOrAlias) ??
      t('sharedUi.roomCard.unnamedRoom')
  );
  let avatarUrl: string | undefined;
  try {
    avatarUrl = summary.avatar_url
      ? (mxcUrlToHttp(client, summary.avatar_url, useAuthentication, 96, 96, 'crop') ?? undefined)
      : undefined;
  } catch {
    // A client without a homeserver URL yet shows the fallback icon.
    avatarUrl = undefined;
  }
  // A summary without a join rule comes from a public room, as the spec's default says.
  const joinRule = (summary.join_rule as JoinRule | undefined) ?? JoinRule.Public;
  const invited = summary.membership === Membership.Invite;
  const inviteOnly = summaryRequiresInvite(joinRule, summary.membership);
  const unverified = inviteOnly && (!isRoomId(verifiedRoomId) || roomId !== verifiedRoomId);
  const exitBusy = useState(false);
  const unavailable = (
    <Text size="T300" style={{ color: color.Critical.Main }}>
      {t('sharedUi.roomCard.accessUnavailable')}
    </Text>
  );
  // A space reads as one: its initials on a rounded square and "Space" beside the member count.
  const isSpace = summary.room_type === RoomType.Space;
  const { room, membership: keptMembership } = useMyMembership(roomId);
  const banned = summary.membership === Membership.Ban || keptMembership === Membership.Ban;
  const canCompleteRoute =
    unresolvedAlias !== undefined &&
    isRoomAlias(roomIdOrAlias) &&
    routeSegment(unresolvedAlias.location.pathname, unresolvedAlias.segment) === roomIdOrAlias &&
    isRoomId(verifiedRoomId) &&
    verifiedRoomId === roomId;
  const completeRoute = () => {
    if (!canCompleteRoute || !room || keptMembership !== Membership.Join) return null;
    if (redirectToCanonical) {
      return (
        <CanonicalRoomLinkRedirect roomId={roomId} eventId={eventId} isSpace={room.isSpaceRoom()} />
      );
    }
    // Keep the enclosing section or Space and the rest of the link unchanged.
    const { pathname, search, hash, state } = unresolvedAlias.location;
    const segments = pathname.split('/');
    segments[unresolvedAlias.segment] = encodeURIComponent(roomId);
    return <Navigate to={{ pathname: segments.join('/'), search, hash }} state={state} replace />;
  };

  return (
    <Box
      className={roomCardCss.RoomCardBase}
      direction="Column"
      gap="300"
      style={{ maxWidth: '28rem', margin: '0 auto' }}
    >
      <Box gap="300" alignItems="Center">
        <Avatar size="500" radii={isSpace ? '500' : '400'}>
          <RoomAvatar
            roomId={roomId}
            alt={name}
            src={avatarUrl}
            renderFallback={() =>
              isSpace ? (
                <Text size="H3">{nameInitials(name)}</Text>
              ) : (
                <Icon size="300" src={Icons.Hash} />
              )
            }
          />
        </Avatar>
        <Box direction="Column" style={{ minWidth: 0 }}>
          <Text size="H4" truncate>
            {name}
          </Text>
          {(isSpace || summary.num_joined_members !== undefined) && (
            <Text size="T200" priority="300">
              {[
                isSpace ? t('sharedUi.roomCard.space') : undefined,
                summary.num_joined_members !== undefined
                  ? t('sharedUi.roomCard.members', { count: summary.num_joined_members })
                  : undefined,
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          )}
        </Box>
      </Box>
      {summary.topic && (
        <Text className={roomCardCss.RoomCardTopic} size="T300">
          {revealDirectionControls(summary.topic)}
        </Text>
      )}
      <InvitedBy roomId={roomId} />
      {banned || unverified ? (
        <>
          {banned ? <BanNote roomId={roomId} /> : unavailable}
          <KnownRoomActions roomId={roomId} address={roomIdOrAlias} />
        </>
      ) : (
        <RoomAccessControl
          roomIdOrAlias={roomId}
          roomId={roomId}
          roomName={name}
          joinRule={invited ? JoinRule.Invite : joinRule}
          membership={summary.membership as Membership | undefined}
          viaServers={viaServers}
          fallback={inviteOnly ? unavailable : undefined}
          disabled={exitBusy[0]}
          syncJoinVisit={canCompleteRoute ? unresolvedAlias.location.key : undefined}
          after={(busy, joinedOnVisit) => (
            <>
              {joinedOnVisit && completeRoute()}
              <KnownRoomActions
                roomId={roomId}
                address={roomIdOrAlias}
                controls={{ disabled: busy, busy: exitBusy }}
              />
            </>
          )}
        >
          {(access) => {
            const knock = access.kind === 'knock';
            return (
              <>
                {access.succeeded &&
                  !access.routeOnSync &&
                  (redirectToCanonical ? (
                    <CanonicalRoomLinkRedirect
                      roomId={roomId}
                      eventId={eventId}
                      isSpace={isSpace}
                    />
                  ) : (
                    <JoinedNavigation
                      roomId={roomId}
                      eventId={eventId}
                      threadId={threadId}
                      isSpace={isSpace}
                    />
                  ))}
                <KitButton
                  className={roomCardCss.ActionButton}
                  tone={knock ? 'neutral' : 'primary'}
                  fill="Solid"
                  size="lg"
                  disabled={access.disabled}
                  onClick={access.activate}
                >
                  <Text as="span" size="B400" truncate>
                    {knock
                      ? access.requested
                        ? t('sharedUi.roomCard.requestSent')
                        : t('sharedUi.roomCard.requestToJoin')
                      : t('sharedUi.roomCard.join')}
                  </Text>
                </KitButton>
                {access.joinError !== undefined && <JoinFailure error={access.joinError} />}
              </>
            );
          }}
        </RoomAccessControl>
      )}
    </Box>
  );
}

/**
 * A phone's way off the page, where it fills the screen: back to the page it was opened from,
 * passing over the room's own entries; opened from outside the app, to the list its route sits in
 * (the space's, Direct's or Home's), which takes the page's place in history.
 */
function PageBack({ addresses, phone }: { addresses: string[]; phone: boolean }) {
  const mx = useMatrixClient();
  const navigate = useNavigate();
  const space = useSelectedSpace();
  const { pathname } = useLocation();
  const { t } = useTranslation();
  const leave = () => {
    const origin = previousHistoryOrigin((page) => !showsRoom(page, addresses));
    if (origin) {
      void navigate(-origin.steps);
      return;
    }
    const joinedSpace = space && !addresses.includes(space) && isJoinedRoom(mx.getRoom(space));
    void navigate(
      sectionPathOf(
        joinedSpace ? space : undefined,
        `/${routeSegment(pathname, 1)?.toLowerCase() ?? ''}/`
      ),
      { replace: true }
    );
  };
  return phone ? (
    <PhoneBackButton onBack={leave} />
  ) : (
    <KitButton onClick={leave}>
      <Text as="span" size="B300">
        {t('mindroomUi.threads.mindroomRoomViewHeader.back')}
      </Text>
    </KitButton>
  );
}

/**
 * The page header: a link icon, or a way back on phones or when access failed.
 */
function LinkHeader({
  target,
  addresses,
  unavailable,
}: {
  target: string;
  addresses: string[];
  unavailable: boolean;
}) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  return (
    <PageHeader balance>
      <Box grow="Yes" alignItems="Center" gap="200" style={{ minWidth: 0 }}>
        {phone || unavailable ? (
          <PageBack addresses={addresses} phone={phone} />
        ) : (
          <Icon size="200" src={Icons.Link} />
        )}
        <Text as="h1" size="H4" truncate>
          {revealDirectionControls(target)}
        </Text>
      </Box>
    </PageHeader>
  );
}

/**
 * An invite the server's summary has not described (yet): the card built from the invite's own
 * state, which the client keeps across offline starts, so its name, inviter and buttons show while
 * the homeserver cannot be reached.
 */
function LocalInviteCard({ room, ...props }: JoinBeforeNavigateProps & { room: Room }) {
  const local = useLocalRoomSummary(room);
  const summary: SummaryData = {
    room_id: room.roomId,
    name: knownPreviewName(room),
    topic: local.topic,
    avatar_url: local.avatarUrl,
    canonical_alias: local.canonicalAlias,
    join_rule: local.joinRule,
    room_type: local.roomType,
    membership: Membership.Invite,
  };
  return <SummaryCard {...props} summary={summary} />;
}

type JoinPageProps = JoinBeforeNavigateProps & {
  state: RoomSummaryState;
  retry: () => void;
  /** The room ID, once an alias resolved to one. */
  roomId?: string;
};

function JoinPage({ state, retry, roomId, ...props }: JoinPageProps) {
  const { roomIdOrAlias } = props;
  const { t } = useTranslation();
  const mx = useMatrixClient();
  // A summary that failed while the homeserver was out of reach is asked again once sync is back.
  const failed = state.status === AsyncStatus.Error;
  useSyncState(
    mx,
    useCallback(
      (syncState: SyncState, previous: SyncState | null) => {
        const reconnected =
          syncState === SyncState.Prepared ||
          (syncState === SyncState.Syncing && previous !== SyncState.Syncing);
        if (reconnected && failed) retry();
      },
      [failed, retry]
    )
  );
  const summary = state.status === AsyncStatus.Success ? (state.data as SummaryData) : undefined;
  const resolvedRoomId = summary?.room_id ?? roomId ?? roomIdOrAlias;
  const { room, membership } = useMyMembership(resolvedRoomId);
  const pending = usePendingRoomExit();
  const exiting = pending && (!pending.preview || !room);
  const unavailable = failed && membership !== Membership.Invite && !exiting;
  const headerTarget =
    previewAlias(roomIdOrAlias) ??
    previewAlias(summary?.canonical_alias) ??
    previewName(summary?.name) ??
    knownPreviewName(room) ??
    t(unavailable ? 'sharedUi.roomCard.unavailableTitle' : 'sharedUi.roomCard.unnamedRoom');

  let body: ReactNode;
  if (!exiting && summary) {
    // Keep an invite-only summary from enabling a new action for an unrelated directory target.
    const verifiedRoomId = isRoomId(roomIdOrAlias) ? roomIdOrAlias : roomId;
    body = <SummaryCard {...props} summary={summary} verifiedRoomId={verifiedRoomId} />;
  } else if (!exiting && room && membership === Membership.Invite) {
    body = <LocalInviteCard {...props} room={room} />;
  } else if (unavailable) {
    body = <UnreachableRoom address={roomIdOrAlias} roomId={resolvedRoomId} retry={retry} />;
  } else {
    body = (
      <Box direction="Column" alignItems="Center" gap="300">
        <Spinner variant="Secondary" size="400" />
        {!exiting && <Text size="T300">{t('sharedUi.roomCard.checkingAccess')}</Text>}
      </Box>
    );
  }

  return (
    <Page>
      <LinkHeader
        target={headerTarget}
        unavailable={unavailable}
        addresses={[roomIdOrAlias, resolvedRoomId]}
      />
      <Box
        grow="Yes"
        direction="Column"
        justifyContent="Center"
        style={{ padding: config.space.S400, overflowY: 'auto' }}
      >
        {body}
      </Box>
    </Page>
  );
}

/**
 * Shown for a room link the user has not joined: the room's summary and the
 * way in its join rule allows (join, request to join, or none), before the
 * room itself opens. An invite shows from the client's own copy until the
 * server's summary arrives.
 */
export function JoinBeforeNavigate(props: JoinBeforeNavigateProps) {
  const { roomIdOrAlias, viaServers } = props;

  return (
    <RoomSummaryLoader roomIdOrAlias={roomIdOrAlias} viaServers={viaServers}>
      {(state, retry, resolvedViaServers, roomId) => (
        <JoinPage
          {...props}
          viaServers={resolvedViaServers ?? viaServers}
          state={state}
          retry={retry}
          roomId={roomId}
        />
      )}
    </RoomSummaryLoader>
  );
}
