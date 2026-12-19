import { useRef, useState, type AriaAttributes } from 'react';
import { Icon, Icons, Text } from 'folds';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { isComposingKey } from '../../lib/keyboard';
import {
  firstCalendarDay,
  formatDateTimeLocalValue,
  formatLocalValue,
  isoDay,
  lastCalendarDay,
  parseDateTimeLocalValue,
  parseLocalValue,
} from '../../lib/localDate';
import { asciiDigits } from '../../lib/localDigits';
import { useRevealFocusedEditorOnResize } from '../useRevealFocusedEditorOnResize';
import { KitButton } from './Button';
import { FieldChrome, type FieldFeedback } from './FieldChrome';
import { MonthCalendar } from './MonthCalendar';
import { PickerPopover, usePicker } from './PickerPopover';
import { SheetActions } from './PropertyList';
import { TextField } from './TextField';
import * as css from './DateField.css';
import { Inset } from './Fields.css';
import * as picker from './Picker.css';

type DateTimeFieldProps = FieldFeedback &
  Pick<AriaAttributes, 'aria-invalid' | 'aria-describedby'> & {
    ariaLabel: string;
    /** Local wall time to the minute, or an empty string. */
    value: string;
    onChange: (value: string) => void;
    defaultTime?: string;
    displayValue?: string;
    clearable?: boolean;
    disabled?: boolean;
  };

function DateTimeDraft({
  value,
  defaultTime,
  clearable,
  commit,
  cancel,
}: Pick<DateTimeFieldProps, 'value' | 'defaultTime' | 'clearable'> & {
  commit: (value: string) => void;
  cancel: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [initial] = useState(() => {
    const selected = parseLocalValue(value, 'datetime');
    const day = selected?.date ?? new Date();
    const time = selected?.time?.slice(0, 5) ?? defaultTime;
    if (time !== undefined) return { day, time };
    // Move the wall clock forward, rather than adding elapsed time through a repeated hour.
    day.setHours(day.getHours() + 1);
    return { day, time: formatDateTimeLocalValue(day).slice(11) };
  });
  const [day, setDay] = useState(initial.day);
  const [month, setMonth] = useState(initial.day);
  const [time, setTime] = useState(initial.time);
  const [showError, setShowError] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  useRevealFocusedEditorOnResize(panel);

  const [, hours, minutes] = /^([01]?\d|2[0-3]):?([0-5]\d)$/.exec(asciiDigits(time.trim())) ?? [];
  const next = hours && minutes ? `${isoDay(day)}T${hours.padStart(2, '0')}:${minutes}` : '';
  const valid = !!parseDateTimeLocalValue(next);
  const instructions = t('sharedUi.kit.timeFormat');
  const error =
    showError && !valid ? (next ? t('sharedUi.kit.timeSkipped') : instructions) : undefined;
  const apply = () => {
    if (valid) commit(next);
    else {
      setShowError(true);
      input.current?.focus();
    }
  };

  return (
    <div className={css.Panel} ref={panel}>
      <MonthCalendar
        month={month}
        onMonthChange={setMonth}
        selected={day}
        earliest={firstCalendarDay}
        latest={lastCalendarDay}
        onChoose={(date) => {
          setDay(date);
          setMonth(date);
          setShowError(false);
        }}
      />
      <div className={css.Footer}>
        <TextField
          ref={input}
          className={css.TimeInput}
          label={t('sharedUi.kit.time')}
          dir="ltr"
          inputMode="numeric"
          enterKeyHint="done"
          autoComplete="off"
          spellCheck={false}
          hint={error ? undefined : instructions}
          error={error}
          value={time}
          onChange={(event) => {
            setTime(event.currentTarget.value);
            setShowError(false);
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.defaultPrevented || isComposingKey(event)) return;
            event.preventDefault();
            apply();
          }}
        />
        {valid && (
          <Text size="T200" priority="300" as="bdi">
            {formatLocalValue(next, 'datetime', i18n.language)}
          </Text>
        )}
        <SheetActions>
          {clearable && value && (
            <KitButton size="sm" fill="None" onClick={() => commit('')}>
              {t('sharedUi.kit.clear')}
            </KitButton>
          )}
          <KitButton size="sm" onClick={cancel}>
            {t('sharedUi.kit.cancel')}
          </KitButton>
          <KitButton size="sm" tone="primary" onClick={apply}>
            {t('sharedUi.kit.apply')}
          </KitButton>
        </SheetActions>
      </div>
    </div>
  );
}

/** App-only calendar and time editor. The SDK DateField retains its native input semantics. */
export function DateTimeField({
  ariaLabel,
  label,
  hint,
  error,
  value,
  onChange,
  defaultTime,
  displayValue,
  clearable,
  disabled,
  'aria-invalid': ariaInvalid,
  'aria-describedby': describedBy,
}: DateTimeFieldProps) {
  const { t, i18n } = useTranslation();
  const { triggerProps, popoverProps, toggle } = usePicker('dialog', disabled);
  const { close, id } = popoverProps;
  const valueId = `${id}-value`;
  return (
    <FieldChrome
      {...{ label, ariaLabel, hint, error }}
      compact={!label && !hint && !error}
      describedBy={describedBy ? `${valueId} ${describedBy}` : valueId}
    >
      {(a11y) => (
        <PickerPopover
          {...popoverProps}
          label={ariaLabel}
          panelClassName={css.TimePopover}
          popoutClassName={css.TimeViewport}
          trigger={
            // eslint-disable-next-line mindroom/no-raw-button -- The date-time inset hosts the formatted field value and opens its picker.
            <button
              {...triggerProps}
              {...a11y}
              aria-invalid={a11y['aria-invalid'] ?? ariaInvalid}
              data-invalid={a11y['data-invalid'] ?? (ariaInvalid === true ? '' : undefined)}
              className={classNames(picker.Trigger, picker.FieldTrigger, Inset)}
              onClick={toggle}
            >
              <bdi id={valueId} className={picker.Label}>
                {displayValue ??
                  (formatLocalValue(value, 'datetime', i18n.language) ||
                    t('sharedUi.kit.dateTimePlaceholder'))}
              </bdi>
              <Icon size="100" src={Icons.Clock} aria-hidden />
            </button>
          }
        >
          <DateTimeDraft
            {...{ value, defaultTime, clearable }}
            commit={(next) => {
              // Keep the caller's original instant (including seconds and an overlap's offset).
              if (next !== value) onChange(next);
              close();
            }}
            cancel={close}
          />
        </PickerPopover>
      )}
    </FieldChrome>
  );
}
