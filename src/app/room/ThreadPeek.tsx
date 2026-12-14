import { useEffect, useMemo, useState } from 'react';
import { Icon, Icons, Text } from 'folds';
import {
  RoomEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { useHref } from 'react-router-dom';
import { getAvatarFallbackStyle } from '../avatars/UserAvatar';
import { getFinishingEdit, getThreadReplyActivityTs } from '../event-store/threads/streamFinish';
import { getBundledThreadPreviews } from '../event-store/threads/threadBundledPreviews';
import { getLocalizedThreadMessagePreviewText } from '../event-store/threads/threadMessagePreview';
import { resolveThreadRevision } from '../event-store/threads/threadRevision';
import { useThreadSummaryStateMap } from '../event-store/threads/threadSummaryState';
import {
  getKnownThreadReplyCount,
  isVisibleThreadReplyEvent,
} from '../event-store/threads/threadUtils';
import { useThreadEventRefresh } from '../event-store/threads/useThreadEventRefresh';
import { useThreadStreamingState } from '../event-store/threads/useThreadStreamingState';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { useForceUpdate } from '../lib/hooks/useForceUpdate';
import { timeHourMinute } from '../lib/time';
import {
  getRetainedThreadSummaryReply,
  getThreadSummaryReplyThrough,
  peekRetainedThreadSummaryReply,
} from '../matrix/client/unopenedThreadEdits';
import { isKnownRedactedEventId } from '../matrix/eventRevision';
import { useIgnoredUsers } from '../matrix/hooks/useIgnoredUsers';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { getCanonicalAliasRoomId } from '../matrix/matrix';
import { parseMatrixToRoomEvent } from '../matrix/matrix-to';
import { isAiRunStreaming } from '../matrix/protocol/aiRun';
import { isTrustedMindroomAgent } from '../matrix/protocol/agentTrustStore';
import { isFoldedSecretRequestEvent } from '../matrix/protocol/secretRequestPreview';
import { isThreadSummaryEvent } from '../matrix/protocol/threadSummary';
import { MINDROOM_TOOL_APPROVAL_EVENT } from '../matrix/protocol/toolApproval';
import { getMemberDisplayName } from '../matrix/room';
import { useActiveSession } from '../matrix/session/useSessionStore';
import {
  getMessageLinkThreadTitle,
  getReactCustomHtmlParser,
  LINKIFY_OPTS,
} from '../messages/html/react-custom-html-parser';
import { getLatestReplyContent } from '../messages/live/useLiveReplyContent';
import {
  ExpandAllInitContext,
  ManualExpansionStateContext,
} from '../messages/manualExpansionState';
import { isJoinedRoom } from '../navigation/routeVisibility';
import { useRoomNavigate } from '../navigation/useRoomNavigate';
import { useHour24Clock } from '../preferences/useHour24Clock';
import { withSearchParam } from '../routes/pathUtils';
import { useThreadSignalsVersion } from '../threads/cross-room/threadSignalsReader';
import { LiveReplyMessageContent } from '../timeline/message-rendering/LiveReplyMessageContent';
import { ownDirectionBlock, revealDirectionControls, textDirection } from '../ui/directional';
import * as css from './ThreadPeek.css';

export type ThreadPeekTarget = { room: Room; thread: Thread };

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
    room
      .getThreads()
      .find((candidate) =>
        [candidate.replyToEvent, peekRetainedThreadSummaryReply(candidate)].some(
          (reply) =>
            reply?.getId() === eventId &&
            reply.getRoomId() === roomId &&
            reply.threadRootId === candidate.id
        )
      );
  return thread ? { room, thread } : undefined;
};

