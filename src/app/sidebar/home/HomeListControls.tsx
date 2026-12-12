import { useMemo, useRef } from 'react';
import { Box, Icon, IconButton, Icons, Text } from 'folds';
import { atom, useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { getCollapsedSectionUnread } from '../../navigation/spaceRoomSections';
import { localDigits } from '../../lib/localDigits';
import { navigationRoomToUnreadAtom } from '../../notifications/navigationUnread';
import { ownDirectionLine } from '../../ui/directional';
import { UnreadBadge } from '../../ui/UnreadBadge';
import * as css from './HomeSections.css';

export const HOME_LISTS = ['rooms', 'dms', 'agents'] as const;
export type HomeList = (typeof HOME_LISTS)[number];
export type HomePeopleList = Exclude<HomeList, 'rooms'>;

export function HomeListTabs({
  prefix,
  active,
  roomIds,
  visibleFilteredRoomIds,
  onSelect,
}: {
  prefix: string;
  active: HomeList;
  roomIds: Record<HomeList, readonly string[]>;
  visibleFilteredRoomIds: readonly string[] | undefined;
  onSelect: (tab: HomeList) => void;
}) {
  const { t } = useTranslation();
  const unreadAtom = useMemo(() => {
    const visible = visibleFilteredRoomIds && new Set(visibleFilteredRoomIds);
    const hiddenRoomIds = HOME_LISTS.map((tab) => {
      if (tab !== active) return roomIds[tab];
      return visible ? roomIds[tab].filter((roomId) => !visible.has(roomId)) : [];
    });
    return atom((get) => {
      const unreads = get(navigationRoomToUnreadAtom);
      return hiddenRoomIds.map((ids) =>
        getCollapsedSectionUnread(true, ids, undefined, unreads)
      );
    });
  }, [active, roomIds, visibleFilteredRoomIds]);
  const unreads = useAtomValue(unreadAtom);
  const labels = [t('nav.rooms'), t('featureUi.homeNav.dmsTab'), t('featureUi.homeNav.agents')];
  return (
    <div
      role="tablist"
      aria-label={t('featureUi.homeNav.lists')}
      className={css.HomeTabs}
      data-active-tab={active}
    >
      {HOME_LISTS.map((tab, index) => {
        const selected = tab === active;
        const unread = unreads[index];
        const label = labels[index];
        return (
          <button
            key={tab}
            id={`${prefix}-${tab}`}
            data-home-tab={tab}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={`${prefix}-panel`}
            aria-label={unread ? t('featureUi.spaceNav.subspaceUnread', { name: label }) : label}
            tabIndex={selected ? 0 : -1}
            className={css.HomeTab}
            onClick={() => onSelect(tab)}
            onKeyDown={(event) => {
              const isRtl = getComputedStyle(event.currentTarget).direction === 'rtl';
              const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
              const target =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? HOME_LISTS.length - 1
                    : step
                      ? (index + (isRtl ? -step : step) + HOME_LISTS.length) % HOME_LISTS.length
                      : -1;
              const next = HOME_LISTS[target];
              if (!next) return;
              event.preventDefault();
              onSelect(next);
              event.currentTarget.ownerDocument.getElementById(`${prefix}-${next}`)?.focus();
            }}
          >
            <Text as="span" size="Inherit" truncate>
              {label}
            </Text>
            {unread && (
              <span aria-hidden="true">
                <UnreadBadge count={0} highlight={unread.highlight} />
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** The local list filter; it never writes to or opens the global palette. */
export function HomePeopleFilter({
  list,
  value,
  count,
  onChange,
}: {
  list: HomePeopleList;
  value: string;
  count: number;
  onChange: (value: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const label =
    list === 'dms' ? t('featureUi.homeNav.filterDms') : t('featureUi.homeNav.filterAgents');
  return (
    <div className={css.PeopleFilter}>
      <Icon src={Icons.Filter} size="50" aria-hidden="true" />
      <input
        ref={inputRef}
        type="text"
        className={css.PeopleInput}
        aria-label={label}
        aria-keyshortcuts={value ? 'Escape' : undefined}
        placeholder={label}
        value={value}
        {...ownDirectionLine}
        onChange={(event) => onChange(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !value || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          onChange('');
        }}
      />
      <Box alignItems="Center" gap="100" shrink="No">
        <Text
          as="span"
          size="T200"
          role="status"
          aria-label={t('commandPalette.resultCount', { count })}
        >
          {localDigits(String(count), i18n?.language)}
        </Text>
        {value && (
          <IconButton
            size="300"
            radii="300"
            variant="Background"
            fill="None"
            aria-label={t('commandPalette.clearSearch')}
            onClick={() => {
              onChange('');
              inputRef.current?.focus();
            }}
          >
            <Icon src={Icons.Cross} size="100" />
          </IconButton>
        )}
      </Box>
    </div>
  );
}
