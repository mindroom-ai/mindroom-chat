import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SystemBars, SystemBarsStyle, SystemBarType } from '@capacitor/core';
import { StatusBar, Style } from '@capacitor/status-bar';

import { isNativeAndroid, isNativeIOS } from '../native/nativeSso';
import { syncNativeStatusBarTheme } from './statusBarTheme';

vi.mock('@capacitor/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@capacitor/core')>()),
  SystemBars: {
    setStyle: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('@capacitor/status-bar', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@capacitor/status-bar')>()),
  StatusBar: {
    setBackgroundColor: vi.fn().mockResolvedValue(undefined),
    setOverlaysWebView: vi.fn().mockResolvedValue(undefined),
    setStyle: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../native/nativeSso', () => ({
  isNativeAndroid: vi.fn(),
  isNativeIOS: vi.fn(),
}));

describe('syncNativeStatusBarTheme', () => {
  beforeEach(() => {
    vi.mocked(isNativeAndroid).mockReset().mockReturnValue(false);
    vi.mocked(isNativeIOS).mockReset().mockReturnValue(false);
    vi.clearAllMocks();
  });

  it.each([
    ['light', '#FFFFFF', Style.Light],
    ['dark', '#042018', Style.Dark],
    ['dark', '#FFFFFF', Style.Light],
    ['light', '#000000', Style.Dark],
  ] as const)(
    'uses contrasting icons for %s with %s on iOS without changing webview geometry',
    (scheme, color, style) => {
      vi.mocked(isNativeIOS).mockReturnValue(true);

      syncNativeStatusBarTheme(scheme, color);

      expect(SystemBars.setStyle).not.toHaveBeenCalled();
      expect(StatusBar.setOverlaysWebView).not.toHaveBeenCalled();
      expect(StatusBar.setStyle).toHaveBeenCalledWith({ style });
      expect(StatusBar.setBackgroundColor).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['light', '#FFFFFF', SystemBarsStyle.Light, Style.Light],
    ['dark', '#042018', SystemBarsStyle.Dark, Style.Dark],
    ['dark', '#FFFFFF', SystemBarsStyle.Light, Style.Light],
    ['light', '#000000', SystemBarsStyle.Dark, Style.Dark],
    ['dark', '#767676', SystemBarsStyle.Light, Style.Light],
  ] as const)(
    'syncs SystemBars and StatusBar for %s with %s on Android',
    (scheme, color, systemBarsStyle, statusBarStyle) => {
      vi.mocked(isNativeAndroid).mockReturnValue(true);

      syncNativeStatusBarTheme(scheme, color);

      expect(SystemBars.setStyle).toHaveBeenCalledWith({
        style: systemBarsStyle,
        bar: SystemBarType.StatusBar,
      });
      expect(StatusBar.setStyle).toHaveBeenCalledWith({ style: statusBarStyle });
      expect(StatusBar.setBackgroundColor).toHaveBeenCalledWith({ color });
      expect(StatusBar.setOverlaysWebView).not.toHaveBeenCalled();
    }
  );

  it('ignores Android setBackgroundColor rejections silently on edge-to-edge API 35+', async () => {
    vi.mocked(isNativeAndroid).mockReturnValue(true);
    vi.mocked(StatusBar.setBackgroundColor).mockRejectedValueOnce(new Error('unsupported'));

    expect(() => syncNativeStatusBarTheme('dark', '#042018')).not.toThrow();
    await Promise.resolve();
    expect(SystemBars.setStyle).toHaveBeenCalledWith({
      style: SystemBarsStyle.Dark,
      bar: SystemBarType.StatusBar,
    });
  });

  it('does nothing outside the native iOS and Android wrappers', () => {
    syncNativeStatusBarTheme('light', '#FFFFFF');

    expect(SystemBars.setStyle).not.toHaveBeenCalled();
    expect(StatusBar.setOverlaysWebView).not.toHaveBeenCalled();
    expect(StatusBar.setStyle).not.toHaveBeenCalled();
    expect(StatusBar.setBackgroundColor).not.toHaveBeenCalled();
  });
});
