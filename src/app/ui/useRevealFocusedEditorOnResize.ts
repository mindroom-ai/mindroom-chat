import { useEffect, type RefObject } from 'react';
import { isTextEditor } from '../lib/textEditor';

/** Keeps an active field visible when the keyboard shrinks a sheet's scroll area. */
export function useRevealFocusedEditorOnResize(
  viewportRef: RefObject<HTMLElement | null>,
  bodyRef = viewportRef
): void {
  useEffect(() => {
    const viewport = viewportRef.current;
    const body = bodyRef.current;
    if (!viewport || !body || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      const focused = viewport.ownerDocument.activeElement;
      if (focused && body.contains(focused) && isTextEditor(focused)) {
        focused.scrollIntoView({ block: 'nearest' });
      }
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [viewportRef, bodyRef]);
}
