import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  app: { getPath: vi.fn(() => '/unused'), quit: vi.fn() },
  BrowserWindow: vi.fn(),
  screen: { getAllDisplays: vi.fn(() => []) },
}));

vi.mock('electron', () => electron);
vi.mock('./bundleProtocol', () => ({ APP_ORIGIN: 'capacitor://localhost' }));
vi.mock('./menu', () => ({ buildContextMenu: vi.fn() }));
vi.mock('./security', () => ({ guardWebContents: vi.fn() }));
vi.mock('./trackpadSwipe', () => ({ attachTrackpadSwipe: vi.fn() }));
vi.mock('./windowState', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./windowState')>()),
  loadWindowState: vi.fn(),
  saveWindowState: vi.fn(),
}));

import {
  configureMainWindow,
  getMainWindow,
  isClosingToQuit,
  isQuitting,
  setQuitting,
  showMainWindow,
} from './mainWindow';

const originalPlatform = process.platform;

const openWindow = (platform: 'linux' | 'darwin', onQuitCancelled = vi.fn()) => {
  Object.defineProperty(process, 'platform', { value: platform });
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { send: vi.fn() }),
    isDestroyed: () => false,
    isFullScreen: () => false,
    isMinimized: () => false,
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    hide: vi.fn(),
    loadURL: vi.fn().mockResolvedValue(undefined),
  });
  electron.BrowserWindow.mockImplementation(function () {
    return win;
  });
  configureMainWindow({ screenShare: false, onQuitCancelled });
  showMainWindow();
  return win;
};

afterEach(() => {
  setQuitting(true);
  getMainWindow()?.emit('closed');
  setQuitting(false);
  Object.defineProperty(process, 'platform', { value: originalPlatform });
  vi.clearAllMocks();
});

it('marks Linux window close as a quit before WebContents destruction without skipping app.quit()', () => {
  const win = openWindow('linux');
  const atDestruction = vi.fn(() => [isClosingToQuit(), isQuitting()]);
  win.webContents.once('destroyed', atDestruction);
  const event = { preventDefault: vi.fn() };

  win.emit('close', event);
  win.webContents.emit('destroyed');
  expect(event.preventDefault).not.toHaveBeenCalled();
  expect(atDestruction).toHaveReturnedWith([true, false]);
  expect(electron.app.quit).not.toHaveBeenCalled();

  win.emit('closed');
  expect(electron.app.quit).toHaveBeenCalledOnce();
});

it.each([false, true])('resets a cancelled Linux close (already quitting: %s)', (quitting) => {
  const onQuitCancelled = vi.fn();
  const win = openWindow('linux', onQuitCancelled);
  setQuitting(quitting);
  win.emit('close', { preventDefault: vi.fn() });
  expect(isClosingToQuit()).toBe(true);

  win.webContents.emit('will-prevent-unload');
  expect(isClosingToQuit()).toBe(false);
  expect(isQuitting()).toBe(false);
  expect(onQuitCancelled).toHaveBeenCalledOnce();
  expect(electron.app.quit).not.toHaveBeenCalled();
});

it('hides on macOS window close without marking a quit', () => {
  const win = openWindow('darwin');
  const event = { preventDefault: vi.fn() };
  win.emit('close', event);
  expect(event.preventDefault).toHaveBeenCalledOnce();
  expect(win.hide).toHaveBeenCalledOnce();
  expect(isClosingToQuit()).toBe(false);
  expect(electron.app.quit).not.toHaveBeenCalled();
});
