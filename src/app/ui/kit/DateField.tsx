import {
  type ComponentPropsWithRef,
  type KeyboardEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Icon, Icons } from 'folds';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { isComposingKey } from '../../lib/keyboard';
import { documentIsRightToLeft } from '../directional';
import { useVerticalScrollFade } from '../useVerticalScrollFade';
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
    'min' | 'max' | 'required' | 'disabled' | 'id' | 'onFocus' | 'aria-invalid' | 'aria-describedby'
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

type DateInputProps = Omit<ComponentPropsWithRef<'input'>, 'size' | 'type' | 'onChange'> &
  FieldFeedback &
  Pick<DateFieldCommonProps, 'mode' | 'onChange'>;

function DateInput({
  mode,
  id,
  ariaLabel,
  label,
  hint,
  error,
  'aria-invalid': ariaInvalid,
  'aria-describedby': describedBy,
  onChange,
  className,
  ...props
}: DateInputProps) {
  return (
    <FieldChrome {...{ id, ariaLabel, label, hint, error, describedBy }}>
      {(a11y) => (
        <input
          {...a11y}
          {...props}
          aria-invalid={a11y['aria-invalid'] ?? ariaInvalid}
          data-invalid={ariaInvalid && ariaInvalid !== 'false' ? '' : a11y['data-invalid']}
          type={mode === 'datetime' ? 'datetime-local' : 'date'}
          onChange={(event) => onChange(event.currentTarget.value)}
          className={classNames(fields.Inset, fields.NativeScheme, css.Input, className)}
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

const sameMonth = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth();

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

function formatLocalValue(value: string, mode: DateFieldProps['mode'], locale: string): string {
  const parsed = parseLocalValue(value, mode);
  if (!parsed) return value;
  const { date, time } = parsed;
  // Native date values have no time zone. UTC preserves the wall time even in DST gaps.
  const wallTime = new Date(0);
  wallTime.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate());
  if (time) wallTime.setUTCHours(Number(time.slice(0, 2)), Number(time.slice(3, 5)));
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: time ? 'short' : undefined,
      timeZone: 'UTC',
    }).format(wallTime);
  } catch {
    return value;
  }
}

type WeekInfo = { firstDay: number };

// CLDR 48 first-day regions for browsers without the Intl.Locale week-info API.
const sundayFirstRegions = new Set(
  (
    'AG AS BD BR BS BT BW BZ CA CO DM DO ET GT GU HK HN ID IL IN IS JM JP KE KH KR LA MH MM MO ' +
    'MT MX MZ NI NP PA PE PH PK PR PT PY SA SG SV TH TT TW UM US VE VI WS YE ZA ZW'
  ).split(' ')
);
const saturdayFirstRegions = new Set('AF BH DJ DZ EG IQ IR JO KW LY OM QA SD SY'.split(' '));

const firstWeekday = (language: string): number => {
  const locale = new Intl.Locale(language) as Intl.Locale & {
    getWeekInfo?: () => WeekInfo;
    weekInfo?: WeekInfo;
  };
  const day = locale.getWeekInfo?.().firstDay ?? locale.weekInfo?.firstDay;
  if (day !== undefined) return day % 7;
  const region = locale.maximize().region ?? '';
  if (sundayFirstRegions.has(region)) return 0;
  return saturdayFirstRegions.has(region) ? 6 : 1;
};

const weekdayOffset = (date: Date, weekStart: number): number =>
  (date.getDay() - weekStart + 7) % 7;

function calendarKeyTarget(date: Date, key: string, weekStart: number): Date | undefined {
  const year = date.getFullYear();
  const month = date.getMonth();
  const day = date.getDate();
  const shiftDays = (delta: number) => localDate(year, month, day + delta);
  switch (key) {
    case 'ArrowLeft':
      return shiftDays(documentIsRightToLeft() ? 1 : -1);
    case 'ArrowRight':
      return shiftDays(documentIsRightToLeft() ? -1 : 1);
    case 'ArrowUp':
      return shiftDays(-7);
    case 'ArrowDown':
      return shiftDays(7);
    case 'Home':
      return shiftDays(-weekdayOffset(date, weekStart));
    case 'End':
      return shiftDays(6 - weekdayOffset(date, weekStart));
    case 'PageUp':
    case 'PageDown': {
      const next = month + (key === 'PageUp' ? -1 : 1);
      const lastDay = localDate(year, next + 1, 0).getDate();
      return localDate(year, next, Math.min(day, lastDay));
    }
    default:
      return undefined;
  }
}

const firstCalendarDay = localDate(1, 0, 1);
const lastCalendarDay = localDate(9999, 11, 31);

const clampDay = (day: Date, earliest: Date, latest: Date): Date =>
  day < earliest ? earliest : day > latest ? latest : day;

