import { useCallback, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import classNames from 'classnames';
import { Text } from 'folds';
import {
  isValidTagName,
  MAX_TAG_LENGTH,
  normalizeTagName,
} from '../../event-store/threads/threadTags';
import { isComposingKey } from '../../lib/keyboard';
import { MenuItem } from '../../ui/glass/GlassPrimitives';
import { moveMenuFocus } from '../../ui/glass/menuBehaviour';
import * as pickerCss from '../../ui/kit/Picker.css';
import { PickerPopover, usePicker } from '../../ui/kit/PickerPopover';
import { TextField } from '../../ui/kit/TextField';
import { ScrollableMenuRows } from '../../ui/ScrollableMenu.css';
import { useVerticalScrollFade } from '../../ui/useVerticalScrollFade';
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
  const inputRef = useRef<HTMLInputElement>(null);
  const focusOnOpen = useCallback(() => {
    const input = inputRef.current;
    input?.focus({ preventScroll: true });
    return !!input;
  }, []);
  const label = t('mindroomUi.threads.threadTagPicker.addTag');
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
      <ThreadTagOptions
        availableTags={availableTags}
        inputRef={inputRef}
        onAddTag={(tag) => {
          onAddTag(tag);
          popoverProps.close();
        }}
      />
    </PickerPopover>
  );
}

/** The filter and rows shared by the banner picker, the menu's Tags view and the tags dialog. */
export function ThreadTagOptions({
  availableTags,
  onAddTag,
  disabled,
  inputRef,
}: ThreadTagPickerProps & { inputRef: RefObject<HTMLInputElement | null> }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const normalizedQuery = normalizeTagName(query);
  const suggestions = normalizedQuery
    ? availableTags.filter((tag) => tag.includes(normalizedQuery))
    : availableTags;
  const canCreate = isValidTagName(normalizedQuery) && !availableTags.includes(normalizedQuery);
  const rowsRef = useRef<HTMLDivElement>(null);
  useVerticalScrollFade(
    rowsRef,
    Math.max(1, suggestions.length + Number(canCreate)),
    normalizedQuery
  );

  const choose = (tagName: string) => {
    if (disabled) return;
    setQuery('');
    onAddTag(tagName);
  };

  const renderTag = (tag: string, key?: string, text = tag) => (
    <MenuItem
      key={key}
      type="button"
      size="300"
      radii="300"
      className={pickerCss.Option}
      disabled={disabled}
      onClick={() => choose(tag)}
    >
      <Text size="T300" truncate>
        {text}
      </Text>
    </MenuItem>
  );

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
    <div className={css.Options}>
      <div className={pickerCss.Search}>
        <TextField
          ref={inputRef}
          ariaLabel={t('mindroomUi.threads.threadTagPicker.filterOrCreateTag')}
          placeholder={t('mindroomUi.threads.threadTagPicker.filterNew')}
          value={query}
          maxLength={MAX_TAG_LENGTH}
          disabled={disabled}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={handleKeyDown}
        />
      </div>
      <div ref={rowsRef} className={classNames(ScrollableMenuRows, pickerCss.Rows)}>
        {canCreate &&
          renderTag(
            normalizedQuery,
            undefined,
            t('mindroomUi.threads.threadTagPicker.createTag', { tag: normalizedQuery })
          )}
        {suggestions.map((tag) => renderTag(tag, tag))}
        {!canCreate && suggestions.length === 0 && (
          <Text size="T200" priority="300" className={pickerCss.Search}>
            {normalizedQuery
              ? t('mindroomUi.threads.threadTagPicker.noMatches')
              : t('mindroomUi.threads.threadTagPicker.typeToCreateATag')}
          </Text>
        )}
      </div>
    </div>
  );
}
