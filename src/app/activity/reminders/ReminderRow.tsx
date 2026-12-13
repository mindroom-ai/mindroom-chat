import { Button, Text } from 'folds';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import type { MindroomTransport } from '../../computer/mindroomTransport';
import type { ReminderPublic } from '../../messages/reminders/api';
import { formatReminderTime } from '../../messages/reminders/reminderPresets';
import { useCancelReminder } from '../../messages/reminders/useReminders';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import * as activity from '../ActivityList.css';
import { MessageReferencePreview } from '../saved/SavedRow';
import * as css from './RemindersList.css';

type OpenEditor = (reminder: ReminderPublic, opener: HTMLElement) => void;
type TrackCancellation = (request: Promise<void>) => void;

function PendingActions({
  route,
  item,
  onEdit,
  onCancel,
}: {
  route: MindroomTransport;
  item: ReminderPublic;
  onEdit: OpenEditor;
  onCancel: TrackCancellation;
}) {
  const { t } = useTranslation();
  const { cancel, cancelling } = useCancelReminder(route, item.reminder_id);
  return (
    <div className={css.Meta}>
      <Button
        type="button"
        size="300"
        variant="Secondary"
        fill="Soft"
        disabled={cancelling}
        aria-haspopup="dialog"
        onClick={(event) => onEdit(item, event.currentTarget)}
      >
        <Text size="B300">{t('featureUi.reminders.edit')}</Text>
      </Button>
      <Button
        type="button"
        size="300"
        variant="Secondary"
        fill="None"
        disabled={cancelling}
        onClick={() => {
          const request = cancel();
          if (request) onCancel(request);
        }}
      >
        <Text size="B300">
          {cancelling ? t('featureUi.reminders.cancelling') : t('featureUi.reminders.cancel')}
        </Text>
      </Button>
    </div>
  );
}

export function ReminderRow({
  route,
  item,
  now,
  onEdit,
  onCancel,
  onNavigate,
}: {
  route: MindroomTransport;
  item: ReminderPublic;
  now: number;
  onEdit: OpenEditor;
  onCancel: TrackCancellation;
  onNavigate?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const due = new Date(item.due_at);
  const pending = item.status === 'pending';
  return (
    <div role="listitem" className={classNames(activity.Row, css.Row)}>
      <MessageReferencePreview item={item} onNavigate={onNavigate} />
      <div className={css.Meta}>
        <time dateTime={item.due_at} dir="auto">
          <Text as="span" size="T200">
            {formatReminderTime(due, i18n.language)}
          </Text>
        </time>
        {pending && due.getTime() < now && (
          <Text as="span" size="L400" className={css.Overdue}>
            {t('featureUi.reminders.overdue')}
          </Text>
        )}
      </div>
      {item.note && (
        <Text size="T200" className={css.Note} {...ownDirectionLine}>
          {revealDirectionControls(item.note)}
        </Text>
      )}
      {pending && <PendingActions route={route} item={item} onEdit={onEdit} onCancel={onCancel} />}
    </div>
  );
}
