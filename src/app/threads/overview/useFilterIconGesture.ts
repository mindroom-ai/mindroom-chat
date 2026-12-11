import { useCallback, useEffect, useRef, useState, type MouseEventHandler, type Ref } from 'react';
import { mergeRefs } from 'react-aria/mergeRefs';
import { motionAllowed } from '../../ui/listMotion';
import './FilterBarMotion.css';

const glyphSelector = 'svg[data-icon-motion]';

const hasVisibleGlyph = (element: HTMLElement) =>
  [...element.querySelectorAll(glyphSelector)].some((glyph) => {
    if (glyph.checkVisibility) return glyph.checkVisibility({ opacityProperty: true });
    const { opacity, display } = getComputedStyle(glyph);
    return (
      opacity !== '0' &&
      display !== 'none' &&
      !!glyph.parentElement &&
      getComputedStyle(glyph.parentElement).display !== 'none'
    );
  });

// Transitions (for example the chevron's rotation) do not keep a gesture alive.
const hasRunningKeyframes = (element: HTMLElement | null) =>
  element
    ?.getAnimations?.({ subtree: true })
    .some((animation) => 'animationName' in animation && animation.playState !== 'finished');

type GestureVariant = '' | 'sort-asc' | 'sort-desc';

export function useFilterIconGesture<T extends HTMLElement = HTMLButtonElement>({
  click = true,
  enabled = true,
  selection,
  variant = '',
}: {
  click?: boolean;
  enabled?: boolean;
  selection?: { key: string; pressed: boolean };
  variant?: GestureVariant;
} = {}) {
  const key = selection?.key;
  const [seen, setSeen] = useState({
    key,
    enabled,
    gesture: undefined as GestureVariant | 'select' | undefined,
  });
  if (seen.key !== key || seen.enabled !== enabled) {
    // Optional controls can disappear without dispatching animationcancel.
    setSeen({
      key,
      enabled,
      gesture:
        enabled && selection?.pressed && motionAllowed() ? (seen.gesture ?? 'select') : undefined,
    });
  }
  const { gesture } = seen;

  const element = useRef<T | null>(null);
  const clear = useCallback(() => {
    setSeen((current) =>
      current.gesture === undefined ? current : { ...current, gesture: undefined }
    );
  }, []);
  useEffect(() => {
    if (gesture === undefined) return undefined;
    // Reduced motion can suppress a pending gesture before it has an animation to cancel.
    const preference = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
    const stopIfReduced = () => {
      if (preference?.matches) clear();
    };
    stopIfReduced();
    preference?.addEventListener?.('change', stopIfReduced);
    // The action can hide its own icon in the same commit (for example, Natural at wide widths).
    const frame =
      element.current?.getAnimations &&
      requestAnimationFrame(() => {
        if (hasRunningKeyframes(element.current) === false) clear();
      });
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      preference?.removeEventListener?.('change', stopIfReduced);
    };
  }, [gesture, clear]);

  const finish = useCallback(
    (event: Event) => {
      const anchor = element.current;
      if (!anchor || !(event.target instanceof Element) || !event.target.closest(glyphSelector))
        return;
      // A gesture may have several staggered parts. An unrelated CSS transition does not count.
      const playing = anchor
        .getAnimations?.({ subtree: true })
        .some((animation) => 'animationName' in animation && animation.playState !== 'finished');
      if (!playing) clear();
    },
    [clear]
  );
  const ref = useCallback(
    (node: T | null) => {
      element.current = node;
      if (!node) return undefined;
      // React exposes animationend, but not animationcancel.
      node.addEventListener('animationcancel', finish);
      return () => {
        node.removeEventListener('animationcancel', finish);
        element.current = null;
      };
    },
    [finish]
  );

  const play = () => {
    if (
      enabled &&
      gesture === undefined &&
      motionAllowed() &&
      element.current &&
      hasVisibleGlyph(element.current)
    )
      setSeen({ ...seen, gesture: variant });
  };

  return (onClick?: MouseEventHandler<T>, anchor?: Ref<T>) => ({
    ref: anchor ? mergeRefs(anchor, ref) : ref,
    'data-icon-gesture': gesture,
    onPointerEnter: (event: React.PointerEvent<T>) => {
      if (event.pointerType !== 'touch') play();
    },
    onClick: click
      ? (event: React.MouseEvent<T>) => {
          play();
          onClick?.(event);
        }
      : onClick,
    onAnimationEnd: (event: React.AnimationEvent<T>) => finish(event.nativeEvent),
  });
}
