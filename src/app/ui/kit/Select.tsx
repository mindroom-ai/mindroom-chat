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
  const { triggerProps, popoverProps, toggle } = usePicker('menu', disabled);
  const { close, id } = popoverProps;
  const valueId = `${id}-value`;
  const selected = options.find((option) => option.value === value);
  const commit = (next?: string) => {
    if (next === undefined && onClear) onClear();
    else onChange(next ?? '');
    close();
  };
  return (
    <PickerPopover
      {...popoverProps}
      label={ariaLabel}
      trigger={
        <button
          {...triggerProps}
          aria-label={ariaLabel}
          aria-describedby={valueId}
          className={classNames(
            css.Trigger,
            variant === 'field' && [Inset, css.FieldTrigger],
            size === 'sm' ? css.Small : css.Medium
          )}
          onClick={toggle}
        >
          {selected?.icon}
          <span id={valueId} className={css.Label}>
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
        onChoose={commit}
        onClear={clearable && selected ? () => commit() : undefined}
      />
    </PickerPopover>
  );
}
