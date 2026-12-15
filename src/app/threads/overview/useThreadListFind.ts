import { flushSync } from 'react-dom';
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { useFindTarget } from '../../shortcuts/findTarget';
import {
  captureCompactCardFocus,
  compactCardControl,
  findCompactCard,
  isKeyboardFocus,
  navigationIn,
} from './compactCardKeys';
import type { ThreadSearchBarHandle } from './ThreadSearchBar';

export type ThreadListFindHandle = (preferred?: HTMLElement) => void;
export type ThreadListFindReveal = {
  revealedScope: string | undefined;
  setRevealedScope: (scope: string | undefined) => void;
};

const rememberOrigin = (element: HTMLElement) => {
  const board = element.closest<HTMLElement>('[data-compact-columns-board]');
  if (!board) return element;
  const focus = captureCompactCardFocus(element, navigationIn(board)?.idOf, { matchLabel: false });
  if (!focus || (focus.card !== element && !focus.action)) return element;
  const { id, action } = focus;
  return () => {
    // The temporary toolbar can clip the original control until it closes.
    if (element.isConnected) return element;
    const control = compactCardControl(findCompactCard(board, id), action);
    const body = control?.closest('[data-compact-column-body]');
    if (!control || !body) return undefined;
    const { top, bottom, left, right } = control.getBoundingClientRect();
    const column = body.getBoundingClientRect();
    const viewport = board.getBoundingClientRect();
    // A mounted overscan card can still be outside either scrollport.
    return Math.max(top, column.top) < Math.min(bottom, column.bottom) &&
      Math.max(left, viewport.left) < Math.min(right, viewport.right)
      ? control
      : undefined;
  };
};

/** Routes conversation Find to an existing toolbar, or temporarily exposes a hidden one. */
export function useThreadListFind({
  containerRef,
  fallbackFocusRef = containerRef,
  enabled,
  hidden = false,
  scopeKey,
  reveal,
  flushSearch,
  openFallback,
}: {
  containerRef: RefObject<HTMLElement | null>;
  fallbackFocusRef?: RefObject<HTMLElement | null>;
  enabled: boolean;
  hidden?: boolean;
  scopeKey: string;
  reveal?: ThreadListFindReveal;
  flushSearch?: (draft: string, clearFreeText?: boolean) => void;
  openFallback?: ThreadListFindHandle;
}) {
  const invokingFocus = useRef<ReturnType<typeof rememberOrigin>>(null);
  const searchHandleRef = useRef<ThreadSearchBarHandle | null>(null);
  const pendingFocus = useRef(false);
  const searchRef = useCallback((handle: ThreadSearchBarHandle | null) => {
    searchHandleRef.current = handle;
    if (handle && pendingFocus.current) {
      pendingFocus.current = false;
      handle.openAndFocus();
    }
  }, []);
  const listRef = useRef<ThreadListFindHandle>(null);
  const preferred = useRef<HTMLElement>(undefined);
  const setRevealedScope = reveal?.setRevealedScope;
  const findSearchRevealed = enabled && hidden && reveal?.revealedScope === scopeKey;
  useEffect(() => {
    if (
      !enabled ||
      typeof document === 'undefined' ||
      typeof document.addEventListener !== 'function'
    )
      return undefined;
    const rememberCard = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLElement) || !containerRef.current?.contains(target)) return;
      const row = target.closest<HTMLElement>('[data-thread-root-id], [data-message-id]');
      if (row && (isKeyboardFocus(row) || isKeyboardFocus(target))) preferred.current = row;
    };
    document.addEventListener('focusin', rememberCard);
    return () => {
      document.removeEventListener('focusin', rememberCard);
      preferred.current = undefined;
    };
  }, [containerRef, enabled, scopeKey]);
  useLayoutEffect(() => {
    if (!enabled) searchHandleRef.current?.close();
    return () => {
      setRevealedScope?.(undefined);
      invokingFocus.current = null;
      pendingFocus.current = false;
    };
  }, [enabled, scopeKey, setRevealedScope]);
  useLayoutEffect(() => {
    if (!hidden) setRevealedScope?.(undefined);
    else if (!findSearchRevealed) {
      invokingFocus.current = null;
      pendingFocus.current = false;
    }
  }, [findSearchRevealed, hidden, setRevealedScope]);
  useFindTarget({
    containerRef,
    enabled,
    priority: 2,
    handlers: {
      open: () => {
        const search = searchHandleRef.current;
        if (!search && (!hidden || !setRevealedScope)) {
          invokingFocus.current = null;
          return false;
        }
        const pane = containerRef.current;
        const origin = pane?.ownerDocument.activeElement;
        if (
          origin instanceof HTMLElement &&
          pane?.contains(origin) &&
          !origin.closest('[data-search-bar]')
        ) {
          invokingFocus.current = rememberOrigin(origin);
        } else if (
          invokingFocus.current instanceof HTMLElement &&
          !invokingFocus.current.isConnected
        ) {
          invokingFocus.current = null;
        }
        if (search) search.openAndFocus();
        else {
          pendingFocus.current = true;
          setRevealedScope?.(scopeKey);
        }
        return true;
      },
    },
  });
  const conceal = (restoreVisible: boolean) => {
    pendingFocus.current = false;
    const saved = invokingFocus.current;
    const restoreHidden = hidden && findSearchRevealed;
    let origin: HTMLElement | null | undefined;
    if (restoreHidden || restoreVisible) origin = typeof saved === 'function' ? saved() : saved;
    if (origin?.isConnected && !origin.closest('[inert]')) {
      origin.focus({ preventScroll: true });
    }
    if (restoreHidden) {
      const fallback = fallbackFocusRef.current;
      if (fallback && fallback.ownerDocument.activeElement !== origin) {
        fallback.focus({ preventScroll: true });
      }
    }
    invokingFocus.current = null;
    setRevealedScope?.(undefined);
    preferred.current = undefined;
  };
  return {
    searchRef,
    listRef,
    findSearchRevealed,
    concealSearch: () => conceal(false),
    submitSearch: (draft: string) => {
      if (!flushSearch) return;
      flushSync(() => flushSearch(draft));
      (listRef.current ?? openFallback)?.(preferred.current);
    },
    escapeSearch: (draft: string) => {
      flushSearch?.(draft, true);
      conceal(true);
    },
  };
}
