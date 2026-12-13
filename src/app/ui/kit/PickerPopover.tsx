import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import classNames from 'classnames';
import { stopPropagation } from '../../lib/keyboard';
import { useLatestRef } from '../../lib/hooks/useLatestRef';
import { PopOut } from '../directional';
import { Menu, Surface } from '../glass/GlassPrimitives';
import { ScrollableMenu } from '../ScrollableMenu.css';
import { useLiveAnchor } from '../useAnchoredCard';
import * as css from './Picker.css';

export function usePicker(disabled = false) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => {
    if (disabled) close();
  }, [disabled, close]);
  return { triggerRef, open: open && !disabled, setOpen, close };
}

function TrappedPicker({
  contentRef,
  triggerRef,
  close,
  label,
  role,
  id,
  panelClassName,
  children,
}: {
  contentRef: RefObject<HTMLDivElement | null>;
  triggerRef: RefObject<HTMLButtonElement | null>;
  close: () => void;
  label: string;
  role: 'menu' | 'dialog';
  id: string;
  panelClassName?: string;
  children: ReactNode;
}) {
  const latestClose = useLatestRef(close);
  // Focus the popup itself, not a text field that would summon a phone keyboard.
  useEffect(() => {
    contentRef.current?.focus({ preventScroll: true });
  }, [contentRef]);
  const Panel = role === 'dialog' ? Surface : Menu;
  const isOpener = (event: Event) => triggerRef.current?.contains(event.target as Node) ?? false;
  const dismiss = () => {
    latestClose.current();
    return true;
  };
  return (
    <FocusTrap
      focusTrapOptions={{
        initialFocus: false,
        setReturnFocus: () => triggerRef.current ?? false,
        fallbackFocus: () => contentRef.current ?? document.body,
        escapeDeactivates: (event) => stopPropagation(event) && dismiss(),
        clickOutsideDeactivates: (event) => !isOpener(event) && dismiss(),
        allowOutsideClick: isOpener,
      }}
    >
      <Panel
        ref={contentRef}
        id={id}
        role={role}
        aria-label={label}
        tabIndex={-1}
        className={classNames(
          role === 'dialog' ? css.DialogPanel : css.Menu,
          ScrollableMenu,
          panelClassName
        )}
        onKeyDown={(event) => {
          // Focus-trap handles wrapping in capture. Don't give the same Tab to FocusScope.
          if (event.key === 'Tab') event.stopPropagation();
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
  ...props
}: Omit<Parameters<typeof TrappedPicker>[0], 'contentRef'> & {
  trigger: ReactNode;
  open: boolean;
}) {
  const { triggerRef, close } = props;
  const contentRef = useRef<HTMLDivElement>(null);
  const getTrigger = useCallback(() => triggerRef.current, [triggerRef]);
  const anchor = useLiveAnchor(open ? getTrigger : undefined, close, contentRef);
  return (
    <PopOut
      position="Bottom"
      align="Start"
      offset={4}
      anchor={anchor}
      data-owns-focus=""
      content={anchor && <TrappedPicker {...props} contentRef={contentRef} />}
    >
      {trigger}
    </PopOut>
  );
}
