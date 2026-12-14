import {
  type ComponentProps,
  type ReactNode,
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
} from 'react';
import classNames from 'classnames';
import { FocusTrap } from 'focus-trap-react';
import { Overlay, OverlayBackdrop, OverlayCenter, PopOutContainerProvider } from 'folds';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { stopPropagation } from '../lib/keyboard';
import { useNestedMenuHost } from './useNestedMenuHost';
import { ViewportCenter } from './ModalLayer.css';

type TrapOptions = NonNullable<ComponentProps<typeof FocusTrap>['focusTrapOptions']>;

/** Where focus goes as the layer opens and closes. Initial and fallback focus default to the dialog. */
export type ModalLayerFocus = Pick<
  TrapOptions,
  | 'initialFocus'
  | 'fallbackFocus'
  | 'returnFocusOnDeactivate'
  | 'setReturnFocus'
  | 'checkCanReturnFocus'
>;

type ModalLayerName =
  | { 'aria-label': string; 'aria-labelledby'?: string }
  | { 'aria-label'?: string; 'aria-labelledby': string };

export type ModalLayerProps = ModalLayerName & {
  /** Defaults to open; a closed layer renders nothing. */
  open?: boolean;
  /** Runs once when Escape or a click outside the dialog dismisses it. */
  onClose: () => void;
  /** While a request runs, Escape and outside clicks leave the dialog open. */
  busy?: boolean;
  /** Override the focus trap's default targets. */
  focus?: ModalLayerFocus;
  /** Additional class applied to the overlay center. */
  centerClassName?: string;
  /** Fill the overlay center instead of sizing the frame to its content. */
  fillFrame?: boolean;
  role?: 'dialog' | 'alertdialog';
  'aria-describedby'?: string;
  /** The styled surface, without its own modal role. */
  children: ReactNode;
};

/**
 * Given by a pop-out, such as a message's menu, whose entries open their dialogs from inside it:
 * a dialog calls it as it opens and calls what it returns as it closes. The pop-out hides
 * meanwhile, so it does not stay open behind the dialog.
 */
export const DialogOpenerContext = createContext<(() => () => void) | undefined>(undefined);

/**
 * The dimmed, centered layer a small modal dialog sits in. Keyboard focus stays inside while it is
 * open, and Escape or a click outside closes it unless it is busy.
 * Give a `Modal` child an explicit viewport-bounded size: folds' `Modal` defaults to `height: 100%`.
 */
export function ModalLayer({
  open = true,
  onClose,
  busy = false,
  focus,
  centerClassName,
  fillFrame = false,
  role = 'dialog',
  'aria-label': label,
  'aria-labelledby': labelledBy,
  'aria-describedby': describedBy,
  children,
}: ModalLayerProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  // focus-trap reads its options once, when the layer opens; the handlers read the latest props.
  const latest = useLatestRef({ onClose, busy });
  // Before the first paint, so the opener is never seen behind the dialog.
  const hideOpener = useContext(DialogOpenerContext);
  useLayoutEffect(() => (open ? hideOpener?.() : undefined), [open, hideOpener]);
  const { menus, mountMenus, hasMenu, hadMenuOnPress } = useNestedMenuHost(open);
  const dismiss = (): boolean => {
    if (latest.current.busy) return false;
    latest.current.onClose();
    return true;
  };
  const focusDialog = () => {
    const dialog = dialogRef.current;
    const active = dialog?.ownerDocument.activeElement;
    // focus-trap asks again when it resumes after a nested picker has restored its opener.
    return active instanceof HTMLElement && dialog?.contains(active) ? active : (dialog ?? false);
  };
  // A top layer to react-aria: a bottom sheet or the command palette it opens over neither
  // hides it nor takes a press or the focus in it for leaving, which would close them.
  return (
    <Overlay
      open={open}
      backdrop={<OverlayBackdrop />}
      data-modal-layer=""
      data-react-aria-top-layer
    >
      <OverlayCenter
        className={classNames(ViewportCenter, centerClassName)}
        data-fill-frame={fillFrame ? '' : undefined}
      >
        <FocusTrap
          focusTrapOptions={{
            ...focus,
            initialFocus: focus?.initialFocus ?? focusDialog,
            fallbackFocus: focus?.fallbackFocus ?? (() => dialogRef.current ?? document.body),
            escapeDeactivates: (event) => !hasMenu() && stopPropagation(event) && dismiss(),
            clickOutsideDeactivates: () => !hasMenu() && !hadMenuOnPress.current && dismiss(),
          }}
        >
          <div
            ref={dialogRef}
            role={role}
            tabIndex={-1}
            aria-modal="true"
            aria-label={label}
            aria-labelledby={labelledBy}
            aria-describedby={describedBy}
            style={
              fillFrame
                ? { display: 'flex', width: '100%', height: '100%' }
                : { display: 'inline-flex', maxWidth: '100%', maxHeight: '100%' }
            }
          >
            <PopOutContainerProvider value={menus ?? undefined}>
              {children}
              <div ref={mountMenus} />
            </PopOutContainerProvider>
          </div>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
