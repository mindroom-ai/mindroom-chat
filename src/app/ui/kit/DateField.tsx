import { type ComponentPropsWithRef, useId, useRef, useState } from 'react';
import { Icon, Icons } from 'folds';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { KitButton } from './Button';
import { FieldChrome, type FieldFeedback } from './FieldChrome';
import { PickerPopover, usePicker } from './PickerPopover';
import { SheetActions } from './PropertyList';
import * as fields from './Fields.css';
import * as picker from './Picker.css';
import * as css from './DateField.css';

export type DatePreset = { label: string; value: string };
type DateFieldCommonProps = FieldFeedback &
  Pick<
    ComponentPropsWithRef<'input'>,
    'min' | 'max' | 'required' | 'disabled' | 'id' | 'onFocus'
  > & {
    ariaLabel: string;
    /** ISO local date or date and time, in the native input's format. */
    value: string;
    onChange: (value: string) => void;
    mode?: 'date' | 'datetime';
  };
type FieldDateProps = DateFieldCommonProps & {
  variant?: 'field';
  /** The native form field's name. */
  name?: string;
};
type PopoverDateProps = DateFieldCommonProps & {
  variant: 'popover';
  name?: never;
  placeholder?: string;
  /** Override how the current value is displayed on the popover button. */
  displayValue?: string;
  presets?: readonly DatePreset[];
  clearable?: boolean;
};
export type DateFieldProps = FieldDateProps | PopoverDateProps;

type DateInputProps = Omit<ComponentPropsWithRef<'input'>, 'size' | 'type'> &
  FieldFeedback & { mode?: DateFieldProps['mode'] };
function DateInput({ mode, id, ariaLabel, label, hint, error, ...props }: DateInputProps) {
  return (
    <FieldChrome {...{ id, ariaLabel, label, hint, error }}>
      {(a11y) => (
        <input
          {...a11y}
          {...props}
          type={mode === 'datetime' ? 'datetime-local' : 'date'}
          className={classNames(fields.Inset, fields.NativeScheme, css.Input)}
        />
      )}
    </FieldChrome>
  );
}

// Use local noon for calendar arithmetic, independent of daylight savings and UTC conversion.
const localDate = (year: number, month: number, day: number): Date => {
  const date = new Date(2000, 0, 1, 12);
  // The multi-argument Date constructor treats the years 0 through 99 as 1900 through 1999.
  date.setFullYear(year, month, day);
  return date;
};

const isoDay = (date: Date): string =>
  [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');

const localValuePattern =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ]((?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?))?$/;

const parseLocalValue = (value: string, mode: DateFieldProps['mode']) => {
  const match = localValuePattern.exec(value);
  if (!match) return undefined;
  const [, year, month, day, time] = match;
  if (!Number(year) || (mode === 'datetime') !== Boolean(time)) return undefined;
  const date = localDate(Number(year), Number(month) - 1, Number(day));
  return isoDay(date) === `${year}-${month}-${day}` ? { date, time } : undefined;
};

