import { afterEach, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  startClipboardSource: vi.fn(),
  stopClipboardSource: vi.fn(),
  getClipboardSource: vi.fn<() => string | null>(),
}));
const loadNativeAddon = vi.hoisted(() => vi.fn(() => native));
vi.mock('./trackpadSwipe', () => ({ loadNativeAddon }));

import {
  getPasteSource,
  notePasteInput,
  startClipboardSource,
  stopClipboardSource,
  triggerPlainPaste,
} from './clipboardSource';

const contents = () => ({ isDestroyed: () => false, pasteAndMatchStyle: vi.fn() });

afterEach(() => {
  stopClipboardSource();
  vi.clearAllMocks();
  vi.useRealTimers();
});

it.each([
  ['com.apple.Terminal', 'code'],
  ['com.googlecode.iterm2', 'code'],
  ['com.mitchellh.ghostty', 'code'],
  ['dev.zed.Zed', 'code'],
  ['com.jetbrains.intellij', 'code'],
  ['com.microsoft.VSCode', 'vscode'],
  ['com.microsoft.VSCodeInsiders', 'vscode'],
  ['com.todesktop.230313mzl4w4u92', 'vscode'],
  ['com.vscodium', 'vscode'],
  ['com.exafunction.windsurf', 'vscode'],
  ['com.rstudio.positron', 'vscode'],
  ['com.microsoft.vscode', 'none'],
  ['com.microsoft.VSCode.fake', 'none'],
  ['com.jetbrains.other', 'none'],
  [null, 'none'],
])('uses exact bundle IDs (%s)', (bundleId, source) => {
  native.getClipboardSource.mockReturnValue(bundleId);
  startClipboardSource('darwin');
  expect(getPasteSource(contents())).toBe(source);
});

it('fails closed without the addon or on Linux and stops attribution on teardown', () => {
  native.getClipboardSource.mockReturnValue('com.apple.Terminal');
  startClipboardSource('linux');
  expect(getPasteSource(contents())).toBe('none');
  expect(loadNativeAddon).not.toHaveBeenCalled();
  loadNativeAddon.mockImplementationOnce(() => {
    throw new Error('missing');
  });
  startClipboardSource('darwin');
  expect(getPasteSource(contents())).toBe('none');
  startClipboardSource('darwin');
  expect(getPasteSource(contents())).toBe('code');
  stopClipboardSource();
  expect(native.stopClipboardSource).toHaveBeenCalledOnce();
  expect(getPasteSource(contents())).toBe('none');
});

it('keeps a delayed plain paste plain, scoped to its target and consumed once', () => {
  vi.useFakeTimers();
  startClipboardSource('darwin');
  native.getClipboardSource.mockReturnValue('com.apple.Terminal');
  const target = contents();
  triggerPlainPaste(target);
  expect(target.pasteAndMatchStyle).toHaveBeenCalledOnce();
  expect(getPasteSource(contents())).toBe('code');
  notePasteInput(target, 'keyUp');
  vi.advanceTimersByTime(400);
  expect(getPasteSource(target)).toBe('none');
  expect(getPasteSource(target)).toBe('code');
});

it.each(['mouseDown', 'keyDown', 'rawKeyDown'])(
  'clears an unconsumed plain paste on the next %s',
  (input) => {
    startClipboardSource('darwin');
    native.getClipboardSource.mockReturnValue('com.apple.Terminal');
    const target = contents();
    triggerPlainPaste(target);
    notePasteInput(target, input);
    expect(getPasteSource(target)).toBe('code');
  }
);
