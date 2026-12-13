import { useCallback, useEffect, useRef, useState } from 'react';
import { observeLayerHost } from '../lib/overlayFocus';

/** Keep the press that dismissed a nested menu from also dismissing the layer that hosts it. */
export function useNestedMenuHost(active = true) {
  const [menus, setMenus] = useState<HTMLDivElement | null>(null);
  const menusRef = useRef<HTMLDivElement | null>(null);
  const mountMenus = useCallback((node: HTMLDivElement | null) => {
    menusRef.current = node;
    if (node) observeLayerHost(node);
    setMenus(node);
  }, []);
  const hadMenuOnPress = useRef(false);
  useEffect(() => {
    if (!active || typeof window === 'undefined') return undefined;
    let pointerPress = false;
    let clickTimer: number | undefined;
    const reset = () => {
      window.clearTimeout(clickTimer);
      pointerPress = false;
      hadMenuOnPress.current = false;
    };
    const onPointerDown = () => {
      window.clearTimeout(clickTimer);
      pointerPress = true;
      hadMenuOnPress.current = !!menusRef.current?.hasChildNodes();
    };
    const onMouseDown = () => {
      window.clearTimeout(clickTimer);
      // A child may already have closed on pointerdown. Keep that snapshot for the same press.
      if (!pointerPress || menusRef.current?.hasChildNodes()) {
        hadMenuOnPress.current = !!menusRef.current?.hasChildNodes();
      }
      pointerPress = false;
    };
    const onClick = () => {
      // Capture sees the click even if a trap stops it. Keep the snapshot through dispatch.
      window.clearTimeout(clickTimer);
      clickTimer = window.setTimeout(reset, 0);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('pointercancel', reset, true);
    window.addEventListener('click', onClick, true);
    return () => {
      reset();
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('pointercancel', reset, true);
      window.removeEventListener('click', onClick, true);
    };
  }, [active]);
  return { menus, mountMenus, menusRef, hadMenuOnPress };
}
