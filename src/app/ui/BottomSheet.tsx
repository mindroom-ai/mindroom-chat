import { useEffect, useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { Box, config, Overlay, OverlayBackdrop, PopOutContainerProvider, Text } from 'folds';
import classNames from 'classnames';
import { FocusScope, mergeProps, useDialog, useModalOverlay } from 'react-aria';
import { isComposingKey } from '../lib/keyboard';
import { holdModalSheet } from '../lib/portalOverlay';
import { DialogCloseButton } from './DialogChrome';
import { PageScroll } from './page/PageScroll';
import { Header, Modal } from './glass/GlassPrimitives';
import { useNestedMenuHost } from './useNestedMenuHost';
import * as css from './BottomSheet.css';

export type BottomSheetProps = {
  /** The sheet's title, which also names the dialog. */
  title: string;
  /** The close button's label. */
  closeLabel: string;
  requestClose: () => void;
  /** Only as tall as its content, up to the usual height. */
  fitContent?: boolean;
  headerContent?: ReactNode;
  footer?: ReactNode;
  busy?: boolean;
  children: ReactNode;
};

const SHEET_HEIGHT =
  'min(85svh, 700px, max(0px, calc(var(--app-height, 100dvh) - var(--app-inset-top, 0px))))';
const SHEET_STYLE: CSSProperties = {
  borderStartStartRadius: config.radii.R400,
  borderStartEndRadius: config.radii.R400,
  borderEndStartRadius: 0,
  borderEndEndRadius: 0,
  height: SHEET_HEIGHT,
  maxHeight: SHEET_HEIGHT,
  maxWidth: '100vw',
  width: '100vw',
};

/**
 * A dialog that slides up from a phone's bottom edge, with its title over scrolling content. A
 * tap on the backdrop, Escape and the close button close it; the focus returns to its opener.
 * Menus its content opens (a chip's) open inside it, where taps and focus count as the sheet's.
 */
export function BottomSheet({
  title,
  closeLabel,
  requestClose,
  fitContent,
  headerContent,
  footer,
  busy = false,
  children,
}: BottomSheetProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const { menus, mountMenus, hasMenu, hadMenuOnPress } = useNestedMenuHost();
  const canDismiss = () => !busy && !hasMenu();
  const canDismissOnPress = () => canDismiss() && !hadMenuOnPress.current;
  // Modal to assistive tech too: what is outside the sheet (and its menus) is hidden and inert.
  const { modalProps } = useModalOverlay(
    { isDismissable: !busy, shouldCloseOnInteractOutside: canDismissOnPress },
    // It reads only these two of an overlay's state.
    {
      isOpen: true,
      close: () => {
        if (canDismiss()) requestClose();
      },
    } as Parameters<typeof useModalOverlay>[1],
    dialogRef
  );
  // A menu the content opened takes Escape itself: its focus trap closes just the menu.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (hasMenu() || event.defaultPrevented || isComposingKey(event)) return;
    // Consume Escape even when busy so Android Back cannot fall through to navigation.
    modalProps.onKeyDown?.(event);
  };
  // useDialog focuses the sheet itself, without bringing up a keyboard for editable headers.
  const { dialogProps } = useDialog({ 'aria-label': title }, dialogRef);
  // Global shortcuts wait while it is open: a layer they opened over it would be inert.
  useEffect(() => holdModalSheet(), []);
  // Keep the active field above the pinned footer when the keyboard shrinks the scroll viewport.
  useEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(() => {
      const focused = document.activeElement;
      if (
        focused instanceof HTMLElement &&
        bodyRef.current?.contains(focused) &&
        (focused.matches('input, textarea') || focused.isContentEditable)
      ) {
        focused.scrollIntoView({ block: 'nearest' });
      }
    });
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);

  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <FocusScope contain restoreFocus>
        <div
          ref={dialogRef}
          className={css.SheetContainer}
          {...mergeProps(dialogProps, { ...modalProps, onKeyDown })}
        >
          <PopOutContainerProvider value={menus ?? undefined}>
            <Modal
              size="500"
              flexHeight
              variant="Background"
              style={fitContent ? { ...SHEET_STYLE, height: 'auto' } : SHEET_STYLE}
            >
              <div
                style={{ display: 'flex', flex: '1 1 auto', flexDirection: 'column', minHeight: 0 }}
              >
                <PageScroll
                  scrollRef={scrollRef}
                  header={
                    <Header size="500">
                      <Box grow="Yes">
                        {headerContent ?? (
                          <Text size="H4" truncate>
                            {title}
                          </Text>
                        )}
                      </Box>
                      <DialogCloseButton
                        label={closeLabel}
                        onClick={requestClose}
                        disabled={busy}
                      />
                    </Header>
                  }
                >
                  <div
                    ref={bodyRef}
                    className={classNames(css.SheetBody, !footer && css.BodyAtEdge)}
                  >
                    {children}
                  </div>
                </PageScroll>
                {footer && <div className={css.Footer}>{footer}</div>}
              </div>
            </Modal>
            <div ref={mountMenus} />
          </PopOutContainerProvider>
        </div>
      </FocusScope>
    </Overlay>
  );
}