/** A single conversational reply, not an open thread session. */
export function ThreadPeek({
  room,
  thread,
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
  const ignoredUsers = useIgnoredUsers();
  const ignoredSenders = useMemo(() => new Set(ignoredUsers), [ignoredUsers]);
  const sessionId = useActiveSession()?.sessionId;
  const roomId = room.roomId;
  const threadId = thread.id;
  const [, refresh] = useForceUpdate();
  useThreadSignalsVersion(mx, roomId, threadId);
  useEffect(() => {
    const membershipChanged = () => {
      if (!isJoinedRoom(room)) close();
    };
    room.on(RoomEvent.MyMembership, membershipChanged);
    return () => {
      room.removeListener(RoomEvent.MyMembership, membershipChanged);
    };
  }, [room, close]);

  const summaries = useThreadSummaryStateMap({ roomId, sessionId });
  const root = thread.rootEvent;
  const { reply: bundled, title: bundledTitle } = getBundledThreadPreviews(room, root);
  const sdkReply = thread.replyToEvent;
  const summary = getThreadSummaryReplyThrough(thread);
  const fromIgnoredSender = (event: MatrixEvent) => ignoredSenders.has(event.getSender() ?? '');
  const belongs = (event: MatrixEvent) =>
    event.getRoomId() === roomId &&
    event.threadRootId === threadId &&
    !fromIgnoredSender(event) &&
    isVisibleThreadReplyEvent(event, room) &&
    event.getType() !== MINDROOM_TOOL_APPROVAL_EVENT &&
    !isThreadSummaryEvent(event) &&
    !isKnownRedactedEventId(room, event.getId()!) &&
    !isFoldedSecretRequestEvent(event, mx.getUserId() ?? undefined, room);
  let newest: MatrixEvent | undefined;
  let newestActivity = -Infinity;
  // Prefer the later timeline position on a tie, but a finish can bring an earlier reply forward.
  const candidates = [bundled, summary, ...thread.events];
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const event = candidates[i];
    if (!event || !belongs(event)) continue;
    const activity = getThreadReplyActivityTs(event, getFinishingEdit(event, thread));
    if (activity <= newestActivity) continue;
    newest = event;
    newestActivity = activity;
  }
  // Activity chooses the reply ID. A retained copy must not compete with a different SDK
  // summary, but it can still contribute a newer edit of the chosen reply.
  const replyId = newest?.getId();
  const loaded = replyId ? thread.findEventById(replyId) : undefined;
  const retained = getRetainedThreadSummaryReply(thread);
  const retainedCopy = retained?.getId() === replyId ? retained : undefined;
  const revision = replyId
    ? resolveThreadRevision(
        room,
        replyId,
        [loaded, newest, sdkReply, retainedCopy, bundled].filter(
          (event) => event && belongs(event)
        ),
        undefined,
        thread.getUnfilteredTimelineSet()
      )
    : undefined;
  const reply = revision?.event ?? newest;
  const content = revision?.content ?? reply?.getContent();
  const tracked = useMemo(
    () => [root, loaded, sdkReply, retainedCopy, bundled, bundledTitle],
    [root, loaded, sdkReply, retainedCopy, bundled, bundledTitle]
  );
  useThreadEventRefresh(thread, tracked, refresh, undefined, true, true);

  const title =
    getMessageLinkThreadTitle(room, threadId, thread, root, summaries.get(threadId)) ||
    (root && !fromIgnoredSender(root)
      ? getLocalizedThreadMessagePreviewText(getLatestReplyContent(room, root), t)?.trim()
      : undefined) ||
    t('thread.chip');
  const sender = reply?.getSender();
  const name = sender
    ? (getMemberDisplayName(room, sender) ?? revealDirectionControls(sender))
    : '';
  const active = useThreadStreamingState(room, threadId);
  const working =
    active ||
    (content && isTrustedMindroomAgent(sender, mx.getUserId(), room) && isAiRunStreaming(content));
  const count = Math.max(
    thread.length,
    (root && getKnownThreadReplyCount(root)) ?? 0,
    Number(!!reply)
  );
  const { roomPath, navigateRoomThread } = useRoomNavigate();
  const openHref = useHref(withSearchParam(roomPath(roomId), { threadId }));
  const htmlReactParserOptions = useMemo(
    () =>
      getReactCustomHtmlParser(mx, roomId, {
        linkifyOpts: LINKIFY_OPTS,
        matrixMentions: false,
        mxcImages: false,
      }),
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
          {working && <span className={css.Activity}>{t('thread.workflow.working')}</span>}
        </div>
        <h2 id={titleId} className={css.Title} {...ownDirectionBlock}>
          {revealDirectionControls(title)}
        </h2>
      </header>
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Keyboard users can scroll the reply. */}
      <div className={css.Body} tabIndex={0} role="region" aria-labelledby={titleId}>
        {reply && content ? (
          <>
            <div className={css.Byline}>
              {sender && (
                <span className={css.Initial} style={getAvatarFallbackStyle(sender)} aria-hidden>
                  {Array.from(name.replace(/^@/, ''))[0]?.toLocaleUpperCase(language)}
                </span>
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
              <ExpandAllInitContext value={undefined}>
                <ManualExpansionStateContext value={disclosures}>
                  <LiveReplyMessageContent
                    key={reply.getId()}
                    mEvent={reply}
                    roomId={roomId}
                    threadId={threadId}
                    eventType={reply.getType()}
                    displayName={name}
                    ts={reply.getTs()}
                    edited={!!revision?.shown}
                    msgType={typeof content.msgtype === 'string' ? content.msgtype : ''}
                    getContent={(() => content) as <T>() => T}
                    htmlReactParserOptions={htmlReactParserOptions}
                    linkifyOpts={LINKIFY_OPTS}
                    passive
                  />
                </ManualExpansionStateContext>
              </ExpandAllInitContext>
            </div>
          </>
        ) : (
          <Text size="T300" priority="300">
            {t(
              count > 0
                ? 'thread.peekUnavailable'
                : 'mindroomUi.threads.compactThreadCardViewModel.noRepliesYet'
            )}
          </Text>
        )}
      </div>
      <footer className={css.Footer}>
        <span>
          <Icon size="50" src={Icons.Thread} aria-hidden />
          {t('thread.replyCount', { count })}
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
            navigateRoomThread(roomId, threadId);
          }}
        >
          {t('roomSchedules.openThread')}
          <Icon size="50" src={Icons.ArrowRight} aria-hidden />
        </a>
      </footer>
    </>
  );
}
