import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { RectCords } from 'folds';

import { setOverlayReturnGuard } from '../lib/overlayFocus';
import { headerDismissTrap } from './useHeaderPopup';

export type ObjectMenuOpening = { anchor: RectCords; trigger: HTMLElement };

/** An opening owns its dismissal and focus return, even if another opening replaces it. */
export function useObjectMenuState<Opening extends ObjectMenuOpening = ObjectMenuOpening>(
  scope?: string,
  fallbackFocus?: () => void,
  restoreFocus?: (trigger?: HTMLElement) => void
) {
  const [stored, setOpening] = useState<{ scope?: string; value?: Opening; version?: number }>({
    scope,
  });
  const opening = stored.scope === scope ? stored.value : undefined;
  const current = useRef<Opening>(undefined);
  const focusFrame = useRef<number>(undefined);
  const focusVersion = useRef(0);
  const cancelFocus = useCallback(() => {
    focusVersion.current += 1;
    if (focusFrame.current !== undefined) cancelAnimationFrame(focusFrame.current);
    focusFrame.current = undefined;
  }, []);
  useLayoutEffect(() => {
    setOpening((state) => (state.scope === scope && !state.value ? state : { scope }));
    return () => {
      current.current = undefined;
      cancelFocus();
    };
  }, [scope, cancelFocus]);
  const open = useCallback(
    (next: Opening) => {
      cancelFocus();
      current.current = next;
      const version = focusVersion.current;
      setOpening(({ scope }) => ({ scope, value: next, version }));
    },
    [cancelFocus]
  );
  const close = useCallback(
    (selected: Opening, restore?: boolean, skipTrigger?: boolean) => {
      if (current.current !== selected) return false;
      current.current = undefined;
      setOpening(({ scope }) => ({ scope }));
      if (restore)
        focusFrame.current = requestAnimationFrame(() => {
          focusFrame.current = undefined;
          const { trigger } = selected;
          if (restoreFocus) return restoreFocus(skipTrigger ? undefined : trigger);
          const doc = trigger.ownerDocument;
          if (!current.current && doc.activeElement === doc.body) {
            if (trigger.isConnected && !skipTrigger) trigger.focus({ preventScroll: true });
            if (doc.activeElement === doc.body) fallbackFocus?.();
          }
        });
      return true;
    },
    [fallbackFocus, restoreFocus]
  );
  const finish = () => {
    if (opening) close(opening);
  };
  // FocusTrap keeps its mount-time options, so dispatch to the committed opening.
  const dismiss = useRef<(restore?: boolean) => void>(undefined);
  useLayoutEffect(() => {
    dismiss.current = (restore) => {
      if (opening) close(opening, restore);
    };
    return () => {
      dismiss.current = undefined;
    };
  }, [opening, close]);
  const trap = headerDismissTrap((restore) => dismiss.current?.(restore));
  const { version } = stored;
  const layerRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (node && version !== undefined)
        setOverlayReturnGuard(node, () => version === focusVersion.current);
    },
    [version]
  );
  return { opening, open, close, finish, trap, layerRef };
}
