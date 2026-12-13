import type { DesktopPasteSource } from '../../src/app/lib/desktopBridge';
import { loadNativeAddon } from './trackpadSwipe';

const vscodeApps = new Set([
  'com.microsoft.VSCode',
  'com.microsoft.VSCodeInsiders',
  'com.todesktop.230313mzl4w4u92', // Cursor
  'com.vscodium',
  'com.exafunction.windsurf',
  'com.rstudio.positron',
]);
const codeApps = new Set([
  'com.apple.Terminal',
  'com.googlecode.iterm2',
  'com.mitchellh.ghostty',
  'dev.warp.Warp-Stable',
  'com.github.wez.wezterm',
  'org.alacritty',
  'net.kovidgoyal.kitty',
  'co.zeit.hyper',
  'org.tabby',
  'com.raphaelamorim.rio',
  'dev.zed.Zed',
  'com.apple.dt.Xcode',
  'com.sublimetext.3',
  'com.sublimetext.4',
  'com.panic.Nova',
  'com.barebones.bbedit',
  'com.coteditor.CotEditor',
  'com.jetbrains.intellij',
  'com.jetbrains.intellij.ce',
  'com.jetbrains.pycharm',
  'com.jetbrains.pycharm.ce',
  'com.jetbrains.WebStorm',
  'com.jetbrains.CLion',
  'com.jetbrains.goland',
  'com.jetbrains.rider',
  'com.jetbrains.rubymine',
  'com.jetbrains.PhpStorm',
  'com.jetbrains.datagrip',
  'com.jetbrains.rustrover',
  'com.google.android.studio',
]);

let addon: ReturnType<typeof loadNativeAddon> | undefined;

export const startClipboardSource = (platform: NodeJS.Platform = process.platform): void => {
  if (platform !== 'darwin' || addon) return;
  try {
    const native = loadNativeAddon();
    if (!native.startClipboardSource || !native.getClipboardSource) return;
    native.startClipboardSource();
    addon = native;
  } catch {
    // An unavailable addon must not change the ordinary paste path.
  }
};

export const stopClipboardSource = (): void => {
  addon?.stopClipboardSource?.();
  addon = undefined;
};

export const setClipboardSourceForTest = (bundleId: string | null): void => {
  addon?._setClipboardSourceForTest?.(bundleId);
};

type PasteContents = Pick<Electron.WebContents, 'isDestroyed' | 'pasteAndMatchStyle'>;
const plainPasteBypass = new WeakMap<PasteContents, number>();

export const notePasteInput = (wc: PasteContents, type: string): void => {
  if (type === 'mouseDown' || type === 'keyDown' || type === 'rawKeyDown')
    plainPasteBypass.delete(wc);
};

export const triggerPlainPaste = (wc: PasteContents | null): void => {
  if (!wc || wc.isDestroyed()) return;
  plainPasteBypass.set(wc, Date.now() + 250);
  wc.pasteAndMatchStyle();
};

export const getPasteSource = (wc: PasteContents): DesktopPasteSource => {
  const bypass = plainPasteBypass.get(wc);
  if (bypass !== undefined) {
    plainPasteBypass.delete(wc);
    if (Date.now() < bypass) return 'none';
  }
  const bundleId = addon?.getClipboardSource?.();
  if (!bundleId) return 'none';
  if (vscodeApps.has(bundleId)) return 'vscode';
  return codeApps.has(bundleId) ? 'code' : 'none';
};
