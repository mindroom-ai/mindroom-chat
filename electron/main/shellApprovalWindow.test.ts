import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeShellApprovalWindowBounds, createShellApprovalWindow } from './shellApprovalWindow';

const electronMocks = vi.hoisted(() => ({
  BrowserWindow: vi.fn(),
  screen: { getPrimaryDisplay: vi.fn() },
  protocol: {},
}));

vi.mock('electron', () => electronMocks);

afterEach(() => vi.resetAllMocks());

const demo = { command_id: 'cmd-demo', command: 'echo demo', cwd: '/tmp/demo' };
const area = { x: 0, y: 0, width: 1440, height: 875 };
const mockPanel = () => {
  const panel = {
    webContents: Object.assign(new EventEmitter(), {
      send: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      isDestroyed: () => false,
    }),
    isDestroyed: () => false,
    isVisible: vi.fn(() => false),
    loadURL: vi.fn(async () => undefined),
    on: vi.fn(),
    setMinimumSize: vi.fn(),
    setBounds: vi.fn(),
    setAlwaysOnTop: vi.fn(),
    setVisibleOnAllWorkspaces: vi.fn(),
    showInactive: vi.fn(),
    hide: vi.fn(),
  };
  electronMocks.BrowserWindow.mockImplementation(function () {
    return panel;
  });
  return panel;
};

it.each([
  [{ command: 'echo\tdemo\n' }, 340],
  [{ command: 'a'.repeat(7 * 72) }, 373],
  [{ command: 'echo \t\nnext' }, 368],
  [{ cwd: '/Users/demo/café' }, 349],
  [{ requester_id: '@alice:example.org ' }, 349],
  [{ agent_name: 'demo\tassistant' }, 349],
  [{ command: 'echo demo\n'.repeat(40) }, 540],
] as const)('estimates preview height for %j', (overrides, height) => {
  expect(computeShellApprovalWindowBounds(area, { ...demo, ...overrides }).height).toBe(height);
});

describe('createShellApprovalWindow', () => {
  it.each([
    { work: [1440, 875], size: [640, 540], min: [460, 300], margins: [20, 20] },
    { work: [600, 470], size: [560, 430], min: [460, 300], margins: [20, 20] },
    { work: [480, 330], size: [460, 300], min: [460, 300], margins: [10, 15] },
    { work: [420, 260], size: [420, 260], min: [420, 260], margins: [0, 0] },
  ] as const)('fits a resizable panel to a $work work area', ({ work, size, min, margins }) => {
    const [workWidth, workHeight] = work;
    const [width, height] = size;
    const [rightMargin, topMargin] = margins;
    const [minWidth, minHeight] = min;
    const workArea = { x: -100, y: 25, width: workWidth, height: workHeight };
    electronMocks.screen.getPrimaryDisplay.mockReturnValue({ workArea });
    mockPanel();

    const panel = createShellApprovalWindow({
      preload: '/demo/preload.cjs',
      isQuitting: () => false,
    });
    panel.syncPending({ ...demo, command: 'echo demo\n'.repeat(40) });

    expect(electronMocks.BrowserWindow).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        x: workArea.x + workWidth - width - rightMargin,
        y: workArea.y + topMargin,
        width,
        height,
        minWidth,
        minHeight,
        resizable: true,
        frame: false,
        show: false,
        paintWhenInitiallyHidden: false,
      })
    );
  });

  it('resizes a reused hidden panel before showing and notifying, but leaves visible bounds alone', () => {
    electronMocks.screen.getPrimaryDisplay.mockReturnValue({ workArea: area });
    const panel = mockPanel();
    const handle = createShellApprovalWindow({
      preload: '/demo/preload.cjs',
      isQuitting: () => false,
    });
    handle.syncPending(demo);
    expect(panel.showInactive).not.toHaveBeenCalled();
    panel.webContents.emit('did-finish-load');
    panel.isVisible.mockReturnValue(true);
    handle.syncPending({ ...demo, command: 'echo next' });
    expect(panel.setBounds).not.toHaveBeenCalled();

    handle.syncPending(null);
    panel.isVisible.mockReturnValue(false);
    handle.syncPending({ ...demo, command: 'echo demo\n'.repeat(40) });
    expect(panel.setMinimumSize).toHaveBeenCalledExactlyOnceWith(460, 300);
    expect(panel.setBounds).toHaveBeenCalledExactlyOnceWith({
      x: 780,
      y: 20,
      width: 640,
      height: 540,
    });
    expect(panel.setMinimumSize.mock.invocationCallOrder[0]).toBeLessThan(
      panel.setBounds.mock.invocationCallOrder[0]!
    );
    expect(panel.setBounds.mock.invocationCallOrder[0]).toBeLessThan(
      panel.showInactive.mock.invocationCallOrder.at(-1)!
    );
    expect(panel.showInactive.mock.invocationCallOrder.at(-1)).toBeLessThan(
      panel.webContents.send.mock.invocationCallOrder.at(-1)!
    );
  });
});