function MonthCalendar({
  month,
  onMonthChange,
  selected,
  min,
  max,
  onChoose,
}: {
  month: Date;
  onMonthChange: (month: Date) => void;
  selected?: Date;
  min?: Date;
  max?: Date;
  onChoose: (isoDate: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const start = 1 - localDate(year, monthIndex, 1).getDay();
  const today = isoDay(new Date());
  const picked = selected && isoDay(selected);
  const locale = i18n.language;
  const heading = new Intl.DateTimeFormat(locale, {
    calendar: 'gregory',
    month: 'long',
    year: 'numeric',
  }).format(localDate(year, monthIndex, 15));
  const weekdayFormat = new Intl.DateTimeFormat(locale, { weekday: 'short' });
  const dateFormat = new Intl.DateTimeFormat(locale, { calendar: 'gregory', dateStyle: 'long' });
  const dayNumber = new Intl.NumberFormat(locale);
  return (
    <div className={css.Calendar} role="group" aria-label={t('sharedUi.kit.calendar')}>
      <div className={css.CalendarHeader}>
        <KitButton
          size="sm"
          fill="None"
          className={css.MonthButton}
          aria-label={t('sharedUi.kit.previousMonth')}
          disabled={year === 1 && monthIndex === 0}
          onClick={() => onMonthChange(localDate(year, monthIndex - 1, 15))}
        >
          <Icon size="100" src={Icons.ChevronLeft} data-directional aria-hidden />
        </KitButton>
        <span aria-live="polite">{heading}</span>
        <KitButton
          size="sm"
          fill="None"
          className={css.MonthButton}
          aria-label={t('sharedUi.kit.nextMonth')}
          disabled={year === 9999 && monthIndex === 11}
          onClick={() => onMonthChange(localDate(year, monthIndex + 1, 15))}
        >
          <Icon size="100" src={Icons.ChevronRight} data-directional aria-hidden />
        </KitButton>
      </div>
      <div className={css.Weekdays} aria-hidden>
        {Array.from({ length: 7 }, (_, index) => start + index).map((day) => (
          <span key={day}>{weekdayFormat.format(localDate(year, monthIndex, day))}</span>
        ))}
      </div>
      <div className={css.Days}>
        {Array.from({ length: 42 }, (_, index) => {
          const day = localDate(year, monthIndex, start + index);
          const isoDate = isoDay(day);
          const isToday = isoDate === today;
          const disabled =
            day.getFullYear() < 1 ||
            day.getFullYear() > 9999 ||
            (min !== undefined && day < min) ||
            (max !== undefined && day > max);
          return (
            <button
              key={isoDate}
              className={css.Day}
              type="button"
              aria-label={dateFormat.format(day)}
              aria-pressed={isoDate === picked}
              aria-current={isToday ? 'date' : undefined}
              title={isToday ? t('sharedUi.kit.today') : undefined}
              data-outside-month={day.getMonth() !== monthIndex ? '' : undefined}
              disabled={disabled}
              onClick={() => onChoose(isoDate)}
            >
              {dayNumber.format(day.getDate())}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function DatePopover({
  variant,
  name,
  ariaLabel,
  value,
  onChange,
  placeholder,
  displayValue,
  presets,
  clearable,
  disabled,
  mode,
  ...inputProps
}: PopoverDateProps) {
  const { t } = useTranslation();
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const { open, close, setOpen, triggerRef } = usePicker(disabled);
  const [draft, setDraft] = useState(value);
  const [month, setMonth] = useState(() => new Date());
  const selected = parseLocalValue(draft, mode);
  const hasPresets = !!presets?.length;
  const changeDraft = (next: string) => {
    setDraft(next);
    const nextDate = parseLocalValue(next, mode)?.date;
    if (nextDate) setMonth(nextDate);
  };
  const commit = (next: string) => {
    onChange(next);
    close();
  };
  const apply = (preset?: string) => {
    const input = inputRef.current;
    if (!input) return;
    if (preset !== undefined) {
      const previous = input.value;
      input.value = preset;
      // The browser sanitizes malformed dates to empty. Do not treat those presets as Clear.
      if (preset && !input.value) {
        input.value = previous;
        return;
      }
      changeDraft(input.value);
    }
    if (input.reportValidity()) commit(input.value);
  };
  return (
    <PickerPopover
      id={id}
      role="dialog"
      label={ariaLabel}
      panelClassName={hasPresets ? css.WidePopover : css.Popover}
      open={open}
      close={close}
      triggerRef={triggerRef}
      trigger={
        <button
          type="button"
          className={classNames(picker.Trigger, picker.Medium)}
          ref={triggerRef}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          aria-describedby={`${id}-value`}
          onClick={() => {
            if (!open) {
              setDraft(value);
              setMonth(parseLocalValue(value, mode)?.date ?? new Date());
            }
            setOpen(!open);
          }}
        >
          <Icon size="100" src={Icons.Clock} aria-hidden />
          <span id={`${id}-value`} className={picker.Label}>
            {(displayValue ?? value) || placeholder || t('sharedUi.kit.datePlaceholder')}
          </span>
        </button>
      }
    >
      <div className={css.Panel}>
        <div className={classNames(css.Body, hasPresets && css.BodyWithPresets)}>
          {hasPresets && (
            <div className={css.Presets}>
              {presets.map((preset) => (
                <button
                  key={preset.value}
                  type="button"
                  className={css.PresetRow}
                  data-selected={draft === preset.value ? '' : undefined}
                  onClick={() => apply(preset.value)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          )}
          <MonthCalendar
            month={month}
            onMonthChange={setMonth}
            selected={selected?.date}
            min={parseLocalValue(String(inputProps.min ?? ''), mode)?.date}
            max={parseLocalValue(String(inputProps.max ?? ''), mode)?.date}
            onChoose={(isoDate) => {
              if (mode === 'datetime') changeDraft(`${isoDate}T${selected?.time || '09:00'}`);
              else apply(isoDate);
            }}
          />
        </div>
        <div className={css.Footer}>
          <DateInput
            {...inputProps}
            ref={inputRef}
            mode={mode}
            ariaLabel={ariaLabel}
            value={draft}
            onChange={(event) => changeDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229)
                return;
              event.preventDefault();
              apply();
            }}
          />
          <SheetActions>
            {clearable && (
              <KitButton size="sm" onClick={() => commit('')}>
                {t('sharedUi.kit.clear')}
              </KitButton>
            )}
            <KitButton size="sm" tone="primary" onClick={() => apply()}>
              {t('sharedUi.kit.apply')}
            </KitButton>
          </SheetActions>
        </div>
      </div>
    </PickerPopover>
  );
}

export function DateField(props: DateFieldProps) {
  if (props.variant === 'popover') return <DatePopover {...props} />;
  const { variant, onChange, ...inputProps } = props;
  return <DateInput {...inputProps} onChange={(event) => onChange(event.currentTarget.value)} />;
}
