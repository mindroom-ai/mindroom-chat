import { createElement, PureComponent, type RefObject, useLayoutEffect, useRef } from 'react';
import {
  captureCompactCardFocus,
  type CompactCardAction,
  isKeyboardFocus,
  navigationIn,
} from './compactCardKeys';

type FocusedCard = { element: Element; id: string; index: number; action?: CompactCardAction };
type FocusRecoveryOptions = {
  viewRef: RefObject<HTMLElement | null>;
  ids: readonly string[];
  idOf?: (card: HTMLElement) => string | undefined;
};
type SnapshotProps = FocusRecoveryOptions & { snapshotRef: RefObject<FocusedCard | null> };

/** Snapshot before DOM mutations, not during render or after cards have unmounted. */
class CompactFocusSnapshot extends PureComponent<SnapshotProps> {
  override getSnapshotBeforeUpdate({ ids, idOf }: SnapshotProps): FocusedCard | null {
    const view = this.props.viewRef.current;
    if (!view || typeof document === 'undefined') return null;
    const element = view.ownerDocument.activeElement;
    if (!element || !view.contains(element) || !isKeyboardFocus(element)) return null;
    const focus = captureCompactCardFocus(element, idOf);
    const index = focus ? ids.indexOf(focus.id) : -1;
    return focus && index >= 0 ? { element, id: focus.id, action: focus.action, index } : null;
  }

  override componentDidUpdate(_prev: SnapshotProps, _state: unknown, snapshot: FocusedCard | null) {
    this.props.snapshotRef.current = snapshot;
  }

  override render() {
    return null;
  }
}

/** Recover focus on logical order changes, not when scrolling only unmounts an off-window card. */
export function useCompactFocusRecovery({ viewRef, ids, idOf }: FocusRecoveryOptions) {
  const snapshotRef = useRef<FocusedCard | null>(null);
  // Run after the caller registers navigation for the new order.
  useLayoutEffect(() => {
    const before = snapshotRef.current;
    snapshotRef.current = null;
    const view = viewRef.current;
    if (!before || !view || view.contains(before.element)) return;
    const { activeElement, body } = view.ownerDocument;
    if (activeElement && activeElement !== body) return;
    const nav = navigationIn(view);
    if (ids.includes(before.id)) nav?.focus(before.id, before.action);
    else if (ids.length) nav?.focus(ids[Math.min(before.index, ids.length - 1)]);
    else view.focus({ preventScroll: true });
  }, [ids, idOf, viewRef]);
  return createElement(CompactFocusSnapshot, { viewRef, ids, idOf, snapshotRef });
}
