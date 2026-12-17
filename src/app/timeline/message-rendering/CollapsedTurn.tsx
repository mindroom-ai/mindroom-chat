import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useAppLanguageCode } from '../../i18n/useAppLanguageCode';
import { useLiveClock } from '../../lib/hooks/useLiveClock';
import { formatWorkDuration } from '../../lib/time';
import { ShimmerText } from '../../messages/agent-run/ShimmerText';
import { useFindReveal } from '../../messages/findReveal';
import { STREAM_IDLE_LIMIT_MS, type ReplyTiming } from '../../messages/replyTiming';
import { DISCLOSURE_KEY_PREFIX, usePersistedDisclosure } from '../../ui/manualExpansionState';
import { TimelineDisclosure } from '../TimelineDisclosure';
import * as css from '../TimelineDisclosure.css';

/** A presentation fold only: the open panel mounts the ordinary reply and all its controls. */
export function CollapsedTurn({
  roomId,
  eventId,
  rowIndex,
  displayName,
  timing,
  toolCount,
  children,
}: {
  roomId: string;
  eventId: string;
  rowIndex: number;
  displayName: string;
  timing?: ReplyTiming;
  toolCount?: number;
  children: ReactNode;
}) {
  const [open, setOpen] = usePersistedDisclosure(
    `${DISCLOSURE_KEY_PREFIX}collapsed-turn:${roomId}:${eventId}`
  );
  useFindReveal(eventId, 'collapsed-turn', true, () => {
    if (!open) setOpen(true);
  });
  const panelId = useId();
  const descriptionId = `${panelId}-meta`;
  const { t } = useTranslation();
  const locale = useAppLanguageCode();
  const working = t('thread.workflow.working');
  const ticking =
    !open &&
    timing?.streaming === true &&
    Date.now() - (timing.revisionTs ?? timing.startTs) <= STREAM_IDLE_LIMIT_MS;
  const now = useLiveClock(ticking);
  const elapsed = ticking ? formatWorkDuration(now - timing.startTs, locale) : undefined;
  const tools = toolCount ? t('activity.toolCount', { count: toolCount }) : undefined;
  const meta = [elapsed, tools].filter(Boolean).join(' · ');

  return (
    <div
      data-collapsed-turn=""
      data-message-id={open ? undefined : eventId}
      data-message-item={open ? undefined : rowIndex}
    >
      <TimelineDisclosure
        kind="live"
        open={open}
        onToggle={() => setOpen((expanded) => !expanded)}
        controlsId={panelId}
        descriptionId={meta ? descriptionId : undefined}
        accessibleLabel={`${working} · ${displayName}`}
        label={
          <>
            <span className={css.Working}>
              <ShimmerText>{working}</ShimmerText>
            </span>
            {' · '}
            <bdi>{displayName}</bdi>
          </>
        }
        suffix={
          meta && (
            <span className={css.LiveMeta}>
              {' · '}
              <span id={descriptionId}>{meta}</span>
            </span>
          )
        }
      />
      <div id={panelId} hidden={!open}>
        {open && children}
      </div>
    </div>
  );
}
