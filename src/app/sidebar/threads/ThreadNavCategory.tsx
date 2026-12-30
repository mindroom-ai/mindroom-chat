import { useCallback, useId, useMemo, useRef, type ReactNode } from 'react';
import { useAtom } from 'jotai';
import { localDigits } from '../../lib/localDigits';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Icon, Icons, Scroll, Text } from 'folds';
import { getCrossRoomThreadIndexKey } from '../../threads/cross-room/crossRoomThreadIndex';
import { makeThreadSidebarPreferencesAtom } from '../../threads/cross-room/threadSidebarPreferences';
import {
  matchesSidebarThreadInvolvement,
  type LiveThreadWorkflowRow,
} from '../../threads/page/liveThreadWorkflow';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useServerSyncApplied } from '../../matrix/hooks/useServerSyncApplied';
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
import { useThreadRowMenuOwner } from './ThreadRowMenu';
import * as css from './threadNav.css';

export const THREAD_NAV_CATEGORY_ID = makeNavCategoryId('mindroom', 'threads');
const groupCategoryId = (id: LiveThreadWorkflowRow['section']) =>
  makeNavCategoryId(THREAD_NAV_CATEGORY_ID, id);

function HeaderToggle({
  label,
  hint,
  pressed,
  onClick,
}: {
  label: string;
  hint: string;
  pressed: boolean;
  onClick: () => void;
}) {
  const hintId = useId();
  return (
    <>
      <span id={hintId} hidden>
        {hint}
      </span>
      {/* eslint-disable-next-line mindroom/no-raw-button -- The paired thread toggles own their marks and half-gap targets. */}
      <button
        type="button"
        className={css.HeaderToggle}
        aria-label={label}
        title={hint}
        aria-describedby={hintId}
        aria-pressed={pressed}
        onClick={onClick}
      >
        <span className={css.SwitchMark} aria-hidden />
        <span aria-hidden>{label}</span>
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
  const mx = useMatrixClient();
  const showCachedRoots = !useServerSyncApplied(mx);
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
  const headingRef = useRef<HTMLButtonElement>(null);
  const focusDockHeading = useCallback(
    () => headingRef.current?.focus({ preventScroll: true }),
    []
  );
  const { opening, open, menu } = useThreadRowMenuOwner(spaceId ?? '', focusDockHeading, true);
  const activeKey =
    opening && getCrossRoomThreadIndexKey(opening.thread.room.roomId, opening.thread.rootId);
  const selected =
    !closed && selectedThreadId && selectedRoomId
      ? flat.find(
          ({ entry }) => entry.roomId === selectedRoomId && entry.threadRootId === selectedThreadId
        )
      : undefined;
  const visibleSelected =
    selected && (!grouped || !closedCategories.has(groupCategoryId(selected.section)))
      ? selected
      : undefined;
  const renderRows = (rows: LiveThreadWorkflowRow[]) =>
    rows.map((row) => (
      <ThreadNavItem
        key={row.entry.key}
        entry={row.entry}
        section={row.section}
        waitingKind={row.waitingKind}
        selected={row === visibleSelected}
        focusDockHeading={focusDockHeading}
        menuExpanded={activeKey === row.entry.key}
        openMenu={open}
        rootFallback={
          matchesSidebarThreadInvolvement(row.entry, involvedOnly, pinned)
            ? 'adopt'
            : showCachedRoots
              ? 'display'
              : 'none'
        }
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
    <NavCategory
      className={css.RecentlyOpenedCategory}
      data-testid="thread-nav-category"
      data-live-selection={visibleSelected ? '' : undefined}
    >
      <NavCategoryHeader className={css.CategoryHeader} style={{ paddingInline: 0 }}>
        <RoomNavCategoryButton
          ref={headingRef}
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
              pressed={grouped}
              onClick={toggleGroup}
            />
            <HeaderToggle
              label={t('threadNav.forMe')}
              hint={t('threadNav.forMeHint')}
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
            ? sections.map(({ id, rows, total }) => {
                const categoryId = groupCategoryId(id);
                const sectionClosed = closedCategories.has(categoryId);
                const label = sectionLabel(id);
                const count = digits(total);
                return (
                  <section key={id} aria-label={label}>
                    <RoomNavCategoryButton
                      className={css.GroupToggle}
                      data-category-id={categoryId}
                      aria-label={`${label} · ${count}`}
                      closed={sectionClosed}
                      onClick={handleCategoryClick}
                      after={
                        <span className={css.GroupCount} aria-hidden>
                          {count}
                        </span>
                      }
                    >
                      {label}
                    </RoomNavCategoryButton>
                    {!sectionClosed && renderRows(rows)}
                  </section>
                );
              })
            : renderRows(flat)}
        </LiveThreadList>
      )}
      {menu}
      {spaceId && outsideCount > 0 && (
        <NavItem
          variant="Background"
          radii="400"
          className={css.OutsideLink}
          aria-selected={needsYouOutside}
        >
          <NavLink to={getOutsideNeedsYouPath(spaceId)} state={phoneNavDrawerClosedState}>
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
