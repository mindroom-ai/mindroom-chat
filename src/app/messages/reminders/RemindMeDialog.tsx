import { useId, useRef, useState, type FormEvent } from 'react';
import { Box, Button, Chip, Input, Text, TextArea } from 'folds';
import classNames from 'classnames';
import { reminderErrorKind } from './api';
import { useTranslation } from 'react-i18next';
import type { MindroomTransport } from '../../computer/mindroomTransport';
import { DialogCloseButton, SheetScrollArea } from '../../ui/DialogChrome';
import * as chrome from '../../ui/DialogChrome.css';
import { Header } from '../../ui/glass/GlassPrimitives';
import { Modal500 } from '../../ui/Modal500';
import { reminderPatch, type ReminderPublic, type ReminderReference } from './api';
import {
  formatDateTimeLocalValue,
  formatReminderTime,
  isRelativePreset,
  parseDateTimeLocalValue,
  PRESET_IDS,
  reminderPresetTime,
  type ReminderPresetId,
} from './reminderPresets';
import { useCreateReminder, useUpdateReminder } from './useReminders';
import * as css from './RemindMeDialog.css';

type RemindMeDialogProps = {
  route: MindroomTransport;
  opener?: HTMLElement;
  onClose: () => void;
} & ({ mode: 'create'; reference: ReminderReference } | { mode: 'edit'; reminder: ReminderPublic });

