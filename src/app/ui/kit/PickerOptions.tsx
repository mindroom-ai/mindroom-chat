import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { Icon, Icons, Text } from 'folds';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { isComposingKey } from '../../lib/keyboard';
import { MenuItem } from '../glass/GlassPrimitives';
import { moveMenuFocus } from '../glass/menuBehaviour';
import { ScrollableMenuRows } from '../ScrollableMenu.css';
import { Description } from './Fields.css';
import { TextField } from './TextField';
import * as css from './Picker.css';

export type SelectOption = {
  value: string;
  label: string;
  icon?: ReactNode;
  detail?: string;
  badge?: ReactNode;
  critical?: boolean;
  disabled?: boolean;
};

export function focusPickerOption(
  menu: HTMLElement,
  key: string,
  locale: string,
  from?: Element | null
): boolean {
  const options = [
    ...menu.querySelectorAll<HTMLButtonElement>('button[data-picker-label]:enabled'),
  ];
  let next: HTMLButtonElement | undefined;
  if (key === 'ArrowDown') next = options[0];
  else if (key === 'ArrowUp') next = options.at(-1);
  else {
    const after = options.findIndex((option) => option === from) + 1;
    const needle = key.toLocaleLowerCase(locale);
    next = [...options.slice(after), ...options.slice(0, after)].find((option) =>
      option.dataset.pickerLabel?.trimStart().toLocaleLowerCase(locale).startsWith(needle)
    );
  }
  next?.focus();
  return !!next;
}

export function PickerOptions({
  options,
  searchable,
  selected,
  onChoose,
  multiple,
  onClear,
}: {
  options: readonly SelectOption[];
  searchable?: boolean;
  selected: (value: string) => boolean;
  onChoose: (value: string) => void;
  multiple?: boolean;
  onClear?: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [query, setQuery] = useState('');
  const needle = searchable ? query.trim().toLocaleLowerCase(i18n.language) : '';
  const matches = options.filter(({ label, detail }) =>
    `${label} ${detail ?? ''}`.toLocaleLowerCase(i18n.language).includes(needle)
  );
  const rowsRef = useRef<HTMLDivElement>(null);
  const rowCount = Math.max(1, matches.length) + Number(!!onClear);
  useLayoutEffect(() => {
    const rows = rowsRef.current;
    if (!rows) return undefined;
    const mark = () => {
      const { scrollTop, scrollHeight, clientHeight } = rows;
      // Allow for fractional layout and elastic scrolling at either edge.
      const max = scrollHeight - clientHeight;
      rows.toggleAttribute('data-more-start', max > 1 && scrollTop > 1);
      rows.toggleAttribute('data-more-end', max > 1 && max - scrollTop > 1);
    };
    mark();
    rows.addEventListener('scroll', mark, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(mark);
    observer?.observe(rows);
    Array.from(rows.children).forEach((row) => observer?.observe(row));
    return () => {
      rows.removeEventListener('scroll', mark);
      observer?.disconnect();
    };
  }, [rowCount, needle]);
  return (
    <>
      {searchable && (
        <div className={css.Search}>
          <TextField
            type="search"
            ariaLabel={t('sharedUi.kit.search')}
            placeholder={t('sharedUi.kit.search')}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              const menu = event.currentTarget.closest<HTMLElement>('[role="menu"]');
              if (
                menu &&
                !isComposingKey(event) &&
                (event.key === 'ArrowDown' || event.key === 'ArrowUp')
              ) {
                moveMenuFocus(
                  { ...event, target: menu, preventDefault: () => event.preventDefault() },
                  menu
                );
              }
            }}
          />
        </div>
      )}
      <div ref={rowsRef} className={classNames(ScrollableMenuRows, css.Rows)}>
        {matches.map(({ value, label, icon, detail, badge, critical, disabled }) => {
          const checked = selected(value);
          return (
            <MenuItem
              key={value}
              type="button"
              role={multiple ? 'menuitemcheckbox' : 'menuitemradio'}
              aria-checked={checked}
              data-picker-label={label}
              variant={critical ? 'Critical' : 'Surface'}
              fill={checked ? 'Soft' : 'None'}
              size="300"
              radii="300"
              className={css.Option}
              before={icon}
              after={checked ? <Icon src={Icons.Check} size="50" aria-hidden /> : undefined}
              disabled={disabled}
              onClick={() => onChoose(value)}
            >
              <span className={css.OptionText}>
                <Text size="T300" as="span">
                  {label}
                </Text>
                {detail && (
                  <Text size="T200" as="span" className={Description}>
                    {detail}
                  </Text>
                )}
              </span>
              {badge}
            </MenuItem>
          );
        })}
        {matches.length === 0 && (
          <Text role="status" size="T300" className={css.Search}>
            {t('sharedUi.kit.noOptions')}
          </Text>
        )}
        {onClear && (
          <MenuItem type="button" size="300" radii="300" className={css.Option} onClick={onClear}>
            {t('sharedUi.kit.clear')}
          </MenuItem>
        )}
      </div>
    </>
  );
}
