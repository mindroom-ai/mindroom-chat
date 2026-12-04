import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type Ref,
} from 'react';
import { IconSearch } from '@tabler/icons-react';
import { Text, Tooltip, toRem } from 'folds';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { TooltipProvider } from '../../ui/directional';
import { iconSizeStyle } from '../../ui/iconSize';
import { isComposingKey } from '../../shortcuts/shortcuts';
import * as css from './RoomThreadOverview.css';

export type ThreadSearchBarHandle = { openAndFocus: () => void; isOpen: () => boolean };

export function ThreadSearchBar({
  ref,
  crossRoomDsl,
  searchQuery,
  filtering,
  onSearchQueryChange,
  onSubmit,
  onEscape,
}: {
  ref?: Ref<ThreadSearchBarHandle>;
  onSubmit?: (draft: string) => void;
  onEscape?: (draft: string) => void;
  crossRoomDsl: boolean;
  searchQuery: string;
  /** The query filters by something no other control shows, so the button lights up. */
  filtering: boolean;
  onSearchQueryChange: (query: string) => void;
}) {
  const { t } = useTranslation();
  // Collapsed until asked for, even while a query filters; the button then shows that it does.
  const [expanded, setExpanded] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const selectOnMount = useRef(false);
  const openAndFocus = useCallback(() => {
    if (inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    } else {
      selectOnMount.current = true;
      setExpanded(true);
    }
  }, []);
  useImperativeHandle(ref, () => ({ openAndFocus, isOpen: () => expanded }), [
    expanded,
    openAndFocus,
  ]);
  useLayoutEffect(() => {
    if (!expanded) return;
    inputRef.current?.focus();
    if (selectOnMount.current) inputRef.current?.select();
    selectOnMount.current = false;
  }, [expanded]);

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.defaultPrevented || isComposingKey(e.nativeEvent)) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      onSubmit?.(e.currentTarget.value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopImmediatePropagation();
      const draft = e.currentTarget.value;
      setExpanded(false);
      containerRef.current?.querySelector('button')?.focus({ preventScroll: true });
      onEscape?.(draft);
    }
  };

  return (
    <div ref={containerRef} className={css.SearchContainer} data-search-bar="true">
      <TooltipProvider
        position="Bottom"
        align="Center"
        tooltip={
          <Tooltip style={{ maxWidth: toRem(160) }}>
            <Text size="T200">{t('mindroomUi.threads.roomThreadOverview.searchThreads')}</Text>
          </Tooltip>
        }
      >
        {(triggerRef) => (
          <button
            ref={triggerRef}
            type="button"
            className={classNames(css.InfoButton, filtering && css.SearchButtonFiltering)}
            onClick={() => setExpanded(!expanded)}
            aria-label={t('mindroomUi.threads.roomThreadOverview.searchThreads')}
            aria-expanded={expanded}
            data-search-toggle="true"
          >
            <IconSearch style={iconSizeStyle(14)} stroke={1.8} aria-hidden="true" />
          </button>
        )}
      </TooltipProvider>
      {expanded && (
        <input
          ref={inputRef}
          type="text"
          className={css.SearchInput}
          value={searchQuery}
          onChange={(e) => onSearchQueryChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={
            crossRoomDsl
              ? t('allThreads.searchPlaceholder')
              : t('mindroomUi.threads.roomThreadOverview.searchThreads2')
          }
          aria-label={t('mindroomUi.threads.roomThreadOverview.searchThreads')}
          data-search-input="true"
        />
      )}
    </div>
  );
}
