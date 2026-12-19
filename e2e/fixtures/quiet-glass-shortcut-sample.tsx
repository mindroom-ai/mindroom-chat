import i18n from '../../src/app/i18n/i18n';
import { ScreenSizeProvider, useScreenSize } from '../../src/app/lib/hooks/useScreenSize';
import { installOverlayFocus } from '../../src/app/lib/overlayFocus';
import { DEFAULT_SETTINGS, setSettings } from '../../src/app/preferences/settings';
import { ShortcutHelpDialog } from '../../src/app/shell/shortcuts/ShortcutHelpDialog';
import { usePageZoom } from '../../src/app/theme/usePageZoom';

const pageZoom = Number(new URLSearchParams(location.search).get('shortcutZoom'));
if (!setSettings({ ...DEFAULT_SETTINGS, pageZoom, shortcutHints: true, voiceHoldShortcut: true })) {
  throw new Error('Expected local settings');
}
installOverlayFocus();
await i18n.changeLanguage('en');

export function ShortcutSample() {
  const size = useScreenSize();
  usePageZoom();
  return (
    <ScreenSizeProvider value={size}>
      <ShortcutHelpDialog onClose={() => undefined} />
    </ScreenSizeProvider>
  );
}
