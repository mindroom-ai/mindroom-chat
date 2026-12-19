import { useEffect, useId, type ReactNode, type PointerEvent } from 'react';
import { Text, Tooltip } from 'folds';
import { PopOut } from './directional';
import { useAnchoredCard } from './useAnchoredCard';

type TipButtonProps = {
  /** The text the tip shows. */
  tip: ReactNode;
  align?: 'Start' | 'Center' | 'End';
  /** Dismiss on focus entering an iframe in the trigger's closest matching ancestor. */
  dismissOnFrameFocusWithin?: string;
  className?: string;
  'aria-label'?: string;
  children: ReactNode;
};

/**
 * A small button whose tip shows while a mouse rests on it, while it has focus, and after a tap,
 * which touch screens need since they have no hover; a tap elsewhere or Escape hides it, and it
 * follows the button as the page moves. For a short label whose whole text does not fit, such as
 * an agent's model name.
 */
export function TipButton({
  tip,
  align = 'Start',
  dismissOnFrameFocusWithin,
  children,
  ...props
}: TipButtonProps) {
  const tipId = useId();
  const { open, triggerRef, show, close, hover } = useAnchoredCard();
  const isOpen = !!open;

  useEffect(() => {
    if (!isOpen || !dismissOnFrameFocusWithin) return undefined;
    // On WebKit a tap may not focus the trigger, and a tap inside an iframe bypasses the parent.
    const onWindowBlur = (event: FocusEvent) => {
      const active = document.activeElement;
      if (!event.isTrusted || !(active instanceof HTMLIFrameElement)) return;
      if (triggerRef.current?.closest(dismissOnFrameFocusWithin)?.contains(active)) close();
    };
    window.addEventListener('blur', onWindowBlur);
    return () => window.removeEventListener('blur', onWindowBlur);
  }, [close, dismissOnFrameFocusWithin, isOpen, triggerRef]);

  return (
    <>
      {/* eslint-disable-next-line mindroom/no-raw-button -- The caller-sized label anchors the tooltip on hover, keyboard focus and tap. */}
      <button
        {...props}
        ref={triggerRef}
        type="button"
        aria-describedby={open ? tipId : undefined}
        onPointerEnter={hover.onPointerEnter}
        onPointerLeave={(event: PointerEvent) => {
          if (event.pointerType === 'mouse' && document.activeElement !== triggerRef.current)
            close();
        }}
        onFocus={() => show('focus')}
        onBlur={close}
        onClick={() => show('pinned')}
      >
        {children}
      </button>
      {/* folds' PopOut layer covers the screen; as a tip it lets the pointer through. The tip
          inside, not the layer, is the tooltip: on touch screens index.css hides tooltip layers
          in the body, the hover tips a tap would leave behind, and this one a tap opens. */}
      <PopOut
        style={{ pointerEvents: 'none' }}
        anchor={open?.anchor}
        position="Top"
        align={align}
        offset={4}
        content={
          <Tooltip
            id={tipId}
            role="tooltip"
            style={{ maxInlineSize: 'min(20rem, calc(100vw - 2rem))', overflowWrap: 'anywhere' }}
          >
            <Text size="T200">{tip}</Text>
          </Tooltip>
        }
      />
    </>
  );
}
