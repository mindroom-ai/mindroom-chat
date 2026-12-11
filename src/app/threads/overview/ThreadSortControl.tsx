import { Text, Tooltip, toRem } from 'folds';
import { mergeRefs } from 'react-aria/mergeRefs';
import { useTranslation } from 'react-i18next';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { TooltipProvider } from '../../ui/directional';
import { iconSizeStyle } from '../../ui/iconSize';
import * as css from './RoomThreadOverview.css';
import { useFilterIconGesture } from './useFilterIconGesture';

export function ThreadSortControl({
  state,
  onChange,
}: {
  state: ThreadFilterState;
  onChange: () => void;
}) {
  const { t } = useTranslation();
  const natural = state.sortBy === 'natural';
  const variant = natural
    ? 'sort-natural'
    : state.sortDirection === 'asc'
      ? 'sort-asc'
      : 'sort-desc';
  const gesture = useFilterIconGesture({ variant })(onChange);
  // Keep the artwork and its travel in sync until the gesture ends, not the sort itself.
  const icon = gesture['data-icon-gesture'] ?? variant;
  const list = icon === 'sort-natural';
  const ascending = icon === 'sort-asc';
  const sortLabel = natural
    ? t('mindroomUi.threads.roomThreadOverview.natural')
    : t('mindroomUi.threads.roomThreadOverview.lastReply');

  return (
    <TooltipProvider
      position="Bottom"
      align="Center"
      tooltip={
        <Tooltip style={{ maxWidth: toRem(220) }}>
          <Text size="T200">{sortLabel}</Text>
        </Tooltip>
      }
    >
      {(triggerRef) => (
        <button
          {...gesture}
          ref={mergeRefs<HTMLButtonElement>(triggerRef, gesture.ref)}
          type="button"
          className={css.SortButton}
          aria-label={sortLabel}
          data-sort-by={state.sortBy}
          data-sort-direction={state.sortDirection}
        >
          <span className={css.ButtonFace}>
            <span className={css.TightTriggerLabel}>
              <Text as="span" size="T200">
                {sortLabel}
              </Text>
            </span>
            <svg
              className={list ? css.TightTriggerIcon : undefined}
              data-icon-motion={list ? 'list' : 'sort'}
              viewBox="0 0 24 24"
              style={iconSizeStyle(14)}
              fill="none"
              stroke="currentColor"
              strokeWidth={1.8}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d={list ? 'M9 6h11' : ascending ? 'M4 6h7' : 'M4 6h9'} />
              <path d={list ? 'M9 12h11' : 'M4 12h7'} />
              <path d={list ? 'M9 18h11' : ascending ? 'M4 18h9' : 'M4 18h7'} />
              <path d={list ? 'M5 6v.01' : ascending ? 'M15 9l3 -3l3 3' : 'M15 15l3 3l3 -3'} />
              <path d={list ? 'M5 12v.01' : 'M18 6v12'} />
              {list && <path d="M5 18v.01" />}
            </svg>
          </span>
        </button>
      )}
    </TooltipProvider>
  );
}
