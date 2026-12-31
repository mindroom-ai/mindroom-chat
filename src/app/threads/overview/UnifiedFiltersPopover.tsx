import { useId, useLayoutEffect, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  IconEye,
  IconFilter,
  IconHash,
  IconPlus,
  IconStar,
  IconStarFilled,
  IconTag,
  IconUsers,
  IconX,
} from '@tabler/icons-react';
import { Text } from 'folds';
import {
  createDefaultRoomThreadFilterState,
  effectiveIgnoredFilter,
  isIgnoredFilterActive,
  THREAD_FILTER_KEYS,
  type ThreadFilterState,
} from '../../event-store/threads/roomThreadOverviewModel';
import { isRestrictedTriState } from '../../event-store/threads/threadCrossRoomFilters';
import { ownDirectionLine, revealDirectionControls } from '../../ui/directional';
import { localDigits } from '../../lib/localDigits';
import { iconSizeStyle } from '../../ui/iconSize';
import { ActiveFilterChips, useActiveFilterChips } from './ActiveFilterChips';
import { SavedViewsPanel } from './SavedViewsPanel';
import { ToolbarPopover } from './ToolbarPopover';
import { useFilterIconGesture } from './useFilterIconGesture';
import { PeoplePanel, type ThreadPeopleFilterProps } from './ThreadPeopleFilter';
import { TagFilterPanel, type ThreadTagFilterProps } from './ThreadTagFilter';
import {
  FILTER_FACET_LABELS,
  isLiftedVisibility,
  isPopoverOwnedAgentFilter,
  visibilityLabels,
  visibilityRows,
  type FilterFacetId,
  type RoomsFacet,
  type ThreadFilterView,
  type UpdateThreadFilters,
} from './threadFilterFacets';
import type { SavedViewsFacet } from './useSavedViewsFacet';
import { ButtonFace } from './RoomThreadOverview.css';
import * as shared from './ThreadFilterDropdown.css';
import * as css from './UnifiedFiltersPopover.css';

const tabIconProps = { className: css.TabIcon, style: iconSizeStyle(14), 'aria-hidden': true };
const FACET_ICONS = {
  rooms: <IconHash {...tabIconProps} />,
  people: <IconUsers {...tabIconProps} />,
  tags: <IconTag {...tabIconProps} />,
  visibility: <IconEye {...tabIconProps} />,
  saved: <IconStar {...tabIconProps} />,
  matchedSaved: <IconStarFilled {...tabIconProps} />,
};

