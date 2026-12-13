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
export type DateFieldProps = FieldFeedback &
  Pick<
    ComponentPropsWithRef<'input'>,
    'min' | 'max' | 'name' | 'required' | 'disabled' | 'id' | 'onFocus'
  > & {
    ariaLabel: string;
    /** ISO local date or date and time, in the native input's format. */
    value: string;
    onChange: (value: string) => void;
    mode?: 'date' | 'datetime';
    variant?: 'field' | 'popover';
    placeholder?: string;
    /** Override how the current value is displayed on the popover button. */
    displayValue?: string;
    presets?: readonly DatePreset[];
    clearable?: boolean;
  };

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

function DatePopover({
  ariaLabel,
  value,
  onChange,
  placeholder,
  displayValue,
  presets,
  clearable,
  disabled,
  ...inputProps
}: DateFieldProps) {
  const { t } = useTranslation();
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const { open, close, setOpen, triggerRef } = usePicker();
  const [draft, setDraft] = useState(value);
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
      setDraft(input.value);
    }
    if (input.reportValidity()) commit(input.value);
  };
  return (
    <PickerPopover
      id={id}
      role="dialog"
      label={ariaLabel}
      open={open && !disabled}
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
          aria-expanded={open && !disabled}
          aria-controls={open && !disabled ? id : undefined}
          aria-describedby={`${id}-value`}
          onClick={() => {
            setDraft(value);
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
        {!!presets?.length && (
          <div className={css.Presets}>
            {presets.map((preset) => (
              <KitButton key={preset.value} size="sm" onClick={() => apply(preset.value)}>
                {preset.label}
              </KitButton>
            ))}
          </div>
        )}
        <DateInput
          {...inputProps}
          ref={inputRef}
          ariaLabel={ariaLabel}
          value={draft}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229)
              return;
            event.preventDefault();
            apply();
          }}
        />
        <SheetActions>
          {clearable && <KitButton onClick={() => commit('')}>{t('sharedUi.kit.clear')}</KitButton>}
          <KitButton tone="primary" onClick={() => apply()}>
            {t('sharedUi.kit.apply')}
          </KitButton>
        </SheetActions>
      </div>
    </PickerPopover>
  );
}

export function DateField({
  variant = 'field',
  placeholder,
  displayValue,
  presets,
  clearable,
  onChange,
  ...props
}: DateFieldProps) {
  if (variant === 'popover')
    return (
      <DatePopover {...props} {...{ placeholder, displayValue, presets, clearable, onChange }} />
    );
  return <DateInput {...props} onChange={(event) => onChange(event.currentTarget.value)} />;
}
