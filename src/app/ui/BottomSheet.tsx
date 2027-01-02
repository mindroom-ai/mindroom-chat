import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { Box, PopOutContainerProvider, Text, toRem } from 'folds';
import { OverlayLayer } from './OverlayLayer';
import { corner } from './styles/corners';
import classNames from 'classnames';
import { FocusScope, mergeProps, useDialog, useModalOverlay } from 'react-aria';
import { isComposingKey } from '../lib/keyboard';
import { holdModalSheet } from '../lib/portalOverlay';
import { DialogCloseButton } from './DialogChrome';
import { PageScroll } from './page/PageScroll';
import { Header, Modal } from './glass/GlassPrimitives';
import { useNestedMenuHost } from './useNestedMenuHost';
import { useRevealFocusedEditorOnResize } from './useRevealFocusedEditorOnResize';
import * as css from './BottomSheet.css';

export type BottomSheetProps = {
  /** The sheet's title, which also names the dialog. */
  title: string;
  /** The close button's label. */
  closeLabel: string;
  requestClose: () => void;
  /** Only as tall as its content, up to the usual height. */
  fitContent?: boolean;
  /** Styles the sheet's title and close row. */
  headerClassName?: string;
  headerContent?: ReactNode;
  footer?: ReactNode;
  busy?: boolean;
  children: ReactNode;
};

// The wrapper is auto-height, so a percentage fallback here wouldn't resolve to the viewport.
const appHeight = 'var(--app-height, 100dvh)';
const SHEET_HEIGHT = `min(${toRem(700)}, ${appHeight} * 0.85, max(0px, ${appHeight} - var(--app-inset-top, 0px) - ${toRem(12)} - ${css.bottomInset}))`;

/**
 * A floating dialog near a phone's bottom edge, with its title over scrolling content. A
 * tap on the backdrop, Escape and the close button close it; the focus returns to its opener.
 * Menus its content opens (a chip's) open inside it, where taps and focus count as the sheet's.
 */
export function BottomSheet({
  title,
  closeLabel,
  requestClose,
  fitContent = false,
  headerClassName,
  headerContent,
  footer,
  busy = false,
  children,
}: BottomSheetProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const { menus, mountMenus, hasMenu, hadMenuOnPress } = useNestedMenuHost();
  const touchInGutter = useRef(false);
  const canDismiss = () => !busy && !hasMenu();
  const canDismissOnPress = () => canDismiss() && !hadMenuOnPress.current;
  const isOutsideCard = (point: { clientX: number; clientY: number } | undefined) => {
    const card = dialogRef.current?.getBoundingClientRect();
    return (
      !!card &&
      !!point &&
      (point.clientX < card.left ||
        point.clientX >= card.right ||
        point.clientY < card.top ||
        point.clientY >= card.bottom)
    );
  };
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
  // useDialog omits aria-modal for Safari focus behavior. The sheet marks its modality for
  // tab handoff, which must distinguish it from a non-modal dialog with text fields.
  // useDialog focuses the sheet itself, without bringing up a keyboard for editable headers.
  const { dialogProps } = useDialog({ 'aria-label': title }, dialogRef);
  // Global shortcuts wait while it is open: a layer they opened over it would be inert.
  useEffect(() => holdModalSheet(), []);
  useRevealFocusedEditorOnResize(scrollRef, bodyRef);

  return (
    <OverlayLayer
      open
      onPointerDownCapture={(event) => {
        if (event.pointerType !== 'touch') touchInGutter.current = false;
      }}
      // React Aria may stop an outside pointerdown before it reaches the overlay.
      onTouchStartCapture={(event) => {
        touchInGutter.current =
          event.touches.length === 1 &&
          event.target instanceof Node &&
          event.currentTarget.contains(event.target) &&
          // Nested popovers belong to the sheet even when they extend beyond the card.
          !menus?.contains(event.target) &&
          isOutsideCard(event.changedTouches[0]);
      }}
      onTouchEndCapture={(event) => {
        touchInGutter.current &&= isOutsideCard(event.changedTouches[0]);
      }}
      onTouchCancelCapture={() => {
        touchInGutter.current = false;
      }}
      onClickCapture={(event) => {
        // Browsers can retarget a gutter tap to a nearby element inside the card. React Aria
        // handles ordinary outside clicks first; use the raw touch coordinates for this case.
        if (!touchInGutter.current || event.detail === 0) return;
        touchInGutter.current = false;
        event.preventDefault();
        event.stopPropagation();
        if (canDismissOnPress()) requestClose();
      }}
    >
      <FocusScope contain restoreFocus>
        <div
          ref={dialogRef}
          data-modal-sheet=""
          className={css.SheetContainer}
          {...mergeProps(dialogProps, { ...modalProps, onKeyDown })}
        >
          <PopOutContainerProvider value={menus ?? undefined}>
            <Modal
              size="500"
              flexHeight
              variant="Background"
              style={{
                borderRadius: corner.dialog,
                width: '100%',
                maxWidth: '100%',
                height: fitContent ? 'auto' : SHEET_HEIGHT,
                maxHeight: SHEET_HEIGHT,
              }}
            >
              <div
                style={{ display: 'flex', flex: '1 1 auto', flexDirection: 'column', minHeight: 0 }}
              >
                <PageScroll
                  scrollRef={scrollRef}
                  header={
                    <Header size="500" className={headerClassName}>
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
    </OverlayLayer>
  );
}
