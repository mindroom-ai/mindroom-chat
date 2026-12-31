import {
  type PointerEvent as ReactPointerEvent,
  type TouchEvent as ReactTouchEvent,
  useLayoutEffect,
  useRef,
} from 'react';
import { isIOS } from '../user-agent';
import { LONG_PRESS_MS, LONG_PRESS_SLOP } from './useLongPress';
import { usePanePaused } from './usePaneCollapsed';

/** WebKit can drop or retarget a tap's click when live content changes during the touch. */
export function useIOSThreadTap(
  selector: string,
  enabled: boolean,
  scopeKey?: string,
  hold?: (owner: Element) => (() => void) | undefined
) {
  const cancelRef = useRef<() => void>(undefined);
  const pointerDown = useRef<PointerEvent>(undefined);
  const paused = usePanePaused();
  const active = enabled && !paused;
  useLayoutEffect(
    () => () => {
      cancelRef.current?.();
      pointerDown.current = undefined;
    },
    [active, scopeKey]
  );

  const onPointerDownCapture = (event: ReactPointerEvent<HTMLElement>) => {
    if (
      active &&
      event.isPrimary &&
      event.pointerType === 'touch' &&
      isIOS() &&
      event.target instanceof Element &&
      event.target.closest(selector)
    )
      pointerDown.current = event.nativeEvent;
  };

  const onTouchStart = (event: ReactTouchEvent<HTMLElement>) => {
    if (!active || !isIOS() || event.defaultPrevented) return;
    const start = event.nativeEvent;
    const scope = event.currentTarget;
    const leaf = event.target;
    const touch = start.touches[0];
    if (start.touches.length !== 1 || !touch || !(leaf instanceof Element)) return;
    const owner = leaf.closest(selector);
    const live = () =>
      scope.isConnected &&
      scope.contains(owner) &&
      leaf.closest(selector) === owner &&
      !leaf.closest('[inert], [hidden], :disabled');
    const view = scope.ownerDocument.defaultView;
    if (!owner || !view || !live()) return;

    cancelRef.current?.();
    const controller = new view.AbortController();
    const { signal } = controller;
    const stopHolding = hold?.(owner);
    const cancel = () => {
      if (signal.aborted) return;
      controller.abort();
      pointerDown.current = undefined;
      cancelRef.current = undefined;
      view.clearTimeout(expiry);
      stopHolding?.();
    };
    const expiry = stopHolding ? view.setTimeout(cancel, LONG_PRESS_MS) : undefined;
    cancelRef.current = cancel;
    const stationary = (point: Touch) =>
      point.identifier === touch.identifier &&
      Math.hypot(point.clientX - touch.clientX, point.clientY - touch.clientY) < LONG_PRESS_SLOP;
    const move = ({ touches }: TouchEvent) => {
      if (touches.length !== 1 || !touches[0] || !stationary(touches[0])) cancel();
    };
    const click = (end: TouchEvent) => {
      // Touch identifiers are not pointer IDs.
      const down = pointerDown.current;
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
        end.target !== leaf ||
        !live()
      )
        return;

      end.preventDefault();
      if (!end.defaultPrevented) return;
      // Use the original leaf so nested handlers and swipe-tray capture still own the click.
      leaf.dispatchEvent(
        new view.PointerEvent('click', {
          bubbles: true,
          cancelable: true,
          composed: true,
          detail: 1,
          pointerId: down?.target === leaf ? down.pointerId : undefined,
          pointerType: 'touch',
          isPrimary: true,
          clientX: point.clientX,
          clientY: point.clientY,
          screenX: point.screenX,
          screenY: point.screenY,
          ctrlKey: end.ctrlKey,
          altKey: end.altKey,
          shiftKey: end.shiftKey,
          metaKey: end.metaKey,
        })
      );
    };
    const watch = { signal, capture: true, passive: true };
    // A pan moves the touch or cancels the pointer; a scroll event can just be a reveal.
    const cancelOn = ['touchstart', 'touchcancel', 'pointercancel', 'contextmenu', 'blur'];
    for (const type of cancelOn) view.addEventListener(type, cancel, watch);
    view.addEventListener('touchmove', move, watch);
    // Bubble past the long-press guard and other native handlers before taking over.
    view.addEventListener(
      'touchend',
      (end) => {
        // Keep the pressed row mounted until its click handlers have run.
        try {
          click(end);
        } finally {
          cancel();
        }
      },
      { signal, passive: false }
    );
  };

  return { onPointerDownCapture, onTouchStart };
}
