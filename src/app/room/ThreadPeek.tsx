import { useEffect, useMemo, useState } from 'react';
import { Avatar, Icon, Icons, Text } from 'folds';
import {
  RoomEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { useHref } from 'react-router-dom';
import { mergeThreadApprovalEvents } from '../approvals/threadApprovalEvents';
import { useApprovalDeadlineClock } from '../approvals/useApprovalDeadlineClock';
import { UserAvatar } from '../avatars/UserAvatar';
import { getFinishingEdit, getThreadReplyActivityTs } from '../event-store/threads/streamFinish';
import {
  getBundledThreadPreviews,
  getBundledThreadReplyRevision,
} from '../event-store/threads/threadBundledPreviews';
import { resolveThreadRevision } from '../event-store/threads/threadRevision';
import { isConfirmedMatrixEventId } from '../event-store/threads/threadRouteUtils';
import { useThreadSummaryStateMap } from '../event-store/threads/threadSummaryState';
import {
  getKnownThreadReplyCount,
  getVisibleThreadMessageCount,
  isVisibleThreadReplyEvent,
} from '../event-store/threads/threadUtils';
import { useThreadEventRefresh } from '../event-store/threads/useThreadEventRefresh';
import { useThreadStreamingState } from '../event-store/threads/useThreadStreamingState';
import {
  getFoldedAttachmentReplies,
  projectAttachmentSends,
} from '../event-store/timeline/attachmentSendPresentation';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { timeHourMinute } from '../lib/time';
import { getSyncedEdit } from '../matrix/client/syncedEdits';
import {
  getRetainedThreadSummaryReply,
  peekRetainedThreadSummaryReply,
} from '../matrix/client/unopenedThreadEdits';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { useIgnoredUsers } from '../matrix/hooks/useIgnoredUsers';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { useMediaAuthentication } from '../matrix/hooks/useMediaAuthentication';
import { getCanonicalAliasRoomId } from '../matrix/matrix';
import { parseMatrixToRoomEvent } from '../matrix/matrix-to';
import { mxcUrlToHttp } from '../matrix/mediaUrl';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { isFoldedSecretRequestEvent } from '../matrix/protocol/secretRequestPreview';
import {
  hasPendingQuietDecryption,
  isTrustedQuietProgress,
} from '../matrix/protocol/silentScheduleRun';
import { collectThreadApprovals } from '../matrix/protocol/threadApprovalModel';
import { isThreadSummaryContent } from '../matrix/protocol/threadSummary';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../matrix/protocol/toolApproval';
import { getMemberAvatarMxc, getSenderName } from '../matrix/room';
import { useActiveSession } from '../matrix/session/useSessionStore';
import {
  getMessageLinkThreadTitle,
  getPassiveMessageHtmlParser,
  LINKIFY_OPTS,
} from '../messages/html/react-custom-html-parser';
import { ManualExpansionStateContext } from '../messages/manualExpansionState';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { useHour24Clock } from '../preferences/useHour24Clock';
import { withSearchParam } from '../routes/pathUtils';
import { useThreadSignalsVersion } from '../threads/cross-room/threadSignalsReader';
import { useThreadResolution } from '../threads/tags/useRoomThreadTags';
import { LiveReplyMessageContent } from '../timeline/message-rendering/LiveReplyMessageContent';
import { ownDirectionBlock, revealDirectionControls, textDirection } from '../ui/directional';
import * as css from './ThreadPeek.css';

export type ThreadPeekTarget = { room: Room; thread: Thread; linkedReplyId?: string };

const cachedReplySources = (room: Room, thread: Thread, linkedId?: string) => {
  const root = thread.rootEvent;
  const bundle =
    !linkedId || getBundledThreadReplyRevision(root)?.[0] === linkedId
      ? getBundledThreadPreviews(room, root)
      : undefined;
  const retained = linkedId
    ? peekRetainedThreadSummaryReply(thread)
    : getRetainedThreadSummaryReply(thread);
  return { sdkReply: thread.replyToEvent, retained, ...bundle };
};

/** Only after the hover delay. A cache miss never probes the server or falls back to the source. */
export const resolveThreadPeek = (mx: MatrixClient, href: string): ThreadPeekTarget | undefined => {
  const link = parseMatrixToRoomEvent(href);
  if (!link) return undefined;
  const { roomIdOrAlias, eventId } = link;
  const roomId = roomIdOrAlias.startsWith('#')
    ? getCanonicalAliasRoomId(mx, roomIdOrAlias)
    : roomIdOrAlias;
  const room = roomId ? mx.getRoom(roomId) : null;
  if (!room || !isJoinedRoom(room)) return undefined;
  const rootId = room.findEventById(eventId)?.threadRootId;
  const thread =
    room.getThread(eventId) ??
    (rootId ? room.getThread(rootId) : undefined) ??
    // Unopened threads can hold a reply only in the summary, outside the room's event index.
    room.getThreads().find((candidate) => {
      const { sdkReply, retained, reply: bundled } = cachedReplySources(room, candidate, eventId);
      return [sdkReply, retained, bundled].some(
        (reply) =>
          reply?.getId() === eventId &&
          reply.getRoomId() === roomId &&
          reply.threadRootId === candidate.id
      );
    });
  return thread
    ? { room, thread, linkedReplyId: eventId === thread.id ? undefined : eventId }
    : undefined;
};

/** A single conversational reply, not an open thread session. */
export function ThreadPeek({
  room,
  thread,
  linkedReplyId,
  titleId,
  close,
}: ThreadPeekTarget & {
  titleId: string;
  close: () => void;
}) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const [hour24Clock] = useHour24Clock();
  const mx = useMatrixClient();
  const authenticated = useMediaAuthentication();
  const ignoredUsers = useIgnoredUsers();
  const ignoredSenders = useMemo(() => new Set(ignoredUsers), [ignoredUsers]);
  const sessionId = useActiveSession()?.sessionId;
  const roomId = room.roomId;
  const threadId = thread.id;
  const [refreshVersion, refresh] = useForceUpdate();
  const signalsVersion = useThreadSignalsVersion(mx, roomId, threadId);
  useEffect(() => {
    const membershipChanged = () => {
      if (!isJoinedRoom(room)) close();
    };
    const knownEventsChanged = (_room: Room, ids: readonly string[]) => {
      if (linkedReplyId && ids.includes(linkedReplyId)) refresh();
    };
    room.on(RoomEvent.MyMembership, membershipChanged);
    if (linkedReplyId) room.on(RoomEvent.KnownEventsChanged, knownEventsChanged);
    return () => {
      room.removeListener(RoomEvent.MyMembership, membershipChanged);
      if (linkedReplyId) room.removeListener(RoomEvent.KnownEventsChanged, knownEventsChanged);
    };
  }, [room, close, linkedReplyId, refresh]);

  const summaries = useThreadSummaryStateMap({ roomId, sessionId });
  const root = thread.rootEvent;
  const {
    sdkReply,
    retained,
    reply: bundled,
    title: bundledTitle,
  } = cachedReplySources(room, thread);
  const isTargetCopy = (event: MatrixEvent | null | undefined): event is MatrixEvent =>
    event?.getRoomId() === roomId && event.threadRootId === threadId;
  const loadedLink = linkedReplyId
    ? (thread.findEventById(linkedReplyId) ?? room.findEventById(linkedReplyId))
    : undefined;
  const cachedCopies = [loadedLink, sdkReply, retained, bundled].filter(isTargetCopy);
  const timelineSet = thread.getUnfilteredTimelineSet();
  const resolveRevision = (event: MatrixEvent, loaded: MatrixEvent | undefined) =>
    resolveThreadRevision(
      room,
      event.getId() ?? '',
      [isTargetCopy(loaded) ? loaded : undefined, event, ...cachedCopies],
      undefined,
      timelineSet
    );
  const attachments = projectAttachmentSends(
    room,
    [...(root ? [root] : []), ...thread.events.filter(isTargetCopy), ...cachedCopies],
    undefined,
    timelineSet,
    (event) => resolveRevision(event, thread.findEventById(event.getId() ?? ''))?.content ?? {}
  );
  const { foldedReplyIds, rootMemberIds } = getFoldedAttachmentReplies(attachments, threadId);
  const resolveVisibleReply = (event: MatrixEvent) => {
    const id = event.getId();
    if (!isConfirmedMatrixEventId(id) || !isTargetCopy(event) || isKnownRedactedEventId(room, id))
      return undefined;
    const loaded = thread.findEventById(id);
    const revision = resolveRevision(event, loaded);
    // Check the winning content, not each copy: a stale bundle may still carry an open prompt.
    const reply = revision?.event ?? (isTargetCopy(loaded) ? loaded : event);
    if (
      ignoredSenders.has(reply.getSender() ?? '') ||
      !isVisibleThreadReplyEvent(reply, room) ||
      reply.getType() === MINDROOM_TOOL_APPROVAL_EVENT
    )
      return undefined;
    const content = revision?.content ?? reply.getContent();
    if (
      (!revision?.shown && hasPendingQuietDecryption(reply, room)) ||
      isTrustedQuietProgress(reply, room, content) ||
      isThreadSummaryContent(content) ||
      isFoldedSecretRequestEvent(reply, mx.getUserId() ?? undefined, room, revision?.content)
    )
      return undefined;
    return { reply, content, loaded, edited: !!revision?.shown };
  };
  const resolveReply = (event: MatrixEvent) =>
    foldedReplyIds.has(event.getId() ?? '') ? undefined : resolveVisibleReply(event);
  let selected: ReturnType<typeof resolveReply>;
  if (linkedReplyId) {
    const linked = cachedCopies.find((event) => event.getId() === linkedReplyId);
    selected = linked && resolveVisibleReply(linked);
  } else {
    let newestActivity = -Infinity;
    // Retention can fill in for an ineligible SDK summary, or revise the same ID, not both.
    const summary = sdkReply && resolveReply(sdkReply);
    const candidates = [bundled, summary ? sdkReply : retained, ...thread.events];
    // Prefer later timeline position on a tie; only a finishing edit adds activity.
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      const event = candidates[i];
      if (!isTargetCopy(event)) continue;
      const activity = getThreadReplyActivityTs(event, getFinishingEdit(event, thread));
      if (activity <= newestActivity) continue;
      const candidate = event === sdkReply ? summary : resolveReply(event);
      if (!candidate) continue;
      selected = candidate;
      newestActivity = activity;
    }
  }
  const { reply, loaded } = selected ?? {};
  // A caption supplies the selected file reply's body, not its activity or count.
  const caption =
    reply && attachments.sends.find(({ anchor }) => anchor.getId() === reply.getId())?.caption;
  const resolvedCaption = caption && resolveVisibleReply(caption);
  const { reply: bodyEvent, content, edited } = resolvedCaption ?? selected ?? {};
  const captionLoaded = resolvedCaption?.loaded;
  const trackedReply = loadedLink ?? loaded;
  const tracked = useMemo(
    () => [root, trackedReply, caption, captionLoaded, sdkReply, retained, bundled, bundledTitle],
    [root, trackedReply, caption, captionLoaded, sdkReply, retained, bundled, bundledTitle]
  );
  useThreadEventRefresh(thread, tracked, refresh, undefined, true, true);

  const title =
    getMessageLinkThreadTitle(room, threadId, thread, root, summaries.get(threadId)) ||
    t('thread.chip');
  const sender = reply?.getSender();
  const name = sender ? getSenderName(room, sender) : '';
  const avatarMxc = sender && getMemberAvatarMxc(room, sender);
  const avatarSrc = avatarMxc
    ? (mxcUrlToHttp(mx, avatarMxc, authenticated, 32, 32, 'crop') ?? undefined)
    : undefined;
  const working = useThreadStreamingState(room, threadId);
  const { isResolved } = useThreadResolution(room, threadId);
  const count = Math.max(
    getVisibleThreadMessageCount(thread, (root && getKnownThreadReplyCount(root)) ?? 0) -
      foldedReplyIds.size,
    Number(!!reply && !rootMemberIds?.has(reply.getId() ?? ''))
  );
  const replyUnavailable = !(bodyEvent && content) && (!!linkedReplyId || count > 0);
  // Durable target-room changes refresh the approval snapshot, not live reply frames.
  const passiveApprovals = useMemo(() => {
    void refreshVersion;
    void signalsVersion;
    const viewerId = mx.getUserId() ?? undefined;
    if (!isTrustedMindroomAgent(sender, viewerId, room)) return undefined;
    const { events } = mergeThreadApprovalEvents(
      { events: new Map(), scopedEventIds: new Set() },
      [
        ...room.getLiveTimeline().getEvents(),
        ...thread.events,
        ...[sdkReply, retained, bundled].filter((event) => !!event),
      ],
      room.roomId,
      thread.id
    );
    const candidates = [...events.values()].flatMap((event) => {
      const edit =
        event.getType() === MINDROOM_TOOL_APPROVAL_EVENT && getSyncedEdit(event.getId() ?? '', mx);
      return edit ? [event, edit] : [event];
    });
    const now = Date.now();
    const records = collectThreadApprovals(candidates, room.roomId, thread.id, now).filter(
      ({ sender: author }) =>
        isTrustedMindroomAgent(author, viewerId, room) && !ignoredSenders.has(author)
    );
    return { records, now };
  }, [
    mx,
    room,
    thread,
    sender,
    sdkReply,
    retained,
    bundled,
    ignoredSenders,
    refreshVersion,
    signalsVersion,
  ]);
  const [approvalClock, setApprovalClock] = useState(0);
  const approvalsNow = Math.max(passiveApprovals?.now ?? 0, approvalClock);
  useApprovalDeadlineClock(passiveApprovals?.records, approvalsNow, setApprovalClock, false);
  const { roomPath, navigateRoomThread } = useRoomNavigate();
  const openHref = useHref(withSearchParam(roomPath(roomId, linkedReplyId), { threadId }));
  const htmlReactParserOptions = useMemo(
    () => getPassiveMessageHtmlParser(mx, roomId),
    [mx, roomId]
  );
  const [disclosures] = useState(() => new Map<string, boolean>());
  const ts = reply?.getDate();

  return (
    <>
      <header className={css.Header}>
        <div className={css.Topline}>
          <div className={css.Room}>
            <Icon size="50" src={Icons.Hash} aria-hidden />
            <bdi className={css.Ellipsis}>{revealDirectionControls(room.name)}</bdi>
          </div>
          {working && <span className={css.Working}>{t('thread.workflow.working')}</span>}
          {isResolved && (
            <span className={css.Activity}>
              <Icon size="50" src={Icons.Check} aria-hidden />
              {t('thread.resolved')}
            </span>
          )}
        </div>
        <h2 id={titleId} className={css.Title} {...ownDirectionBlock}>
          {revealDirectionControls(title)}
        </h2>
      </header>
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users can scroll the reply. */}
      <div className={css.Body} tabIndex={0} role="region" aria-labelledby={titleId}>
        {bodyEvent && content ? (
          <>
            <div className={css.Byline}>
              {sender && (
                <Avatar className={css.BylineAvatar} radii="300" aria-hidden>
                  <UserAvatar
                    userId={sender}
                    src={avatarSrc}
                    alt=""
                    renderFallback={() =>
                      Array.from(name.replace(/^@/, ''))[0]?.toLocaleUpperCase(language)
                    }
                  />
                </Avatar>
              )}
              <bdi className={css.Author}>{name}</bdi>
              {ts && Number.isFinite(ts.getTime()) && (
                <time dateTime={ts.toISOString()} title={ts.toLocaleString(language)}>
                  {timeHourMinute(ts.getTime(), hour24Clock, language)}
                </time>
              )}
            </div>
            <div
              className={css.Reply}
              dir={textDirection(typeof content.body === 'string' ? content.body : '')}
            >
              <ManualExpansionStateContext value={disclosures}>
                <LiveReplyMessageContent
                  key={bodyEvent.getId()}
                  mEvent={bodyEvent}
                  roomId={roomId}
                  threadId={threadId}
                  eventType={bodyEvent.getType()}
                  displayName={name}
                  ts={bodyEvent.getTs()}
                  edited={edited}
                  msgType={typeof content.msgtype === 'string' ? content.msgtype : ''}
                  getContent={(() => content) as <T>() => T}
                  htmlReactParserOptions={htmlReactParserOptions}
                  linkifyOpts={LINKIFY_OPTS}
                  passive
                  passiveApprovals={passiveApprovals && { ...passiveApprovals, now: approvalsNow }}
                />
              </ManualExpansionStateContext>
            </div>
          </>
        ) : (
          <Text size="T300" priority="300">
            {t(
              replyUnavailable
                ? 'thread.peekUnavailable'
                : 'mindroomUi.threads.compactThreadCardViewModel.noRepliesYet'
            )}
          </Text>
        )}
      </div>
      <footer className={css.Footer}>
        <span>
          {!replyUnavailable && <Icon size="50" src={Icons.Thread} aria-hidden />}
          {!replyUnavailable && t('thread.replyCount', { count })}
        </span>
        <a
          className={css.Open}
          href={openHref}
          onClick={(event) => {
            if (
              event.defaultPrevented ||
              event.button !== 0 ||
              event.ctrlKey ||
              event.metaKey ||
              event.shiftKey ||
              event.altKey
            )
              return;
            event.preventDefault();
            close();
            navigateRoomThread(roomId, threadId, linkedReplyId, { preserveOverviewOrigin: true });
          }}
        >
          {t('roomSchedules.openThread')}
          <Icon size="50" src={Icons.ArrowRight} aria-hidden />
        </a>
      </footer>
    </>
  );
}
