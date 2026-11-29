import type { MouseEvent, ReactNode } from 'react';
import { IconPlus, IconStarFilled, IconX } from '@tabler/icons-react';
import { useTranslation } from 'react-i18next';
import { Text } from 'folds';
import {
  createDefaultRoomThreadFilterState,
  isIgnoredFilterActive,
  THREAD_FILTER_KEYS,
  removeTagFilter,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import type { SavedThreadView } from '../../event-store/threads/savedThreadViews';
import { isRestrictedTriState } from '../../event-store/threads/threadCrossRoomFilters';
import { serializeThreadTextTerm } from '../../event-store/threads/threadFilterDsl';
import { getScopeRuleChips, removeScopeRule } from '../../event-store/threads/threadFilterScope';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { toggleThreadPerson } from '../../event-store/threads/threadPeopleFilter';
import { localDigits } from '../../lib/localDigits';
import { tagColor } from '../tags/threadTagColor';
import { useThreadTimeLabels } from './ThreadTimeFilter';
import {
  isLiftedVisibility,
  visibilityChipLabel,
  type FilterFacetId,
  type RoomsFacet,
  type ThreadFilterView,
  type UpdateThreadFilters,
} from './threadFilterFacets';
import * as shared from './ThreadFilterDropdown.css';
import * as css from './ActiveFilterChips.css';

type Chip = {
  key: string;
  label: string;
  ariaLabel?: string;
  icon?: ReactNode;
  facet?: FilterFacetId;
  remove: () => void;
};

const removeWithFocus = (remove: () => void) => (event: MouseEvent<HTMLButtonElement>) => {
  const button = event.currentTarget;
  const row = button.closest('[data-active-filter-chips]');
  const next = button
    .closest('[data-active-filter-chip]')
    ?.nextElementSibling?.querySelector('button');
  (next ?? row?.parentElement?.querySelector<HTMLElement>('[data-filters-button]'))?.focus();
  remove();
};

export function ActiveFilterChips({
  state,
  view,
  grouped,
  roomsFacet,
  personLabels,
  matchedSavedView,
  onOpenFacet,
  onSaveFilter,
  canOpenPeopleFacet,
  canOpenRoomsFacet,
  onUpdate,
  onClear,
}: {
  state: ThreadFilterState;
  view: ThreadFilterView;
  grouped: boolean;
  roomsFacet?: RoomsFacet | undefined;
  personLabels?: ReadonlyMap<string, string> | undefined;
  matchedSavedView?: SavedThreadView | undefined;
  onOpenFacet?: ((facet: FilterFacetId, options?: { focusSave?: boolean }) => void) | undefined;
  onSaveFilter?: (() => void) | undefined;
  canOpenPeopleFacet?: boolean | undefined;
  canOpenRoomsFacet?: boolean | undefined;
  onUpdate: UpdateThreadFilters;
  onClear: () => void;
}) {
  const { t, i18n } = useTranslation();
  const timeLabels = useThreadTimeLabels();
  const defaults = createDefaultRoomThreadFilterState(view);
  const chips: Chip[] = [];
  const reset = (key: keyof ThreadFilterState) => (prev: ThreadFilterState) => ({
    ...prev,
    [key]: defaults[key],
  });
  const add = (
    key: string,
    label: string,
    update: Parameters<UpdateThreadFilters>[0],
    options?: Pick<Chip, 'facet' | 'ariaLabel' | 'icon'>
  ) => chips.push({ key, label, remove: () => onUpdate(update), ...options });
  const addGroup = (
    facet: FilterFacetId,
    label: string,
    count: number,
    update: Parameters<UpdateThreadFilters>[0]
  ) =>
    add(
      facet,
      t('threadFilter.activeCount', { label, number: localDigits(String(count), i18n.language) }),
      update,
      { facet }
    );

  const rules = getScopeRuleChips(state.scope);
  if (rules.length > 1) {
    addGroup('rooms', t('spaceThreads.roomFilter.label'), rules.length, reset('scope'));
  } else if (rules[0]) {
    const { id, mode } = rules[0];
    const name = revealDirectionControls(
      roomsFacet?.labels.get(id) ?? id.slice(id.indexOf(':') + 1)
    );
    const ariaLabel = t(
      mode === 'include' ? 'allThreads.scope.include' : 'allThreads.scope.exclude',
      { name }
    );
    add(
      'rooms',
      mode === 'include' ? name : ariaLabel,
      (prev) => ({ ...prev, scope: removeScopeRule(prev.scope, mode, id) }),
      {
        facet: 'rooms',
        ariaLabel,
      }
    );
  }
  if (isRestrictedTriState(state.waiting)) {
    const label = t('allThreads.views.waitingOnMe');
    add(
      'waiting',
      state.waiting === 'include' ? label : t('allThreads.scope.exclude', { name: label }),
      reset('waiting')
    );
  }
  if (isRestrictedTriState(state.dm)) {
    const label = t('featureUi.homeNav.directMessages');
    add(
      'dm',
      state.dm === 'include' ? label : t('allThreads.scope.exclude', { name: label }),
      reset('dm')
    );
  }
  if (isRestrictedTriState(state.agent)) {
    add(
      'agent',
      t(state.agent === 'include' ? 'allThreads.views.agentsOnly' : 'allThreads.views.humansOnly'),
      reset('agent')
    );
  }
  for (const [field, token] of [
    ['inTerms', 'in'],
    ['fromTerms', 'from'],
  ] as const) {
    for (const term of state[field] ?? []) {
      const key = serializeThreadTextTerm(token, term);
      add(key, revealDirectionControls(key), (prev) => {
        const terms = prev[field]?.filter(
          ({ value }) => value.toLowerCase() !== term.value.toLowerCase()
        );
        return { ...prev, [field]: terms?.length ? terms : undefined };
      });
    }
  }
  const [person] = state.people ?? [];
  if (state.people && state.people.length > 1) {
    addGroup(
      'people',
      t('mindroomUi.threads.threadPeopleFilter.label'),
      state.people.length,
      reset('people')
    );
  } else if (person) {
    const label = revealDirectionControls(personLabels?.get(person) ?? person);
    add(
      'people',
      label,
      (prev) => ({
        ...prev,
        people: prev.people?.includes(person)
          ? toggleThreadPerson(prev.people, person)
          : prev.people,
      }),
      { facet: 'people', ariaLabel: t('threadFilter.personChip', { value: label }) }
    );
  }
  const tags = [...state.tags].filter(([, status]) => status !== 'any');
  if (tags.length > 1) {
    addGroup('tags', t('mindroomUi.threads.threadTagFilter.label'), tags.length, (prev) => ({
      ...prev,
      tags: new Map(),
    }));
  } else if (tags[0]) {
    const [tag, status] = tags[0];
    const value = revealDirectionControls(tag);
    const ariaLabel = t(
      status === 'exclude' ? 'threadFilter.excludedTagChip' : 'threadFilter.tagChip',
      { value }
    );
    add('tags', status === 'exclude' ? ariaLabel : value, (prev) => removeTagFilter(prev, tag), {
      facet: 'tags',
      ariaLabel,
      icon: (
        <span
          className={shared.Swatch}
          style={{ backgroundColor: tagColor(tag) }}
          aria-hidden="true"
        />
      ),
    });
  }
  if (state.time)
    add('time', t('threadFilter.timeChip', { value: timeLabels.long(state.time) }), reset('time'));
  if (state.freeText)
    add(
      'search',
      t('threadFilter.searchChip', { value: revealDirectionControls(state.freeText) }),
      reset('freeText')
    );
  if (state.unsupportedQuery)
    add(
      'unsupported',
      t('threadFilter.unsupportedChip', { value: revealDirectionControls(state.unsupportedQuery) }),
      reset('unsupportedQuery')
    );
  if (isIgnoredFilterActive(state)) {
    add(
      'ignored',
      t(state.ignored === 'include' ? 'threadFilters.onlyIgnored' : 'threadFilters.showIgnored'),
      (prev) => ({ ...prev, ignored: 'exclude' }),
      { facet: 'visibility' }
    );
  }
  THREAD_FILTER_KEYS.forEach((key) => {
    const current = state[key];
    if (current === defaults[key] || isLiftedVisibility(key, current, grouped)) return;
    const labelKey = visibilityChipLabel(key, current);
    const label = labelKey
      ? t(labelKey)
      : current === 'include'
        ? t(`thread.status.${key}`)
        : t('threadFilter.excludedStatusChip', { value: t(`thread.status.${key}`) });
    add(
      key,
      label,
      (prev) => {
        const next = { ...prev, [key]: defaults[key] };
        if (
          next.statusMode === 'or' &&
          THREAD_FILTER_KEYS.filter((status) => next[status] === 'include').length < 2
        ) {
          next.statusMode = 'and';
        }
        return next;
      },
      { facet: 'visibility' }
    );
  });
  const visibleChips: Chip[] = matchedSavedView
    ? [
        {
          key: 'saved',
          label: revealDirectionControls(matchedSavedView.name),
          icon: <IconStarFilled size={13} aria-hidden="true" />,
          facet: 'saved',
          remove: onClear,
        },
      ]
    : chips;
  if (!visibleChips.length && !onSaveFilter) return null;

  return (
    <div
      className={css.Row}
      data-active-filter-chips="true"
      role="group"
      aria-label={t('threadFilter.activeFilters')}
    >
      {visibleChips.map(({ key, label, ariaLabel, facet, icon, remove }) => {
        const canOpen =
          facet &&
          onOpenFacet &&
          (facet !== 'rooms' || canOpenRoomsFacet) &&
          (facet !== 'people' || canOpenPeopleFacet);
        const content = (
          <>
            {icon}
            <Text as="span" size="T200" className={css.Label} truncate {...ownDirectionLine}>
              {label}
            </Text>
          </>
        );
        return (
          <span key={key} className={css.Chip} data-active-filter-chip="">
            {facet &&
              (canOpen ? (
                <button
                  type="button"
                  className={css.Action}
                  aria-label={ariaLabel}
                  // Keep an already-open popover focused until this click requests the facet.
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => onOpenFacet(facet)}
                >
                  {content}
                </button>
              ) : (
                <span className={css.Part}>{content}</span>
              ))}
            <button
              type="button"
              className={css.Action}
              aria-label={t('threadFilter.removeChip', { value: ariaLabel ?? label })}
              onClick={removeWithFocus(remove)}
            >
              {!facet && content}
              <IconX size={13} aria-hidden="true" />
            </button>
          </span>
        );
      })}
      {!matchedSavedView && (
        <>
          {onSaveFilter && (
            <button
              type="button"
              className={css.Trailing}
              data-save-filter-button=""
              onMouseDown={(event) => event.preventDefault()}
              onClick={onSaveFilter}
            >
              <IconPlus size={13} aria-hidden="true" />
              {t('threadFilter.saveFilter')}
            </button>
          )}
          <button type="button" className={css.Trailing} onClick={removeWithFocus(onClear)}>
            {t('thread.filters.clear')}
          </button>
        </>
      )}
    </div>
  );
}
