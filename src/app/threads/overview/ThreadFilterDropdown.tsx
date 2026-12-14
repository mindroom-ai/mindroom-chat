import { Fragment, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import classNames from 'classnames';
import { IconMinus } from '@tabler/icons-react';
import { Checkbox, config, Text, toRem } from 'folds';
import { useTranslation } from 'react-i18next';
import { iconSizeStyle } from '../../ui/iconSize';
import { TextField } from '../../ui/kit/TextField';
import { useVerticalScrollFade } from '../../ui/useVerticalScrollFade';
import * as css from './ThreadFilterDropdown.css';

/** The data attribute of one part of the `name` dropdown: `data-<name>-filter-<part>`. */
const dataPart = (name: string, part: string) => ({
  [`data-${name}-filter-${part}`]: 'true',
});

/** One checkable row of a filter dropdown. */
export type ThreadFilterOption = {
  id: string;
  /** Optional React key when the same `id` can appear under multiple groups. */
  key?: string;
  /** Overrides `optionAttribute` for this row (e.g. `data-subspace-option`). */
  rowAttribute?: string;
  rowValue?: string;
  checked: boolean;
  checkboxLabel?: string;
  /** Partial group selection: renders as indeterminate (`aria-checked="mixed"`). */
  indeterminate?: boolean;
  /** Checked to hide the threads it matches rather than to keep them. */
  excluded?: boolean;
  /** A separate action for rows that offer both inclusion and exclusion. */
  excludeButton?: { label: string; pressed: boolean; onToggle: () => void };
  /** Optional non-interactive section title before this row. */
  sectionLabel?: string;
  /** Logical indentation level (capped at 3) for nested items. */
  indent?: number;
  /** Renders the row as a subtle group header (bold name + top spacing). */
  groupHeader?: boolean;
  /** How many of the room's threads it matches; 0 shows no number. */
  count: number;
  /** What the row shows after its checkbox: a picture or color, the name, labels. */
  content: ReactNode;
};

export type ThreadFilterPanelProps = {
  /** Names the panel's data attributes: `data-<name>-filter-panel`, `-search`, `-list`. */
  name: string;
  /** The data attribute that carries each row's ID, such as `data-tag-option`. */
  optionAttribute: string;
  label?: string;
  searchLabel: string;
  noMatchLabel: string;
  /** The rows that match the search, in list order. Called only while the panel is open. */
  options: (query: string) => ThreadFilterOption[];
  onToggle: (id: string) => void;
};

/** A searchable checklist. Arrows move between rows, Enter toggles, and Escape clears search first. */
export function ThreadFilterPanel({
  name,
  optionAttribute,
  label,
  searchLabel,
  noMatchLabel,
  options,
  onToggle,
}: ThreadFilterPanelProps) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const clearQuery = () => setQuery('');
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (event.key === 'Enter' && target instanceof HTMLInputElement && target.type === 'checkbox') {
      event.preventDefault();
      target.click();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const list = listRef.current;
    const search = searchRef.current;
    if (!list || !search) return;
    const stops = [search, ...list.querySelectorAll<HTMLElement>('input, button')];
    const at = stops.indexOf(target);
    if (at < 0) return;
    event.preventDefault();
    const next = stops[(at + (event.key === 'ArrowDown' ? 1 : -1) + stops.length) % stops.length];
    next?.focus({ preventScroll: true });
    // Scroll only the list, for the same reason the search field opens without scrolling.
    const row = next?.closest(`.${css.OptionRow}, label`);
    if (!row) return;
    const shown = list.getBoundingClientRect();
    const box = row.getBoundingClientRect();
    if (box.top < shown.top) list.scrollTop -= shown.top - box.top;
    else if (box.bottom > shown.bottom) list.scrollTop += box.bottom - shown.bottom;
  };

  const rows = options(query);
  useVerticalScrollFade(listRef, rows.length, query);
  return (
    <div
      className={css.Panel}
      role={label ? 'group' : undefined}
      aria-label={label}
      onKeyDown={handleKeyDown}
      onMouseDown={(event) => {
        // Keep focus around the Clear slot so Safari does not close on blur.
        const { target } = event;
        if (
          target instanceof Element &&
          target !== searchRef.current &&
          searchRef.current?.parentElement?.contains(target)
        ) {
          event.preventDefault();
        }
      }}
      {...dataPart(name, 'panel')}
    >
      <TextField
        ref={searchRef}
        type="search"
        clear={query ? { label: t('commandPalette.clearSearch'), onClear: clearQuery } : undefined}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          // Escape first clears the search, then closes the panel.
          if (event.key === 'Escape' && query) {
            event.stopPropagation();
            clearQuery();
          }
        }}
        placeholder={searchLabel}
        ariaLabel={searchLabel}
        {...dataPart(name, 'search')}
      />
      <div
        ref={listRef}
        className={css.List}
        onMouseDown={(event) => event.preventDefault()}
        {...dataPart(name, 'list')}
      >
        {rows.map((option) => {
          const indent = Math.min(option.indent ?? 0, 3);
          const label = (
            <label
              className={classNames(
                css.Option,
                option.groupHeader && !option.excludeButton && css.OptionGroupHeader
              )}
              style={
                indent > 0
                  ? { paddingInlineStart: `calc(${config.space.S200} + ${toRem(indent * 16)})` }
                  : undefined
              }
              {...{ [option.rowAttribute ?? optionAttribute]: option.rowValue ?? option.id }}
            >
              <Checkbox
                ref={(el) => {
                  if (el) el.indeterminate = Boolean(option.indeterminate);
                }}
                className={option.indeterminate ? css.CheckboxIndeterminate : undefined}
                variant={option.excluded ? 'Critical' : 'Primary'}
                size="200"
                checked={option.checked}
                aria-label={option.checkboxLabel}
                aria-checked={option.indeterminate ? 'mixed' : option.checked}
                // folds leaves onChange out of its Checkbox type; the click toggles the choice.
                readOnly
                onClick={() => onToggle(option.id)}
              />
              {option.content}
              {option.count > 0 && (
                <Text as="span" size="T200" className={css.OptionCount} aria-hidden="true">
                  {option.count}
                </Text>
              )}
            </label>
          );
          const { excludeButton } = option;
          return (
            <Fragment key={option.key ?? option.id}>
              {option.sectionLabel && (
                <Text as="div" size="T200" className={css.SectionLabel}>
                  {option.sectionLabel}
                </Text>
              )}
              {excludeButton ? (
                <div
                  className={classNames(css.OptionRow, option.groupHeader && css.OptionGroupHeader)}
                >
                  {label}
                  <button
                    type="button"
                    className={css.ExcludeButton}
                    aria-label={excludeButton.label}
                    title={excludeButton.label}
                    aria-pressed={excludeButton.pressed}
                    onClick={excludeButton.onToggle}
                  >
                    <IconMinus style={iconSizeStyle(14)} stroke={2} aria-hidden="true" />
                  </button>
                </div>
              ) : (
                label
              )}
            </Fragment>
          );
        })}
        {rows.length === 0 && (
          <Text size="T200" className={css.Empty}>
            {noMatchLabel}
          </Text>
        )}
      </div>
    </div>
  );
}
