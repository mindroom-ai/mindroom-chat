import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { RectCords } from 'folds';

export type ObjectMenuOpening = { anchor: RectCords; trigger: HTMLElement; fromButton?: boolean };

/** An opening owns its dismissal and focus return, even if another opening replaces it. */
export function useObjectMenuState<Opening extends ObjectMenuOpening = ObjectMenuOpening>(
  scope?: string,
  fallbackFocus?: () => void
) {
  const [opening, setOpening] = useState<Opening>();
  const current = useRef<Opening>(undefined);
  useLayoutEffect(() => {
    setOpening(undefined);
    return () => {
      current.current = undefined;
    };
  }, [scope]);
  const open = useCallback((next: Opening) => {
    current.current = next;
    setOpening(next);
  }, []);
  const close = useCallback(
    (selected: Opening, restore?: boolean, leavingRow?: boolean) => {
      if (current.current !== selected) return false;
      current.current = undefined;
      setOpening(undefined);
      if (restore)
        requestAnimationFrame(() => {
          const { trigger } = selected;
          const doc = trigger.ownerDocument;
          if (!current.current && doc.activeElement === doc.body) {
            if (trigger.isConnected && !leavingRow) trigger.focus({ preventScroll: true });
            if (doc.activeElement === doc.body) fallbackFocus?.();
          }
        });
      return true;
    },
    [fallbackFocus]
  );
  return { opening, open, close };
}
