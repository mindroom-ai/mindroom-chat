import { useCommandPaletteRecall } from './useCommandPaletteRecall';
import { useCallback, useState } from 'react';
import { useAtom } from 'jotai';
import { useTranslation } from 'react-i18next';
import { usePreventScroll } from 'react-aria';
import { config } from 'folds';
import { Modal } from '../ui/glass/GlassPrimitives';
import { ModalLayer } from '../ui/ModalLayer';
import { LOGOUT_DIALOG_TITLE_ID, LogoutDialog } from '../account/LogoutDialog';
import { ScreenSize, useScreenSizeContext } from '../lib/hooks/useScreenSize';
import { CommandPalette } from './CommandPalette';
import { useCommandPaletteSource } from './commandPaletteItems';
import { commandPaletteOpenAtom } from './commandPaletteState';
import type { CommandPaletteTab } from './commandPaletteTypes';
import { useCommandPaletteHotkey } from './useCommandPaletteHotkey';
import { useCommandPaletteMessages } from './useCommandPaletteMessages';
import { matchesShortcut } from '../shortcuts/shortcuts';
import { useCommandPalettePeople } from './useCommandPalettePeople';

// The app's own matcher decides ⌘ or Ctrl the same way the shortcut's label does.
const matchesPaletteShortcut = (event: KeyboardEvent) => matchesShortcut(event, 'palette');

// A sheet at the bottom on phones: as tall as most of the small viewport, so the on-screen
// keyboard and browser bars never push the search field out of reach.
const MOBILE_SHEET_HEIGHT = 'min(85svh, 700px)';

const mobileSheetStyle = {
  height: MOBILE_SHEET_HEIGHT,
  maxHeight: MOBILE_SHEET_HEIGHT,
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

// Pins the sheet to the bottom of the viewport.
const mobileSheetFrameStyle = {
  ...frameStyle,
  justifyContent: 'flex-end',
  minBlockSize: '100svh',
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
  requestClose: () => void;
  onLogout: () => void;
};

function PaletteDialog({ mobile, initialTab, requestClose, onLogout }: PaletteDialogProps) {
  const { t } = useTranslation();
  const source = useCommandPaletteSource({ onLogout });
  usePreventScroll();

  return (
    <ModalLayer
      aria-label={t('commandPalette.inputAria')}
      onClose={requestClose}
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
            usePeople={useCommandPalettePeople}
            initialTab={initialTab}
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
  const [logoutOpen, setLogoutOpen] = useState(false);
  const mobile = useScreenSizeContext() === ScreenSize.Mobile;
  const close = useCallback(() => setOpenTab(undefined), [setOpenTab]);
  const setOpen = useCallback(
    (nextOpen: boolean) => setOpenTab(nextOpen ? 'all' : undefined),
    [setOpenTab]
  );
  const closeLogout = useCallback(() => setLogoutOpen(false), []);

  useCommandPaletteHotkey(openTab !== undefined, setOpen, matchesPaletteShortcut);

  return (
    <>
      {openTab !== undefined && (
        <PaletteDialog
          mobile={mobile}
          initialTab={openTab}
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
