import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type { DesktopShellEvent } from '../../src/app/lib/desktopBridge';
import { initialWindowPath, showMainWindow } from './mainWindow';

const { BrowserWindow, saveWindowState } = vi.hoisted(() => ({
  BrowserWindow: vi.fn(),
  saveWindowState: vi.fn(),
}));
vi.mock('electron', () => ({
  app: { getPath: () => '/unused' },
  BrowserWindow,
  screen: { getAllDisplays: () => [] },
}));
vi.mock('./bundleProtocol', () => ({ APP_ORIGIN: 'app://bundle' }));
vi.mock('./clipboardSource', () => ({}));
vi.mock('./menu', () => ({}));
vi.mock('./security', () => ({ guardWebContents: vi.fn() }));
vi.mock('./trackpadSwipe', () => ({ attachTrackpadSwipe: vi.fn() }));
vi.mock('./windowState', () => ({
  MIN_WIDTH: 460,
  MIN_HEIGHT: 300,
  fitToDisplays: () => undefined,
  loadWindowState: () => undefined,
  saveWindowState,
}));

it('reports actual hide and minimize separately from blur, restore, and close-to-hide', () => {
  const send = vi.fn<(channel: string, payload: DesktopShellEvent) => void>();
  const win = Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), { send }),
    setTitle: vi.fn(),
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    isDestroyed: () => false,
    isFullScreen: () => false,
    isVisible: () => false,
    isMinimized: () => false,
    loadURL: async () => undefined,
  });
  BrowserWindow.mockImplementation(function () {
    return win;
  });
  showMainWindow();
  const backgrounded = () =>
    send.mock.calls.filter(([, value]) => value.type === 'window-backgrounded');

  win.emit('blur');
  expect(backgrounded()).toHaveLength(0);
  win.emit('hide');
  expect(backgrounded()).toEqual([['desktop:shell-event', { type: 'window-backgrounded' }]]);
  expect(saveWindowState).toHaveBeenCalledOnce();
  win.emit('show');
  win.emit('minimize');
  win.emit('restore');
  expect(backgrounded()).toHaveLength(2);
  expect(send).not.toHaveBeenCalledWith('desktop:shell-event', { type: 'window-hidden' });
});

it('opens a sign-in route with one encoded server segment and an editable localpart', () => {
  const account = { userId: '@opal+test:example.org:8448', baseUrl: 'https://example.org' };
  const openedFor = { ...account, server: 'https://example.org:8448/matrix-api' };
  expect(initialWindowPath({ openedFor })).toBe(
    '/login/https%3A%2F%2Fexample.org%3A8448%2Fmatrix-api?account=opal%2Btest'
  );
  expect(initialWindowPath({ account, openedFor })).toBe('/');
  expect(initialWindowPath()).toBe('/');
});
