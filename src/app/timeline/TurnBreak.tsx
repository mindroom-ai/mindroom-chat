import { useId } from 'react';
import { IconClock } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { toSupportedLanguageCode } from '../i18n/i18nLanguages';
import { dateTimeFormat, inSameDay } from '../lib/time';
import { useHour24Clock } from '../preferences/useHour24Clock';
import type { ThreadTurnFold } from './threadTurnFolds';
import * as css from './TimelineDisclosure.css';
import { TimelineDisclosure } from './TimelineDisclosure';

type TurnBreakProps = {
  count: number;
  scheduled?: ThreadTurnFold['scheduled'];
  quiet?: boolean;
  activity?: ThreadTurnFold['activity'];
  open: boolean;
  onToggle: () => void;
};

/** Discloses a finished turn's intermediate rows or a run of scheduled prompts. */
export function TurnBreak({ count, scheduled, quiet, activity, open, onToggle }: TurnBreakProps) {
  const { t, i18n } = useTranslation();
  if (activity) {
    const key = 'mindroomUi.messages.threadActivityFold';
    const pr = t(`${key}.prUpdates`, { count: activity.prCount });
    const workflows = count - activity.prCount;
    const label = workflows
      ? t(`${key}.summaryPair`, { pr, workflows: t(`${key}.workflows`, { count: workflows }) })
      : pr;
    return <TimelineDisclosure kind="activity" label={label} open={open} onToggle={onToggle} />;
  }
  if (quiet) {
    const key = 'mindroomUi.messages.silentRun';
    const prefix = count > 1 ? `${t(`${key}.updates`, { count })} · ` : '';
    return (
      <TimelineDisclosure
        kind="silent"
        label={prefix + t(`${key}.nothingToReport`)}
        {...{ open, onToggle }}
      />
    );
  }
  if (scheduled) {
    const label =
      count === 1
        ? t('staleThreads.reasons.scheduled')
        : t('mindroomUi.threads.compactThreadCardUtils.scheduledTasks', { count });
    const language = toSupportedLanguageCode(i18n.resolvedLanguage ?? i18n.language);
    return <ScheduledBreak {...{ label, language, scheduled, open, onToggle }} />;
  }
  const label = open
    ? t('mindroomUi.messages.turnFold.hide', { count })
    : t('mindroomUi.messages.turnFold.earlier', { count });
  return <TimelineDisclosure kind="turn" label={label} open={open} onToggle={onToggle} />;
}

function ScheduledBreak({
  label,
  language,
  scheduled,
  open,
  onToggle,
}: Pick<TurnBreakProps, 'open' | 'onToggle'> & {
  label: string;
  language: string;
  scheduled: NonNullable<ThreadTurnFold['scheduled']>;
}) {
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
