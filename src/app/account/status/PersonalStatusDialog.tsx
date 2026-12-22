import { useState, type FormEvent } from 'react';
import classNames from 'classnames';
import { Box, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import { dateTimePresetTime } from '../../lib/dateTimePresets';
import { formatDateTimeLocalValue, parseDateTimeLocalValue } from '../../lib/localDate';
import { daysToMs, formatLifetime, minutesToMs } from '../../lib/time';
import { DialogCloseButton, SheetScrollArea } from '../../ui/DialogChrome';
import * as chrome from '../../ui/DialogChrome.css';
import { Chip, Header } from '../../ui/glass/GlassPrimitives';
import { KitButton } from '../../ui/kit/Button';
import { DateTimeField } from '../../ui/kit/DateTimeField';
import { TextField } from '../../ui/kit/TextField';
import * as form from '../../messages/reminders/RemindMeDialog.css';
import { Modal500 } from '../../ui/Modal500';
import type { PersonalStatusControl } from './personalStatusState';
import { StatusSource } from './StatusSource';
import * as css from './PersonalStatusDialog.css';

/** Minutes from now, or a time of day. */
const PRESETS = [30, 60, 120, 'tonight', 'tomorrow'] as const;
type Preset = (typeof PRESETS)[number];

const presetTime = (preset: Preset, now: Date): Date => {
  if (preset === 'tomorrow') return dateTimePresetTime(preset, now);
  if (preset === 'tonight')
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59);
  return new Date(now.getTime() + minutesToMs(preset));
};

type PersonalStatusDialogProps = Pick<PersonalStatusControl, 'status' | 'save'> & {
  opener?: HTMLElement;
  onClose: () => void;
};

export function PersonalStatusDialog({
  status: current,
  save,
  opener,
  onClose,
}: PersonalStatusDialogProps) {
  const { t, i18n } = useTranslation();
  // What it opened with: a status that ends or changes meanwhile leaves the person's edit alone.
  const [status] = useState(current);
  const [text, setText] = useState(status?.text ?? '');
  const [preset, setPreset] = useState<Preset | undefined>(status ? undefined : 120);
  const [end, setEnd] = useState(() =>
    status ? new Date(status.expires_at) : presetTime(120, new Date())
  );
  const [problem, setProblem] = useState<'timeRange' | 'failed'>();
  const [saving, setSaving] = useState(false);

  const submit = async (input: Parameters<typeof save>[0]) => {
    setSaving(true);
    setProblem(undefined);
    try {
      await save(input);
      onClose();
    } catch {
      setProblem('failed');
    } finally {
      setSaving(false);
    }
  };
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    const now = new Date();
    const expires = preset ? presetTime(preset, now) : end;
    const left = expires.getTime() - now.getTime();
    if (!text.trim()) return;
    if (left < minutesToMs(1) || left > daysToMs(7)) setProblem('timeRange');
    else void submit({ text: text.trim(), expires_at: expires.toISOString() });
  };
  const close = () => {
    if (!saving) onClose();
  };
  return (
    <Modal500
      requestClose={close}
      opener={opener}
      closeDisabled={saving}
      narrow
      fitContent
      fitVisualViewport
    >
      <Header size="500" className={chrome.SheetTitleBar}>
        <Box grow="Yes" direction="Column">
          <Text as="h2" size="H4" data-dialog-title="">
            {t('featureUi.personalStatus.title')}
          </Text>
          {status?.set_by_agent && (
            <Text as="span" size="T200" priority="300">
              <StatusSource status={status} text="setBy" onOpen={onClose} />
            </Text>
          )}
        </Box>
        <DialogCloseButton
          label={t('featureUi.reminders.close')}
          aria-disabled={saving}
          onClick={close}
        />
      </Header>
      <form className={form.Form} onSubmit={onSubmit} noValidate>
        <SheetScrollArea>
          <div className={classNames(form.Fields, css.Groups)}>
            <TextField
              label={t('featureUi.personalStatus.text')}
              dir="auto"
              maxLength={200}
              autoComplete="off"
              autoFocus
              value={text}
              disabled={saving}
              onChange={(event) => setText(event.target.value)}
            />
            <div className={css.Group}>
              <DateTimeField
                label={t('featureUi.personalStatus.until')}
                ariaLabel={t('featureUi.personalStatus.until')}
                value={formatDateTimeLocalValue(end)}
                disabled={saving}
                error={problem === 'timeRange' && t('featureUi.personalStatus.timeRange')}
                onChange={(value) => {
                  setEnd(parseDateTimeLocalValue(value) ?? end);
                  setPreset(undefined);
                  setProblem(undefined);
                }}
              />
              <div
                className={form.Presets}
                role="group"
                aria-label={t('featureUi.personalStatus.until')}
              >
                {PRESETS.map((id) => (
                  <Chip
                    key={id}
                    type="button"
                    radii="Pill"
                    variant={preset === id ? 'Primary' : 'SurfaceVariant'}
                    disabled={saving}
                    aria-pressed={preset === id}
                    onClick={() => {
                      setPreset(id);
                      setEnd(presetTime(id, new Date()));
                      setProblem(undefined);
                    }}
                  >
                    <Text size="T200">
                      {typeof id === 'number'
                        ? formatLifetime(id * 60, i18n.language)
                        : t(`featureUi.personalStatus.${id}`)}
                    </Text>
                  </Chip>
                ))}
              </div>
            </div>
          </div>
        </SheetScrollArea>
        <div className={chrome.SheetFooter}>
          <Box direction="Column" gap="200">
            {problem === 'failed' && (
              <Text size="T200" role="alert" className={css.Failed}>
                {t('featureUi.personalStatus.failed')}
              </Text>
            )}
            <div className={css.Actions}>
              {status && (
                <KitButton fill="None" disabled={saving} onClick={() => void submit(null)}>
                  {t('featureUi.personalStatus.clear')}
                </KitButton>
              )}
              <KitButton type="submit" tone="primary" disabled={saving || !text.trim()}>
                {t(saving ? 'featureUi.reminders.saving' : 'featureUi.personalStatus.save')}
              </KitButton>
            </div>
          </Box>
        </div>
      </form>
    </Modal500>
  );
}
