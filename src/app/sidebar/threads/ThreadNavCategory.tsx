import { useCallback, useId, useMemo, useRef, type ReactNode } from 'react';
import { useAtom } from 'jotai';
import { localDigits } from '../../lib/localDigits';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button, Icon, Icons, Scroll, Text, type IconSrc } from 'folds';
import type { CrossRoomThreadIndexEntry } from '../../threads/cross-room/crossRoomThreadIndex';
import { makeThreadSidebarPreferencesAtom } from '../../threads/cross-room/threadSidebarPreferences';
import type { LiveThreadWorkflowRow } from '../../threads/page/liveThreadWorkflow';
import { GroupThreadsIcon } from '../../threads/overview/GroupThreadsIcon';
import { useSelectedRoom } from '../../navigation/useSelectedRoom';
import { phoneNavDrawerClosedState } from '../../navigation/phoneNavDrawer';
import {
  getOutsideNeedsYouPath,
  getRoomSearchParams,
  getSpaceThreadsSearchParams,
} from '../../routes/pathSearchParam';
import { NavCategory, NavItem, NavItemContent, NavLink } from '../../ui/nav/NavItem';
import { NavCategoryHeader } from '../../ui/nav/NavCategoryHeader';
import { RoomNavCategoryButton } from '../room-nav/RoomNavCategoryButton';
import { useCategoryHandler } from '../../ui/nav/useCategoryHandler';
import {
  makeNavCategoryId,
  type ClosedNavCategoriesAction,
} from '../../ui/nav/closedNavCategories';
import { getThreadNavScrollMemory } from '../../ui/nav/navScrollMemoryState';
import { useScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import { buildLiveThreadDockRows } from './threadNavCategoryUtils';
import { ThreadNavItem } from './ThreadNavItem';
import * as css from './threadNav.css';

export const THREAD_NAV_CATEGORY_ID = makeNavCategoryId('mindroom', 'threads');

function HeaderToggle({
  label,
  hint,
  icon,
  pressed,
  onClick,
}: {
  label: string;
  hint: string;
  icon: IconSrc;
  pressed: boolean;
  onClick: () => void;
}) {
  const hintId = useId();
  return (
    <>
      <span id={hintId} hidden>
        {hint}
      </span>
      <button
        type="button"
        className={css.HeaderToggle}
        aria-label={label}
        aria-describedby={hintId}
        aria-pressed={pressed}
        onClick={onClick}
      >
        <Icon className={css.HeaderToggleIcon} size="50" src={icon} aria-hidden />
        <span className={css.HeaderToggleLabel} aria-hidden>
          {label}
        </span>
      </button>
    </>
  );
}

type ThreadNavCategoryProps = {
  userId: string;
  spaceId?: string;
  pending: boolean;
  listId: string;
  scoped: readonly LiveThreadWorkflowRow[];
  outsideCount: number;
  closedCategories: ReadonlySet<string>;
  setClosedCategories: (action: ClosedNavCategoriesAction) => void;
};

/** The list saves its anchor before its DOM is removed on fold. */
function LiveThreadList(props: {
  userId: string;
  memoryKey: string;
  headingId: string;
  listId: string;
  ready: boolean;
  children: ReactNode;
}) {
  const { userId, memoryKey, headingId, listId, ready, children } = props;
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  useScrollAnchorMemory({
    memory: getThreadNavScrollMemory(userId),
    memoryKey,
    scrollRef,
    contentRef,
    ready,
  });
  return (
    <div className={css.RecentlyOpenedListViewport}>
      <Scroll
        ref={scrollRef}
        id={listId}
        role="region"
        aria-labelledby={headingId}
        className={css.RecentlyOpenedList}
        data-testid="thread-nav-list"
        direction="Vertical"
        hideTrack
        size="300"
        variant="Background"
        visibility="Hover"
      >
        <div ref={contentRef}>{children}</div>
      </Scroll>
    </div>
  );
}

export function ThreadNavCategory({
  userId,
  spaceId,
  pending,
  listId,
  scoped,
  outsideCount,
  closedCategories,
  setClosedCategories,
}: ThreadNavCategoryProps) {
  const { t, i18n } = useTranslation();
  const [preferences, updatePreferences] = useAtom(makeThreadSidebarPreferencesAtom(userId));
  const { layout, involvedOnly, pinnedThreadKeys } = preferences;
  const grouped = layout === 'sections';
  const memoryKey = JSON.stringify([spaceId, grouped, involvedOnly]);
  const pinned = useMemo(() => new Set(pinnedThreadKeys), [pinnedThreadKeys]);
  const { totals, flat, sections } = useMemo(
    () => buildLiveThreadDockRows(scoped, pinnedThreadKeys),
    [scoped, pinnedThreadKeys]
  );
  const closed = closedCategories.has(THREAD_NAV_CATEGORY_ID);
  const handleCategoryClick = useCategoryHandler(setClosedCategories, (id) =>
    closedCategories.has(id)
  );
  const selectedRoomId = useSelectedRoom();
  const [searchParams] = useSearchParams();
  const selectedThreadId = getRoomSearchParams(searchParams).threadId;
  const { needsYouOutside } = getSpaceThreadsSearchParams(searchParams);
  const headingId = useId();
  const renderRows = (entries: CrossRoomThreadIndexEntry[]) =>
    entries.map((entry) => (
      <ThreadNavItem
        key={entry.key}
        entry={entry}
        selected={entry.roomId === selectedRoomId && entry.threadRootId === selectedThreadId}
        pinned={pinned.has(entry.key)}
        onTogglePin={() => updatePreferences({ type: 'TOGGLE_PIN', threadKey: entry.key })}
      />
    ));
  const sectionLabel = (id: LiveThreadWorkflowRow['section']) =>
    t(id === 'idle' ? 'thread.workflow.needsYou' : 'thread.workflow.working');
  const digits = (count: number) => localDigits(String(count), i18n?.language);
  const toggleGroup = useCallback(
    () => updatePreferences({ type: 'SET_LAYOUT', layout: grouped ? 'recent' : 'sections' }),
    [grouped, updatePreferences]
  );

  return (
    <NavCategory className={css.RecentlyOpenedCategory} data-testid="thread-nav-category">
      <NavCategoryHeader className={css.CategoryHeader}>
        <RoomNavCategoryButton
          id={headingId}
          data-category-id={THREAD_NAV_CATEGORY_ID}
          aria-controls={listId}
          closed={closed}
          onClick={handleCategoryClick}
          className={css.CategoryToggle}
        >
          {t('threadNav.live.title')}
        </RoomNavCategoryButton>
        {!closed && (
          <div className={css.HeaderControls}>
            <HeaderToggle
              label={t('threadNav.group')}
              hint={t('threadNav.live.groupHint')}
              icon={GroupThreadsIcon}
              pressed={grouped}
              onClick={toggleGroup}
            />
            <HeaderToggle
              label={t('threadNav.forMe')}
              hint={t('threadNav.forMeHint')}
              icon={Icons.User}
              pressed={involvedOnly}
              onClick={() =>
                updatePreferences({ type: 'SET_INVOLVED_ONLY', involvedOnly: !involvedOnly })
              }
            />
          </div>
        )}
      </NavCategoryHeader>
      {closed ? (
        <>
          <div id={listId} hidden />
          <Text className={css.CategoryState} as="p" size="T200">
            {`${sectionLabel('idle')}: ${digits(totals.idle)} · ${sectionLabel('working')}: ${digits(totals.working)}`}
          </Text>
        </>
      ) : (
        <LiveThreadList
          key={memoryKey}
          userId={userId}
          memoryKey={memoryKey}
          headingId={headingId}
          listId={listId}
          ready={flat.length > 0}
        >
          {flat.length === 0 && (
            <Text className={css.CategoryState} as="p" size="T200">
              {t(
                pending
                  ? 'threadNav.loading'
                  : involvedOnly
                    ? 'threadNav.live.emptyForMe'
                    : 'threadNav.live.empty'
              )}
            </Text>
          )}
          {grouped
            ? sections.map(({ id, entries, total }) => {
                const categoryId = makeNavCategoryId(THREAD_NAV_CATEGORY_ID, id);
                const sectionClosed = closedCategories.has(categoryId);
                return (
                  <section key={id} aria-label={sectionLabel(id)}>
                    <Button
                      size="300"
                      variant="Secondary"
                      fill="None"
                      radii="300"
                      data-category-id={categoryId}
                      aria-expanded={!sectionClosed}
                      onClick={handleCategoryClick}
                      before={
                        <Icon
                          size="100"
                          src={sectionClosed ? Icons.ChevronRight : Icons.ChevronBottom}
                          data-directional={sectionClosed || undefined}
                        />
                      }
                    >
                      <Text size="B300">{`${sectionLabel(id)} · ${digits(total)}`}</Text>
                    </Button>
                    {!sectionClosed && renderRows(entries)}
                  </section>
                );
              })
            : renderRows(flat)}
        </LiveThreadList>
      )}
      {spaceId && outsideCount > 0 && (
        <NavItem
          variant="Background"
          radii="400"
          className={css.OutsideLink}
          aria-selected={needsYouOutside}
        >
          <NavLink
            to={getOutsideNeedsYouPath(spaceId)}
            state={phoneNavDrawerClosedState}
            aria-label={t('threadNav.live.outside', { count: outsideCount })}
          >
            <NavItemContent as="span">
              <Icon size="100" src={Icons.Thread} aria-hidden />
              <Text as="span" size="T200" truncate>
                {t('threadNav.live.outsideTitle')}
              </Text>
              <Text as="span" size="T200" style={{ flexShrink: 0 }}>
                {digits(outsideCount)}
              </Text>
              <Icon size="50" src={Icons.ChevronRight} aria-hidden data-directional />
            </NavItemContent>
          </NavLink>
        </NavItem>
      )}
    </NavCategory>
  );
}
