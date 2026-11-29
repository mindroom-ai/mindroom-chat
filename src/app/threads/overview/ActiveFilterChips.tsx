import { IconX } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { Text } from 'folds';
import {
  createDefaultRoomThreadFilterState,
  THREAD_FILTER_KEYS,
  removeTagFilter,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { toggleThreadPerson } from '../../event-store/threads/threadPeopleFilter';
import { useThreadTimeLabels } from './ThreadTimeFilter';
import {
  visibilityOptions,
  type RoomsFacet,
  type ThreadFilterView,
  type UpdateThreadFilters,
} from './threadFilterFacets';
import * as shared from './ThreadFilterDropdown.css';
import * as css from './ActiveFilterChips.css';

export function ActiveFilterChips({
  state,
  view,
  grouped,
  roomsFacet,
  personLabels,
  onUpdate,
  onClear,
}: {
  state: ThreadFilterState;
  view: ThreadFilterView;
  grouped: boolean;
  roomsFacet?: RoomsFacet;
  personLabels?: ReadonlyMap<string, string>;
  onUpdate: UpdateThreadFilters;
  onClear: () => void;
}) {
  const { t } = useTranslation();
  const timeLabels = useThreadTimeLabels();
  const defaults = createDefaultRoomThreadFilterState(view);
  const chips: { key: string; label: string; remove: () => void }[] = [];
  const add = (
    key: string,
    label: string,
    update: (prev: ThreadFilterState) => ThreadFilterState
  ) => chips.push({ key, label, remove: () => onUpdate(update) });

  roomsFacet?.labels.forEach((value, id) =>
    chips.push({
      key: `room:${id}`,
      label: t('threadFilter.roomChip', { value }),
      remove: () => roomsFacet.onRemove(id),
    })
  );
  state.people?.forEach((id) =>
    add(
      `person:${id}`,
      t('threadFilter.personChip', { value: personLabels?.get(id) ?? id }),
      (prev) => ({
        ...prev,
        people: prev.people?.includes(id) ? toggleThreadPerson(prev.people, id) : prev.people,
      })
    )
  );
  state.tags.forEach((status, tag) => {
    if (status !== 'any')
      add(
        `tag:${tag}`,
        t(status === 'exclude' ? 'threadFilter.excludedTagChip' : 'threadFilter.tagChip', {
          value: tag,
        }),
        (prev) => removeTagFilter(prev, tag)
      );
  });
  if (state.time)
    add('time', t('threadFilter.timeChip', { value: timeLabels.long(state.time) }), (prev) => ({
      ...prev,
      time: undefined,
    }));
  if (state.freeText)
    add('search', t('threadFilter.searchChip', { value: state.freeText }), (prev) => ({
      ...prev,
      freeText: '',
    }));
  if (state.unsupportedQuery)
    add(
      'unsupported',
      t('threadFilter.unsupportedChip', { value: state.unsupportedQuery }),
      (prev) => ({ ...prev, unsupportedQuery: '' })
    );
  const options = visibilityOptions(view, grouped);
  THREAD_FILTER_KEYS.forEach((key) => {
    const current = state[key];
    const shown =
      state.statusMode === 'and'
        ? options.find((option) => option.key === key && option.on === current)
        : undefined;
    if (current === defaults[key]) return;
    if (
      grouped &&
      view === 'compact' &&
      (key === 'resolved' || key === 'snoozed') &&
      current !== 'include'
    )
      return;
    const status =
      key === 'resolved'
        ? t('thread.workflow.done')
        : key === 'streaming'
          ? t('thread.workflow.working')
          : t(`thread.status.${key}`);
    const label = shown
      ? t(shown.label)
      : key === 'unread' && current === 'exclude'
        ? t('threadFilter.readOnly')
        : current === 'any'
          ? t(key === 'resolved' ? 'threadFilter.includeDone' : 'threadFilter.includeSnoozed')
          : t(
              current === 'include' ? 'threadFilter.statusChip' : 'threadFilter.excludedStatusChip',
              { value: status }
            );
    add(key, label, (prev) => ({ ...prev, [key]: defaults[key] }));
  });
  if (!chips.length) return null;

  return (
    <div
      className={css.Row}
      data-active-filter-chips="true"
      role="group"
      aria-label={t('threadFilter.activeFilters')}
    >
      {chips.map(({ key, label, remove }) => (
        <button
          key={key}
          type="button"
          className={css.Chip}
          aria-label={t('threadFilter.removeChip', { value: label })}
          onClick={(event) => {
            const row = event.currentTarget.parentElement;
            const next = event.currentTarget.nextElementSibling;
            // The last chip and Clear both disappear together.
            if (chips.length === 1)
              row?.parentElement?.querySelector<HTMLElement>('[data-filters-button]')?.focus();
            else if (next instanceof HTMLElement) next.focus();
            remove();
          }}
        >
          <Text size="T200" truncate>
            {label}
          </Text>
          <IconX size={13} aria-hidden="true" />
        </button>
      ))}
      <button
        type="button"
        className={shared.Clear}
        onClick={(event) => {
          event.currentTarget.parentElement?.parentElement
            ?.querySelector<HTMLElement>('[data-filters-button]')
            ?.focus();
          onClear();
        }}
      >
        {t('thread.filters.clear')}
      </button>
    </div>
  );
}
