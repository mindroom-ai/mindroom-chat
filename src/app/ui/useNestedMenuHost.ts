import { useCallback, useEffect, useRef, useState } from 'react';
import { observeLayerHost } from '../lib/overlayFocus';
import { useRowInteraction } from './rowInteraction';

/** Keep the press that dismissed a nested menu from also dismissing the layer that hosts it. */
export function useNestedMenuHost(active = true) {
  useRowInteraction(active);
  const [menus, setMenus] = useState<HTMLDivElement | null>(null);
  const menusRef = useRef<HTMLDivElement | null>(null);
  const mountMenus = useCallback((node: HTMLDivElement | null) => {
    menusRef.current = node;
    if (node) observeLayerHost(node);
    setMenus(node);
  }, []);
  const hasMenu = useCallback(() => !!menusRef.current?.hasChildNodes(), []);
  const hadMenuOnPress = useRef(false);
  useEffect(() => {
    if (!active || typeof window === 'undefined') return undefined;
    const layerWindow = window;
    let pointerPress = false;
    let resetTimer: number | undefined;
    const reset = () => {
      layerWindow.clearTimeout(resetTimer);
      pointerPress = false;
      hadMenuOnPress.current = false;
    };
    const onPointerDown = () => {
      layerWindow.clearTimeout(resetTimer);
      pointerPress = true;
      hadMenuOnPress.current = hasMenu();
    };
    const onMouseDown = () => {
      layerWindow.clearTimeout(resetTimer);
      // A child may already have closed on pointerdown. Keep that snapshot for the same press.
      const hasOpenMenu = hasMenu();
      if (!pointerPress || hasOpenMenu) hadMenuOnPress.current = hasOpenMenu;
      pointerPress = false;
    };
    const scheduleReset = (delay: number) => {
      // Keep the snapshot through click dispatch, even if a trap stops the click. Also clear it
      // after a release that never produces a click (for example, on a disabled menu item).
      layerWindow.clearTimeout(resetTimer);
      resetTimer = layerWindow.setTimeout(reset, delay);
    };
    const resetAfterPress = () => scheduleReset(0);
    // Compatibility mouse events may arrive in a later task after a touch release.
    const onPointerUp = (event: PointerEvent) =>
      scheduleReset(event.pointerType === 'touch' ? 400 : 0);
    layerWindow.addEventListener('pointerdown', onPointerDown, true);
    layerWindow.addEventListener('mousedown', onMouseDown, true);
    layerWindow.addEventListener('pointercancel', reset, true);
    layerWindow.addEventListener('pointerup', onPointerUp, true);
    layerWindow.addEventListener('mouseup', resetAfterPress, true);
    layerWindow.addEventListener('click', resetAfterPress, true);
    return () => {
      reset();
      layerWindow.removeEventListener('pointerdown', onPointerDown, true);
      layerWindow.removeEventListener('mousedown', onMouseDown, true);
      layerWindow.removeEventListener('pointercancel', reset, true);
      layerWindow.removeEventListener('pointerup', onPointerUp, true);
      layerWindow.removeEventListener('mouseup', resetAfterPress, true);
      layerWindow.removeEventListener('click', resetAfterPress, true);
    };
  }, [active, hasMenu]);
  return { menus, mountMenus, hasMenu, hadMenuOnPress };
}
