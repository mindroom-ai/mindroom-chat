import { Text, Tooltip, toRem } from 'folds';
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
  const ascending = state.sortDirection === 'asc';
  // The arrow artwork follows the current sort, while its travel follows the gesture's start.
  const gesture = useFilterIconGesture({ variant: ascending ? 'sort-asc' : 'sort-desc' });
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
          {...gesture(onChange, triggerRef)}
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
            {/* Keep the paths mounted so changing direction does not restart their animation. */}
            <svg
              className={natural ? css.TightTriggerIcon : undefined}
              data-icon-motion={natural ? 'list' : 'sort'}
              viewBox="0 0 24 24"
              style={iconSizeStyle(14)}
              fill="none"
              stroke="currentColor"
              strokeWidth={1.8}
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d={natural ? 'M9 6h11' : ascending ? 'M4 6h7' : 'M4 6h9'} />
              <path d={natural ? 'M9 12h11' : 'M4 12h7'} />
              <path d={natural ? 'M9 18h11' : ascending ? 'M4 18h9' : 'M4 18h7'} />
              <path d={natural ? 'M5 6v.01' : ascending ? 'M15 9l3 -3l3 3' : 'M15 15l3 3l3 -3'} />
              <path d={natural ? 'M5 12v.01' : 'M18 6v12'} />
              {natural && <path d="M5 18v.01" />}
            </svg>
          </span>
        </button>
      )}
    </TooltipProvider>
  );
}
