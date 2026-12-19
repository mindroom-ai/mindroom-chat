import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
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
  const { triggerProps, popoverProps, toggle } = usePicker('menu', disabled);
  const remove = (item: string) => onChange(value.filter((current) => current !== item));
  return (
    <div className={css.TokenList} role="group" aria-label={ariaLabel}>
      {value.map((item) => {
        const option = options.find((entry) => entry.value === item);
        const label = option?.label ?? item;
        return (
          <span key={item} className={css.Token}>
            <span className={css.Label}>{label}</span>
            {!disabled && !option?.disabled && (
              // eslint-disable-next-line mindroom/no-raw-button -- Removing a token restores focus to Add without growing the token hit area.
              <button
                type="button"
                className={css.TokenRemove}
                aria-label={t('sharedUi.kit.remove', { label })}
                onClick={() => {
                  remove(item);
                  triggerProps.ref.current?.focus();
                }}
              >
                <Icon src={Icons.Cross} size="50" aria-hidden />
              </button>
            )}
          </span>
        );
      })}
      <PickerPopover
        {...popoverProps}
        label={ariaLabel}
        trigger={
          // eslint-disable-next-line mindroom/no-raw-button -- Add is the picker opener within the multi-select field's token lane.
          <button {...triggerProps} className={css.AddToken} onClick={toggle}>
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
