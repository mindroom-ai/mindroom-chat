import {
  lazy,
  Suspense,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react';
import type { RectCords } from 'folds';
import { useAtom, useAtomValue } from 'jotai';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import { classifyThreadWorkflow } from '../../event-store/threads/threadWorkflow';
import type { CompactThreadCardViewModel } from '../../event-store/threads/types';
import { PowerLevelsContextProvider, usePowerLevels } from '../../matrix/hooks/usePowerLevels';
import { navigationRoomsAtom } from '../../matrix/state/archivedRooms';
import { mDirectAtom } from '../../matrix/state/mDirectList';
import type { ThreadActionsMenuProps } from '../ThreadActionsMenu';
import {
  crossRoomThreadIndexAtom,
  getCrossRoomThreadIndexKey,
} from '../cross-room/crossRoomThreadIndex';
import { makeThreadSidebarPreferencesAtom } from '../cross-room/threadSidebarPreferences';
import { isLiveThreadBucket, isLiveThreadRoom } from '../page/liveThreadWorkflow';
import { findCompactCard, navigationIn } from './compactCardKeys';
import { focusBesideHiddenIgnoredCard } from './CompactThreadCardChrome';

const ThreadActionsMenu = lazy(() =>
  import('../ThreadActionsMenu').then((module) => ({ default: module.ThreadActionsMenu }))
);

function LazyThreadActionsMenu(props: ThreadActionsMenuProps) {
  return (
    <Suspense fallback={null}>
      <ThreadActionsMenu {...props} />
    </Suspense>
  );
}

/** Both global and space All threads use the card menu outside the room's providers. */
function CrossRoomThreadActionsMenu(props: ThreadActionsMenuProps) {
  const { room, rootId, threadRecord } = props;
  const powerLevels = usePowerLevels(room);
  const [{ pinnedThreadKeys }, updateSidebar] = useAtom(
    makeThreadSidebarPreferencesAtom(room.myUserId)
  );
  const threadKey = getCrossRoomThreadIndexKey(room.roomId, rootId);
  const directRoomIds = useAtomValue(mDirectAtom);
  const navigationRoomIds = useAtomValue(navigationRoomsAtom);
  const indexed = useAtomValue(crossRoomThreadIndexAtom).entries.has(threadKey);
  const pinned = pinnedThreadKeys.includes(threadKey);
  const status = threadRecord?.status;
  // Use the displayed workflow (including waiting signals and triggers). Pinning revives Quiet.
  // An old pin remains removable even if the room cannot appear in Live anymore.
  const offerPin =
    pinned ||
    (indexed &&
      status &&
      !status.isIgnored &&
      navigationRoomIds.includes(room.roomId) &&
      isLiveThreadRoom(room, directRoomIds) &&
      isLiveThreadBucket(classifyThreadWorkflow(status, Date.now())));
  return (
    <PowerLevelsContextProvider value={powerLevels}>
      <LazyThreadActionsMenu
        {...props}
        sidebarPin={
          offerPin
            ? { pinned, onToggle: () => updateSidebar({ type: 'TOGGLE_PIN', threadKey }) }
            : undefined
        }
      />
    </PowerLevelsContextProvider>
  );
}

export function CompactThreadActionsMenu({
  crossRoom,
  ...props
}: Omit<ThreadActionsMenuProps, 'sidebarPin'> & { crossRoom: boolean }) {
  return crossRoom ? (
    <CrossRoomThreadActionsMenu {...props} />
  ) : (
    <LazyThreadActionsMenu {...props} />
  );
}

export type ThreadActionsMenuState = {
  roomId: string;
  rootId: string;
  anchor: RectCords;
  trigger?: HTMLElement;
  focusIndex?: number;
  viewModel: CompactThreadCardViewModel;
  initialDialog?: 'snooze';
};

export function useThreadActionsMenu({
  listRef,
  listSelector,
  ignoredFilter,
  passive = false,
  scopeKey,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  listSelector: string;
  ignoredFilter?: ThreadFilterState['ignored'];
  passive?: boolean;
  scopeKey: string;
}) {
  const [menu, setMenu] = useState<ThreadActionsMenuState>();
  const menuRef = useRef<ThreadActionsMenuState>(undefined);
  const openMenu = useCallback((next: ThreadActionsMenuState) => {
    menuRef.current = next;
    setMenu(next);
  }, []);
  const clearMenu = useCallback((selected: ThreadActionsMenuState) => {
    if (menuRef.current !== selected) return false;
    menuRef.current = undefined;
    setMenu(undefined);
    return true;
  }, []);
  useLayoutEffect(() => {
    if (menuRef.current) clearMenu(menuRef.current);
  }, [clearMenu, scopeKey]);

  const closeMenu = (selected: ThreadActionsMenuState, cardKey: string, nextIgnored?: boolean) => {
    if (!clearMenu(selected) || passive) return;
    const list = listRef.current;
    if (
      nextIgnored !== undefined &&
      focusBesideHiddenIgnoredCard(list, cardKey, ignoredFilter, nextIgnored)
    ) {
      return;
    }
    const trigger = selected.trigger?.isConnected
      ? selected.trigger
      : findCompactCard(list, cardKey);
    // Resolve can remove the keyboard trigger while its menu still owns focus.
    if (!trigger && selected.focusIndex !== undefined) {
      const nav = navigationIn(list);
      if (nav?.focus(nav.ids[Math.min(selected.focusIndex, nav.ids.length - 1)])) return;
    }
    (trigger ?? list?.querySelector<HTMLElement>(listSelector))?.focus();
  };
  return { menu, openMenu, clearMenu, closeMenu };
}
