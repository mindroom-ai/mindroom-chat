import { useMemo } from 'react';
import { RelationType, type MatrixEvent, type Room } from 'matrix-js-sdk';
import { isTrustedQuietProgress } from '../matrix/protocol/silentScheduleRun';
import { getAiRunInfo } from '../matrix/protocol/aiRun';
import { getEditedEvent, getLatestMessageContent } from '../matrix/room';
import { useTranslation } from 'react-i18next';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { useLiveClock } from '../lib/hooks/useLiveClock';
import { formatWorkDuration } from '../lib/time';
import { useMediaAuthentication } from '../matrix/hooks/useMediaAuthentication';
import { getContentToolTraceEvents } from '../matrix/protocol/toolTrace';
import { ShimmerText } from '../messages/agent-run/ShimmerText';
import { RenderMessageContent } from '../messages/content/RenderMessageContent';
import { getReactCustomHtmlParser, LINKIFY_OPTS } from '../messages/html/react-custom-html-parser';
import { useLiveReplyContent } from '../messages/live/useLiveReplyContent';
import { DISCLOSURE_KEY_PREFIX, usePersistedDisclosure } from '../ui/manualExpansionState';
import { TimelineDisclosure } from './TimelineDisclosure';
import * as css from './SilentRun.css';

export function SilentRunLiveCard({ room, event }: { room: Room; event: MatrixEvent }) {
  const { t } = useTranslation();
  const locale = useAppLanguageCode();
  const mx = room.client;
  const id = event.getId()!;
  const sender = event.getSender()!;
  const threadId =
    event.getRelation()?.rel_type === RelationType.Thread ? event.threadRootId : undefined;
  const edited = getEditedEvent(
    id,
    event,
    event.getThread()?.timelineSet ?? room.getUnfilteredTimelineSet()
  );
  const durable = getLatestMessageContent(event, edited);
  const quiet = isTrustedQuietProgress(event, room, durable);
  const { content } = useLiveReplyContent(mx, quiet ? event : undefined, durable);
  const [open, setOpen] = usePersistedDisclosure(
    `${DISCLOSURE_KEY_PREFIX}silent-live:${room.roomId}:${id}`,
    false
  );
  const now = useLiveClock(quiet);
  const useAuthentication = useMediaAuthentication();
  const parser = useMemo(
    () =>
      getReactCustomHtmlParser(mx, room.roomId, {
        linkifyOpts: LINKIFY_OPTS,
        useAuthentication,
      }),
    [mx, room.roomId, useAuthentication]
  );

  if (!quiet) return null;
  const toolCount = getAiRunInfo(content)?.toolCount ?? getContentToolTraceEvents(content)?.length;
  const displayName = room.getMember(sender)?.name ?? sender;
  return (
    <div data-silent-live-run="">
      <TimelineDisclosure
        kind="silent"
        open={open}
        onToggle={() => setOpen(!open)}
        label={
          <>
            <ShimmerText className={css.Working} ariaHidden={false}>
              {t('thread.workflow.working')}
            </ShimmerText>
            {' · '}
            <bdi>{displayName}</bdi>
          </>
        }
        suffix={
          <span className={css.LiveMeta}>
            {' · '}
            <bdi>{formatWorkDuration(now - event.getTs(), locale)}</bdi>
            {!!toolCount && <> · {t('activity.toolCount', { count: toolCount })}</>}
          </span>
        }
      />
      {open && (
        <div className={css.AuditPanel}>
          <div className={css.AuditCard}>
            <RenderMessageContent
              mEvent={event}
              eventId={id}
              eventType={event.getType()}
              roomId={room.roomId}
              threadId={threadId}
              displayName={displayName}
              msgType={typeof content.msgtype === 'string' ? content.msgtype : 'm.text'}
              ts={event.getTs()}
              getContent={(() => content) as <T>() => T}
              htmlReactParserOptions={parser}
              linkifyOpts={LINKIFY_OPTS}
              readOnly
            />
          </div>
        </div>
      )}
    </div>
  );
}
