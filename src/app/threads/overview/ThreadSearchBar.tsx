import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type Ref,
} from 'react';
import { Icon, Icons, Text, Tooltip, toRem } from 'folds';
import classNames from 'classnames';
import { useTranslation } from 'react-i18next';
import { useComposingCheck } from '../../lib/hooks/useComposingCheck';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { hasOpenOverlay } from '../../lib/openOverlay';
import { TooltipProvider } from '../../ui/directional';
import { iconSizeStyle } from '../../ui/iconSize';
import { TextField } from '../../ui/kit/TextField';
import { threadFilterFreeTextSpan } from '../../event-store/threads/threadFilterDsl';
import { isComposingKey } from '../../shortcuts/shortcuts';
import * as css from './RoomThreadOverview.css';
import { useFilterIconGesture } from './useFilterIconGesture';

export type ThreadSearchBarHandle = {
  openAndFocus: () => void;
  close: () => void;
};

export function ThreadSearchBar({
  ref,
  crossRoomDsl,
  hasMindroomAgents,
  searchQuery,
  filtering,
  hasUnsupportedQuery = false,
  temporarilyRevealed = false,
  onSearchQueryChange,
  onSubmit,
  onEscape,
  onToggleCollapse,
}: {
  ref?: Ref<ThreadSearchBarHandle>;
  onSubmit?: (draft: string) => void;
  onEscape?: (draft: string) => void;
  onToggleCollapse?: () => void;
  crossRoomDsl: boolean;
  hasMindroomAgents?: boolean;
  searchQuery: string;
  /** Pin the field for active filters that only the search can express here. */
  filtering: boolean;
  /** Highlight unsupported terms without pinning the field. */
  hasUnsupportedQuery?: boolean;
  temporarilyRevealed?: boolean;
  onSearchQueryChange: (query: string) => void;
}) {
  const { t } = useTranslation();
  const composing = useComposingCheck();
  const { bind } = useFilterIconGesture();
  const [expanded, setExpanded] = useState(false);
  // A temporary Find still closes the whole toolbar, even if its query is active.
  const shownByFilter = filtering && !temporarilyRevealed;
  const visible = expanded || shownByFilter;
  const inputRef = useRef<HTMLInputElement>(null);

  const containerRef = useRef<HTMLDivElement>(null);
  const selectOnMount = useRef(false);
  const focusDraft = useCallback(
    (input: HTMLInputElement) => {
      input.focus();
      if (!crossRoomDsl && !hasMindroomAgents) {
        input.select();
        return;
      }
      const { value } = input;
      const span = threadFilterFreeTextSpan(value, {
        crossRoom: crossRoomDsl,
        agentFilters: hasMindroomAgents,
      });
      if (span) input.setSelectionRange(...span);
      else if (value && /\S$/.test(value)) {
        onSearchQueryChange(`${value} `);
        input.setRangeText(' ', value.length, value.length, 'end');
      } else input.setSelectionRange(value.length, value.length);
    },
    [crossRoomDsl, hasMindroomAgents, onSearchQueryChange]
  );
  const openAndFocus = useCallback(() => {
    if (inputRef.current) {
      focusDraft(inputRef.current);
    } else {
      selectOnMount.current = true;
      setExpanded(true);
    }
  }, [focusDraft]);
  useImperativeHandle(ref, () => ({ openAndFocus, close: () => setExpanded(false) }), [
    openAndFocus,
  ]);
  const focusDraftRef = useLatestRef(focusDraft);
  useLayoutEffect(() => {
    if (!expanded || !inputRef.current) return;
    if (selectOnMount.current) focusDraftRef.current(inputRef.current);
    else inputRef.current.focus();
    selectOnMount.current = false;
  }, [expanded, focusDraftRef]);

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.defaultPrevented || isComposingKey(e.nativeEvent)) return;
    if (e.key === 'Enter') {
      if (composing(e.nativeEvent)) return;
      e.preventDefault();
      onSubmit?.(e.currentTarget.value);
    } else if (e.key === 'Escape' && !hasOpenOverlay()) {
      e.preventDefault();
      e.stopPropagation();
      e.nativeEvent.stopImmediatePropagation();
      const draft = e.currentTarget.value;
      setExpanded(false);
      onEscape?.(draft);
      if (e.currentTarget === e.currentTarget.ownerDocument.activeElement) {
        containerRef.current
          ?.querySelector<HTMLButtonElement>('[data-search-toggle]')
          ?.focus({ preventScroll: true });
      }
    }
  };

  return (
    <div
      ref={containerRef}
      className={css.SearchContainer}
      data-search-bar="true"
      data-expanded={visible}
    >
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
          // eslint-disable-next-line mindroom/no-raw-button -- Search keeps its toolbar touch reach and press face while revealing the adjacent field.
          <button
            {...bind(() => {
              if (shownByFilter) {
                inputRef.current?.focus();
                return;
              }
              setExpanded(!expanded);
              if (expanded) onToggleCollapse?.();
            }, triggerRef)}
            type="button"
            className={classNames(
              css.InfoButton,
              (filtering || hasUnsupportedQuery) && css.SearchButtonFiltering
            )}
            aria-label={t('mindroomUi.threads.roomThreadOverview.searchThreads')}
            aria-expanded={visible}
            data-search-toggle="true"
          >
            <span className={css.ButtonFace}>
              <Icon
                src={Icons.Search}
                size="Inherit"
                style={iconSizeStyle(14)}
                aria-hidden="true"
                data-icon-motion="search"
              />
            </span>
          </button>
        )}
      </TooltipProvider>
      {visible && (
        <TextField
          ref={inputRef}
          type="text"
          className={css.SearchInput}
          value={searchQuery}
          clear={
            searchQuery.length > 0
              ? { label: t('commandPalette.clearSearch'), onClear: () => onSearchQueryChange('') }
              : undefined
          }
          // Once focused, keep the field open while the query is edited through empty.
          onFocus={() => setExpanded(true)}
          onChange={(e) => onSearchQueryChange(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={
            crossRoomDsl
              ? t('allThreads.searchPlaceholder')
              : t('mindroomUi.threads.roomThreadOverview.searchThreads2')
          }
          ariaLabel={t('mindroomUi.threads.roomThreadOverview.searchThreads')}
          data-search-input="true"
        />
      )}
    </div>
  );
}
