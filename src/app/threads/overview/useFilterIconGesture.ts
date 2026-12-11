import { useCallback, useEffect, useRef, useState, type MouseEventHandler, type Ref } from 'react';
import { mergeRefs } from 'react-aria/mergeRefs';
import { LONGEST_PLAY_MS, motionAllowed } from '../../ui/listMotion';
import { glyphSelector } from './FilterBarMotion.css';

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

type GestureVariant = '' | 'sort-natural' | 'sort-asc' | 'sort-desc';

export function useFilterIconGesture({
  variant = '',
  clickVariant = variant,
}: {
  variant?: GestureVariant;
  clickVariant?: GestureVariant | 'select';
} = {}) {
  const [gesture, setGesture] = useState<GestureVariant | 'select' | undefined>();
  const element = useRef<HTMLButtonElement | null>(null);
  const clear = useCallback(() => setGesture(undefined), []);
  useEffect(() => {
    if (gesture === undefined) return undefined;
    // Motion can be suppressed before a pending gesture has an animation to cancel.
    const preference = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)');
    const doc = globalThis.document;
    const stopIfDisallowed = () => {
      if (!motionAllowed()) clear();
    };
    stopIfDisallowed();
    preference?.addEventListener?.('change', stopIfDisallowed);
    doc?.addEventListener('visibilitychange', stopIfDisallowed);
    // The action can hide its own icon before the browser creates any keyframes.
    const frame =
      element.current?.getAnimations &&
      requestAnimationFrame(() => {
        if (hasRunningKeyframes(element.current) === false) clear();
      });
    const timeout = setTimeout(() => {
      // An explicitly paused CSS animation can outlive the fallback and still finish normally.
      const animations = element.current?.getAnimations?.({ subtree: true });
      if (!animations?.some((a) => 'animationName' in a && a.playState === 'paused')) clear();
    }, LONGEST_PLAY_MS);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timeout);
      preference?.removeEventListener?.('change', stopIfDisallowed);
      doc?.removeEventListener('visibilitychange', stopIfDisallowed);
    };
  }, [gesture, clear]);

  const finish = useCallback(
    (event: Event) => {
      const anchor = element.current;
      if (!anchor || !(event.target instanceof Element) || !event.target.closest(glyphSelector))
        return;
      // A gesture may have several staggered parts. An unrelated CSS transition does not count.
      if (!hasRunningKeyframes(anchor)) clear();
    },
    [clear]
  );
  const ref = useCallback(
    (node: HTMLButtonElement | null) => {
      element.current = node;
      if (!node) return undefined;
      // React exposes animationend, but not animationcancel.
      node.addEventListener?.('animationcancel', finish);
      return () => {
        node.removeEventListener?.('animationcancel', finish);
        element.current = null;
      };
    },
    [finish]
  );

  const play = (next: GestureVariant | 'select') => {
    if (motionAllowed() && element.current && hasVisibleGlyph(element.current))
      setGesture((current) => current ?? next);
  };

  // Keep the trigger ref and animationcancel listener attached across gesture updates.
  const merged = useRef<{ anchor?: Ref<HTMLButtonElement>; ref: Ref<HTMLButtonElement> }>({ ref });
  const bind = (
    onClick?: MouseEventHandler<HTMLButtonElement>,
    anchor?: Ref<HTMLButtonElement>
  ) => {
    if (merged.current.anchor !== anchor) {
      merged.current = { anchor, ref: anchor ? mergeRefs(anchor, ref) : ref };
    }
    return {
      ref: merged.current.ref,
      'data-icon-gesture': gesture,
      onPointerEnter: (event: React.PointerEvent<HTMLButtonElement>) => {
        if (event.pointerType !== 'touch') play(variant);
      },
      onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
        play(clickVariant);
        onClick?.(event);
      },
      onAnimationEnd: (event: React.AnimationEvent<HTMLButtonElement>) => finish(event.nativeEvent),
    };
  };
  return { gesture, bind };
}
