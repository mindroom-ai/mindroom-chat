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
    const layerWindow = window;
    let pointerPress = false;
    let clickTimer: number | undefined;
    const reset = () => {
      layerWindow.clearTimeout(clickTimer);
      pointerPress = false;
      hadMenuOnPress.current = false;
    };
    const onPointerDown = () => {
      layerWindow.clearTimeout(clickTimer);
      pointerPress = true;
      hadMenuOnPress.current = !!menusRef.current?.hasChildNodes();
    };
    const onMouseDown = () => {
      layerWindow.clearTimeout(clickTimer);
      // A child may already have closed on pointerdown. Keep that snapshot for the same press.
      if (!pointerPress || menusRef.current?.hasChildNodes()) {
        hadMenuOnPress.current = !!menusRef.current?.hasChildNodes();
      }
      pointerPress = false;
    };
    const onClick = () => {
      // Capture sees the click even if a trap stops it. Keep the snapshot through dispatch.
      layerWindow.clearTimeout(clickTimer);
      clickTimer = layerWindow.setTimeout(reset, 0);
    };
    layerWindow.addEventListener('pointerdown', onPointerDown, true);
    layerWindow.addEventListener('mousedown', onMouseDown, true);
    layerWindow.addEventListener('pointercancel', reset, true);
    layerWindow.addEventListener('click', onClick, true);
    return () => {
      reset();
      layerWindow.removeEventListener('pointerdown', onPointerDown, true);
      layerWindow.removeEventListener('mousedown', onMouseDown, true);
      layerWindow.removeEventListener('pointercancel', reset, true);
      layerWindow.removeEventListener('click', onClick, true);
    };
  }, [active]);
  return { menus, mountMenus, menusRef, hadMenuOnPress };
}
