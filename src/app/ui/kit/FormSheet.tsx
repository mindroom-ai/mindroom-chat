import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Box, PopOutContainerProvider, Text } from 'folds';
import classNames from 'classnames';
import { ScreenSize, useScreenSizeContext } from '../../lib/hooks/useScreenSize';
import { Dialog, Header, Surface } from '../glass/GlassPrimitives';
import { glassDenseOverBackdrop } from '../styles/Glass.css';
import { DialogCloseButton, SheetScrollArea } from '../DialogChrome';
import { SheetFooter, SheetTitleBar } from '../DialogChrome.css';
import { ModalLayer } from '../ModalLayer';
import { BottomSheet } from '../BottomSheet';
import { useNestedMenuHost } from '../useNestedMenuHost';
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
  const { menus, menusRef, mountMenus } = useNestedMenuHost(false);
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
    <div data-owns-focus="">
      <Surface
        ref={ref}
        role="dialog"
        aria-label={title}
        tabIndex={-1}
        data-owns-focus=""
        className={classNames(css.Sheet, css.Side, glassDenseOverBackdrop)}
        onKeyDown={(event) => {
          if (
            event.key !== 'Escape' ||
            event.defaultPrevented ||
            event.nativeEvent.isComposing ||
            event.keyCode === 229 ||
            busy ||
            menusRef.current?.hasChildNodes()
          )
            return;
          event.stopPropagation();
          onClose();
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
  const ref = useRef<HTMLDivElement>(null);
  const heading = headerContent ?? (
    <Text as="h2" size="H4">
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
      <SheetScrollArea>{body}</SheetScrollArea>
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
    <ModalLayer
      busy={busy}
      onClose={onClose}
      focus={{ fallbackFocus: () => ref.current ?? document.body }}
    >
      <Dialog
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className={classNames(css.Sheet, glassDenseOverBackdrop)}
      >
        {content}
      </Dialog>
    </ModalLayer>
  );
}
