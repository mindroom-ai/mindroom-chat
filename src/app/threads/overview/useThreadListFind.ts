import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useFindTarget } from '../../shortcuts/findTarget';
import { isKeyboardFocus } from './compactCardKeys';
import type { ThreadSearchBarHandle } from './ThreadSearchBar';

export type ThreadListFindHandle = (preferred?: HTMLElement) => void;

/** Routes conversation Find to an existing toolbar, or temporarily exposes a hidden one. */
export function useThreadListFind({
  containerRef,
  enabled,
  hidden = false,
  scopeKey,
}: {
  containerRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  hidden?: boolean;
  scopeKey: string;
}) {
  const searchRef = useRef<ThreadSearchBarHandle>(null);
  const preferred = useRef<HTMLElement>(undefined);
  const [revealedScope, setRevealedScope] = useState<string>();
  const findSearchRevealed = enabled && revealedScope === scopeKey;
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
    setRevealedScope(undefined);
  }, [enabled, scopeKey]);
  useLayoutEffect(() => {
    if (findSearchRevealed) searchRef.current?.openAndFocus();
  }, [findSearchRevealed]);
  useFindTarget({
    containerRef,
    enabled,
    priority: 2,
    handlers: {
      open: () => {
        if (searchRef.current) searchRef.current.openAndFocus();
        else if (hidden) setRevealedScope(scopeKey);
        else return false;
        return true;
      },
      isOpen: () => searchRef.current?.isOpen() ?? findSearchRevealed,
    },
  });
  return {
    searchRef,
    preferred,
    findSearchRevealed,
    concealSearch: () => {
      setRevealedScope(undefined);
      preferred.current = undefined;
    },
  };
}
