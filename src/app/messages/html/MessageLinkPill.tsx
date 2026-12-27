import {
  useContext,
  useEffect,
  type ComponentPropsWithoutRef,
  type MouseEventHandler,
} from 'react';
import {
  MatrixEventEvent,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { Avatar, Icon, Icons, config, toRem } from 'folds';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { UserAvatar } from '../../avatars/UserAvatar';
import { useForceUpdate } from '../../lib/hooks/useForceUpdate';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { useMediaAuthentication } from '../../matrix/hooks/useMediaAuthentication';
import { getCanonicalAliasRoomId } from '../../matrix/matrix';
import { getMatrixToRoom, getMatrixToRoomEvent } from '../../matrix/matrix-to';
import { mxcUrlToHttp } from '../../matrix/mediaUrl';
import {
  getNoticeTitle,
  pickLatestThreadSummaryInfo,
  type ThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';
import {
  getMemberAvatarMxc,
  getMemberDisplayName,
  reactionOrEditEvent,
  splitUserIdSuffix,
} from '../../matrix/room';
import { useActiveSession } from '../../matrix/session/useSessionStore';
import { isPollRelationEventType } from '../../event-store/polls/pollProtocol';
import {
  getBundledThreadPreviews,
  getRootThreadBundle,
} from '../../event-store/threads/threadBundledPreviews';
import { useThreadSummaryStateMap } from '../../event-store/threads/threadSummaryState';
import { isJoinedRoom } from '../../navigation/routeVisibility';
import { useHour24Clock } from '../../preferences/useHour24Clock';
import { useSettingValue } from '../../preferences/useSettingValue';
import { settingsAtom } from '../../preferences/settings';
import { revealDirectionControls } from '../../ui/directional';
import { MessageLinkHostContext } from '../../rich-text/messageLinkCards';
import * as css from '../../rich-text/CustomHtml.css';
import { Time } from '../Time';

/** Props for a mention link: it opens in a new tab unless the click handler handles it. */
export const NEW_TAB_LINK = { rel: 'noreferrer noopener', target: '_blank' } as const;
export const makeMentionCustomProps = (
  onClick?: MouseEventHandler<HTMLElement>
): ComponentPropsWithoutRef<'a'> => ({ ...NEW_TAB_LINK, onClick });

type LinkProps = ComponentPropsWithoutRef<'a'> & {
  'data-mention-id'?: string;
  'data-mention-event-id'?: string;
  'data-find-source'?: string;
};

export function RoomLinkPill({
  href,
  anchorProps,
  roomIdOrAlias,
  label,
  highlight,
  viaServers,
}: {
  href: string;
  anchorProps: LinkProps;
  roomIdOrAlias: string;
  label: string;
  highlight: boolean;
  viaServers?: string[];
}) {
  return (
    <a
      {...anchorProps}
      href={href}
      className={classNames(css.Mention({ highlight }), anchorProps.className)}
      data-mention-id={roomIdOrAlias}
      data-mention-via={viaServers?.join(',') || undefined}
      dir="auto"
    >
      {label}
    </a>
  );
}

/** Both labeled permalinks and auto pills belong to the nearest message link host. */
export function MessageEventLink({ children, href, ...props }: ComponentPropsWithoutRef<'a'>) {
  const host = useContext(MessageLinkHostContext);
  return (
    <a {...props} href={href} data-message-link={host}>
      {children}
    </a>
  );
}

const unredactedSummary = (room: Room | null, info: ThreadSummaryInfo | undefined) => {
  if (!room || !info) return undefined;
  if (
    (info.eventId && isKnownRedactedEventId(room, info.eventId)) ||
    (info.replacingEventId && isKnownRedactedEventId(room, info.replacingEventId))
  )
    return undefined;
  return info;
};

export const getMessageLinkThreadTitle = (
  room: Room,
  rootId: string,
  thread: Thread | null | undefined,
  rootEvent: MatrixEvent | undefined,
  shared?: ThreadSummaryInfo
) => {
  const infos = [unredactedSummary(room, shared)];
  const collect = (event: MatrixEvent) => {
    const info = getNoticeTitle(room, rootId, event, true);
    if (info) infos.push(info);
  };
  const events = thread?.events;
  const timeline = thread?.timeline;
  if (events !== timeline) events?.forEach(collect);
  timeline?.forEach(collect);
  const bundledTitle = rootEvent && getBundledThreadPreviews(room, rootEvent).title;
  if (bundledTitle) collect(bundledTitle);
  if (thread?.replyToEvent) collect(thread.replyToEvent);
  return pickLatestThreadSummaryInfo(...infos)?.summaryText?.trim();
};

function ThreadStarterAvatar({
  client,
  room,
  userId,
}: {
  client: MatrixClient;
  room: Room;
  userId: string;
}) {
  const authenticated = useMediaAuthentication();
  const mxc = getMemberAvatarMxc(room, userId);
  const src = mxc
    ? (mxcUrlToHttp(client, mxc, authenticated, 32, 32, 'crop') ?? undefined)
    : undefined;
  return (
    <Avatar
      aria-hidden
      className={css.ThreadMessageLinkLeading}
      style={{
        borderRadius: `calc(${config.radii.R300} / 2)`,
        marginInline: `${toRem(1)} calc(${config.space.S100} - ${toRem(1)})`,
      }}
    >
      <UserAvatar
        userId={userId}
        src={src}
        alt=""
        renderFallback={() => <Icon size="50" src={Icons.User} filled />}
      />
    </Avatar>
  );
}

type PillProps = {
  client: MatrixClient;
  viewedRoomId?: string;
  roomIdOrAlias: string;
  eventId: string;
  href: string;
  anchorProps: LinkProps;
  exact?: { raw: string; room: Room; event?: MatrixEvent; thread?: Thread };
};

function ExactClock({ ts }: { ts: number }) {
  const [hour24Clock] = useHour24Clock();
  const dateFormatString = useSettingValue(settingsAtom, 'dateFormatString');
  return (
    <span className={css.MessageLinkClock}>
      {'\u00a0·\u00a0'}
      <Time ts={ts} hour24Clock={hour24Clock} dateFormatString={dateFormatString} dir="auto" />
    </span>
  );
}

/** An auto-labeled permalink names its thread; a raw event ID names the exact message. */
export function MessageLinkPill({
  client,
  viewedRoomId,
  roomIdOrAlias,
  eventId,
  href,
  anchorProps,
  exact,
}: PillProps) {
  const { t } = useTranslation();
  const sessionId = useActiveSession()?.sessionId;
  const alias = roomIdOrAlias.startsWith('#') ? roomIdOrAlias : undefined;
  const roomId = alias ? getCanonicalAliasRoomId(client, alias) : roomIdOrAlias;
  const room = exact?.room ?? (roomId ? client.getRoom(roomId) : null);
  const summaryMap = useThreadSummaryStateMap({
    roomId: roomId ?? '',
    sessionId: room ? sessionId : undefined,
    loadFromCache: !exact,
  });
  const rootThread = exact ? exact.thread : room?.getThread(eventId);
  const indexedEvent = exact
    ? exact.event
    : (rootThread?.rootEvent ?? room?.findEventById(eventId));
  const isRoot =
    !!rootThread ||
    (!!exact &&
      (summaryMap.has(eventId) ||
        !!(indexedEvent?.isThreadRoot && getRootThreadBundle(indexedEvent))));
  const threadRootId = isRoot ? eventId : exact ? undefined : indexedEvent?.threadRootId;
  const rootId = threadRootId ?? eventId;
  const liveThread =
    rootThread ??
    (threadRootId && threadRootId !== eventId ? room?.getThread(threadRootId) : undefined);
  const rootEvent =
    liveThread?.rootEvent ?? (rootId === eventId ? indexedEvent : room?.findEventById(rootId));
  const title =
    room &&
    (!exact || isRoot) &&
    getMessageLinkThreadTitle(room, rootId, liveThread, rootEvent, summaryMap.get(rootId));
  const summaryText = title ? revealDirectionControls(title) : undefined;
  const place = room?.name
    ? `#${revealDirectionControls(room.name)}`
    : alias && revealDirectionControls(alias);
  const threadLabel =
    summaryText ??
    (threadRootId && place ? t('sharedUi.messageLink.threadIn', { room: place }) : undefined);
  const starterId = threadLabel && rootEvent?.getSender();
  const event = exact && !isRoot ? exact.event : undefined;
  const sender = event?.getSender();
  const name = room?.membersLoaded?.() && sender ? getMemberDisplayName(room, sender) : undefined;
  const safeName = name && sender && !splitUserIdSuffix(name, sender)[1] ? name : undefined;
  const ts = event?.getTs();
  const clock = typeof ts === 'number' && Number.isFinite(new Date(ts).getTime()) ? ts : undefined;
  const label =
    threadLabel ??
    safeName ??
    (place
      ? t('sharedUi.messageLink.messageIn', { room: place })
      : t('sharedUi.messageLink.messageElsewhere'));
  const crossRoom = place && roomId !== viewedRoomId && (summaryText || safeName);
  const structured = threadLabel || safeName || clock !== undefined;
  return (
    <MessageEventLink
      href={href}
      {...anchorProps}
      className={classNames(
        css.Mention({ highlight: false }),
        css.MessageLinkPill,
        structured && css.ThreadMessageLinkPill,
        anchorProps.className
      )}
      title={summaryText ? `${summaryText}\n${href}` : href}
      data-find-source={exact?.raw}
    >
      {threadLabel &&
        (room && starterId ? (
          <ThreadStarterAvatar client={client} room={room} userId={starterId} />
        ) : (
          <Icon size="50" src={Icons.Thread} aria-hidden className={css.ThreadMessageLinkLeading} />
        ))}
      {structured ? (
        <bdi className={css.ThreadMessageLinkLabel} dir="auto">
          {label}
        </bdi>
      ) : (
        label
      )}
      {clock !== undefined && <ExactClock ts={clock} />}
      {crossRoom && (
        <span
          className={clock === undefined ? css.ThreadMessageLinkRoom : css.ExactMessageLinkRoom}
        >
          {'\u00a0·\u00a0'}
          <bdi dir="auto">{place}</bdi>
        </span>
      )}
    </MessageEventLink>
  );
}

/** Resolves raw IDs only against their explicit destination, or the source room for a bare event. */
export function RawMatrixReference({
  client,
  viewedRoomId,
  roomId,
  eventId,
  historical,
  raw,
  anchorProps,
}: {
  client: MatrixClient;
  viewedRoomId?: string;
  roomId: string;
  eventId?: string;
  historical: boolean;
  raw: string;
  anchorProps: LinkProps;
}) {
  const [, refresh] = useForceUpdate();
  const room = client.getRoom?.(roomId);
  const joined = !!room && isJoinedRoom(room) && !!room.name?.trim() && room.name !== roomId;
  const thread = joined && eventId ? room.getThread?.(eventId) : undefined;
  const event =
    joined && eventId ? (room.findEventById?.(eventId) ?? thread?.rootEvent) : undefined;
  useEffect(() => {
    if (!room?.on) return undefined;
    const redacted = (redaction: MatrixEvent) => {
      if (redaction.getAssociatedId() === eventId) refresh();
    };
    const changed = (_room: Room, ids: readonly string[]) => {
      if (eventId && ids.includes(eventId)) refresh();
    };
    room.on(RoomEvent.MyMembership, refresh);
    room.on(RoomEvent.Name, refresh);
    if (eventId) {
      room.on(RoomEvent.KnownEventsChanged, changed);
      room.on(RoomEvent.Redaction, redacted);
      room.on(RoomStateEvent.Update, refresh);
    }
    return () => {
      room.off(RoomEvent.MyMembership, refresh);
      room.off(RoomEvent.Name, refresh);
      if (eventId) {
        room.off(RoomEvent.KnownEventsChanged, changed);
        room.off(RoomEvent.Redaction, redacted);
        room.off(RoomStateEvent.Update, refresh);
      }
    };
  }, [room, eventId, refresh]);
  useEffect(() => {
    if (!event) return undefined;
    // Cache hydration can redact this instance in place without a room-level redaction.
    let active = true;
    const redacted = () =>
      queueMicrotask(() => {
        if (active) refresh();
      });
    event.on(MatrixEventEvent.BeforeRedaction, redacted);
    return () => {
      active = false;
      event.off(MatrixEventEvent.BeforeRedaction, redacted);
    };
  }, [event, refresh]);
  if (!joined) return raw;
  if (!eventId)
    return (
      <RoomLinkPill
        href={getMatrixToRoom(roomId)}
        roomIdOrAlias={roomId}
        label={`#${revealDirectionControls(room.name)}`}
        highlight={viewedRoomId === roomId}
        anchorProps={{ ...anchorProps, 'data-find-source': raw }}
      />
    );
  if (
    (!historical && !event && !thread) ||
    room.redactedBundledEdits?.has(eventId) ||
    (event &&
      (event.isRedacted() ||
        reactionOrEditEvent(event) ||
        event.isRedaction() ||
        isPollRelationEventType(event.getType())))
  )
    return raw;
  return (
    <MessageLinkPill
      client={client}
      viewedRoomId={viewedRoomId}
      roomIdOrAlias={roomId}
      eventId={eventId}
      href={getMatrixToRoomEvent(roomId, eventId)}
      exact={{ raw, room, event, thread }}
      anchorProps={{ ...anchorProps, 'data-mention-id': roomId, 'data-mention-event-id': eventId }}
    />
  );
}
