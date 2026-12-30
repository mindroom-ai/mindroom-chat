import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { RectCords } from 'folds';
import type { ThreadFilterState } from '../../event-store/threads/roomThreadOverviewModel';
import type { CompactThreadCardViewModel } from '../../event-store/threads/types';
import { findCompactCard } from './compactCardKeys';
import { focusBesideHiddenIgnoredCard } from './CompactThreadCardChrome';

export type ThreadActionsMenuState = {
  roomId: string;
  rootId: string;
  anchor: RectCords;
  trigger?: HTMLElement;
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
    (trigger ?? list?.querySelector<HTMLElement>(listSelector))?.focus();
  };
  return { menu, openMenu, clearMenu, closeMenu };
}
