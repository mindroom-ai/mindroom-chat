import { OverlayLayer } from '../ui/OverlayLayer';
import { useRef, type ReactNode } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { useTranslation } from 'react-i18next';
import { useMatrixClient } from '../matrix/hooks/useMatrixClient';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { ResizablePanel } from '../ui/panels/ResizablePanel';
import { DialogFrame } from '../ui/noticeSlots';
import { usePanelForm } from '../ui/panels/panelPresence';
import { useMembersOverlay } from './PanelRow';
import { markMembersKeyboardDismissed } from './membersFocus';
import { PhoneMembersSheet, usePhoneSheetSlot } from './PhoneMembersSheet';
import * as css from './ResizableMembersPanel.css';
import { membersWidthStorageKey } from '../preferences/accountStorageKeys';

export function ResizableMembersPanel({
  children,
  onClose,
}: {
  children: ReactNode;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const userId = useMatrixClient().getSafeUserId();
  // A room too narrow for the panel beside it shows it over the room, as a phone does.
  const overlay = useMembersOverlay();
  const overPage = useScreenSizeContext() === ScreenSize.Mobile || overlay;
  const phoneSheetSlot = usePhoneSheetSlot();
  // Retain the actual outlet during exit so removing the phone layout cannot mount a desktop modal.
  const form = usePanelForm(overPage ? (phoneSheetSlot ?? 'overlay') : 'beside');
  const overlayRef = useRef<HTMLDivElement>(null);
  const panel = (
    <ResizablePanel
      side="end"
      storageKey={membersWidthStorageKey(userId)}
      defaultWidth={266}
      minContentWidth={form === 'beside' ? 200 : 0}
      resizeLabel={t('mindroomUi.sidebar.resizeMemberPanel')}
      collapseLabel={t('mindroomUi.threads.mindroomRoomViewHeader.hideMembers')}
      onCollapse={onClose}
      testId="resizable-members-panel"
    >
      {children}
    </ResizablePanel>
  );

  if (form === 'beside') return panel;
  // A phone slides the members in below its top bar, as its navigation drawer.
  if (form !== 'overlay') {
    return (
      <PhoneMembersSheet slot={form} onClose={onClose}>
        {children}
      </PhoneMembersSheet>
    );
  }

  return (
    <OverlayLayer open backdrop={{ onClick: onClose }}>
      <FocusTrap
        focusTrapOptions={{
          allowOutsideClick: true,
          escapeDeactivates: (event) => {
            event.preventDefault();
            event.stopPropagation();
            markMembersKeyboardDismissed(overlayRef.current);
            onClose();
            return false;
          },
        }}
      >
        <DialogFrame
          ref={overlayRef}
          className={css.MobileOverlay}
          aria-modal="true"
          aria-label={t('mindroomUi.threads.mindroomRoomViewHeader.members')}
        >
          {panel}
        </DialogFrame>
      </FocusTrap>
    </OverlayLayer>
  );
}
