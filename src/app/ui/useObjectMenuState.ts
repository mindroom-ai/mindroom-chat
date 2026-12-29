import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { RectCords } from 'folds';

type Opening = { anchor: RectCords; trigger: HTMLElement; fromButton: boolean };

/** An opening owns its dismissal and focus return, even if another opening replaces it. */
export function useObjectMenuState(scope?: string) {
  const [opening, setOpening] = useState<Opening>();
  const current = useRef<Opening>(undefined);
  useLayoutEffect(() => {
    setOpening(undefined);
    return () => {
      current.current = undefined;
    };
  }, [scope]);
  const open = useCallback((anchor: RectCords, trigger: HTMLElement, fromButton = false) => {
    const next = { anchor, trigger, fromButton };
    current.current = next;
    setOpening(next);
  }, []);
  const close = useCallback((selected: Opening, restore?: boolean) => {
    if (current.current !== selected) return false;
    current.current = undefined;
    setOpening(undefined);
    if (restore)
      requestAnimationFrame(() => {
        const { trigger } = selected;
        const { activeElement, body } = trigger.ownerDocument;
        if (!current.current && trigger.isConnected && activeElement === body) {
          trigger.focus({ preventScroll: true });
        }
      });
    return true;
  }, []);
  return { opening, open, close };
}
