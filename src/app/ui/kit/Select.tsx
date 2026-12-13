import { useId } from 'react';
import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Inset } from './Fields.css';
import { PickerOptions, type SelectOption } from './PickerOptions';
import { PickerPopover, usePicker } from './PickerPopover';
import * as css from './Picker.css';

export type { SelectOption } from './PickerOptions';
export type SelectProps = {
  ariaLabel: string;
  value?: string;
  onChange: (value: string) => void;
  options: readonly SelectOption[];
  placeholder?: string;
  variant?: 'field' | 'ghost';
  size?: 'sm' | 'md';
  searchable?: boolean;
  disabled?: boolean;
  clearable?: boolean;
  onClear?: () => void;
};

export function Select({
  ariaLabel,
  value,
  onChange,
  options,
  placeholder,
  variant = 'field',
  size = 'md',
  searchable,
  disabled,
  clearable,
  onClear,
}: SelectProps) {
  const { t } = useTranslation();
  const id = useId();
  const { triggerRef, open, setOpen, close } = usePicker();
  const selected = options.find((option) => option.value === value);
  const change = (next: string) => {
    onChange(next);
    close();
  };
  return (
    <PickerPopover
      id={id}
      role="menu"
      label={ariaLabel}
      open={open && !disabled}
      close={close}
      triggerRef={triggerRef}
      trigger={
        <button
          type="button"
          ref={triggerRef}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-haspopup="menu"
          aria-expanded={open && !disabled}
          aria-controls={open && !disabled ? id : undefined}
          aria-describedby={`${id}-value`}
          className={classNames(
            css.Trigger,
            variant === 'field' && [Inset, css.FieldTrigger],
            size === 'sm' ? css.Small : css.Medium
          )}
          onClick={() => setOpen(!open)}
        >
          {selected?.icon}
          <span id={`${id}-value`} className={css.Label}>
            {selected?.label ?? placeholder ?? t('sharedUi.kit.choose')}
          </span>
          <Icon src={Icons.ChevronBottom} size="50" aria-hidden />
        </button>
      }
    >
      <PickerOptions
        options={options}
        searchable={searchable}
        selected={(item) => item === value}
        onChoose={change}
        onClear={
          clearable && value !== undefined
            ? () => {
                if (onClear) onClear();
                else onChange('');
                close();
              }
            : undefined
        }
      />
    </PickerPopover>
  );
}
