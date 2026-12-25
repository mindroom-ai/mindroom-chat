import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type KeyboardEventHandler,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { FocusTrap } from 'focus-trap-react';
import classNames from 'classnames';
import type { Position } from 'folds';
import { stopPropagation } from '../../lib/keyboard';
import { PopOut } from '../directional';
import { Menu, Surface } from '../glass/GlassPrimitives';
import { ScrollableMenu } from '../ScrollableMenu.css';
import { useLiveAnchor } from '../useAnchoredCard';
import { useRowInteraction } from '../rowInteraction';
import * as css from './Picker.css';

type PickerRole = 'menu' | 'dialog';

export function usePicker(role: PickerRole, disabled?: boolean) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [requestedOpen, setOpen] = useState(false);
  const open = requestedOpen && !disabled;
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    if (disabled) close();
  }, [disabled, close]);
  return {
    triggerProps: {
      type: 'button' as const,
      ref: triggerRef,
      disabled,
      'aria-haspopup': role,
      'aria-expanded': open,
      'aria-controls': open ? id : undefined,
    },
    popoverProps: { id, role, open, close, triggerRef },
    toggle: () => setOpen(!open),
  };
}

function TrappedPicker({
  contentRef,
  triggerRef,
  close,
  label,
  role,
  id,
  panelClassName,
  triggerWidth,
  focusOnOpen,
  onKeyDown,
  children,
}: {
  contentRef: RefObject<HTMLDivElement | null>;
  triggerRef: RefObject<HTMLButtonElement | null>;
  close: () => void;
  label: string;
  role: PickerRole;
  id: string;
  panelClassName?: string;
  triggerWidth: number;
  focusOnOpen?: (panel: HTMLDivElement) => boolean;
  onKeyDown?: KeyboardEventHandler<HTMLDivElement>;
  children: ReactNode;
}) {
  // Focus the popup itself, not a text field that would summon a phone keyboard.
  useEffect(() => {
    const panel = contentRef.current;
    if (panel && !focusOnOpen?.(panel)) panel.focus({ preventScroll: true });
  }, [contentRef, focusOnOpen]);
  const Panel = role === 'dialog' ? Surface : Menu;
  const isOpener = (event: Event) => triggerRef.current?.contains(event.target as Node) ?? false;
  const dismiss = () => {
    close();
    return true;
  };
  const dismissOnEscape = (event: KeyboardEvent | ReactKeyboardEvent) =>
    stopPropagation(event) && dismiss();
  return (
    <FocusTrap
      focusTrapOptions={{
        initialFocus: false,
        preventScroll: true,
        setReturnFocus: () => triggerRef.current ?? false,
        fallbackFocus: () => contentRef.current ?? document.body,
        escapeDeactivates: dismissOnEscape,
        clickOutsideDeactivates: (event) => {
          if (isOpener(event)) return false;
          // The transparent PopOut backdrop is not a focus destination. Keep its press from
          // blurring the opener as the picker releases focus back to its parent.
          if (event.target === contentRef.current?.closest('[data-popout]')) event.preventDefault();
          return dismiss();
        },
        allowOutsideClick: isOpener,
      }}
    >
      <Panel
        ref={contentRef}
        id={id}
        role={role}
        aria-label={label}
        tabIndex={-1}
        style={
          role === 'menu' && triggerWidth > 0
            ? ({ [css.PICKER_TRIGGER_WIDTH]: `${Math.round(triggerWidth)}px` } as CSSProperties)
            : undefined
        }
        className={classNames(
          role === 'dialog' ? css.DialogPanel : css.Menu,
          ScrollableMenu,
          panelClassName
        )}
        onKeyDown={(event) => {
          // Focus-trap handles wrapping in capture. Don't give the same Tab to FocusScope.
          if (event.key === 'Tab') event.stopPropagation();
          onKeyDown?.(event);
          // A portal bubbles through its React parents before the native trap hears the key.
          if (event.key === 'Escape') dismissOnEscape(event);
        }}
      >
        {children}
      </Panel>
    </FocusTrap>
  );
}

export function PickerPopover({
  trigger,
  open,
  popoutClassName,
  position = 'Bottom',
  ...props
}: Omit<Parameters<typeof TrappedPicker>[0], 'contentRef' | 'triggerWidth'> & {
  trigger: ReactNode;
  open: boolean;
  popoutClassName?: string;
  position?: Position;
}) {
  const { triggerRef, close } = props;
  const contentRef = useRef<HTMLDivElement>(null);
  const getTrigger = useCallback(() => triggerRef.current, [triggerRef]);
  const anchor = useLiveAnchor(open ? getTrigger : undefined, close, contentRef);
  useRowInteraction(open && !!anchor);
  return (
    <PopOut
      position={position}
      align="Start"
      offset={4}
      anchor={anchor}
      data-owns-focus=""
      className={popoutClassName}
      content={
        anchor && <TrappedPicker {...props} contentRef={contentRef} triggerWidth={anchor.width} />
      }
    >
      {trigger}
    </PopOut>
  );
}
