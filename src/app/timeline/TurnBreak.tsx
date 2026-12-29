import { useId } from 'react';
import { IconClock } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { useAppLanguageCode } from '../i18n/useAppLanguageCode';
import { dateTimeFormat, inSameDay } from '../lib/time';
import { useHour24Clock } from '../preferences/useHour24Clock';
import type { ThreadTurnFold } from './threadTurnFolds';
import * as css from './TimelineDisclosure.css';
import { TimelineDisclosure } from './TimelineDisclosure';

type TurnBreakProps = {
  /** How many messages the turn holds between its question and its answer. */
  count: number;
  scheduled?: ThreadTurnFold['scheduled'];
  open: boolean;
  onToggle: () => void;
};

/** Folds the middle rows of a finished turn, between its question and answer. */
export function TurnBreak({ count, scheduled, open, onToggle }: TurnBreakProps) {
  const { t } = useTranslation();
  if (scheduled) return <ScheduledBreak {...{ count, scheduled, open, onToggle }} />;
  const label = open
    ? t('mindroomUi.messages.turnFold.hide', { count })
    : t('mindroomUi.messages.turnFold.earlier', { count });
  return <TimelineDisclosure kind="turn" label={label} open={open} onToggle={onToggle} />;
}

function ScheduledBreak({
  count,
  scheduled,
  open,
  onToggle,
}: TurnBreakProps & {
  scheduled: NonNullable<ThreadTurnFold['scheduled']>;
}) {
  const { t } = useTranslation();
  const language = useAppLanguageCode();
  const [hour24Clock] = useHour24Clock();
  const descriptionId = useId();
  const { firstTs, lastTs } = scheduled;
  const sameDay = inSameDay(firstTs, lastTs);
  const formatter = dateTimeFormat(language, {
    ...(!sameDay && { year: 'numeric', month: 'short', day: 'numeric' }),
    hour: '2-digit',
    minute: '2-digit',
    hour12: !hour24Clock,
  });
  const time =
    firstTs <= lastTs
      ? formatter.formatRange(firstTs, lastTs)
      : `${formatter.format(firstTs)}–${formatter.format(lastTs)}`;
  const label =
    count === 1
      ? t('staleThreads.reasons.scheduled')
      : t('mindroomUi.threads.compactThreadCardUtils.scheduledTasks', { count });
  return (
    <TimelineDisclosure
      kind="scheduled"
      accessibleLabel={label}
      descriptionId={descriptionId}
      label={
        <>
          <IconClock size={14} className={css.ScheduledIcon} aria-hidden />
          {label}
          {' · '}
          <bdi id={descriptionId}>{time}</bdi>
        </>
      }
      open={open}
      onToggle={onToggle}
    />
  );
}