export function UnifiedFiltersPopover({
  state,
  view,
  grouped,
  hasMindroomAgents = true,
  hasAgentsOnlyToggle = false,
  ignoredCount,
  roomsFacet,
  peopleFacet,
  personLabels,
  tagsFacet,
  savedViewsFacet,
  onUpdate,
  onClear,
}: {
  state: ThreadFilterState;
  view: ThreadFilterView;
  grouped: boolean;
  hasMindroomAgents?: boolean;
  hasAgentsOnlyToggle?: boolean;
  ignoredCount: number;
  roomsFacet?: RoomsFacet;
  peopleFacet?: ThreadPeopleFilterProps;
  personLabels?: ReadonlyMap<string, string> | undefined;
  tagsFacet: ThreadTagFilterProps;
  savedViewsFacet?: SavedViewsFacet | undefined;
  onUpdate: UpdateThreadFilters;
  onClear: () => void;
}) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const [selection, setSelection] = useState<{ tab?: FilterFacetId; saveRequest: number }>({
    saveRequest: 0,
  });
  const focusTab = (facet: FilterFacetId) => document.getElementById(`${id}-${facet}`)?.focus();
  const selectTab = (tab: FilterFacetId) => {
    focusTab(tab);
    setSelection({ tab, saveRequest: 0 });
  };
  const [tabList, setTabList] = useState<HTMLDivElement | null>(null);
  const [vertical, setVertical] = useState(false);
  useLayoutEffect(() => {
    if (!tabList) return undefined;
    const measure = () => setVertical(getComputedStyle(tabList).flexDirection === 'column');
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(tabList.closest('[role="toolbar"]') ?? tabList);
    return () => observer.disconnect();
  }, [tabList]);
  const orQuery = state.statusMode === 'or';
  const defaults = createDefaultRoomThreadFilterState(view);
  const rows = visibilityRows(grouped, hasMindroomAgents);
  const visibilityFacetCount = rows.filter(({ key }) =>
    key === 'ignored'
      ? isIgnoredFilterActive(state)
      : !isLiftedVisibility(key, state[key], grouped) && state[key] !== defaults[key]
  ).length;
  const digits = (n: number) => localDigits(String(n), i18n.language);
  const name = (label: string, n: number) =>
    n ? t('threadFilter.activeCount', { label, number: digits(n) }) : label;
  const facets: { id: FilterFacetId; label: string; count: number; panel: ReactNode }[] = [];
  const addFacet = (facet: FilterFacetId, count: number, panel: ReactNode) =>
    facets.push({ id: facet, label: t(FILTER_FACET_LABELS[facet]), count, panel });
  if (roomsFacet)
    addFacet(
      'rooms',
      (state.scope?.include?.length ?? 0) + (state.scope?.exclude?.length ?? 0),
      roomsFacet.panel
    );
  if (peopleFacet) addFacet('people', state.people?.length ?? 0, <PeoplePanel {...peopleFacet} />);
  addFacet(
    'tags',
    [...state.tags.values()].filter((value) => value !== 'any').length,
    <TagFilterPanel {...tagsFacet} />
  );
  addFacet(
    'visibility',
    visibilityFacetCount,
    <div className={css.Visibility}>
      {orQuery && (
        <div className={css.OrNotice}>
          <Text size="T200">{t('threadFilter.orQueryNote')}</Text>
          {/* eslint-disable-next-line mindroom/no-raw-button -- The notice's clear action returns focus to Visibility within the filter panel's compact layout. */}
          <button
            type="button"
            className={shared.Clear}
            onClick={() => {
              focusTab('visibility');
              onUpdate((prev) => {
                if (prev.statusMode !== 'or') return prev;
                const next: ThreadFilterState = { ...prev, statusMode: 'and' };
                THREAD_FILTER_KEYS.forEach((key) => {
                  next[key] = defaults[key];
                });
                return next;
              });
            }}
          >
            {t('threadFilter.clearOrSearch')}
          </button>
        </div>
      )}
      {rows.map(({ key, label, values }) => {
        const rowLabel = name(t(label), key === 'ignored' ? ignoredCount : 0);
        const current = key === 'ignored' ? effectiveIgnoredFilter(state) : state[key];
        return (
          <div key={key} className={css.VisibilityRow} role="group" aria-label={rowLabel}>
            <Text as="span" size="T200" aria-hidden="true">
              {rowLabel}
            </Text>
            <div className={css.Segments}>
              {values.map((value) => (
                // eslint-disable-next-line mindroom/no-raw-button -- Visibility choices share compound segment paint and set focus before updating.
                <button
                  key={value}
                  type="button"
                  className={css.Segment}
                  data-visibility-option={`${key}:${value}`}
                  aria-pressed={
                    current === value ||
                    (value === 'any' && isLiftedVisibility(key, current, grouped))
                  }
                  disabled={orQuery && key !== 'ignored'}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.currentTarget.focus();
                    // Room updates may first flush a newly typed OR query.
                    onUpdate((prev) => {
                      if (key === 'ignored') {
                        return effectiveIgnoredFilter(prev) === value
                          ? prev
                          : { ...prev, ignored: value };
                      }
                      if (prev.statusMode === 'or' || prev[key] === value) return prev;
                      if (value === 'any' && isLiftedVisibility(key, value, grouped)) {
                        // An already selected All leaves the stored List choice intact.
                        return prev[key] === 'include' ? { ...prev, [key]: defaults[key] } : prev;
                      }
                      return { ...prev, [key]: value };
                    });
                  }}
                >
                  {t(visibilityLabels[key][value])}
                </button>
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
  if (savedViewsFacet) addFacet('saved', 0, null);
  const active = facets.find((facet) => facet.id === selection.tab) ?? facets[0]!;
  const focusSave = selection.saveRequest > 0 && active.id === 'saved' && savedViewsFacet?.canSave;
  const { matchedSavedView } = savedViewsFacet ?? {};
  const chips = useActiveFilterChips({
    state,
    view,
    grouped,
    roomsFacet,
    personLabels,
    matchedSavedView,
    hasAgentsOnlyToggle,
  });
  const savedName = matchedSavedView && revealDirectionControls(matchedSavedView.name);
  const presetCount =
    [state.waiting, state.dm].filter(isRestrictedTriState).length +
    Number(isPopoverOwnedAgentFilter(state.agent, hasAgentsOnlyToggle));
  const count = facets.reduce((sum, facet) => sum + facet.count, 0) + presetCount;
  const canClear = isIgnoredFilterActive(state) || count > (orQuery ? visibilityFacetCount : 0);
  const showClear = canClear || Boolean(matchedSavedView);
  const clearMotion = useFilterIconGesture();
  const retiringClear = !showClear && clearMotion.gesture !== undefined;
  const clearFacets = () => {
    onUpdate((prev) => {
      const next: ThreadFilterState = {
        ...prev,
        scope: undefined,
        people: undefined,
        tags: defaults.tags,
        ignored: 'exclude',
        waiting: defaults.waiting,
        dm: defaults.dm,
        agent: isPopoverOwnedAgentFilter(prev.agent, hasAgentsOnlyToggle)
          ? defaults.agent
          : prev.agent,
      };
      if (prev.statusMode !== 'or') {
        rows.forEach(({ key }) => {
          if (key !== 'ignored' && !isLiftedVisibility(key, prev[key], grouped)) {
            next[key] = defaults[key];
          }
        });
      }
      return next;
    });
  };
  const label = t('thread.filters.open');
  const inactive = !savedName && count === 0 && !retiringClear;
  const navigate = (event: KeyboardEvent<HTMLButtonElement>) => {
    const at = facets.indexOf(active);
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
    const step = vertical
      ? Number(event.key === 'ArrowDown') - Number(event.key === 'ArrowUp')
      : (Number(event.key === 'ArrowRight') - Number(event.key === 'ArrowLeft')) * (rtl ? -1 : 1);
    const next =
      event.key === 'Home'
        ? facets[0]
        : event.key === 'End'
          ? facets.at(-1)
          : step
            ? facets[(at + step + facets.length) % facets.length]
            : undefined;
    if (!next) return;
    event.preventDefault();
    selectTab(next.id);
  };

  return (
    <ToolbarPopover
      name="filters"
      label={name(label, count)}
      buttonLabel={null}
      buttonData={inactive ? { 'data-filters-inactive': 'true' } : {}}
      active={count > 0 || Boolean(matchedSavedView)}
      className={css.Popover}
      onOpenChange={() =>
        setSelection((prev) => (prev.saveRequest ? { ...prev, saveRequest: 0 } : prev))
      }
      shrinkSplit={Boolean(savedName)}
      focusSeq={focusSave ? selection.saveRequest : undefined}
      trailingAction={
        // Leave the same SVG in place until its gesture ends, even after the action is gone.
        showClear || retiringClear
          ? (close) => (
              // eslint-disable-next-line mindroom/no-raw-button -- The split clear control shares half-gap reach with the animated filter opener.
              <button
                {...clearMotion.bind(() => {
                  if (!showClear) return;
                  close();
                  if (matchedSavedView) onClear();
                  else clearFacets();
                })}
                type="button"
                className={css.SplitClear}
                data-filters-clear={showClear ? 'true' : undefined}
                inert={!showClear}
                aria-hidden={!showClear || undefined}
                aria-label={
                  savedName
                    ? t('threadFilter.removeChip', { value: savedName })
                    : t('threadFilter.clearFacets')
                }
                onMouseDown={(event) => event.preventDefault()}
              >
                <span className={ButtonFace}>
                  <IconX style={iconSizeStyle(14)} aria-hidden="true" data-icon-motion="clear" />
                </span>
              </button>
            )
          : undefined
      }
      trigger={
        savedName ? (
          <>
            <IconStarFilled style={iconSizeStyle(14)} aria-hidden="true" data-icon-motion="star" />
            <span className={css.VisuallyHidden}>{label}</span>{' '}
            <Text
              as="span"
              size="T200"
              className={css.SavedViewTriggerLabel}
              truncate
              title={savedName}
              {...ownDirectionLine}
            >
              {savedName}
            </Text>
          </>
        ) : (
          <>
            <IconFilter style={iconSizeStyle(14)} aria-hidden="true" data-icon-motion="filter" />
            <Text
              as="span"
              size="T200"
              className={inactive ? css.InactiveFiltersLabel : css.FiltersLabel}
            >
              {label}
            </Text>
            {count > 0 && (
              <>
                {' '}
                <span className={css.Badge}>{digits(count)}</span>
              </>
            )}
          </>
        )
      }
    >
      {(close) => (
        <>
          <ActiveFilterChips
            className={css.ChipsHeader}
            chips={chips}
            onOpenFacet={selectTab}
            canOpenRoomsFacet={!!roomsFacet}
            canOpenPeopleFacet={!!peopleFacet}
            onUpdate={onUpdate}
            onClear={onClear}
          />
          <div className={css.Body}>
            <div
              ref={setTabList}
              className={css.Tabs}
              role="tablist"
              aria-label={label}
              aria-orientation={vertical ? 'vertical' : 'horizontal'}
            >
              {facets.map((facet) => (
                // eslint-disable-next-line mindroom/no-raw-button -- Facet tabs retain roving focus and selected icons on a single strip.
                <button
                  key={facet.id}
                  type="button"
                  role="tab"
                  id={`${id}-${facet.id}`}
                  aria-controls={`${id}-panel-${facet.id}`}
                  className={css.Tab}
                  aria-selected={facet === active}
                  tabIndex={facet === active ? 0 : -1}
                  data-filter-facet={facet.id}
                  data-initial-focus={facet === active && !focusSave ? '' : undefined}
                  onKeyDown={navigate}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectTab(facet.id)}
                >
                  {
                    FACET_ICONS[
                      facet.id === 'saved' && matchedSavedView ? 'matchedSaved' : facet.id
                    ]
                  }
                  <span className={css.TabLabel}>{facet.label}</span>
                  {facet.count > 0 && (
                    <>
                      {' '}
                      <span className={css.Badge}>{digits(facet.count)}</span>
                    </>
                  )}
                </button>
              ))}
            </div>
            {facets.map((facet) => (
              <div
                key={facet.id}
                role="tabpanel"
                id={`${id}-panel-${facet.id}`}
                aria-labelledby={`${id}-${facet.id}`}
                hidden={facet !== active}
                className={css.Panel}
              >
                {facet === active &&
                  (facet.id === 'saved' && savedViewsFacet ? (
                    <SavedViewsPanel
                      facet={savedViewsFacet}
                      autoFocusSave={focusSave}
                      onClose={close}
                    />
                  ) : (
                    facet.panel
                  ))}
              </div>
            ))}
          </div>
          {chips.length > 0 && !matchedSavedView && (
            <div className={css.Footer}>
              {savedViewsFacet?.canSave && (
                // eslint-disable-next-line mindroom/no-raw-button -- Save View transfers focus into the saved facet from the compact footer.
                <button
                  type="button"
                  className={css.FooterButton}
                  data-save-filter-button=""
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() =>
                    setSelection(({ saveRequest }) => ({
                      tab: 'saved',
                      saveRequest: saveRequest + 1,
                    }))
                  }
                >
                  <IconPlus style={iconSizeStyle(13)} aria-hidden="true" />
                  {t('threadFilter.saveFilter')}
                </button>
              )}
              {/* eslint-disable-next-line mindroom/no-raw-button -- Reset keeps the footer fit and sends focus back to the active facet. */}
              <button
                type="button"
                className={css.FooterClear}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  focusTab(active.id);
                  onClear();
                }}
              >
                {t('thread.filters.clear')}
              </button>
            </div>
          )}
        </>
      )}
    </ToolbarPopover>
  );
}
