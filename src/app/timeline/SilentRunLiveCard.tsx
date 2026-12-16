import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { EventType, KnownMembership } from 'matrix-js-sdk';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { useLiveClock } from '../lib/hooks/useLiveClock';
import { matchesEnum } from '../lib/matchesEnum';
import { formatWorkDuration } from '../lib/time';
import { getClientSyncReadiness } from '../matrix/hooks/useInitialClientCatchup';
import { useMediaAuthentication } from '../matrix/hooks/useMediaAuthentication';
import { useStateEvent } from '../matrix/hooks/useStateEvent';
import { roomActiveRuns } from '../matrix/protocol/activeRunsContract';
import { getContentToolTraceEvents } from '../matrix/protocol/toolTrace';
import { getEventReactions, getRoomStatePermissions, getStateEvent } from '../matrix/room';
import { RenderMessageContent } from '../messages/content/RenderMessageContent';
import { getReactCustomHtmlParser, LINKIFY_OPTS } from '../messages/html/react-custom-html-parser';
import { useLiveReplyContent } from '../messages/live/useLiveReplyContent';
import { toggleReaction } from '../messages/reactions/reactionToggle';
import { DISCLOSURE_KEY_PREFIX, usePersistedDisclosure } from '../ui/manualExpansionState';
import { DashedTimelineDisclosure } from './MembershipBreak';
import type { LiveSilentRunFold } from './membershipFolds';
import * as css from './TurnBreak.css';
import { isRunningSilentRun } from './silentRunPresentation';
import { useSilentRunCheckpoint } from './useSilentRunCheckpoint';

export function SilentRunLiveCard({ fold: { live, room } }: { fold: LiveSilentRunFold }) {
  const { t } = useTranslation();
  const locale = useAppLanguageCode();
  const mx = room.client;
  const viewerId = mx.getUserId();
  useStateEvent(room, EventType.RoomPowerLevels);
  useStateEvent(room, EventType.RoomMember, viewerId);
  const { event, id, sender, threadId, startedAt, canStop } = live;
  const { content: durable, phase } = useSilentRunCheckpoint(room, event, id);
  const { content } = useLiveReplyContent(mx, event, durable);
  const [open, setOpen] = usePersistedDisclosure(
    `${DISCLOSURE_KEY_PREFIX}silent-live:${room.roomId}:${id}`,
    false
  );
  const [stopState, setStopState] = useState<'idle' | 'pending' | 'failed'>('idle');
  const now = useLiveClock(phase === 'live');
  const useAuthentication = useMediaAuthentication();
  const parser = useMemo(
    () =>
      getReactCustomHtmlParser(mx, room.roomId, {
        linkifyOpts: LINKIFY_OPTS,
        useAuthentication,
      }),
    [mx, room.roomId, useAuthentication]
  );

  if (event.isRedacted() || phase !== 'live') return null;
  const permitted =
    !!viewerId &&
    matchesEnum(room.getMyMembership(), KnownMembership.Join) &&
    getRoomStatePermissions(room).event(EventType.Reaction, viewerId);
  const stopping = stopState === 'pending';
  const stop = () => {
    const powerLevels =
      getClientSyncReadiness(mx) === 'live'
        ? getStateEvent(room, EventType.RoomPowerLevels)
        : undefined;
    if (
      !permitted ||
      stopping ||
      event.isRedacted() ||
      !isRunningSilentRun(room, live, roomActiveRuns(room).runs, powerLevels)
    )
      return;
    setStopState('pending');
    void toggleReaction(mx, {
      room,
      targetEventId: id,
      key: '🛑',
      relations: getEventReactions(room.getUnfilteredTimelineSet(), id),
      resend: true,
    }).catch(() => setStopState('failed'));
  };
  const toolCount = getContentToolTraceEvents(content)?.length;
  const displayName = room.getMember(sender)?.name ?? sender;
  return (
    <div data-silent-live-run="">
      <DashedTimelineDisclosure
        variant="silent-live"
        open={open}
        onToggle={() => setOpen(!open)}
        label={
          <>
            {t('thread.workflow.working')}
            {' · '}
            <bdi>{displayName}</bdi>
          </>
        }
        suffix={
          <span className={css.SilentLiveMeta}>
            {' · '}
            <bdi>{formatWorkDuration(now - startedAt, locale)}</bdi>
            {!!toolCount && <> · {t('activity.toolCount', { count: toolCount })}</>}
          </span>
        }
        action={
          canStop && (
            <button
              type="button"
              className={css.SilentStop}
              aria-label={t('mindroomUi.messages.stopReply.label')}
              aria-disabled={stopping || !permitted}
              disabled={!permitted}
              onClick={stop}
            >
              <span role="status">
                {t(
                  stopping
                    ? 'mindroomUi.messages.stopReply.stopping'
                    : 'mindroomUi.workflowRun.stop'
                )}
              </span>
            </button>
          )
        }
      />
      {stopState === 'failed' && (
        <div role="status" className={css.AuditMeta}>
          {t('mindroomUi.messages.messageReactionActions.reactionFailed')}
        </div>
      )}
      {open && (
        <div className={css.AuditPanel}>
          <div className={css.AuditCard}>
            <RenderMessageContent
              mEvent={event}
              eventId={id}
              eventType={event.getType()}
              roomId={room.roomId}
              threadId={threadId ?? undefined}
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
