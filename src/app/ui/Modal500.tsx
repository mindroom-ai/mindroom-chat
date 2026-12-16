import { ComponentProps, ReactNode, useContext, useId, useLayoutEffect, useRef } from 'react';
import classNames from 'classnames';
import { FocusTrap } from 'focus-trap-react';
import { Overlay, OverlayBackdrop, OverlayCenter, PopOutContainerProvider } from 'folds';
import { Modal } from './glass/GlassPrimitives';
import { glassDenseOverBackdrop } from './styles/Glass.css';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { stopPropagation } from '../lib/keyboard';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { setOverlayOpener } from '../lib/overlayFocus';
import { DialogOpenerContext } from './ModalLayer';
import { ViewportBounds } from './ModalLayer.css';
import * as css from './Modal500.css';
import { useNestedMenuHost } from './useNestedMenuHost';

interface Modal500Props {
  /** Runs on Escape (outside a text field) and on a click outside the dialog. */
  requestClose: () => void;
  /** For a lazy dialog, let overlay focus restore the actual trigger, not the prior focus. */
  opener?: HTMLElement;
  closeDisabled?: boolean;
  /** Start on the dialog itself, not a consequential control. */
  focusDialog?: boolean;
  /**
   * On phones, fill the screen instead of floating inside a margin. Personal settings keep the
   * margin; the other large dialogs (room and space settings, the account switcher, creating a
   * room or space, "Read by") fill the screen.
   */
  fillPhoneScreen?: boolean;
  /**
   * Ends below its content instead of keeping the full height that settings use to hold their
   * place between pages (the account switcher). A phone that fills its screen still fills it.
   */
  fitContent?: boolean;
  /** Keep a dialog with text input above the on-screen keyboard. */
  fitVisualViewport?: boolean;
  /** About 480 px wide instead of 800, for a short list such as the accounts. */
  narrow?: boolean;
  /** Sizes the dialog, such as the wider settings dialog. */
  className?: string;
  children: ReactNode;
}

type TrapOptions = NonNullable<ComponentProps<typeof FocusTrap>['focusTrapOptions']>;

/**
 * Names the dialog after the element marked `data-dialog-title` (the "Settings" of a settings
 * page's title bar), or else the first heading inside it (a room's name), which changes as its
 * pages do. Registers an explicit opener before the layer observer runs.
 */
const useModalRef = (opener?: HTMLElement) => {
  const ref = useRef<HTMLDivElement>(null);
  const fallbackId = useId();
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (dialog && opener) setOverlayOpener(dialog, opener);
    const heading =
      dialog?.querySelector?.<HTMLElement>('[data-dialog-title]') ??
      dialog?.querySelector?.<HTMLElement>('h1, h2, h3, [role="heading"]');
    if (!dialog || !heading) return;
    if (!heading.id) heading.id = `${fallbackId}-title`;
    dialog.setAttribute('aria-labelledby', heading.id);
  });
  return ref;
};

const centerClass = (phone: boolean, fillPhoneScreen: boolean): string => {
  if (!phone) return css.SafeOverlayCenter;
  return fillPhoneScreen ? css.PhoneOverlayCenter : css.PhoneInsetOverlayCenter;
};

/**
 * The large centered dialog that settings and the account switcher open in. On phones it keeps a
 * margin around it, or fills the screen with `fillPhoneScreen`. Keyboard focus is held inside
 * while it is open and goes back to where it was once it closes. What must stay in reach while
 * it covers the page (a voice recording in progress) shows in its notice place, at its foot.
 */
export function Modal500({
  requestClose,
  opener,
  closeDisabled = false,
  focusDialog = false,
  fillPhoneScreen = false,
  fitContent = false,
  fitVisualViewport = false,
  narrow = false,
  className,
  children,
}: Modal500Props) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const fullScreen = phone && fillPhoneScreen;
  const center = centerClass(phone, fillPhoneScreen);
  const modalRef = useModalRef(opener);
  const { menus, mountMenus, hasMenu, hadMenuOnPress } = useNestedMenuHost();
  const pauseOpener = useContext(DialogOpenerContext);
  useLayoutEffect(() => pauseOpener?.(), [pauseOpener]);
  useLayoutEffect(() => {
    const dialog = modalRef.current;
    if (!focusDialog || !closeDisabled || !dialog) return;
    const { activeElement, body } = dialog.ownerDocument;
    // Replace the disabled action as the trap's last focused node, without taking focus from a prompt.
    if (
      activeElement === body ||
      (dialog.contains(activeElement) && activeElement?.matches(':disabled'))
    ) {
      dialog.focus({ preventScroll: true });
    }
  }, [closeDisabled, focusDialog, modalRef]);
  // FocusTrap reads its options only on mount. The callbacks must see the current close lock.
  const close = useLatestRef({ closeDisabled, requestClose });
  const canDismiss = () => {
    if (close.current.closeDisabled) return false;
    // With an explicit opener, dismiss only on user input, not trap teardown on navigation.
    if (opener) close.current.requestClose();
    return true;
  };
  // The trap invokes these after the dialog ref is set, even if every action is disabled.
  const focusTarget = () => modalRef.current!;
  const trapOptions: TrapOptions = {
    initialFocus: focusDialog ? focusTarget : false,
    ...(focusDialog ? { fallbackFocus: focusTarget } : {}),
    returnFocusOnDeactivate: !opener,
    clickOutsideDeactivates: () => !hasMenu() && !hadMenuOnPress.current && canDismiss(),
    escapeDeactivates: (event) => !hasMenu() && stopPropagation(event) && canDismiss(),
    onDeactivate: () => {
      if (!opener && !close.current.closeDisabled) close.current.requestClose();
    },
  };
  // The glass is tinted nearly opaque: settings and the other large dialogs hold dense text, and
  // the page behind them would otherwise read through their menus and lower their contrast.
  return (
    <Overlay open backdrop={<OverlayBackdrop />} data-react-aria-top-layer>
      <OverlayCenter className={classNames(center, fitVisualViewport && ViewportBounds)}>
        <FocusTrap focusTrapOptions={trapOptions}>
          <Modal
            ref={modalRef}
            role="dialog"
            aria-modal="true"
            tabIndex={focusDialog ? -1 : undefined}
            variant="Background"
            size="500"
            flexHeight={fitContent}
            className={classNames(
              glassDenseOverBackdrop,
              css.WithNestedPicker,
              narrow && css.NarrowModal,
              fullScreen && css.PhoneModal,
              className
            )}
          >
            <PopOutContainerProvider value={menus ?? undefined}>
              {children}
              <div ref={mountMenus} />
            </PopOutContainerProvider>
          </Modal>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
