import { useId, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { IconFilter } from '@tabler/icons-react';
import { Checkbox, Text } from 'folds';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { localDigits } from '../../lib/localDigits';
import { ToolbarPopover } from './ToolbarPopover';
import { PeoplePanel, type ThreadPeopleFilterProps } from './ThreadPeopleFilter';
import { TagFilterPanel, type ThreadTagFilterProps } from './ThreadTagFilter';
import {
  visibilityOptions,
  type RoomsFacet,
  type ThreadFilterView,
  type UpdateThreadFilters,
} from './threadFilterFacets';
import * as shared from './ThreadFilterDropdown.css';
import * as css from './UnifiedFiltersPopover.css';

export function UnifiedFiltersPopover({
  state,
  view,
  grouped,
  roomsFacet,
  peopleFacet,
  tagsFacet,
  onUpdate,
}: {
  state: ThreadFilterState;
  view: ThreadFilterView;
  grouped: boolean;
  roomsFacet?: RoomsFacet;
  peopleFacet?: ThreadPeopleFilterProps;
  tagsFacet: ThreadTagFilterProps;
  onUpdate: UpdateThreadFilters;
}) {
  const { t, i18n } = useTranslation();
  const id = useId();
  const [tab, setTab] = useState<string>();
  const options = visibilityOptions(view, grouped);
  const facets = [
    ...(roomsFacet
      ? [
          {
            id: 'rooms',
            label: t('spaceThreads.roomFilter.label'),
            count: state.rooms?.length ?? 0,
            panel: roomsFacet.panel,
          },
        ]
      : []),
    ...(peopleFacet
      ? [
          {
            id: 'people',
            label: t('mindroomUi.threads.threadPeopleFilter.label'),
            count: state.people?.length ?? 0,
            panel: <PeoplePanel {...peopleFacet} embedded />,
          },
        ]
      : []),
    {
      id: 'tags',
      label: t('mindroomUi.threads.threadTagFilter.label'),
      count: state.tags.size,
      panel: <TagFilterPanel {...tagsFacet} embedded />,
    },
    {
      id: 'visibility',
      label: t('threadFilter.visibility'),
      count: options.filter(({ key, on }) => state[key] === on).length,
      panel: (
        <div className={css.Visibility} onMouseDown={(event) => event.preventDefault()}>
          {options.map(({ key, label, on, off }) => (
            <label key={key} className={shared.Option}>
              <Checkbox
                variant="Primary"
                size="200"
                checked={state[key] === on}
                readOnly
                onClick={() =>
                  onUpdate((prev) => {
                    const next = prev[key] === on ? off : on;
                    // Unread only is a restriction, not an extra alternative in an OR query.
                    return {
                      ...prev,
                      [key]: next,
                      statusMode: key === 'unread' && next === on ? 'and' : prev.statusMode,
                    };
                  })
                }
              />
              <Text as="span" size="T200">
                {t(label)}
              </Text>
            </label>
          ))}
        </div>
      ),
    },
  ];
  const active = facets.find((facet) => facet.id === tab) ?? facets[0]!;
  const count = facets.reduce((sum, facet) => sum + facet.count, 0);
  const digits = (n: number) => localDigits(String(n), i18n.language);
  const name = (label: string, n: number) =>
    n ? t('threadFilter.activeCount', { label, number: digits(n) }) : label;
  const label = t('thread.filters.open');
  const navigate = (event: KeyboardEvent<HTMLButtonElement>) => {
    const at = facets.indexOf(active);
    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
    const verticalStep = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    const step =
      verticalStep ||
      (event.key === 'ArrowRight'
        ? rtl
          ? -1
          : 1
        : event.key === 'ArrowLeft'
          ? rtl
            ? 1
            : -1
          : 0);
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
    setTab(next.id);
    document.getElementById(`${id}-${next.id}`)?.focus();
  };

  return (
    <ToolbarPopover
      name="filters"
      label={name(label, count)}
      active={count > 0}
      className={css.Popover}
      trigger={
        <>
          <IconFilter size={14} aria-hidden="true" />
          <Text size="T200">{label}</Text>
          {count > 0 && <span className={css.Badge}>{digits(count)}</span>}
        </>
      }
    >
      {() => (
        <>
          <div className={css.Body}>
            <div className={css.Tabs} role="tablist" aria-label={label}>
              {facets.map((facet) => (
                <button
                  key={facet.id}
                  type="button"
                  role="tab"
                  id={`${id}-${facet.id}`}
                  aria-controls={`${id}-panel-${facet.id}`}
                  className={css.Tab}
                  aria-selected={facet === active}
                  tabIndex={facet === active ? 0 : -1}
                  aria-label={name(facet.label, facet.count)}
                  data-initial-focus={facet === active ? '' : undefined}
                  onKeyDown={navigate}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    event.currentTarget.focus();
                    setTab(facet.id);
                  }}
                >
                  {facet.label}
                  {facet.count > 0 && (
                    <span aria-hidden="true" className={css.Badge}>
                      {digits(facet.count)}
                    </span>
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
                {facet === active && facet.panel}
              </div>
            ))}
          </div>
          {count > 0 && (
            <div className={shared.Footer} onMouseDown={(event) => event.preventDefault()}>
              <button
                type="button"
                className={shared.Clear}
                onClick={() => {
                  document.getElementById(`${id}-${active.id}`)?.focus();
                  onUpdate((prev) => {
                    const next: ThreadFilterState = { ...prev, tags: new Map() };
                    if (roomsFacet) next.rooms = undefined;
                    if (peopleFacet) next.people = undefined;
                    options.forEach(({ key, on, off }) => {
                      if (prev[key] === on) next[key] = off;
                    });
                    return next;
                  });
                }}
              >
                {t('threadFilter.clearFacets')}
              </button>
            </div>
          )}
        </>
      )}
    </ToolbarPopover>
  );
}
