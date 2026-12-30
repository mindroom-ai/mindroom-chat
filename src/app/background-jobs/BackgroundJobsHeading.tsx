import { Icon, Icons, Text } from 'folds';
import { IconAlertCircle, IconCircle } from '@tabler/icons-react';
import type { Room } from 'matrix-js-sdk';
import { useTranslation } from 'react-i18next';
import { JobLogo } from './BackgroundJobRow';
import type { BackgroundJobsBarModel } from './backgroundJobsPresentation';
import * as css from './BackgroundJobsBar.css';

/** The most sub-agent logos several jobs' title stacks. */
const STACKED_LOGOS = 4;

/**
 * A full heading and counts, with a shorter heading for service inventories or beside inline typing.
 * After the title come the first sub-agents' logos, what runs, and what waits.
 */
export function BackgroundJobsTitle({
  room,
  model,
  compactCount,
}: {
  room: Room;
  model: BackgroundJobsBarModel;
  compactCount?: number;
}) {
  const { t } = useTranslation();
  const { summary } = model;
  const finished = model.items.every((item) => item.finished);
  const hasOtherOutcome = model.items.some(
    ({ heldSubagentOutcome }) => heldSubagentOutcome && heldSubagentOutcome !== 'completed'
  );
  const logos = model.items.filter((item) => item.subagent).slice(0, STACKED_LOGOS);
  const counts = [
    summary.subagents > 0 && t('mindroomUi.subagents.nested', { count: summary.subagents }),
    summary.tools > 0 && t('mindroomUi.backgroundJobs.tools', { count: summary.tools }),
  ].filter((part): part is string => !!part);
  const compactHeading =
    model.serviceInventory?.compactHeading ??
    (compactCount !== undefined &&
      (finished
        ? model.heading
        : t('mindroomUi.backgroundJobs.compactCount', { count: compactCount })));
  return (
    <>
      <span className={css.TitleIcon}>
        {finished && hasOtherOutcome ? (
          <IconCircle size="1rem" aria-hidden />
        ) : (
          <Icon src={finished ? Icons.Check : Icons.Clock} size="100" aria-hidden />
        )}
      </span>
      <Text as="span" size="T200" truncate title={model.heading} className={css.Title}>
        {model.heading}
      </Text>
      {compactHeading && <span className={css.CompactTitle}>{compactHeading}</span>}
      {logos.length > 0 && (
        <span className={css.Stack} aria-hidden>
          {logos.map((item) => (
            <JobLogo
              key={item.jobId}
              room={room}
              item={item}
              small
              dot={false}
              className={css.StackedLogo}
            />
          ))}
        </span>
      )}
      {counts.length > 0 && <span className={css.Summary}>{counts.join(' · ')}</span>}
      {summary.waiting > 0 && (
        // Outside the muted counts, so its warning color keeps its full contrast.
        <span className={css.SummaryWaiting} data-needs-approval>
          {counts.length > 0 && (
            <span className={css.SummarySeparator} aria-hidden>
              {'· '}
            </span>
          )}
          <IconAlertCircle className={css.SummaryWaitingIcon} size="1em" stroke={1.8} aria-hidden />
          <span className={css.SummaryWaitingText}>
            {t(
              summary.waitingKind === 'approval'
                ? 'mindroomUi.backgroundJobs.needApproval'
                : 'mindroomUi.backgroundJobs.waitingCount',
              { count: summary.waiting }
            )}
          </span>
        </span>
      )}
    </>
  );
}

/** The grid's column labels, headed by the group's name when multiple groups show. */
export function BackgroundJobGroupHeading({
  group,
  id,
  details,
}: {
  group: BackgroundJobsBarModel['groups'][number];
  id: string | undefined;
  details: boolean;
}) {
  const { t } = useTranslation();
  const { kind, items } = group;
  return (
    <div className={css.GroupHeading}>
      {id ? (
        <h3 className={css.GroupName} id={id}>
          {t(
            kind === 'workflow'
              ? 'mindroomUi.backgroundJobs.groupWorkflows'
              : kind === 'subagent'
                ? 'mindroomUi.backgroundJobs.groupSubagents'
                : 'mindroomUi.backgroundJobs.groupTools',
            { number: items.length }
          )}
        </h3>
      ) : (
        <span className={css.GroupName} />
      )}
      {details &&
        (['calls', 'tokens', 'cost'] as const).map((column) => (
          <span key={column} className={css.StatColumn} aria-hidden>
            {kind !== 'tool' && t(`mindroomUi.backgroundJobs.column.${column}`)}
          </span>
        ))}
      <span className={css.ColumnName} aria-hidden>
        {t('mindroomUi.backgroundJobs.column.time')}
      </span>
    </div>
  );
}
