import { useCallback, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Text } from 'folds';
import { isValidTagName, normalizeTagName } from '../../event-store/threads/threadTags';
import { isComposingKey } from '../../lib/keyboard';
import { MenuItem } from '../../ui/glass/GlassPrimitives';
import { moveMenuFocus } from '../../ui/glass/menuBehaviour';
import * as pickerCss from '../../ui/kit/Picker.css';
import { PickerPopover, usePicker } from '../../ui/kit/PickerPopover';
import { TextField } from '../../ui/kit/TextField';
import { ScrollableMenuRows } from '../../ui/ScrollableMenu.css';
import * as css from './ThreadTagPicker.css';

type ThreadTagPickerProps = {
  /** Tags used elsewhere in the room, offered as suggestions. */
  availableTags: string[];
  onAddTag: (tagName: string) => void;
  disabled?: boolean;
};

/** The "+ tag" control: a filterable list of the room's tags that also creates new ones. */
export function ThreadTagPicker({ availableTags, onAddTag, disabled }: ThreadTagPickerProps) {
  const { t } = useTranslation();
  const { triggerProps, popoverProps, toggle } = usePicker('menu', disabled);
  const [query, setQuery] = useState('');
  if (!popoverProps.open && query) setQuery('');
  const inputRef = useRef<HTMLInputElement>(null);
  const focusOnOpen = useCallback(() => {
    // Opening + tag starts typing, including when opened from the phone's thread menu.
    const input = inputRef.current;
    input?.focus({ preventScroll: true });
    return !!input;
  }, []);

  const normalizedQuery = normalizeTagName(query);
  const suggestions = normalizedQuery
    ? availableTags.filter((tag) => tag.includes(normalizedQuery))
    : availableTags;
  const canCreate = isValidTagName(normalizedQuery) && !availableTags.includes(normalizedQuery);
  const label = t('mindroomUi.threads.threadTagPicker.addTag');

  const choose = (tagName: string) => {
    onAddTag(tagName);
    popoverProps.close();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.defaultPrevented || isComposingKey(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (canCreate) choose(normalizedQuery);
      else if (suggestions[0]) choose(suggestions[0]);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const menu = event.currentTarget.closest<HTMLElement>('[role="menu"]');
      if (menu) {
        moveMenuFocus(
          { ...event, target: menu, preventDefault: () => event.preventDefault() },
          menu
        );
      }
    }
  };

  return (
    <PickerPopover
      {...popoverProps}
      label={label}
      panelClassName={css.Popover}
      focusOnOpen={focusOnOpen}
      trigger={
        <button {...triggerProps} className={css.AddTag} aria-label={label} onClick={toggle}>
          {t('mindroomUi.threads.threadTagPicker.tag')}
        </button>
      }
    >
      <div className={pickerCss.Search}>
        <TextField
          className={css.SearchField}
          ref={inputRef}
          ariaLabel={t('mindroomUi.threads.threadTagPicker.filterOrCreateTag')}
          placeholder={t('mindroomUi.threads.threadTagPicker.filterNew')}
          value={query}
          maxLength={50}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={handleKeyDown}
        />
      </div>
      <div className={classNames(ScrollableMenuRows, pickerCss.Rows)}>
        {canCreate && (
          <MenuItem
            type="button"
            size="300"
            radii="300"
            className={pickerCss.Option}
            onClick={() => choose(normalizedQuery)}
          >
            <Text size="T300" truncate>
              {t('mindroomUi.threads.threadTagPicker.createTag', { tag: normalizedQuery })}
            </Text>
          </MenuItem>
        )}
        {suggestions.map((tag) => (
          <MenuItem
            key={tag}
            type="button"
            size="300"
            radii="300"
            className={pickerCss.Option}
            onClick={() => choose(tag)}
          >
            <Text size="T300" truncate>
              {tag}
            </Text>
          </MenuItem>
        ))}
        {!canCreate && suggestions.length === 0 && (
          <Text size="T200" priority="300" className={pickerCss.Search}>
            {normalizedQuery
              ? t('mindroomUi.threads.threadTagPicker.noMatches')
              : t('mindroomUi.threads.threadTagPicker.typeToCreateATag')}
          </Text>
        )}
      </div>
    </PickerPopover>
  );
}