export function RemindMeDialog(props: RemindMeDialogProps) {
  const { route, opener, onClose } = props;
  const { t, i18n } = useTranslation();
  const original = props.mode === 'edit' ? props.reminder : undefined;
  const initialDue = original ? new Date(original.due_at) : undefined;
  const initialTime = initialDue ? formatDateTimeLocalValue(initialDue) : '';
  const [customTime, setCustomTime] = useState(initialTime);
  const [preset, setPreset] = useState<{ id: ReminderPresetId; due: Date }>();
  const initialNote = original?.note ?? '';
  const [note, setNote] = useState(initialNote);
  const [timeError, setTimeError] = useState<'tooSoon' | 'timeInvalid'>();
  const create = useCreateReminder(route);
  const update = useUpdateReminder(route);
  const { available, mutation } = original ? update : create;
  const submitting = useRef(false);
  const timeId = useId();
  const previewId = useId();
  const timeErrorId = useId();
  const time = preset ? formatDateTimeLocalValue(preset.due) : customTime;
  const changedTime = !initialDue || time !== initialTime || !!preset;
  // A preset can land in the second occurrence of a local time during DST fall-back.
  const dueTime = preset?.due ?? (changedTime ? parseDateTimeLocalValue(time) : initialDue);
  const noteChange = note !== initialNote ? note || null : undefined;
  const patch = original
    ? reminderPatch(original, {
        due_at: changedTime ? dueTime?.toISOString() : undefined,
        note: noteChange,
      })
    : undefined;
  const noChange =
    !!patch && patch.note === undefined && patch.due_at === undefined && !(changedTime && !dueTime);
  const locked = mutation.isPending || mutation.isSuccess || !available;
  const close = () => {
    if (!submitting.current) onClose();
  };
  const selectPreset = (id: ReminderPresetId) => {
    setPreset({ id, due: reminderPresetTime(id, new Date()) });
    setTimeError(undefined);
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (submitting.current || locked || noChange) return;
    const now = new Date();
    const due =
      preset && isRelativePreset(preset.id) ? reminderPresetTime(preset.id, now) : dueTime;
    if (!due || (changedTime && due.getTime() - now.getTime() < 30_000)) {
      setTimeError(due ? 'tooSoon' : 'timeInvalid');
      return;
    }
    setTimeError(undefined);
    submitting.current = true;
    try {
      const due_at = due.toISOString();
      if (props.mode === 'edit') {
        await update.mutation.mutateAsync({
          original: props.reminder,
          changes: {
            due_at: changedTime ? due_at : undefined,
            note: noteChange,
          },
        });
      } else {
        await create.mutation.mutateAsync({ ...props.reference, due_at, note: note || undefined });
      }
    } catch {
      // Render the mutation's typed error below, never the response's text.
    } finally {
      submitting.current = false;
    }
  };
  const title = original ? t('featureUi.reminders.editReminder') : t('featureUi.reminders.create');
  const confirmedTime = mutation.data ? new Date(mutation.data.due_at) : undefined;
  const shownTime = confirmedTime ?? dueTime;
  return (
    <Modal500
      requestClose={close}
      opener={opener}
      closeDisabled={mutation.isPending}
      narrow
      fitContent
    >
      <Header size="500" className={chrome.SheetTitleBar}>
        <Box grow="Yes">
          <Text as="h2" size="H4" data-dialog-title="">
            {title}
          </Text>
        </Box>
        <DialogCloseButton
          label={t('featureUi.reminders.close')}
          aria-disabled={mutation.isPending}
          onClick={close}
        />
      </Header>
      <form className={css.Form} onSubmit={(event) => void submit(event)} noValidate>
        <SheetScrollArea>
          <div className={css.Fields}>
            <div
              className={css.Presets}
              role="group"
              aria-label={t('featureUi.reminders.presetsLabel')}
            >
              {PRESET_IDS.map((id) => (
                <Chip
                  key={id}
                  type="button"
                  radii="Pill"
                  variant={preset?.id === id ? 'Primary' : 'Background'}
                  disabled={locked}
                  aria-pressed={preset?.id === id}
                  onClick={() => selectPreset(id)}
                >
                  <Text size="T200">{t(`featureUi.reminders.presets.${id}`)}</Text>
                </Chip>
              ))}
            </div>
            <Text as="label" htmlFor={timeId} size="T200">
              {t('featureUi.reminders.time')}
            </Text>
            <Input
              id={timeId}
              type="datetime-local"
              size="400"
              className={chrome.InsetField}
              value={confirmedTime ? formatDateTimeLocalValue(confirmedTime) : time}
              disabled={locked}
              aria-invalid={!!timeError}
              aria-describedby={timeError ? timeErrorId : shownTime ? previewId : undefined}
              onChange={(event) => {
                setCustomTime(event.target.value);
                setPreset(undefined);
                setTimeError(undefined);
              }}
            />
            {shownTime && (
              <Text id={previewId} size="T200" priority="300" dir="auto">
                {formatReminderTime(shownTime, i18n.language)}
              </Text>
            )}
            {timeError && (
              <Text id={timeErrorId} size="T200" role="alert">
                {t(`featureUi.reminders.${timeError}`)}
              </Text>
            )}
            <TextArea
              size="400"
              rows={3}
              className={classNames(chrome.InsetField, css.Note)}
              dir="auto"
              maxLength={500}
              aria-label={t('featureUi.reminders.note')}
              placeholder={t('featureUi.reminders.note')}
              value={note}
              disabled={locked}
              onChange={(event) => setNote(event.target.value)}
            />
          </div>
        </SheetScrollArea>
        <div className={chrome.SheetFooter}>
          <Box direction="Column" gap="200">
            <Text size="T200" role="status" className={css.Confirmation}>
              {mutation.isSuccess
                ? original
                  ? t('featureUi.reminders.updated')
                  : t('featureUi.reminders.created')
                : null}
            </Text>
            {mutation.error && (
              <Text size="T200" role="alert">
                {t(`featureUi.reminders.errors.${reminderErrorKind(mutation.error)}`)}
              </Text>
            )}
            <Button type="submit" variant="Primary" disabled={locked || noChange}>
              <Text size="B300">
                {mutation.isPending
                  ? t('featureUi.reminders.saving')
                  : t('featureUi.reminders.save')}
              </Text>
            </Button>
          </Box>
        </div>
      </form>
    </Modal500>
  );
}