function MonthCalendar({
  month,
  onMonthChange,
  selected,
  earliest,
  latest,
  onChoose,
}: {
  month: Date;
  onMonthChange: (month: Date) => void;
  selected?: Date;
  earliest: Date;
  latest: Date;
  onChoose: (isoDate: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const year = month.getFullYear();
  const monthIndex = month.getMonth();
  const locale = i18n.language ?? 'en';
  const weekStart = firstWeekday(locale);
  const start = 1 - weekdayOffset(localDate(year, monthIndex, 1), weekStart);
  const today = isoDay(new Date());
  const picked = selected && isoDay(selected);
  const heading = new Intl.DateTimeFormat(locale, {
    calendar: 'gregory',
    month: 'long',
    year: 'numeric',
  }).format(localDate(year, monthIndex, 15));
  const weekdayFormat = new Intl.DateTimeFormat(locale, { weekday: 'short' });
  const dateFormat = new Intl.DateTimeFormat(locale, { calendar: 'gregory', dateStyle: 'long' });
  const [activeDay, setActiveDay] = useState<string>();
  const tabStopRef = useRef<HTMLButtonElement>(null);
  const focusOnRender = useRef(false);
  const days = Array.from({ length: 42 }, (_, index) => {
    const date = localDate(year, monthIndex, start + index);
    return { date, isoDate: isoDay(date), disabled: date < earliest || date > latest };
  });
  const available = days.filter((day) => !day.disabled);
  const tabStop =
    [activeDay, picked, today].find((isoDate) =>
      available.some((day) => day.isoDate === isoDate)
    ) ?? (available.find(({ date }) => sameMonth(date, month)) ?? available[0])?.isoDate;

  useLayoutEffect(() => {
    if (!focusOnRender.current) return;
    focusOnRender.current = false;
    tabStopRef.current?.focus();
  }, [activeDay, month]);

  const pageMonth = (delta: number) => {
    const next = clampDay(localDate(year, monthIndex + delta, 15), earliest, latest);
    if (sameMonth(next, month)) return;
    setActiveDay(undefined);
    onMonthChange(next);
  };
  const moveDayFocus = (event: KeyboardEvent<HTMLButtonElement>, date: Date) => {
    if (
      event.defaultPrevented ||
      isComposingKey(event) ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey
    )
      return;
    const target = calendarKeyTarget(date, event.key, weekStart);
    if (!target) return;
    event.preventDefault();
    const next = clampDay(target, earliest, latest);
    if (next.getTime() === date.getTime()) return;
    focusOnRender.current = true;
    setActiveDay(isoDay(next));
    if (!sameMonth(next, month)) onMonthChange(next);
  };
  const dayNumber = new Intl.NumberFormat(locale);
  return (
    <div className={css.Calendar} role="group" aria-label={t('sharedUi.kit.calendar')}>
      <div className={css.CalendarHeader}>
        <KitButton
          size="sm"
          fill="None"
          className={css.MonthButton}
          aria-label={t('sharedUi.kit.previousMonth')}
          disabled={sameMonth(month, earliest)}
          onClick={() => pageMonth(-1)}
        >
          <Icon size="100" src={Icons.ChevronLeft} data-directional aria-hidden />
        </KitButton>
        <span aria-live="polite">{heading}</span>
        <KitButton
          size="sm"
          fill="None"
          className={css.MonthButton}
          aria-label={t('sharedUi.kit.nextMonth')}
          disabled={sameMonth(month, latest)}
          onClick={() => pageMonth(1)}
        >
          <Icon size="100" src={Icons.ChevronRight} data-directional aria-hidden />
        </KitButton>
      </div>
      <div className={css.Weekdays} aria-hidden>
        {days.slice(0, 7).map(({ date }, index) => (
          <span key={start + index}>{weekdayFormat.format(date)}</span>
        ))}
      </div>
      <div className={css.Days}>
        {days.map(({ date, isoDate, disabled }) => {
          const isToday = isoDate === today;
          const isTabStop = isoDate === tabStop;
          return (
            <button
              key={isoDate}
              ref={isTabStop ? tabStopRef : undefined}
              className={css.Day}
              type="button"
              tabIndex={isTabStop ? 0 : -1}
              aria-label={dateFormat.format(date)}
              aria-pressed={isoDate === picked}
              aria-current={isToday ? 'date' : undefined}
              title={isToday ? t('sharedUi.kit.today') : undefined}
              data-outside-month={!sameMonth(date, month) ? '' : undefined}
              disabled={disabled}
              onFocus={() => setActiveDay(isoDate)}
              onKeyDown={(event) => moveDayFocus(event, date)}
              onClick={() => onChoose(isoDate)}
            >
              {dayNumber.format(date.getDate())}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function DatePresetRail({
  presets,
  draft,
  onChoose,
}: {
  presets: readonly DatePreset[];
  draft: string;
  onChoose: (value: string) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useVerticalScrollFade(list, presets.length);
  return (
    <div className={css.PresetRail}>
      <div ref={list} className={css.Presets}>
        {presets.map(({ value, label }) => (
          <button
            key={value}
            type="button"
            className={css.PresetRow}
            data-selected={draft === value ? '' : undefined}
            onClick={() => onChoose(value)}
          >
            {label}
          </button>
        ))}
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
  required,
  disabled,
  mode,
  id: fieldId,
  label,
  hint,
  error,
  'aria-invalid': ariaInvalid,
  'aria-describedby': describedBy,
  ...inputProps
}: PopoverDateProps) {
  const { t, i18n } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const { triggerProps, popoverProps, toggle } = usePicker('dialog', disabled);
  const { open, close, id } = popoverProps;
  const valueId = `${id}-value`;
  const [draft, setDraft] = useState(value);
  const [month, setMonth] = useState(() => new Date());
  const selected = parseLocalValue(draft, mode);
  const minDate = parseLocalValue(String(inputProps.min ?? ''), mode)?.date;
  const maxDate = parseLocalValue(String(inputProps.max ?? ''), mode)?.date;
  // Ignore inverted bounds in the calendar; the input still reports native validity.
  const validBounds = !(minDate && maxDate && minDate > maxDate);
  const earliest = (validBounds && minDate) || firstCalendarDay;
  const latest = (validBounds && maxDate) || lastCalendarDay;
  const hasPresets = !!presets?.length;
  const changeDraft = (next: string) => {
    setDraft(next);
    const nextDate = parseLocalValue(next, mode)?.date;
    if (nextDate) setMonth(nextDate);
  };
  const commit = (next: string) => {
    if (required && !next) return;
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
  const hasFeedback = (label != null && label !== false) || !!hint || !!error;
  const renderPicker = (triggerId: string, descriptionIds = valueId) => (
    <PickerPopover
      {...popoverProps}
      label={ariaLabel}
      panelClassName={hasPresets ? css.WidePopover : css.Popover}
      trigger={
        <button
          {...triggerProps}
          id={triggerId}
          className={classNames(picker.Trigger, picker.Medium, css.Trigger)}
          aria-label={ariaLabel}
          aria-describedby={descriptionIds}
          aria-invalid={error ? true : ariaInvalid}
          onClick={() => {
            if (!open) {
              setDraft(value);
              setMonth(
                clampDay(parseLocalValue(value, mode)?.date ?? new Date(), earliest, latest)
              );
            }
            toggle();
          }}
        >
          <Icon size="100" src={Icons.Clock} aria-hidden />
          <span id={valueId} className={picker.Label}>
            {(displayValue ?? formatLocalValue(value, mode, i18n.language)) ||
              placeholder ||
              t('sharedUi.kit.datePlaceholder')}
          </span>
        </button>
      }
    >
      <div className={css.Panel}>
        <div className={classNames(css.Body, hasPresets && css.BodyWithPresets)}>
          {hasPresets && <DatePresetRail presets={presets} draft={draft} onChoose={apply} />}
          <MonthCalendar
            month={clampDay(month, earliest, latest)}
            onMonthChange={setMonth}
            selected={selected?.date}
            earliest={earliest}
            latest={latest}
            onChoose={(isoDate) => {
              if (mode === 'datetime') changeDraft(`${isoDate}T${selected?.time || '09:00'}`);
              else apply(isoDate);
            }}
          />
        </div>
        <div className={css.Footer}>
          <div className={css.FooterInput}>
            <DateInput
              {...inputProps}
              ref={inputRef}
              mode={mode}
              className={mode !== 'datetime' ? css.NoNativePicker : undefined}
              required={required}
              ariaLabel={ariaLabel}
              aria-invalid={ariaInvalid}
              aria-describedby={describedBy}
              value={draft}
              onChange={changeDraft}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || isComposingKey(event)) return;
                event.preventDefault();
                apply();
              }}
            />
            {selected && (
              <span className={css.Readout} aria-hidden="true">
                {formatLocalValue(draft, mode, i18n.language)}
              </span>
            )}
          </div>
          <SheetActions>
            {clearable && !required && (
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
  return (
    <FieldChrome
      id={fieldId}
      label={label}
      hint={hint}
      error={error}
      describedBy={describedBy ? `${valueId} ${describedBy}` : valueId}
      compact={!hasFeedback}
    >
      {(a11y) => renderPicker(a11y.id, a11y['aria-describedby'])}
    </FieldChrome>
  );
}

export function DateField(props: DateFieldProps) {
  if (props.variant === 'popover') return <DatePopover {...props} />;
  const { variant, ...inputProps } = props;
  return <DateInput {...inputProps} />;
}
