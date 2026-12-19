import { Chip } from '../../ui/glass/GlassPrimitives';
import { reminderErrorKind, type ReminderErrorKind } from '../../messages/reminders/api';
import { useTranslation } from 'react-i18next';
import { useEffect, useState } from 'react';
import { Button, Spinner, Text } from 'folds';
import type { MindroomTransport } from '../../computer/mindroomTransport';
import {
  REMINDER_STATUSES,
  type ReminderPublic,
  type ReminderStatus,
} from '../../messages/reminders/api';
import { RemindMeDialog } from '../../messages/reminders/RemindMeDialog';
import { useRemindersList } from '../../messages/reminders/useReminders';
import * as activity from '../ActivityList.css';
import { ReminderRow } from './ReminderRow';
import * as css from './RemindersList.css';

export function RemindersList({
  route,
  onNavigate,
}: {
  route: MindroomTransport;
  onNavigate?: () => void;
}) {
  const { t } = useTranslation();
  const [status, setStatus] = useState<ReminderStatus>('pending');
  const list = useRemindersList(route, status);
  const [editing, setEditing] = useState<{ reminder: ReminderPublic; opener: HTMLElement }>();
  const [cancelError, setCancelError] = useState<ReminderErrorKind>();
  // Invalidation can remove the row before the cancellation promise settles.
  const trackCancellation = (request: Promise<void>) => {
    setCancelError(undefined);
    void request.catch((error: unknown) => setCancelError(reminderErrorKind(error)));
  };
  // One clock for the visible list, not a timer in each row.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (status !== 'pending') return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [status]);
  const items = list.items ?? [];
  const waitingForNetwork = list.isPaused && list.items === undefined;
  return (
    <>
      <div className={css.Filters} role="group" aria-label={t('featureUi.reminders.filter')}>
        {REMINDER_STATUSES.map((id) => (
          <Chip
            key={id}
            type="button"
            aria-pressed={status === id}
            radii="Pill"
            variant={status === id ? 'Primary' : 'Background'}
            onClick={() => {
              setStatus(id);
              setCancelError(undefined);
            }}
          >
            <Text size="T200">{t(`featureUi.reminders.statuses.${id}`)}</Text>
          </Chip>
        ))}
      </div>
      {cancelError && (
        <Text size="T200" className={css.CancellationFeedback} role="alert">
          {t(`featureUi.reminders.errors.${cancelError}`)}
        </Text>
      )}
      {(list.isLoading || waitingForNetwork) && (
        <div className={activity.Empty} role="status">
          {list.isLoading && <Spinner size="400" variant="Secondary" />}
          <Text size="T200">
            {waitingForNetwork
              ? t('featureUi.reminders.waitingForNetwork')
              : t('featureUi.reminders.loading')}
          </Text>
        </div>
      )}
      {list.error && (
        <div className={activity.Empty}>
          <Text size="T200" role="alert">
            {t(`featureUi.reminders.errors.${reminderErrorKind(list.error)}`)}
          </Text>
          {!list.hasNextPage && (
            <Button
              size="300"
              variant="Secondary"
              fill="None"
              disabled={list.isFetching}
              onClick={() => void list.refresh()}
            >
              <Text size="B300">{t('featureUi.reminders.retry')}</Text>
            </Button>
          )}
        </div>
      )}
      {!list.error && list.items?.length === 0 && (
        <div className={activity.Empty}>
          <Text size="T300">{t(`featureUi.reminders.empty.${status}`)}</Text>
        </div>
      )}
      {items.length > 0 && (
        <div role="list" className={activity.Rows} aria-label={t('featureUi.reminders.tab')}>
          {items.map((item) => (
            <ReminderRow
              key={item.reminder_id}
              route={route}
              item={item}
              now={now}
              onNavigate={onNavigate}
              onEdit={(reminder, opener) => setEditing({ reminder, opener })}
              onCancel={trackCancellation}
            />
          ))}
        </div>
      )}
      {list.hasNextPage && (
        <div className={activity.ShowMore}>
          <Button
            size="300"
            variant="Secondary"
            fill="None"
            disabled={list.isFetching}
            onClick={() => void list.fetchNextPage()}
          >
            <Text size="B300">
              {list.isFetchingNextPage
                ? t('featureUi.reminders.loading')
                : t('featureUi.reminders.more')}
            </Text>
          </Button>
        </div>
      )}
      {editing && (
        <RemindMeDialog
          mode="edit"
          route={route}
          reminder={editing.reminder}
          opener={editing.opener}
          onClose={() => setEditing(undefined)}
        />
      )}
    </>
  );
}
