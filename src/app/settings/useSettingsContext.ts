import {
  desktopBridge,
  isBundledApp,
  isCapacitorApp,
  isDesktopAccessAvailable,
} from '../lib/nativeShell';
import { useAtomValue } from 'jotai';
import { useMeetingCapture } from '../calls/transcription/meetingCaptureState';
import { useShowLocalMindroom } from '../local-mindroom/useShowLocalMindroom';
import { useOffersMacApp } from '../native/macApp';
import { isNativeAndroid, isNativeApp, isNativeIOS } from '../native/nativeSso';
import { useNativeAndroidPushConfigured } from '../notifications/push/useIOSPushEnabled';
import { isNativeUpdateAvailable } from '../native/nativeUpdate';
import { getDebugModeEnabled } from '../diagnostics/debugMode';
import { useOfferedRailButtons } from './railButtons';
import { useClientConfig } from '../config/useClientConfig';
import { useCapabilities } from '../matrix/hooks/useCapabilities';
import { isServerAdmin } from '../server-admin/accounts';
import { parseDsn } from '../bug-reports/error-reporting/errorReporting';
import { isPluginEnabled } from '../plugins/pluginConfig';
import { registeredPlugins } from '../plugins/registry';
import { themeSettingsAtom } from '../theme/useTheme';
import type { SettingsContext } from '../preferences/settingsRegistry';

/** What this platform, account and device offer, for the registry's page and setting filters. */
export const useSettingsContext = (): SettingsContext & { meetingCapturePending: boolean } => {
  const localMindroom = useShowLocalMindroom();
  const railButtons = useOfferedRailButtons();
  // As the Appearance page shows it, with the deployment's defaults.
  const { developerTools, useSystemTheme, applyThemeToConversations } =
    useAtomValue(themeSettingsAtom);
  const clientConfig = useClientConfig();
  const errorReporting = parseDsn(clientConfig.errorReporting?.dsn) !== undefined;
  const serverAdmin = isServerAdmin(useCapabilities());
  const macApp = useOffersMacApp();
  const androidPushConfigured = useNativeAndroidPushConfigured();
  const { state } = useMeetingCapture();
  const hasMeetingBridge = !!desktopBridge()?.meetingCapture;
  // Check raw deployment config so default-off or user-disabled plugins still show Settings -> Plugins.
  const hasPlugins = registeredPlugins.some((plugin) => isPluginEnabled(clientConfig, plugin.id));
  return {
    native: isBundledApp(),
    capacitor: isCapacitorApp(),
    nativeIOS: isNativeIOS(),
    nativeAndroid: isNativeAndroid(),
    androidPushConfigured,
    diagnostics: isNativeApp() || getDebugModeEnabled(),
    localMindroom,
    serverAdmin,
    useSystemTheme,
    applyThemeToConversations,
    developerTools,
    errorReporting,
    railButtons,
    nativeUpdate: isNativeUpdateAvailable(),
    macApp,
    hasPlugins,
    desktopAccess: isDesktopAccessAvailable(),
    meetingCapture: hasMeetingBridge && state?.status?.supported === true,
    // The owner is lazy; its initial status request can also fail without producing a status.
    meetingCapturePending: hasMeetingBridge && !state?.status && state?.issue !== 'hostFailed',
  };
};
