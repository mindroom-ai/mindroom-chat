import type { RectCords } from 'folds';
import type { SyntheticEvent } from 'react';
import { isComposingKey } from '../lib/keyboard';
import { useLongPress } from '../lib/hooks/useLongPress';

type OpenMenu = (anchor: RectCords, trigger: HTMLElement) => void;

const control =
  'button, a[href], input, textarea, select, [contenteditable], [data-context-menu-ignore]';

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
  const accepts = ({ currentTarget, target, defaultPrevented }: SyntheticEvent<HTMLElement>) => {
    if (!enabled || defaultPrevented || !currentTarget.contains(target as Node)) return false;
    if (accept) return accept(target as HTMLElement, currentTarget);
    const nested = (target as HTMLElement).closest?.(control);
    return !nested || nested === currentTarget || allowControl?.(nested) === true;
  };
  const selectionIn = (element: HTMLElement) => {
    const selection = element.ownerDocument?.getSelection();
    return !!selection && !selection.isCollapsed && selection.containsNode(element, true);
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
    onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
      const surface = event.currentTarget;
      if (!accepts(event) || selectionIn(surface)) return;
      event.preventDefault();
      event.stopPropagation();
      // Touch uses the same timer on every platform, including browsers that emit contextmenu.
      if ((event.nativeEvent as Partial<PointerEvent> | undefined)?.pointerType === 'touch') return;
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
