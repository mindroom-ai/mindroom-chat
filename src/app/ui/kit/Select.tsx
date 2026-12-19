import { type KeyboardEvent, useCallback, useRef } from 'react';
import { Icon, Icons } from 'folds';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { isComposingKey } from '../../lib/keyboard';
import { Inset } from './Fields.css';
import { focusPickerOption, PickerOptions, type SelectOption } from './PickerOptions';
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

const isUnmodified = (event: KeyboardEvent): boolean =>
  !event.defaultPrevented &&
  !event.altKey &&
  !event.ctrlKey &&
  !event.metaKey &&
  !isComposingKey(event);

const isTypeaheadKey = (event: KeyboardEvent): boolean => /^[\p{L}\p{N}]$/u.test(event.key);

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
  const { t, i18n } = useTranslation();
  const { triggerProps, popoverProps, toggle } = usePicker('menu', disabled);
  const { close, id, open } = popoverProps;
  const valueId = `${id}-value`;
  const selected = options.find((option) => option.value === value);
  const hasValue = Boolean(selected || value);
  // Keep the opener for this mount, including when React replays the focus effect.
  const openingKey = useRef<{ key: string; locale: string }>(undefined);
  const focusOnOpen = useCallback((menu: HTMLDivElement) => {
    const press = openingKey.current;
    return !!press && focusPickerOption(menu, press.key, press.locale);
  }, []);
  const commit = (next?: string) => {
    if (next === undefined && onClear) onClear();
    else onChange(next ?? '');
    close();
  };
  return (
    <PickerPopover
      {...popoverProps}
      label={ariaLabel}
      focusOnOpen={focusOnOpen}
      onKeyDown={(event) => {
        const menu = event.currentTarget;
        if (
          !searchable &&
          isUnmodified(event) &&
          isTypeaheadKey(event) &&
          menu.contains(event.target as Node) &&
          focusPickerOption(menu, event.key, i18n.language, menu.ownerDocument.activeElement)
        )
          event.preventDefault();
      }}
      trigger={
        // eslint-disable-next-line mindroom/no-raw-button -- The select trigger owns field chrome, value truncation and opening-key behavior.
        <button
          {...triggerProps}
          aria-label={ariaLabel}
          aria-describedby={valueId}
          className={classNames(
            css.Trigger,
            variant === 'field' && [Inset, css.FieldTrigger],
            size === 'sm' ? css.Small : css.Medium
          )}
          onClick={() => {
            openingKey.current = undefined;
            toggle();
          }}
          onKeyDown={(event) => {
            if (open || disabled || !isUnmodified(event)) return;
            const { key } = event;
            if (key !== 'ArrowDown' && key !== 'ArrowUp' && (searchable || !isTypeaheadKey(event)))
              return;
            event.preventDefault();
            openingKey.current = { key, locale: i18n.language };
            toggle();
          }}
        >
          {selected?.icon}
          <span id={valueId} className={css.Label}>
            {selected?.label ?? (value || placeholder || t('sharedUi.kit.choose'))}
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
        onClear={clearable && hasValue ? () => commit() : undefined}
      />
    </PickerPopover>
  );
}
