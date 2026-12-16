import { SystemBars, SystemBarsStyle, SystemBarType } from '@capacitor/core';
import { StatusBar, Style } from '@capacitor/status-bar';

import { isNativeAndroid, isNativeIOS } from '../native/nativeSso';
import { relativeLuminance } from './hexColor';

export const syncNativeStatusBarTheme = (scheme: 'light' | 'dark', background: string): void => {
  const ios = isNativeIOS();
  if (!ios && !isNativeAndroid()) return;

  // Compare the actual safe-area background against white and black. Custom backgrounds can
  // have the opposite polarity to their built-in base. Fall back if luminance is unavailable.
  const level = relativeLuminance(background) + 0.05;
  const dark = Number.isFinite(level) ? 1.05 / level >= level / 0.05 : scheme === 'dark';
  const style = dark ? Style.Dark : Style.Light;

  if (ios) {
    // MindRoomBridgeViewController leaves the background to the web safe area.
    StatusBar.setStyle({ style }).catch(() => undefined);
    return;
  }

  // Only target the status bar: the Android navigation bar can stay black with light icons.
  const systemBarsStyle = dark ? SystemBarsStyle.Dark : SystemBarsStyle.Light;
  SystemBars.setStyle({ style: systemBarsStyle, bar: SystemBarType.StatusBar }).catch(
    () => undefined
  );
  StatusBar.setStyle({ style }).catch(() => undefined);
  // On API 35+ with edge-to-edge this is a deprecated no-op; catch errors silently.
  StatusBar.setBackgroundColor({ color: background }).catch(() => undefined);
};
