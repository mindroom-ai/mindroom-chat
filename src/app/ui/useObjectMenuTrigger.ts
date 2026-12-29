import type { RectCords } from 'folds';
import { useRef, type SyntheticEvent } from 'react';
import { isComposingKey } from '../lib/keyboard';
import { useLongPress } from '../lib/hooks/useLongPress';

type OpenMenu = (anchor: RectCords, trigger: HTMLElement) => void;

const control = 'button, a[href], input, textarea, select, [contenteditable]';

/** Context gestures on an object's surface, not on nested controls, selections or React portals. */
export function useObjectMenuTrigger(
  open: OpenMenu,
  {
    enabled = true,
    point = true,
    allowControl,
    accept,
  }: {
    enabled?: boolean;
    point?: boolean;
    allowControl?: (control: Element) => boolean;
    accept?: (target: HTMLElement, surface: HTMLElement) => boolean;
  } = {}
) {
  const selectedAtMenuPress = useRef<boolean>(undefined);
  const accepts = ({ currentTarget, target, defaultPrevented }: SyntheticEvent<HTMLElement>) => {
    if (!enabled || defaultPrevented || !currentTarget.contains(target as Node)) return false;
    if (accept) return accept(target as HTMLElement, currentTarget);
    const nested = (target as HTMLElement).closest?.(control);
    return !nested || nested === currentTarget || allowControl?.(nested) === true;
  };
  const selectionIn = (element: HTMLElement) => {
    const selection = element.ownerDocument?.getSelection();
    if (!selection || selection.isCollapsed) return false;
    for (let i = 0; i < selection.rangeCount; i += 1) {
      if (selection.getRangeAt(i).intersectsNode(element)) return true;
    }
    return false;
  };
  const at = (x: number, y: number, surface: HTMLElement) =>
    point ? { x, y, width: 0, height: 0 } : surface.getBoundingClientRect();
  const longPress = useLongPress(
    (x, y, element) => open(at(x, y, element), element),
    (event) => accepts(event) && !selectionIn(event.currentTarget),
    (target, _x, _y, element) =>
      enabled && element.contains(target as Node) && !selectionIn(element)
  );
  return {
    ...longPress,
    // Capture before Safari selects a word, without replacing a surface's drag handler.
    onPointerDownCapture: (event: React.PointerEvent<HTMLElement>) => {
      const menuPress = event.button === 2 || (event.button === 0 && event.ctrlKey);
      selectedAtMenuPress.current =
        menuPress && accepts(event) ? selectionIn(event.currentTarget) : undefined;
    },
    onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
      const surface = event.currentTarget;
      const selectedBefore = selectedAtMenuPress.current ?? true;
      selectedAtMenuPress.current = undefined;
      if (!accepts(event) || (selectedBefore && selectionIn(surface))) return;
      event.preventDefault();
      event.stopPropagation();
      // Touch uses the same timer on every platform, including browsers that emit contextmenu.
      if ((event.nativeEvent as Partial<PointerEvent> | undefined)?.pointerType === 'touch') return;
      if (selectionIn(surface)) surface.ownerDocument.getSelection()?.removeAllRanges();
      open(at(event.clientX, event.clientY, surface), surface);
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
      if (
        !accepts(event) ||
        isComposingKey(event) ||
        event.repeat ||
        event.metaKey ||
        event.altKey ||
        event.ctrlKey
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      open(event.currentTarget.getBoundingClientRect(), event.target as HTMLElement);
    },
  };
}
