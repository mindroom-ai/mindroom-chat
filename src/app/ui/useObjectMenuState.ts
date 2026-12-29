import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { RectCords } from 'folds';

import { headerDismissTrap } from './useHeaderPopup';

export type ObjectMenuOpening = { anchor: RectCords; trigger: HTMLElement };

/** An opening owns its dismissal and focus return, even if another opening replaces it. */
export function useObjectMenuState<Opening extends ObjectMenuOpening = ObjectMenuOpening>(
  scope?: string,
  fallbackFocus?: () => void,
  restoreFocus?: (trigger: HTMLElement) => void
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
  const finish = () => {
    if (opening) close(opening);
  };
  // FocusTrap keeps its mount-time options, so dispatch to the committed opening.
  const dismiss = useRef<(restore?: boolean) => void>(undefined);
  useLayoutEffect(() => {
    dismiss.current = (restore) => {
      if (opening && close(opening, restore && !restoreFocus) && restore) {
        restoreFocus?.(opening.trigger);
      }
    };
    return () => {
      dismiss.current = undefined;
    };
  }, [opening, close, restoreFocus]);
  const trap = headerDismissTrap((restore) => dismiss.current?.(restore));
  return { opening, open, close, finish, trap };
}
