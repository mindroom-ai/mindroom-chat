import {
  type MouseEvent as ReactMouseEvent,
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
  scopeKey: string,
  {
    enabled = true,
    paintOnly = false,
    actionSelector,
    hold,
  }: {
    enabled?: boolean;
    paintOnly?: boolean;
    actionSelector?: string;
    hold?: (owner: Element) => (() => void) | undefined;
  } = {}
) {
  const cancelRef = useRef<() => void>(undefined);
  const pointerDown = useRef<{
    owner: WeakRef<Element>;
    action: WeakRef<Element>;
    target?: WeakRef<Element>;
    id: number;
    selectable: boolean;
  }>(undefined);
  const paused = usePanePaused();
  const available = enabled && !paused;
  const active = available && !paintOnly;
  useLayoutEffect(() => () => cancelRef.current?.(), [active, scopeKey]);
  useLayoutEffect(
    () => () => {
      // A scope change can reuse the option node, so keep the receipt but disable activation.
      if (pointerDown.current) pointerDown.current.selectable = false;
    },
    [scopeKey]
  );

  const ownerAt = (scope: HTMLElement, leaf: Element) => {
    const owner = leaf.closest(selector);
    return scope.contains(owner) ? owner : null;
  };
  const actionAt = (owner: Element) =>
    actionSelector ? owner.querySelector(actionSelector) : owner;
  const onPointerDownCapture = (event: ReactPointerEvent<HTMLElement>) => {
    if (!event.isPrimary) return;
    pointerDown.current = undefined;
    const { currentTarget, target, pointerId } = event;
    if (!available || !isIOS() || event.pointerType !== 'touch' || !(target instanceof Element))
      return;
    const owner = ownerAt(currentTarget, target);
    const action = owner && actionAt(owner);
    if (owner && action)
      pointerDown.current = {
        owner: new WeakRef(owner),
        action: new WeakRef(action),
        target: new WeakRef(target),
        id: pointerId,
        // A paint-only row can become selectable before its compatibility click arrives.
        selectable: active,
      };
  };

  const onClickCapture = (event: ReactMouseEvent<HTMLElement>) => {
    const down = pointerDown.current;
    // WebKit can send a mouse compatibility click with the initiating touch's signed ID.
    if (
      !down ||
      !event.detail ||
      (event.nativeEvent as PointerEvent).pointerId !== down.id ||
      !(event.target instanceof Node) ||
      !event.currentTarget.contains(event.target)
    )
      return;
    pointerDown.current = undefined;
    const owner = down.owner.deref();
    // A live update can move the original row aside even if it is still mounted.
    if (
      down.selectable &&
      owner &&
      event.currentTarget.contains(owner) &&
      owner.contains(event.target) &&
      actionAt(owner) === down.action.deref()
    )
      return;
    event.preventDefault();
    event.stopPropagation();
  };

  const onTouchStart = (event: ReactTouchEvent<HTMLElement>) => {
    const down = pointerDown.current;
    const { currentTarget: scope, target: leaf, nativeEvent: start } = event;
    const paired = down?.target ? down : undefined;
    // Touch identifiers are not pointer IDs; list motion accepts -1 for an unknown ID.
    const pointerId = paired && paired.target?.deref() === leaf ? paired.id : -1;
    // Consume the pairing, but keep the owner receipt in case WebKit dispatches a click later.
    if (down) down.target = undefined;
    if (!active || paired?.selectable === false || !isIOS() || event.defaultPrevented) return;
    const touch = start.touches[0];
    if (start.touches.length !== 1 || !touch || !(leaf instanceof Element)) return;
    const owner = ownerAt(scope, leaf);
    const action = owner && actionAt(owner);
    const view = scope.ownerDocument.defaultView;
    if (!owner || !action || !view || (paired && paired.action.deref() !== action)) return;
    const live = () =>
      scope.isConnected &&
      ownerAt(scope, leaf) === owner &&
      actionAt(owner) === action &&
      !leaf.closest('[inert], [hidden], :disabled');
    if (!live()) return;

    cancelRef.current?.();
    const controller = new view.AbortController();
    const { signal } = controller;
    const stopHolding = hold?.(owner);
    const cancel = () => {
      if (signal.aborted) return;
      controller.abort();
      cancelRef.current = undefined;
      view.clearTimeout(expiry);
      stopHolding?.();
    };
    // Delegated scopes can outlive the touched node and never see its touchend.
    const expiry = view.setTimeout(cancel, LONG_PRESS_MS);
    cancelRef.current = cancel;
    const stationary = (point: Touch) =>
      point.identifier === touch.identifier &&
      Math.hypot(point.clientX - touch.clientX, point.clientY - touch.clientY) < LONG_PRESS_SLOP;
    const move = ({ touches }: TouchEvent) => {
      if (touches.length !== 1 || !touches[0] || !stationary(touches[0])) cancel();
    };
    const click = (end: TouchEvent) => {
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
        // React normalizes a native Text target to its parent.
        end.target !== start.target ||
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
          pointerId,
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
    const cancelOn = ['touchstart', 'touchcancel', 'pointercancel', 'contextmenu'];
    for (const type of cancelOn) view.addEventListener(type, cancel, watch);
    view.addEventListener('touchmove', move, watch);
    // Only the window losing focus cancels a press, not a blur inside it.
    view.addEventListener('blur', cancel, { signal });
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

  return { onPointerDownCapture, onTouchStart, onClickCapture };
}
