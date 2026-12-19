import { type PointerEvent, useCallback, useEffect, useRef, useState } from 'react';

/** How long after a press inside the composer ends it still counts, so its click lands first. */
export const PRESS_SETTLE_MS = 300;

/** Hold controls in place until a press ends and its click has had time to land. */
export const usePressHold = (onPressingChange: (pressing: boolean) => void) => {
  const pressEnd = useRef<() => void>(undefined);
  const settleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const reset = useCallback(() => {
    pressEnd.current?.();
    clearTimeout(settleTimer.current);
    settleTimer.current = undefined;
  }, []);
  useEffect(() => reset, [reset]);

  const active = useCallback(
    () => pressEnd.current !== undefined || settleTimer.current !== undefined,
    []
  );
  const onPointerDown = useCallback(
    ({ pointerId }: PointerEvent<HTMLElement>) => {
      // Only the first finger's release ends the press.
      if (pressEnd.current) return;
      reset();
      const end = (event: globalThis.PointerEvent) => {
        if (event.pointerId !== pointerId) return;
        pressEnd.current?.();
        settleTimer.current = setTimeout(() => {
          settleTimer.current = undefined;
          onPressingChange(false);
        }, PRESS_SETTLE_MS);
      };
      window.addEventListener('pointerup', end, true);
      window.addEventListener('pointercancel', end, true);
      pressEnd.current = () => {
        window.removeEventListener('pointerup', end, true);
        window.removeEventListener('pointercancel', end, true);
        pressEnd.current = undefined;
      };
      onPressingChange(true);
    },
    [onPressingChange, reset]
  );

  return { active, onPointerDown, reset };
};

export type ComposerExpansionInputs = {
  /** A phone's composer starts as one row; elsewhere it always shows two. */
  phone: boolean;
  /** Focus is in the composer, or one of its controls has a menu open (`useComposerFocus`). */
  focused: boolean;
  /**
   * A press that started inside the composer while it was expanded has not settled yet: the
   * composer listens for presses only then (`useComposerFocus`'s `onPointerDown`).
   */
  pressing: boolean;
  /**
   * The composer shows nothing typed (`isEmptyEditor`): any visible text counts, also a command
   * such as `/me` with nothing to send after it, which Send treats as empty.
   */
  empty: boolean;
  /** Something the composer shows asks for its room: files, a reply, a recording, a board, suggestions. */
  busy: boolean;
};

/**
 * Whether the composer shows its two rows: text above, controls below. On a phone it expands
 * while the user writes (focus, text, an open menu, or anything the composer holds) and
 * collapses back to one row only once focus has left it with nothing in it. A press inside the
 * expanded composer keeps it expanded until the press settles: iOS takes focus from the text on
 * the press of a button, before the button's click, and collapsing then would move the button
 * from under the finger before that click lands. A press on the collapsed composer must not
 * expand it, for the same reason the other way round, so the composer passes presses on only
 * while expanded.
 */
export const isComposerExpanded = ({
  phone,
  focused,
  pressing,
  empty,
  busy,
}: ComposerExpansionInputs): boolean => !phone || focused || pressing || !empty || busy;

// Focusing a header control, pending upload or failed-root notice should not move the bar.
const FIXED_CONTROLS =
  '[data-composer-header], [data-pending-submission="row"], [data-composer-stack-notice]';
const OPEN_MENU = `[aria-expanded="true"]:not(:is(${FIXED_CONTROLS}) *)`;

/**
 * Whether focus is in the composer (outside position-sensitive controls), or one of the editor controls has a
 * menu open (menus render in a portal), and whether a press that started in the composer has
 * yet to settle. Read from the document whenever focus moves in or out, and whenever the
 * composer's elements change: a focused control that is removed (a recording's discard button)
 * takes focus with it without a blur the composer would hear. Watches only while `watch` holds.
 */
export const useComposerFocus = (
  watch: boolean
): {
  focused: boolean;
  pressing: boolean;
  setRoot: (element: HTMLElement | null) => void;
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
} => {
  const stopWatching = useRef<() => void>(undefined);
  const [focused, setFocused] = useState(false);
  const [pressing, setPressing] = useState(false);
  const { onPointerDown } = usePressHold(setPressing);

  const setRoot = useCallback(
    (root: HTMLElement | null) => {
      stopWatching.current?.();
      stopWatching.current = undefined;
      if (!root || !watch) {
        setFocused(false);
        return;
      }
      const read = () => {
        const active = document.activeElement;
        setFocused(
          (root.contains(active) && !active?.closest(FIXED_CONTROLS)) ||
            root.querySelector(OPEN_MENU) !== null
        );
      };
      // Focus moving between two of its parts leaves the document's focus on the body for a
      // moment; read once it has landed.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const readSoon = () => {
        clearTimeout(timer);
        timer = setTimeout(read, 0);
      };
      read();
      root.addEventListener('focusin', read);
      root.addEventListener('focusout', readSoon);
      const observer = new MutationObserver(readSoon);
      observer.observe(root, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ['aria-expanded'],
      });
      stopWatching.current = () => {
        clearTimeout(timer);
        observer.disconnect();
        root.removeEventListener('focusin', read);
        root.removeEventListener('focusout', readSoon);
      };
    },
    [watch]
  );

  return { focused, pressing, setRoot, onPointerDown };
};
