import { type ComponentPropsWithRef, useRef, useState } from 'react';
import { Icon, Icons } from 'folds';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { isComposingKey } from '../../lib/keyboard';
import {
  clampDay,
  firstCalendarDay,
  formatLocalValue,
  isoDay,
  lastCalendarDay,
  parseLocalValue,
} from '../../lib/localDate';
import { useVerticalScrollFade } from '../useVerticalScrollFade';
import { KitButton } from './Button';
import { FieldChrome, type FieldFeedback } from './FieldChrome';
import { MonthCalendar } from './MonthCalendar';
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
        // eslint-disable-next-line no-restricted-syntax -- Browser date or date-time input for the native picker.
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
          // eslint-disable-next-line mindroom/no-raw-button -- Date presets share the selected rail alongside the calendar.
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
  const renderPicker = (triggerId: string, descriptionIds = valueId) => (
    <PickerPopover
      {...popoverProps}
      label={ariaLabel}
      panelClassName={hasPresets ? css.WidePopover : css.Popover}
      trigger={
        // eslint-disable-next-line mindroom/no-raw-button -- The date field trigger initializes the draft and anchors the value picker.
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
            onChoose={(day) => {
              const isoDate = isoDay(day);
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
