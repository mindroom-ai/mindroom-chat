import { useState } from 'react';
import { Box, Icons, Text, color } from 'folds';
import { useTranslation } from 'react-i18next';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { ActionDialog } from '../ui/ActionDialog';
import { MenuEntry } from '../ui/MenuEntry';
import { revealDirectionControls } from '../ui/directional';
import { KitButton } from '../ui/kit/Button';
import { TextField } from '../ui/kit/TextField';

type ModerationProps = {
  roomId: string;
  eventId: string;
  onClose: () => void;
} & (
  | { action: 'delete'; onDeleted: () => void; firstAttachmentName?: string | null }
  | { action: 'report' }
);

export function MessageModerationItem(props: ModerationProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const deleting = props.action === 'delete';
  const close = () => {
    setOpen(false);
    props.onClose();
  };
  return (
    <>
      <MenuEntry
        label={
          deleting
            ? t('mindroomUi.messages.messageModerationActions.delete')
            : t('mindroomUi.messages.messageModerationActions.reportMessage')
        }
        icon={deleting ? Icons.Delete : Icons.Warning}
        critical
        onSelect={() => setOpen(true)}
      />
      {open && <ModerationDialog {...props} onClose={close} />}
    </>
  );
}

type Submission = { status: 'idle' | 'busy' } | { status: 'failed' | 'reported'; message: string };

/** The reason and the request both belong to this opening of the dialog. */
function ModerationDialog(props: ModerationProps) {
  const { roomId, eventId, onClose } = props;
  const mx = useMatrixClient();
  const { t } = useTranslation();
  const [reason, setReason] = useState('');
  const [submission, setSubmission] = useState<Submission>({ status: 'idle' });
  const busy = submission.status === 'busy';
  const deleting = props.action === 'delete';

  const confirm = async () => {
    const trimmed = reason.trim();
    setSubmission({ status: 'busy' });
    try {
      if (deleting) {
        await mx.redactEvent(roomId, eventId, undefined, trimmed ? { reason: trimmed } : undefined);
        props.onDeleted();
      } else {
        await mx.reportEvent(roomId, eventId, -100, trimmed);
        setSubmission({
          status: 'reported',
          message: t('mindroomUi.messages.messageModerationActions.messageHasBeenReportedToServer'),
        });
      }
    } catch {
      setSubmission({
        status: 'failed',
        message: deleting
          ? t('mindroomUi.messages.messageModerationActions.failedToDeleteMessagePleaseTryAgain')
          : t('mindroomUi.messages.messageModerationActions.failedToReportMessagePleaseTryAgain'),
      });
    }
  };

  let title: string;
  let description: string;
  if (!deleting) {
    title = t('mindroomUi.messages.messageModerationActions.reportMessage');
    description = t(
      'mindroomUi.messages.messageModerationActions.reportThisMessageToServerWhichMayThenNotifyThe'
    );
  } else if (props.firstAttachmentName === undefined) {
    title = t('mindroomUi.messages.messageModerationActions.deleteMessage');
    description = t(
      'mindroomUi.messages.messageModerationActions.thisActionIsIrreversibleAreYouSureThatYouWant'
    );
  } else {
    title = t('mindroomUi.messages.messageModerationActions.deleteFirstAttachment');
    description = t(
      'mindroomUi.messages.messageModerationActions.deleteFirstAttachmentDescription',
      {
        filename: props.firstAttachmentName?.trim()
          ? revealDirectionControls(props.firstAttachmentName)
          : t('sharedUi.msgTypeRenderers.unnamedFile'),
      }
    );
  }
  const reasonLabel = t('mindroomUi.messages.messageModerationActions.reason');
  const confirmLabel = deleting
    ? t('mindroomUi.messages.messageModerationActions.delete')
    : t('mindroomUi.messages.messageModerationActions.report');
  const busyLabel = deleting
    ? t('mindroomUi.messages.messageModerationActions.deleting')
    : t('mindroomUi.messages.messageModerationActions.reporting');

  return (
    <ActionDialog label={title} onClose={onClose} busy={busy}>
      <Text size="T300">{description}</Text>
      <TextField
        label={
          deleting
            ? `${reasonLabel} ${t('mindroomUi.messages.messageModerationActions.optional')}`
            : reasonLabel
        }
        value={reason}
        disabled={busy}
        onChange={(evt) => setReason(evt.target.value)}
      />
      {submission.status === 'failed' && (
        <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
          {submission.message}
        </Text>
      )}
      {submission.status === 'reported' && (
        <Text role="status" size="T200" style={{ color: color.Success.Main }}>
          {submission.message}
        </Text>
      )}
      <Box justifyContent="End" gap="200">
        <KitButton disabled={busy} onClick={onClose}>
          {t('threadActions.cancel')}
        </KitButton>
        {submission.status !== 'reported' && (
          <KitButton tone="critical" fill="Solid" disabled={busy} onClick={() => void confirm()}>
            {busy ? busyLabel : confirmLabel}
          </KitButton>
        )}
      </Box>
    </ActionDialog>
  );
}
