import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Box, PopOutContainerProvider, Text } from 'folds';
import classNames from 'classnames';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { isComposingKey } from '../../lib/keyboard';
import { Dialog, Header, Surface } from '../glass/GlassPrimitives';
import { glassDenseOverBackdrop } from '../styles/Glass.css';
import { DialogCloseButton, SheetScrollArea } from '../DialogChrome';
import { SheetFooter, SheetTitleBar } from '../DialogChrome.css';
import { ModalLayer } from '../ModalLayer';
import { BottomSheet } from '../BottomSheet';
import { useNestedMenuHost } from '../useNestedMenuHost';
import { useRevealFocusedEditorOnResize } from '../useRevealFocusedEditorOnResize';
import * as css from './FormSheet.css';

export type FormSheetProps = {
  title: string;
  closeLabel: string;
  onClose: () => void;
  placement?: 'modal' | 'side';
  headerContent?: ReactNode;
  footer?: ReactNode;
  busy?: boolean;
  children: ReactNode;
};

function SideSheet({
  title,
  onClose,
  busy,
  children,
}: Pick<FormSheetProps, 'title' | 'onClose' | 'busy' | 'children'>) {
  const ref = useRef<HTMLDivElement>(null);
  const { menus, hasMenu, mountMenus } = useNestedMenuHost(false);
  useLayoutEffect(() => {
    const opener = document.activeElement;
    const sheet = ref.current;
    sheet?.focus({ preventScroll: true });
    return () => {
      if (
        opener instanceof HTMLElement &&
        (sheet?.contains(document.activeElement) || document.activeElement === document.body)
      ) {
        opener.focus({ preventScroll: true });
      }
    };
  }, []);
  return createPortal(
    <div className={css.Side} data-owns-focus="">
      <Surface
        ref={ref}
        role="dialog"
        aria-label={title}
        tabIndex={-1}
        className={classNames(css.Sheet, glassDenseOverBackdrop)}
        onKeyDown={(event) => {
          if (
            event.key !== 'Escape' ||
            !(event.target instanceof Node && event.currentTarget.contains(event.target)) ||
            event.defaultPrevented ||
            isComposingKey(event) ||
            hasMenu()
          )
            return;
          event.preventDefault();
          event.stopPropagation();
          if (!busy) onClose();
        }}
      >
        <PopOutContainerProvider value={menus ?? undefined}>{children}</PopOutContainerProvider>
      </Surface>
      <div ref={mountMenus} />
    </div>,
    document.body
  );
}

export function FormSheet({
  title,
  closeLabel,
  onClose,
  placement = 'modal',
  headerContent,
  footer,
  busy,
  children,
}: FormSheetProps) {
  const screenSize = useScreenSizeContext();
  // Choose the shell on open so resizing cannot remount fields and lose unsaved edits.
  const [phone] = useState(screenSize === ScreenSize.Mobile);
  const scrollRef = useRef<HTMLDivElement>(null);
  useRevealFocusedEditorOnResize(scrollRef);
  const heading = headerContent ?? (
    <Text as="h2" size="H4" truncate>
      {title}
    </Text>
  );
  const foot = footer && <div className={SheetFooter}>{footer}</div>;
  const body = <div className={css.Content}>{children}</div>;
  if (phone) {
    return (
      <BottomSheet
        title={title}
        closeLabel={closeLabel}
        requestClose={onClose}
        fitContent
        headerContent={heading}
        footer={foot}
        busy={busy}
      >
        {body}
      </BottomSheet>
    );
  }
  const content = (
    <>
      <Header size="500" className={classNames(css.Header, SheetTitleBar)}>
        <Box grow="Yes">{heading}</Box>
        <DialogCloseButton label={closeLabel} onClick={onClose} disabled={busy} />
      </Header>
      <SheetScrollArea scrollRef={scrollRef}>{body}</SheetScrollArea>
      {foot}
    </>
  );
  if (placement === 'side')
    return (
      <SideSheet title={title} onClose={onClose} busy={busy}>
        {content}
      </SideSheet>
    );
  return (
    <ModalLayer aria-label={title} busy={busy} onClose={onClose}>
      <Dialog className={classNames(css.Sheet, glassDenseOverBackdrop)}>{content}</Dialog>
    </ModalLayer>
  );
}
