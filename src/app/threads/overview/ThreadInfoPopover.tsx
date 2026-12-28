import { IconCheck } from '@tabler/icons-react';
import { Box, Icon, Text, toRem } from 'folds';
import { useTranslation } from 'react-i18next';
import type {
  StatusCounts,
  ThreadFilterKey,
} from '../../event-store/threads/roomThreadOverviewModel';
import { THREAD_CATALOGUE_LIMIT } from '../../event-store/cache/eventRepository';
import { localDigits } from '../../lib/localDigits';
import { iconSizeStyle } from '../../ui/iconSize';
import type { StaleCleanupAction } from './CompactStaleThreadsDivider';
import { ThreadMessagesIcon } from './ThreadMessagesIcon';
import { ThreadSortLockIcon } from './ThreadSortControl';
import { ToolbarPopover } from './ToolbarPopover';
import * as css from './RoomThreadOverview.css';

const STATUS_LABEL_KEYS = {
  resolved: 'thread.status.resolved',
  snoozed: 'thread.status.snoozed',
  streaming: 'thread.status.streaming',
  scheduled: 'thread.status.scheduled',
  unread: 'thread.status.unread',
  idle: 'thread.status.idle',
} as const satisfies Record<ThreadFilterKey, string>;

export function ThreadInfoPopover({
  statusCounts,
  ignoredCount,
  tagCounts,
  threadCount,
  totalThreadCount,
  countPending,
  hideCountTotal,
  staleCleanup,
  sortLock,
}: {
  statusCounts?: StatusCounts;
  ignoredCount: number;
  tagCounts?: Record<string, number>;
  threadCount: number;
  totalThreadCount: number;
  /** Cross-room catalogue; keep its count slot the same width before and after restore. */
  countPending?: boolean | undefined;
  hideCountTotal?: boolean;
  staleCleanup?: StaleCleanupAction | undefined;
  sortLock?: { label: string; locked: boolean; toggle: () => void } | undefined;
}) {
  const { t, i18n } = useTranslation();
  const digits = (count: number) => localDigits(String(count), i18n.language);
  const tagEntries = tagCounts ? Object.entries(tagCounts).sort((a, b) => b[1] - a[1]) : [];
  const showTotal = !hideCountTotal && threadCount !== totalThreadCount;
  const loading = t('sharedUi.threadsView.loadingThreads');
  const reserve =
    countPending === undefined
      ? totalThreadCount
      : Math.max(totalThreadCount, THREAD_CATALOGUE_LIMIT);

  return (
    <ToolbarPopover
      name="info"
      label={
        countPending
          ? loading
          : `${t('thread.stats.aria')}: ${t('thread.stats.threadCount', { count: threadCount })}`
      }
      className={css.InfoPopover}
      buttonData={{ 'data-thread-count': 'true' }}
      trigger={
        <>
          <Icon
            size="Inherit"
            src={ThreadMessagesIcon}
            style={iconSizeStyle(14)}
            aria-hidden="true"
            data-icon-motion="messages"
          />
          <Text
            as="span"
            size="T200"
            className={css.CompactCountValue}
            data-reserve={digits(reserve)}
          >
            {countPending ? '…' : digits(threadCount)}
          </Text>
        </>
      }
    >
      {(close, getTrigger) =>
        countPending ? (
          <Text size="T200">{loading}</Text>
        ) : (
          <>
            <Text size="T200" style={{ fontWeight: 600, marginBottom: toRem(4) }}>
              {showTotal
                ? t('thread.stats.showing', { shown: threadCount, total: totalThreadCount })
                : t('thread.stats.threadCount', { count: threadCount })}
            </Text>
            {statusCounts &&
              (Object.keys(STATUS_LABEL_KEYS) as ThreadFilterKey[]).map((key) => (
                <div key={key} className={css.InfoStatRow}>
                  <Text size="T200">{t(STATUS_LABEL_KEYS[key])}</Text>
                  <Text size="T200">{digits(statusCounts[key])}</Text>
                </div>
              ))}
            {ignoredCount > 0 && (
              <div className={css.InfoStatRow}>
                <Text size="T200">{t('threadFilters.ignored')}</Text>
                <Text size="T200">{digits(ignoredCount)}</Text>
              </div>
            )}
            {tagEntries.length > 0 && (
              <>
                <div className={css.InfoSectionDivider} />
                <Text size="T200" style={{ fontWeight: 600, marginBottom: toRem(2) }}>
                  {t('thread.stats.tags')}
                </Text>
                {tagEntries.map(([tag, count]) => (
                  <div key={tag} className={css.InfoStatRow}>
                    <Text size="T200">{tag}</Text>
                    <Text size="T200">{digits(count)}</Text>
                  </div>
                ))}
              </>
            )}
            {staleCleanup && (
              <>
                <div className={css.InfoSectionDivider} />
                {/* eslint-disable-next-line mindroom/no-raw-button -- Cleanup keeps focus inside the popover on pointer press, including in Safari, then restores Info focus before opening the dialog. */}
                <button
                  type="button"
                  className={css.InfoCleanupAction}
                  data-stale-cleanup-trigger="info-popover"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    close();
                    staleCleanup.onOpen(getTrigger() ?? event.currentTarget);
                  }}
                >
                  <Box as="span" alignItems="Center" gap="100">
                    <IconCheck
                      style={iconSizeStyle(14)}
                      stroke={1.8}
                      className={css.CleanUpIcon}
                      aria-hidden="true"
                    />
                    <Text size="T200">{t('staleThreads.cleanUp')}</Text>
                  </Box>
                  <Text size="T200">{digits(staleCleanup.count)}</Text>
                </button>
              </>
            )}
            {sortLock && (
              <div className={css.InfoSortLock}>
                <div className={css.InfoSectionDivider} />
                {/* eslint-disable-next-line mindroom/no-raw-button -- Like cleanup, keep focus inside the popover on Safari pointer press. */}
                <button
                  type="button"
                  className={css.InfoCleanupAction}
                  data-thread-sort-freeze="info-popover"
                  aria-pressed={sortLock.locked}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    close();
                    sortLock.toggle();
                  }}
                >
                  <ThreadSortLockIcon locked={sortLock.locked} />
                  <Text size="T200">{sortLock.label}</Text>
                </button>
              </div>
            )}
          </>
        )
      }
    </ToolbarPopover>
  );
}
