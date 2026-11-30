import { Button, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import * as css from './CompactRoomView.css';

export type StaleCleanupAction = { count: number; days: number; onOpen: (opener: HTMLElement) => void };

export function CompactStaleCleanupButton({
  action,
  trigger,
}: {
  action: StaleCleanupAction;
  trigger: 'quiet-header' | 'quiet-column';
}) {
  const { t, i18n } = useTranslation();
  const { count, onOpen } = action;
  return (
    <Button
      type="button"
      size="300"
      radii="Pill"
      fill="None"
      variant="Secondary"
      className={css.StaleCleanupAction}
      data-stale-cleanup-trigger={trigger}
      onClick={(event) => onOpen(event.currentTarget)}
    >
      <Text size="T200">
        {t('staleThreads.cleanUp')} · {new Intl.NumberFormat(i18n.language).format(count)}
      </Text>
    </Button>
  );
}

export function CompactStaleThreadsDivider({
  eligibleCount,
  days,
  onOpen,
}: {
  eligibleCount: number;
  days: number;
  onOpen: StaleCleanupAction['onOpen'];
}) {
  const { t } = useTranslation();
  return (
    <div className={css.StaleBandDivider} data-stale-threads-divider="true">
      <Text size="T200" priority="300" className={css.StaleBandLabel}>
        {t('staleThreads.dividerLabel', { count: eligibleCount, days })}
      </Text>
      <span className={css.StaleBandRule} aria-hidden="true" />
      <Button
        type="button"
        size="300"
        radii="Pill"
        fill="None"
        variant="Secondary"
        className={css.StaleBandButton}
        data-stale-cleanup-trigger="divider"
        onClick={(event) => onOpen(event.currentTarget)}
      >
        <Text size="T200">{t('staleThreads.reviewAndResolve')}</Text>
      </Button>
    </div>
  );
}
