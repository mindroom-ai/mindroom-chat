import { Activity, useId, useLayoutEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { IconClock } from '@tabler/icons-react';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { useLiveClock } from '../../lib/hooks/useLiveClock';
import { formatWorkDuration, timeHourMinute } from '../../lib/time';
import { ShimmerText } from '../../messages/agent-run/ShimmerText';
import { useFindReveal } from '../../messages/findReveal';
import { STREAM_IDLE_LIMIT_MS, type ReplyTiming } from '../../messages/replyTiming';
import { DISCLOSURE_KEY_PREFIX, usePersistedDisclosure } from '../../ui/manualExpansionState';
import { TimelineDisclosure } from '../TimelineDisclosure';
import * as css from '../TimelineDisclosure.css';

/** Mount the ordinary message on first reveal, then preserve it through hiding and settlement. */
export function CollapsedTurn({
  roomId,
  eventId,
  rowIndex,
  displayName,
  timing,
  toolCount,
  scheduled,
  disclose,
  children,
}: {
  roomId: string;
  eventId: string;
  rowIndex: number;
  displayName: string;
  timing?: ReplyTiming;
  toolCount?: number;
  scheduled?: { ts: number; hour24Clock: boolean; highlighted?: boolean };
  disclose: boolean;
  children: (hidden: boolean) => ReactNode;
}) {
  const [open, setOpen] = usePersistedDisclosure(
    `${DISCLOSURE_KEY_PREFIX}collapsed-turn:${roomId}:${eventId}`
  );
  const hidden = disclose && !open;
  const [bodyMode, setBodyMode] = useState<'unmounted' | 'visible' | 'hidden'>(
    hidden ? 'unmounted' : 'visible'
  );
  // Move the row selectors before Activity can defer updates to the hidden subtree.
  useLayoutEffect(() => {
    setBodyMode((mode) => {
      if (!hidden) return 'visible';
      return mode === 'visible' ? 'hidden' : mode;
    });
  }, [hidden]);
  useFindReveal(eventId, 'collapsed-turn', disclose, () => {
    if (!open) setOpen(true);
  });
  const panelId = useId();
  const descriptionId = `${panelId}-meta`;
  const { t } = useTranslation();
  const locale = useAppLanguageCode();
  const label = scheduled ? t('staleThreads.reasons.scheduled') : t('thread.workflow.working');
  const ticking =
    !scheduled &&
    hidden &&
    timing?.streaming === true &&
    Date.now() - (timing.revisionTs ?? timing.startTs) <= STREAM_IDLE_LIMIT_MS;
  const now = useLiveClock(ticking);
  const elapsed = ticking ? formatWorkDuration(now - timing.startTs, locale) : undefined;
  const tools = toolCount ? t('activity.toolCount', { count: toolCount }) : undefined;
  const meta = scheduled
    ? timeHourMinute(scheduled.ts, scheduled.hour24Clock, locale)
    : [elapsed, tools].filter(Boolean).join(' · ');
  const highlightShell = hidden && scheduled?.highlighted;
  const shellStyle = disclose ? undefined : ({ display: 'contents' } as const);

  return (
    <div
      style={shellStyle}
      className={highlightShell ? css.HighlightedDisclosure : undefined}
      data-message-highlighted={highlightShell || undefined}
      data-collapsed-turn={disclose ? '' : undefined}
      data-message-id={hidden ? eventId : undefined}
      data-message-item={hidden ? rowIndex : undefined}
    >
      {disclose && (
        <TimelineDisclosure
          kind={scheduled ? 'scheduled' : 'live'}
          open={open}
          onToggle={() => setOpen((expanded) => !expanded)}
          controlsId={panelId}
          descriptionId={meta ? descriptionId : undefined}
          accessibleLabel={scheduled ? label : `${label} · ${displayName}`}
          label={
            scheduled ? (
              <>
                <IconClock size={14} className={css.ScheduledIcon} aria-hidden />
                {label}
              </>
            ) : (
              <>
                <span className={css.Working}>
                  <ShimmerText>{label}</ShimmerText>
                </span>
                {' · '}
                <bdi>{displayName}</bdi>
              </>
            )
          }
          suffix={
            meta && (
              <span className={css.DisclosureMeta}>
                {' · '}
                <span id={descriptionId}>{meta}</span>
              </span>
            )
          }
        />
      )}
      <div id={panelId} hidden={hidden} aria-hidden={hidden || undefined} style={shellStyle}>
        {(!hidden || bodyMode !== 'unmounted') && (
          <Activity mode={hidden && bodyMode === 'hidden' ? 'hidden' : 'visible'}>
            {children(hidden)}
          </Activity>
        )}
      </div>
    </div>
  );
}
