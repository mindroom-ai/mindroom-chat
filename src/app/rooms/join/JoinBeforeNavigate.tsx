import {
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
} from 'react';
import { Avatar, Box, Icon, Icons, Spinner, Text, color, config } from 'folds';
import { Trans, useTranslation } from 'react-i18next';
import { atom, useAtom, useStore } from 'jotai';
import {
  NavigationType,
  UNSAFE_DataRouterContext,
  useLocation,
  useNavigate,
  useNavigationType,
  type Location,
} from 'react-router-dom';
import {
  EventType,
  JoinRule,
  Method,
  type MatrixClient,
  type Room,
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
import { useRoomAccess } from '../RoomAccessControl';
import { JoinFailure } from '../JoinFailure';
import * as roomCardCss from '../RoomCard.css';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { isClientDeactivated } from '../../matrix/client/closeClient';
import { useSyncState } from '../../matrix/hooks/useSyncState';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { AsyncStatus } from '../../lib/hooks/useAsyncCallback';
import { isRoomId } from '../../lib/matrixIds';
import { mxcUrlToHttp } from '../../matrix/mediaUrl';
import { nameInitials } from '../../lib/common';
import { Membership } from '../../matrix/types/room';
import { getMemberDisplayName } from '../../matrix/room';
import { getHomePath } from '../../routes/pathUtils';
import { previousHistoryOrigin, showsRoom } from '../../routes/historyStack';
import { sectionPathOf, useForgetRoom, usePendingRoomExit } from '../../navigation/useRoomExit';
import { routeSegment } from '../../navigation/useRoomRouteParams';
import { RoomAliasVisitContext, useRoomAliasVisit } from '../../navigation/roomAliasVisit';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import { useSelectedSpace } from '../../navigation/useSelectedSpace';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { declineInvite } from '../../notifications/inbox/declineInvite';
import { useAlive } from '../../lib/hooks/useAlive';
import { isRecord } from '../../lib/isRecord';
import { revealDirectionControls } from '../../ui/directional';

type JoinBeforeNavigateProps = {
  roomIdOrAlias: string;
  viaServers?: string[];
  /** When joining changes section (for example, a permalink opens in Home or Direct). */
  joinedPath?: (roomId: string, isSpace: boolean) => string | undefined;
};

type SummaryData = Omit<Partial<RoomSummary>, 'join_rule'> & {
  room_id: string;
  canonical_alias?: string;
  join_rule?: string;
  membership?: string;
};

/** Who invited this account, above the way in, when the room's invite is pending. */
function InvitedBy({ room }: { room: Room }) {
  const client = useMatrixClient();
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
function useKnownRoomActions(
  room: Room | null,
  membership: string | undefined,
  address: string,
  busy: boolean,
  setBusy: (busy: boolean) => void,
  blocked: boolean
) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const navigate = useNavigate();
  const forgetRoom = useForgetRoom();
  const alive = useAlive();
  const [failed, setFailed] = useState(false);
  const roomId = room?.roomId;
  if (!roomId) return null;

  const run = (request: () => Promise<unknown>) => {
    if (busy || blocked) return;
    setBusy(true);
    setFailed(false);
    void request()
      .catch(() => {
        if (alive()) setFailed(true);
      })
      .finally(() => alive() && setBusy(false));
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
          if (alive()) void navigate(getHomePath());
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
        disabled={busy || blocked}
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
function BanNote({ roomId, room }: { roomId: string; room: Room | null }) {
  const { t } = useTranslation();
  const client = useMatrixClient();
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
  room,
  membership,
  retry,
  actions,
}: {
  room: Room | null;
  membership?: string;
  retry: () => void;
  actions: ReactNode;
}) {
  const { t } = useTranslation();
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
      {banned ? <BanNote roomId={room.roomId} room={room} /> : <RemovalNote room={room} />}
      {!banned && !name && <Text size="T300">{t('sharedUi.roomCard.unavailableDescription')}</Text>}
      {!name && !banned && retryButton}
      {actions}
    </Box>
  );
}

type SummaryCardProps = {
  summary: SummaryData;
  address: string;
  children: (name: string) => ReactNode;
};

/** The room's description, whether it came from the summary or the local invite. */
function SummaryCard({ summary, address, children }: SummaryCardProps) {
  const { t } = useTranslation();
  const client = useMatrixClient();
  const useAuthentication = useMediaAuthentication();
  const roomId = summary.room_id;
  // Direction controls in the name and topic show as code points, so they cannot reorder them.
  const name = revealDirectionControls(
    previewName(summary.name) ??
      previewAlias(summary.canonical_alias) ??
      previewAlias(address) ??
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
  // A space reads as one: its initials on a rounded square and "Space" beside the member count.
  const isSpace = summary.room_type === RoomType.Space;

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
      {children(name)}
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
function LocalInviteCard({ room, ...props }: Omit<SummaryCardProps, 'summary'> & { room: Room }) {
  const local = useLocalRoomSummary(room);
  const summary: SummaryData = {
    room_id: room.roomId,
    name: knownPreviewName(room),
    topic: local.topic,
    avatar_url: local.avatarUrl,
    canonical_alias: local.canonicalAlias,
    room_type: local.roomType,
  };
  return <SummaryCard {...props} summary={summary} />;
}

type JoinPageProps = JoinBeforeNavigateProps & {
  state: RoomSummaryState;
  retry: () => void;
  /** The room ID from the link or the server's alias resolution. */
  roomId?: string;
  summary?: SummaryData;
  landing: ReturnType<typeof useJoinLanding>;
};

// A replacement changes route components before /sync necessarily knows the joined room.
// Mark just that landing so it cannot offer a second Join while waiting for sync.
const joinedLandingAtom = atom<{
  client: MatrixClient;
  from: Location;
  pathname: string;
  roomId: string;
}>();

function useJoinLanding(address: string) {
  const client = useMatrixClient();
  const location = useLocation();
  const action = useNavigationType();
  const navigate = useNavigate();
  const router = useContext(UNSAFE_DataRouterContext)?.router;
  const store = useStore();
  const [pending, setPending] = useAtom(joinedLandingAtom);
  const landing =
    pending?.client === client &&
    pending.roomId === address &&
    action === NavigationType.Replace &&
    pending.from !== location &&
    pending.pathname === location.pathname &&
    pending.from.search === location.search &&
    pending.from.hash === location.hash &&
    pending.from.state === location.state;
  const [arrival, setArrival] = useState<Location>();
  useLayoutEffect(() => {
    if (!pending || pending.from === location) return;
    if (landing) setArrival(location);
    setPending(undefined);
  }, [landing, location, pending, setPending]);
  const handoff = useCallback(
    (roomId: string, pathname: string) => {
      if (pathname === location.pathname || isClientDeactivated(client)) return;
      if (
        router &&
        (router.state.location.key !== location.key || router.state.navigation.state !== 'idle')
      )
        return;
      if (store.get(joinedLandingAtom)?.from === location) return;
      setPending({ client, from: location, pathname, roomId });
      void navigate(
        { pathname, search: location.search, hash: location.hash },
        { replace: true, state: location.state }
      );
    },
    [client, location, navigate, router, setPending, store]
  );
  const clear = useCallback(() => setArrival(undefined), []);
  return { handoff, awaitingSync: landing || arrival === location, clear };
}

function JoinPage({
  state,
  retry,
  roomId,
  summary,
  roomIdOrAlias,
  viaServers,
  joinedPath,
  landing,
}: JoinPageProps) {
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
  const pending = usePendingRoomExit();
  const pendingExit = !!pending && pending.roomId === roomId;
  const [busy, setBusy] = useState(false);
  // The session follows this room even when the preview changes from local to server data.
  const { room, membership, access, requestDialog, observedMembership } = useRoomAccess({
    roomIdOrAlias,
    roomId,
    joinRule: summary && ((summary.join_rule as JoinRule | undefined) ?? JoinRule.Public),
    membership: summary?.membership,
    viaServers,
    disabled: busy || pendingExit,
  });
  const joined = access?.succeeded;
  const isSpace = summary?.room_type === RoomType.Space || room?.isSpaceRoom?.() === true;
  const nextPath = joined && roomId ? joinedPath?.(roomId, isSpace) : undefined;
  const { awaitingSync, handoff, clear } = landing;
  const interrupted =
    membership === Membership.Ban ||
    observedMembership === Membership.Leave ||
    observedMembership === Membership.Knock;
  useEffect(() => {
    if (nextPath && roomId) handoff(roomId, nextPath);
  }, [handoff, nextPath, roomId]);
  useLayoutEffect(() => {
    if (interrupted && awaitingSync) clear();
  }, [awaitingSync, clear, interrupted]);
  const awaitingJoin = joined || (awaitingSync && !interrupted);
  const actions = useKnownRoomActions(
    room,
    membership,
    roomIdOrAlias,
    busy,
    setBusy,
    pendingExit || !!(access?.loading || access?.succeeded)
  );
  const exiting = pendingExit && (!pending.preview || !room);
  const invited = membership === Membership.Invite ? room : null;
  const unavailable = failed && !invited && !exiting;
  const headerTarget =
    previewAlias(roomIdOrAlias) ??
    previewAlias(summary?.canonical_alias) ??
    previewName(summary?.name) ??
    knownPreviewName(room) ??
    t(unavailable ? 'sharedUi.roomCard.unavailableTitle' : 'sharedUi.roomCard.unnamedRoom');

  const knock = access?.kind === 'knock';
  const cardContent = (name: string) => (
    <>
      {invited && <InvitedBy room={invited} />}
      {membership === Membership.Ban && roomId ? (
        <BanNote roomId={roomId} room={room} />
      ) : access ? (
        <KitButton
          className={roomCardCss.ActionButton}
          tone={knock ? 'neutral' : 'primary'}
          fill="Solid"
          size="lg"
          disabled={busy || pendingExit || access.loading || access.requested}
          onClick={access.activate}
        >
          <Text as="span" size="B400" truncate>
            {t(
              knock
                ? access.requested
                  ? 'sharedUi.roomCard.requestSent'
                  : 'sharedUi.roomCard.requestToJoin'
                : 'sharedUi.roomCard.join'
            )}
          </Text>
        </KitButton>
      ) : membership !== Membership.Join ? (
        <Text size="T300" style={{ color: color.Critical.Main }}>
          {t('sharedUi.roomCard.accessUnavailable')}
        </Text>
      ) : null}
      {access?.joinError !== undefined && <JoinFailure error={access.joinError} />}
      {actions}
      {requestDialog(name)}
    </>
  );
  let body: ReactNode;
  if (!exiting && !awaitingJoin && summary) {
    body = (
      <SummaryCard summary={summary} address={roomIdOrAlias}>
        {cardContent}
      </SummaryCard>
    );
  } else if (!exiting && !awaitingJoin && invited) {
    body = (
      <LocalInviteCard address={roomIdOrAlias} room={invited}>
        {cardContent}
      </LocalInviteCard>
    );
  } else if (!awaitingJoin && unavailable) {
    body = <UnreachableRoom room={room} membership={membership} retry={retry} actions={actions} />;
  } else {
    body = (
      <Box direction="Column" alignItems="Center" gap="300">
        <Spinner variant="Secondary" size="400" />
        {!exiting && (
          <Text size="T300" role="status">
            {t(awaitingJoin ? 'sharedUi.roomCard.joining' : 'sharedUi.roomCard.checkingAccess')}
          </Text>
        )}
      </Box>
    );
  }

  return (
    <Page>
      <LinkHeader
        target={headerTarget}
        unavailable={unavailable || !!awaitingJoin}
        addresses={roomId ? [roomIdOrAlias, roomId] : [roomIdOrAlias]}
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
  const aliasVisit = useRoomAliasVisit();
  const landing = useJoinLanding(roomIdOrAlias);
  const localId = useContext(RoomAliasVisitContext)?.local.get(roomIdOrAlias);

  return (
    <RoomSummaryLoader
      roomIdOrAlias={localId ?? roomIdOrAlias}
      aliasVisit={aliasVisit}
      waitingForJoinedSync={landing.awaitingSync}
      viaServers={viaServers}
    >
      {(state, retry, resolvedViaServers, directoryId) => {
        const summary =
          state.status === AsyncStatus.Success ? (state.data as SummaryData) : undefined;
        const roomId = localId ?? (isRoomId(roomIdOrAlias) ? roomIdOrAlias : directoryId);
        return (
          <JoinPage
            key={`${aliasVisit}:${roomId ?? ''}`}
            {...props}
            viaServers={resolvedViaServers ?? viaServers}
            state={state}
            landing={landing}
            retry={retry}
            roomId={roomId}
            summary={summary?.room_id === roomId ? summary : undefined}
          />
        );
      }}
    </RoomSummaryLoader>
  );
}
