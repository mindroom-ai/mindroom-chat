import { useCallback, useMemo, useRef } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { useTranslation } from 'react-i18next';
import { Scroll, Text } from 'folds';
import type { Room } from 'matrix-js-sdk';
import { archivedRoomsAtom, isRoomVisible } from '../../matrix/state/archivedRooms';
import { NavCategory } from '../../ui/nav/NavItem';
import { NavCategoryHeader } from '../../ui/nav/NavCategoryHeader';
import { RoomNavCategoryButton } from '../room-nav/RoomNavCategoryButton';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useCategoryHandler } from '../../ui/nav/useCategoryHandler';
import { useClosedNavCategoriesAtom } from '../../ui/nav/useClosedNavCategories';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { getThreadNavScrollMemory } from '../../ui/nav/navScrollMemoryState';
import { useScrollAnchorMemory } from '../../ui/scrollAnchorMemory';
import {
  makeRecentThreadsAtom,
  type RecentThreadItem,
} from '../../event-store/threads/recentThreads';
import { RecentThreadEntry } from './RecentThreadEntry';
import { getCrossRoomThreadIndexKey } from '../../threads/cross-room/crossRoomThreadIndex';
import { useThreadRowMenuOwner, type ThreadRowMenuControl } from './ThreadRowMenu';
import { RECENTLY_OPENED_NAV_CATEGORY_ID } from './recentlyOpenedCategory';
import { ResizableThreadNavPanel } from './ResizableThreadNavPanel';
import * as css from './threadNav.css';

export const DEFAULT_RECENTLY_OPENED_THREAD_LIMIT = 10;

type VisibleRecentThreadItem = RecentThreadItem & {
  room: Room;
};

type RecentlyOpenedNavCategoryProps = {
  limit?: number;
};

type RecentlyOpenedListProps = {
  entries: VisibleRecentThreadItem[];
  userId: string;
  openMenu: ThreadRowMenuControl['open'];
  activeMenuKey?: string;
};

function RecentlyOpenedList({ entries, userId, openMenu, activeMenuKey }: RecentlyOpenedListProps) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  // Opening a thread moves its row to the top, so restore by the rows in view.
  useScrollAnchorMemory({
    memory: getThreadNavScrollMemory(userId),
    memoryKey: 'recently-opened',
    scrollRef,
    contentRef,
    ready: entries.length > 0,
  });

  return (
    <div className={css.RecentlyOpenedListViewport}>
      {/* Same Scroll settings as PageNavContent, which scrolls the room
          list directly above this panel. This list used to be a plain
          overflow: auto div, so it was the one place in the sidebar that
          showed the platform's own scrollbar. */}
      <Scroll
        ref={scrollRef}
        className={css.RecentlyOpenedList}
        data-testid="recently-opened-nav-list"
        direction="Vertical"
        hideTrack
        id="recently-opened-nav-list"
        size="300"
        variant="Background"
        visibility="Hover"
      >
        <div ref={contentRef}>
          {entries.length === 0 ? (
            <Text className={css.CategoryState} as="p" size="T200">
              {t('recentThreads.empty')}
            </Text>
          ) : (
            entries.map((entry) => (
              <RecentThreadEntry
                key={`${entry.roomId}|${entry.threadId}`}
                room={entry.room}
                threadId={entry.threadId}
                openedAt={entry.openedAt}
                summaryText={entry.summaryText}
                openMenu={openMenu}
                activeMenuKey={activeMenuKey}
              />
            ))
          )}
        </div>
      </Scroll>
    </div>
  );
}

export function RecentlyOpenedNavCategory({
  limit = DEFAULT_RECENTLY_OPENED_THREAD_LIMIT,
}: RecentlyOpenedNavCategoryProps) {
  const { t } = useTranslation();
  const mx = useMatrixClient();
  const userId: string = mx.getSafeUserId();
  const recentThreadsAtom = useMemo(() => makeRecentThreadsAtom(userId), [userId]);
  const recentThreads = useAtomValue(recentThreadsAtom);
  const archivedRooms = useAtomValue(archivedRoomsAtom);
  const allRoomIds = useAtomValue(allRoomsAtom);
  const [closedCategories, setClosedCategories] = useAtom(useClosedNavCategoriesAtom());
  const closed = closedCategories.has(RECENTLY_OPENED_NAV_CATEGORY_ID);
  const handleCategoryClick = useCategoryHandler(setClosedCategories, (categoryId: string) =>
    closedCategories.has(categoryId)
  );
  const headingRef = useRef<HTMLButtonElement>(null);
  const focusHeading = useCallback(() => headingRef.current?.focus({ preventScroll: true }), []);
  const { opening, open, menu } = useThreadRowMenuOwner(userId, focusHeading, false);
  const activeMenuKey =
    opening && getCrossRoomThreadIndexKey(opening.thread.room.roomId, opening.thread.rootId);
  const visibleLimit = Number.isFinite(limit)
    ? Math.max(0, Math.floor(limit))
    : DEFAULT_RECENTLY_OPENED_THREAD_LIMIT;
  const entries = useMemo(() => {
    // allRoomsAtom makes joined-room membership changes reactive; mx.getRoom alone is not.
    void allRoomIds;
    return recentThreads.reduce<VisibleRecentThreadItem[]>((visibleEntries, recentThread) => {
      if (
        visibleEntries.length >= visibleLimit ||
        !isRoomVisible(recentThread.roomId, archivedRooms)
      )
        return visibleEntries;

      const room = mx.getRoom(recentThread.roomId);
      if (!room || room.getMyMembership() !== 'join') return visibleEntries;

      visibleEntries.push({ ...recentThread, room });
      return visibleEntries;
    }, []);
  }, [allRoomIds, archivedRooms, mx, recentThreads, visibleLimit]);

  return (
    <ResizableThreadNavPanel
      key={userId}
      userId={userId}
      closed={closed}
      resizable={!closed}
      listId="recently-opened-nav-list"
      resizeLabel={t('recentThreads.resizeAria')}
      panelTestId="recently-opened-nav-panel"
      resizeTestId="recently-opened-resize-handle"
    >
      <NavCategory
        className={css.RecentlyOpenedCategory}
        data-testid="recently-opened-nav-category"
      >
        <NavCategoryHeader>
          <RoomNavCategoryButton
            ref={headingRef}
            closed={closed}
            data-category-id={RECENTLY_OPENED_NAV_CATEGORY_ID}
            onClick={handleCategoryClick}
          >
            {t('recentThreads.title')}
          </RoomNavCategoryButton>
        </NavCategoryHeader>
        {!closed && (
          <RecentlyOpenedList
            key={userId}
            entries={entries}
            userId={userId}
            openMenu={open}
            activeMenuKey={activeMenuKey}
          />
        )}
        {menu}
      </NavCategory>
    </ResizableThreadNavPanel>
  );
}
