import { type TouchEvent as ReactTouchEvent, useLayoutEffect, useRef } from 'react';
import { isIOS } from '../user-agent';
import { LONG_PRESS_MS, LONG_PRESS_SLOP } from './useLongPress';
import { usePanePaused } from './usePaneCollapsed';

/** WebKit can drop or retarget a tap's click when live content changes during the touch. */
export function useIOSThreadTap(selector: string, scopeKey: string, { enabled = true } = {}) {
  const cancelRef = useRef<() => void>(undefined);
  const paused = usePanePaused();
  const active = enabled && !paused;
  useLayoutEffect(() => () => cancelRef.current?.(), [active, scopeKey]);

  const onTouchStart = (event: ReactTouchEvent<HTMLElement>) => {
    const { currentTarget: scope, target: leaf, nativeEvent: start } = event;
    if (!active || !isIOS() || event.defaultPrevented || !(leaf instanceof Element)) return;
    const touch = start.touches[0];
    if (start.touches.length !== 1 || !touch) return;
    const owner = leaf.closest(selector);
    const view = scope.ownerDocument.defaultView;
    if (!owner || !view) return;
    const live = () =>
      scope.isConnected &&
      scope.contains(owner) &&
      leaf.closest(selector) === owner &&
      !leaf.closest('[inert], [hidden], :disabled');
    if (!live()) return;

    cancelRef.current?.();
    const controller = new view.AbortController();
    const { signal } = controller;
    const cancel = () => {
      controller.abort();
      view.clearTimeout(expiry);
      cancelRef.current = undefined;
    };
    const expiry = view.setTimeout(cancel, LONG_PRESS_MS);
    cancelRef.current = cancel;

    const stationary = (point: Touch) =>
      point.identifier === touch.identifier &&
      Math.hypot(point.clientX - touch.clientX, point.clientY - touch.clientY) < LONG_PRESS_SLOP;
    const watch = { signal, capture: true, passive: true };
    for (const type of ['touchstart', 'touchcancel', 'pointercancel', 'contextmenu'])
      view.addEventListener(type, cancel, watch);
    view.addEventListener(
      'touchmove',
      ({ touches }) => {
        if (touches.length !== 1 || !touches[0] || !stationary(touches[0])) cancel();
      },
      watch
    );
    // Focus can move inside either surface during a tap. Only window blur cancels it.
    view.addEventListener('blur', cancel, { signal });
    // Let the row's long-press and swipe handlers see the lift before taking over.
    view.addEventListener(
      'touchend',
      (end) => {
        cancel();
        const point = end.changedTouches[0];
        if (
          start.defaultPrevented ||
          end.defaultPrevented ||
          !end.cancelable ||
          end.touches.length !== 0 ||
          end.changedTouches.length !== 1 ||
          !point ||
          !stationary(point) ||
          end.timeStamp - start.timeStamp >= LONG_PRESS_MS ||
          // React can normalize a native Text target to its parent.
          end.target !== start.target ||
          !live()
        )
          return;

        end.preventDefault();
        if (!end.defaultPrevented) return;
        leaf.dispatchEvent(
          new view.PointerEvent('click', {
            bubbles: true,
            cancelable: true,
            composed: true,
            detail: 1,
            pointerId: -1, // List motion accepts a click with an unknown pointer ID after lift.
            pointerType: 'touch',
            clientX: point.clientX,
            clientY: point.clientY,
            ctrlKey: end.ctrlKey,
            altKey: end.altKey,
            shiftKey: end.shiftKey,
            metaKey: end.metaKey,
          })
        );
      },
      { signal, passive: false }
    );
  };

  return { onTouchStart };
}
