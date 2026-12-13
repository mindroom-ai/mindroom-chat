import { useId } from 'react';
import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { IconButton } from '../glass/GlassPrimitives';
import { TouchControl } from './Fields.css';
import { PickerOptions, type SelectOption } from './PickerOptions';
import { PickerPopover, usePicker } from './PickerPopover';
import * as css from './Picker.css';

export type MultiSelectProps = {
  ariaLabel: string;
  value: readonly string[];
  options: readonly SelectOption[];
  onChange: (value: string[]) => void;
  addLabel?: string;
  searchable?: boolean;
  disabled?: boolean;
};

export function MultiSelect({
  ariaLabel,
  value,
  options,
  onChange,
  addLabel,
  searchable = true,
  disabled,
}: MultiSelectProps) {
  const { t } = useTranslation();
  const id = useId();
  const { open, close, setOpen, triggerRef } = usePicker();
  const remove = (item: string) => onChange(value.filter((current) => current !== item));
  return (
    <div className={css.TokenList} role="group" aria-label={ariaLabel}>
      {value.map((item) => {
        const label = options.find((option) => option.value === item)?.label ?? item;
        return (
          <span key={item} className={css.Token}>
            <span className={css.Label}>{label}</span>
            {!disabled && (
              <IconButton
                type="button"
                size="300"
                radii="Pill"
                className={TouchControl}
                aria-label={t('sharedUi.kit.remove', { label })}
                onClick={() => {
                  remove(item);
                  triggerRef.current?.focus();
                }}
              >
                <Icon src={Icons.Cross} size="50" aria-hidden />
              </IconButton>
            )}
          </span>
        );
      })}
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
            aria-haspopup="menu"
            aria-expanded={open && !disabled}
            aria-controls={open && !disabled ? id : undefined}
            className={classNames(css.Trigger, css.Small)}
            onClick={() => setOpen(!open)}
          >
            {addLabel ?? t('sharedUi.kit.add')}
          </button>
        }
      >
        <PickerOptions
          options={options}
          searchable={searchable}
          selected={(item) => value.includes(item)}
          multiple
          onChoose={(item) => {
            if (value.includes(item)) remove(item);
            else onChange([...value, item]);
          }}
        />
      </PickerPopover>
    </div>
  );
}
