import { useRecallNotice } from './useRecallNotice';
import { useCommandPaletteRecall } from './useCommandPaletteRecall';
import { useCallback, useState } from 'react';
import { useAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { usePreventScroll } from 'react-aria';
import { config, toRem } from 'folds';
import { Modal } from '../ui/glass/GlassPrimitives';
import { ModalLayer } from '../ui/ModalLayer';
import { LOGOUT_DIALOG_TITLE_ID, LogoutDialog } from '../account/LogoutDialog';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { CommandPalette } from './CommandPalette';
import { useCommandPaletteSource } from './commandPaletteItems';
import { useOpenDestination } from '../navigation/destinationContext';
import { commandPaletteOpenAtom, commandPaletteInitialQueryAtom } from './commandPaletteState';
import type { CommandPaletteTab } from './commandPaletteTypes';
import { useCommandPaletteHotkey } from './useCommandPaletteHotkey';
import { useCommandPaletteMessages } from './useCommandPaletteMessages';
import { matchesShortcut } from '../shortcuts/shortcuts';
import { useCommandPalettePeople } from './useCommandPalettePeople';

// The app's own matcher decides ⌘ or Ctrl the same way the shortcut's label does.
const matchesPaletteShortcut = (event: KeyboardEvent) => matchesShortcut(event, 'palette');

// On phones the sheet's top is a fixed distance under the status bar, not a share of the height, so
// the search field stays put while the on-screen keyboard shortens the app and only the list gives
// up room. The distance is small because a small phone with the keyboard up has little to spare.
const mobileSheetStyle = {
  height: '100%',
  maxHeight: `calc(100% - var(--app-inset-top, 0px) - ${toRem(16)})`,
  maxWidth: '100vw',
  width: '100vw',
} as const;

const frameStyle = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  inlineSize: '100vw',
  blockSize: '100dvh',
  boxSizing: 'border-box',
} as const;

// Pins the sheet to the bottom of the layer, which ends at the keyboard. In the iOS app dvh follows
// the keyboard a few frames after svh does, so no viewport height units here.
const mobileSheetFrameStyle = {
  ...frameStyle,
  blockSize: '100%',
  justifyContent: 'flex-end',
} as const;

// On wider screens the palette hangs from a line near the top instead of the middle, so message
// hits that arrive later grow it downward and the rows already on screen stay where they are.
const desktopFrameStyle = {
  ...frameStyle,
  paddingBlockStart: 'min(12vh, 96px)',
  paddingBlockEnd: config.space.S400,
  paddingInline: config.space.S400,
} as const;

type PaletteDialogProps = {
  mobile: boolean;
  initialTab: CommandPaletteTab;
  initialQuery: string;
  requestClose: () => void;
  onLogout: () => void;
};

function PaletteDialog({
  mobile,
  initialTab,
  initialQuery,
  requestClose,
  onLogout,
}: PaletteDialogProps) {
  const { t } = useTranslation();
  const source = useCommandPaletteSource({ onLogout });
  usePreventScroll();

  return (
    <ModalLayer
      aria-label={t('commandPalette.inputAria')}
      onClose={requestClose}
      fillFrame={mobile}
      focus={{ initialFocus: false }}
    >
      <div
        style={mobile ? mobileSheetFrameStyle : desktopFrameStyle}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget && event.isPrimary && event.button === 0)
            requestClose();
        }}
      >
        <Modal
          data-command-palette-shell=""
          size="500"
          flexHeight
          variant="Surface"
          style={mobile ? mobileSheetStyle : undefined}
        >
          <CommandPalette
            requestClose={requestClose}
            source={source}
            useMessages={useCommandPaletteMessages}
            useRecall={useCommandPaletteRecall}
            useRecallNotice={useRecallNotice}
            usePeople={useCommandPalettePeople}
            initialTab={initialTab}
            initialQuery={initialQuery}
            mobileSheet={mobile}
          />
        </Modal>
      </div>
    </ModalLayer>
  );
}

/**
 * The command palette, opened on All from anywhere with Mod+K, the Find anything field or the
 * rail's search button, and on Messages with the message search shortcut. Its query and tab live
 * only while it is open. Logging out from it asks for confirmation first.
 */
export function CommandPaletteRenderer() {
  const [openTab, setOpenTab] = useAtom(commandPaletteOpenAtom);
  const [initialQuery, setInitialQuery] = useAtom(commandPaletteInitialQueryAtom);
  const openDestination = useOpenDestination();
  const [logoutOpen, setLogoutOpen] = useState(false);
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const close = useCallback(() => {
    setInitialQuery('');
    setOpenTab(undefined);
  }, [setOpenTab, setInitialQuery]);
  const setOpen = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) openDestination({ destination: 'dialog/command-palette' });
      else close();
    },
    [close, openDestination]
  );
  const closeLogout = useCallback(() => setLogoutOpen(false), []);

  useCommandPaletteHotkey(openTab !== undefined, setOpen, matchesPaletteShortcut);

  return (
    <>
      {openTab !== undefined && (
        <PaletteDialog
          key={JSON.stringify([openTab, initialQuery])}
          mobile={mobile}
          initialTab={openTab}
          initialQuery={initialQuery}
          requestClose={close}
          onLogout={() => setLogoutOpen(true)}
        />
      )}
      {logoutOpen && (
        <ModalLayer aria-labelledby={LOGOUT_DIALOG_TITLE_ID} onClose={closeLogout}>
          <LogoutDialog handleClose={closeLogout} inModalLayer />
        </ModalLayer>
      )}
    </>
  );
}
