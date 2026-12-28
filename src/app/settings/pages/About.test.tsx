// @vitest-environment jsdom

import { DestinationTestProvider } from '../../navigation/test-utils/DestinationTestProvider';
import { EventEmitter } from 'node:events';
import React from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startUpdater, type AutoUpdaterLike } from '../../../../electron/main/updater';
import { UPDATE_ATTEMPT_TIMEOUT_MS } from '../../config/appUpdate';
import type { DesktopShellEvent, DesktopUpdateBridge } from '../../lib/desktopBridge';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { tourAtom } from '../../navigation/tourState';
import {
  MAC_APP_BREW_COMMAND,
  MAC_APP_RELEASES_URL,
  resetMacAppDownloadUrlForTests,
} from '../../native/macApp';
import { About } from './About';

const mocks = vi.hoisted(() => ({
  isNativeApp: vi.fn(),
  getFlightRecorderStatus: vi.fn(),
  buildDiagnosticsExport: vi.fn(),
  getDeepTraceEnabled: vi.fn(),
  getDeepTraceRuntimeStatus: vi.fn(),
  setDeepTraceEnabled: vi.fn(),
  subscribeDeepTraceStatus: vi.fn(),
  clearDeepTrace: vi.fn(),
  saveFile: vi.fn(),
  getDebugModeEnabled: vi.fn(),
  setDebugModeEnabled: vi.fn(),
  isMacOS: vi.fn(() => false),
  isNativeUpdateAvailable: vi.fn(() => false),
  checkNativeUpdate: vi.fn(),
  getReadyVersion: vi.fn<() => string | undefined>(() => undefined),
  subscribeToNewVersion: vi.fn<(listener: () => void) => () => void>(() => () => undefined),
  reloadForNewVersion: vi.fn<() => Promise<void>>(async () => undefined),
  config: {},
  copyToClipboard: vi.fn(async () => true),
}));

vi.mock('folds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('folds')>()),
  Box: ({ children, as = 'div' }: { children?: React.ReactNode; as?: string }) =>
    React.createElement(as, null, children),
  Scroll: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  Text: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('span', null, children),
  Button: ({
    children,
    before,
    ...props
  }: {
    children?: React.ReactNode;
    before?: React.ReactNode;
    [key: string]: unknown;
  }) => React.createElement('button', props, before, children),
  IconButton: ({ children, ...props }: { children?: React.ReactNode }) =>
    React.createElement('button', props, children),
  Icon: () => null,
  Icons: { Code: 'code', Cross: 'cross', Heart: 'heart', Reload: 'reload' },
  Spinner: () => React.createElement('i'),
}));

vi.mock('../../ui/page/Page', () => ({
  Page: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('main', null, children),
  PageContent: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
  PageHeader: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('header', null, children),
}));
vi.mock('../../ui/page/PageScroll', () => ({
  PageScroll: ({ header, children }: React.PropsWithChildren<{ header?: React.ReactNode }>) =>
    React.createElement('section', null, header, children),
}));

// A phone's title bar leads with the back chevron, which needs a router and the real tooltip.
vi.mock('../../ui/page/PhoneBackButton', () => ({ PhoneBackButton: () => null }));

vi.mock('../../ui/SequenceCard', () => ({
  SequenceCard: ({ children }: { children?: React.ReactNode }) =>
    React.createElement('div', null, children),
}));

vi.mock('../../ui/SettingTile', () => ({
  SettingTile: ({
    focusId,
    title,
    description,
    after,
    children,
  }: {
    focusId?: string;
    title: string;
    description: React.ReactNode;
    after?: React.ReactNode;
    children?: React.ReactNode;
  }) =>
    React.createElement(
      'section',
      {
        'data-setting-id': focusId,
        'data-setting-title': title,
        'data-description': typeof description === 'string' ? description : undefined,
      },
      React.createElement('div', { 'data-slot': 'description' }, description),
      React.createElement('div', { 'data-slot': 'after' }, after),
      React.createElement('div', { 'data-slot': 'under' }, children)
    ),
}));

vi.mock('../../ui/settings/styles.css', () => ({
  SequenceCardStyle: 'SequenceCardStyle',
}));

vi.mock('../../messages/viewers/TextViewer', () => ({ TextViewer: () => null }));
vi.mock('../../messages/content/FileContent', () => ({ ViewerOverlay: () => null }));

vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => ({}),
}));

vi.mock('../../config/useClientConfig', () => ({
  useClientConfig: () => ({ welcome: undefined, ...mocks.config }),
}));

vi.mock('../../ui/branding/clientBranding', () => ({
  MINDROOM_CLIENT_BRANDING: {
    appName: 'MindRoom',
    logoAlt: 'MindRoom',
    logoSrc: 'logo.svg',
    sourceUrl: 'https://example.test/source',
  },
  getWelcomePageContent: () => ({ subtitle: 'Chat' }),
}));

vi.mock('../../native/nativeSso', () => ({
  isNativeApp: mocks.isNativeApp,
}));

vi.mock('../../native/nativeUpdate', () => ({
  isNativeUpdateAvailable: mocks.isNativeUpdateAvailable,
  checkNativeUpdate: mocks.checkNativeUpdate,
}));

vi.mock('../../config/appUpdate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config/appUpdate')>()),
  getReadyVersion: mocks.getReadyVersion,
  subscribeToNewVersion: mocks.subscribeToNewVersion,
  reloadForNewVersion: mocks.reloadForNewVersion,
}));

vi.mock('../../lib/user-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/user-agent')>()),
  isMacOS: mocks.isMacOS,
}));

vi.mock('../../lib/dom', () => ({ copyToClipboard: mocks.copyToClipboard }));
vi.mock('../../rich-text/code/CodeBlockIcons', () => ({
  CopyIcon: () => null,
  CheckIcon: () => null,
}));

vi.mock('../../native/nativeFileSave', () => ({
  saveFile: mocks.saveFile,
}));

vi.mock('../../diagnostics/flightRecorder', () => ({
  getFlightRecorderStatus: mocks.getFlightRecorderStatus,
}));

vi.mock('../../diagnostics/deepTrace', () => ({
  getDeepTraceEnabled: mocks.getDeepTraceEnabled,
  getDeepTraceRuntimeStatus: mocks.getDeepTraceRuntimeStatus,
  setDeepTraceEnabled: mocks.setDeepTraceEnabled,
  subscribeDeepTraceStatus: mocks.subscribeDeepTraceStatus,
  clearDeepTrace: mocks.clearDeepTrace,
}));

vi.mock('../../diagnostics/debugMode', () => ({
  getDebugModeEnabled: mocks.getDebugModeEnabled,
  setDebugModeEnabled: mocks.setDebugModeEnabled,
}));

vi.mock('../../diagnostics/diagnosticsExport', () => ({
  buildDiagnosticsExport: mocks.buildDiagnosticsExport,
}));

vi.mock('../../config/appVersion', () => ({
  APP_RELEASE_VERSION: 'v4.12.6-mindroom.180',
}));

const labelOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(labelOf).join('');

const diagnosticsTile = (renderer: ReactTestRenderer): ReactTestInstance =>
  renderer.root.findByProps({ 'data-setting-title': 'On-device diagnostics' });

const diagnosticsButton = (renderer: ReactTestRenderer): ReactTestInstance =>
  diagnosticsTile(renderer).findByType('button');

const deepTraceTile = (renderer: ReactTestRenderer): ReactTestInstance =>
  renderer.root.findByProps({ 'data-setting-title': 'Deep diagnostic tracing' });

const switchIn = (tile: ReactTestInstance) =>
  tile.find((node) => node.type === 'button' && node.props.role === 'switch');
const deepTraceSwitch = (renderer: ReactTestRenderer): ReactTestInstance =>
  switchIn(deepTraceTile(renderer));
const clearTraceButton = (renderer: ReactTestRenderer) =>
  deepTraceTile(renderer).find((node) => node.type === 'button' && node.props.role !== 'switch');

describe('About diagnostics export', () => {
  let deepTraceStatusListener: ((status: string) => void) | undefined;
  let deepTracePreference = false;
  let deepTraceRuntimeStatus = 'disabled';

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isNativeApp.mockReturnValue(true);
    mocks.getFlightRecorderStatus.mockReturnValue('none');
    deepTracePreference = false;
    deepTraceRuntimeStatus = 'disabled';
    mocks.getDeepTraceEnabled.mockImplementation(() => deepTracePreference);
    mocks.getDeepTraceRuntimeStatus.mockImplementation(() => deepTraceRuntimeStatus);
    deepTraceStatusListener = undefined;
    mocks.setDeepTraceEnabled.mockImplementation(async (enabled: boolean) => {
      deepTracePreference = enabled;
      deepTraceRuntimeStatus = enabled ? 'recording' : 'disabled';
      deepTraceStatusListener?.(deepTraceRuntimeStatus);
      return true;
    });
    mocks.subscribeDeepTraceStatus.mockImplementation((listener: (status: string) => void) => {
      deepTraceStatusListener = listener;
      listener(deepTraceRuntimeStatus);
      return () => {
        if (deepTraceStatusListener === listener) deepTraceStatusListener = undefined;
      };
    });
    mocks.clearDeepTrace.mockResolvedValue(undefined);
    mocks.buildDiagnosticsExport.mockResolvedValue({
      blob: new Blob(['{}'], { type: 'application/json' }),
      fileName: 'mindroom-diagnostics-test.json',
    });
    mocks.saveFile.mockResolvedValue(true);
  });

  it.each([
    ['unexpected', 'Previous session ended unexpectedly; the cause is unknown.'],
    ['none', 'No unexpected session retained.'],
    ['unavailable', 'Diagnostics storage unavailable.'],
  ])('renders the %s status', (status, description) => {
    mocks.getFlightRecorderStatus.mockReturnValue(status);
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });

    expect(diagnosticsTile(renderer).props['data-description']).toBe(description);
    renderer.unmount();
  });

  it('shows the release version the client was built from', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });

    expect(
      renderer.root
        .findAllByType('span')
        .some((text) => text.children[0] === 'v4.12.6-mindroom.180')
    ).toBe(true);
    renderer.unmount();
  });

  it('shows the debug mode switch in the iOS app too, which leaves its diagnostics alone', async () => {
    let debugMode = false;
    mocks.getDebugModeEnabled.mockImplementation(() => debugMode);
    mocks.setDebugModeEnabled.mockImplementation(async (enabled: boolean) => {
      debugMode = enabled;
      return true;
    });
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });
    const debugSwitch = () =>
      switchIn(renderer.root.findByProps({ 'data-setting-title': 'Debug mode' }));
    expect(diagnosticsTile(renderer)).toBeDefined();
    expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(false);

    for (const next of [true, false]) {
      await act(async () => {
        debugSwitch().props.onClick();
      });
      expect(mocks.setDebugModeEnabled).toHaveBeenLastCalledWith(next, { keepRecorders: true });
      expect(debugSwitch().props['aria-checked']).toBe(next);
      // The diagnostics tiles stay, and the deep trace keeps its own switch.
      expect(diagnosticsTile(renderer)).toBeDefined();
      expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(false);
    }
    expect(mocks.setDeepTraceEnabled).not.toHaveBeenCalled();
    expect(mocks.clearDeepTrace).not.toHaveBeenCalled();
    renderer.unmount();
  });

  it('outside native apps, shows the diagnostics only while debug mode is on', async () => {
    mocks.isNativeApp.mockReturnValue(false);
    let debugMode = false;
    mocks.getDebugModeEnabled.mockImplementation(() => debugMode);
    mocks.setDebugModeEnabled.mockImplementation(async (enabled: boolean) => {
      debugMode = enabled;
      return true;
    });
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });
    const shown = (title: string) =>
      renderer.root.findAllByProps({ 'data-setting-title': title }).length;
    const debugSwitch = () =>
      switchIn(renderer.root.findByProps({ 'data-setting-title': 'Debug mode' }));

    expect(shown('On-device diagnostics')).toBe(0);
    expect(shown('Deep diagnostic tracing')).toBe(0);

    await act(async () => {
      debugSwitch().props.onClick();
    });
    expect(mocks.setDebugModeEnabled).toHaveBeenCalledWith(true, { keepRecorders: false });
    expect(shown('On-device diagnostics')).toBe(1);
    expect(shown('Deep diagnostic tracing')).toBe(1);

    await act(async () => {
      debugSwitch().props.onClick();
    });
    expect(shown('On-device diagnostics')).toBe(0);
    renderer.unmount();
  });

  it('shows saved Debug Mode off and unlocks the switch when archive cleanup times out', async () => {
    mocks.isNativeApp.mockReturnValue(false);
    let debugMode = true;
    mocks.getDebugModeEnabled.mockImplementation(() => debugMode);
    mocks.setDebugModeEnabled.mockImplementationOnce(async (enabled: boolean) => {
      debugMode = enabled;
      throw new DOMException('Abnormal trace clear timed out', 'TimeoutError');
    });
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });
    const debugSwitch = () =>
      switchIn(renderer.root.findByProps({ 'data-setting-title': 'Debug mode' }));
    expect(debugSwitch().props['aria-checked']).toBe(true);

    await act(async () => {
      debugSwitch().props.onClick();
    });

    expect(debugSwitch().props['aria-checked']).toBe(false);
    expect(debugSwitch().props.disabled).toBe(false);
    renderer.unmount();
  });

  it('always shows diagnostics and keeps recorders in the Electron desktop app', async () => {
    const { isNativeApp: realIsNativeApp } =
      await vi.importActual<typeof import('../../native/nativeSso')>('../../native/nativeSso');
    mocks.isNativeApp.mockImplementation(realIsNativeApp);
    let debugMode = false;
    mocks.getDebugModeEnabled.mockImplementation(() => debugMode);
    mocks.setDebugModeEnabled.mockImplementation(async (enabled: boolean) => {
      debugMode = enabled;
      return true;
    });
    Object.defineProperty(window, 'mindroomDesktop', { configurable: true, value: {} });
    let renderer: ReactTestRenderer | undefined;
    try {
      act(() => {
        renderer = create(<About requestClose={vi.fn()} />);
      });
      const mounted = renderer!;
      const debugSwitch = () =>
        switchIn(mounted.root.findByProps({ 'data-setting-title': 'Debug mode' }));
      expect(diagnosticsTile(mounted)).toBeDefined();
      expect(deepTraceSwitch(mounted).props['aria-checked']).toBe(false);

      await act(async () => {
        debugSwitch().props.onClick();
      });
      expect(mocks.setDebugModeEnabled).toHaveBeenLastCalledWith(true, { keepRecorders: true });
      expect(diagnosticsTile(mounted)).toBeDefined();
    } finally {
      renderer?.unmount();
      Reflect.deleteProperty(window, 'mindroomDesktop');
    }
  });

  it('allows only one native save flow at a time', async () => {
    let resolveSave: ((saved: boolean) => void) | undefined;
    const savePending = new Promise<boolean>((resolve) => {
      resolveSave = resolve;
    });
    mocks.saveFile.mockReturnValue(savePending);
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });

    act(() => {
      void diagnosticsButton(renderer).props.onClick();
    });
    expect(diagnosticsButton(renderer).props.disabled).toBe(true);
    await act(async () => {
      await diagnosticsButton(renderer).props.onClick();
    });

    expect(mocks.buildDiagnosticsExport).toHaveBeenCalledOnce();
    expect(mocks.saveFile).toHaveBeenCalledOnce();

    await act(async () => {
      resolveSave?.(true);
      await savePending;
    });
    expect(diagnosticsButton(renderer).props.disabled).toBe(false);
    renderer.unmount();
  });

  it('shows an export error and clears it when a retry starts', async () => {
    mocks.saveFile.mockRejectedValueOnce(new Error('save failed')).mockResolvedValueOnce(true);
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });

    await act(async () => {
      await diagnosticsButton(renderer).props.onClick();
    });
    expect(diagnosticsTile(renderer).props['data-description']).toContain('Export failed.');

    await act(async () => {
      await diagnosticsButton(renderer).props.onClick();
    });
    expect(diagnosticsTile(renderer).props['data-description']).toBe(
      'No unexpected session retained.'
    );
    renderer.unmount();
  });

  it('does not offer a retry when unavailable diagnostics cannot be read', async () => {
    mocks.getFlightRecorderStatus.mockReturnValue('unavailable');
    mocks.buildDiagnosticsExport.mockRejectedValue(new Error('Diagnostics storage unavailable'));
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });

    await act(async () => {
      await diagnosticsButton(renderer).props.onClick();
    });

    expect(diagnosticsTile(renderer).props['data-description']).toBe(
      'Diagnostics storage unavailable.'
    );
    expect(diagnosticsButton(renderer).props.disabled).toBe(false);
    renderer.unmount();
  });

  it('treats native picker cancellation as neither success nor failure', async () => {
    mocks.saveFile.mockResolvedValue(false);
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });

    await act(async () => {
      await diagnosticsButton(renderer).props.onClick();
    });

    expect(diagnosticsButton(renderer).props.disabled).toBe(false);
    expect(diagnosticsTile(renderer).props['data-description']).toBe(
      'No unexpected session retained.'
    );
    expect(labelOf(diagnosticsButton(renderer))).toBe('Export diagnostics');
    renderer.unmount();
  });

  it('enables and disables deep tracing through the device-local switch', async () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });

    await act(async () => {
      deepTraceSwitch(renderer).props.onClick();
      await Promise.resolve();
    });
    expect(mocks.setDeepTraceEnabled).toHaveBeenLastCalledWith(true);
    expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(true);
    expect(deepTraceTile(renderer).props['data-description']).toContain('Recording');

    await act(async () => {
      deepTraceSwitch(renderer).props.onClick();
      await Promise.resolve();
    });
    expect(mocks.setDeepTraceEnabled).toHaveBeenLastCalledWith(false);
    expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(false);
    renderer.unmount();
  });

  it('keeps the switch unchanged and reports unavailable trace storage when persistence fails', async () => {
    mocks.setDeepTraceEnabled.mockResolvedValue(false);
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });

    await act(async () => {
      deepTraceSwitch(renderer).props.onClick();
      await Promise.resolve();
    });

    expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(false);
    expect(deepTraceTile(renderer).props['data-description']).toContain(
      'Trace storage unavailable.'
    );
    renderer.unmount();
  });

  it('keeps newly saved trace intent when runtime activation fails', async () => {
    mocks.setDeepTraceEnabled.mockImplementation(async (enabled: boolean) => {
      if (!enabled) return true;
      deepTracePreference = true;
      deepTraceRuntimeStatus = 'unavailable';
      deepTraceStatusListener?.('unavailable');
      return false;
    });
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });

    await act(async () => {
      deepTraceSwitch(renderer).props.onClick();
      await Promise.resolve();
    });

    expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(true);
    expect(deepTraceTile(renderer).props['data-description']).toContain(
      'Enabled, but trace storage is currently unavailable.'
    );
    expect(deepTraceTile(renderer).props['data-description']).not.toContain('Recording');
    renderer.unmount();
  });

  it('keeps saved trace intent while reporting a background storage failure', () => {
    deepTracePreference = true;
    deepTraceRuntimeStatus = 'recording';
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });

    act(() => {
      deepTraceStatusListener?.('unavailable');
    });

    expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(true);
    expect(deepTraceTile(renderer).props['data-description']).toContain(
      'Enabled, but trace storage is currently unavailable.'
    );
    expect(deepTraceTile(renderer).props['data-description']).not.toContain('Recording');
    renderer.unmount();
  });

  it('keeps recording enabled and explains memory-only retention after storage failure', () => {
    deepTracePreference = true;
    deepTraceRuntimeStatus = 'recording';
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });
    act(() => {
      deepTraceStatusListener?.('memory-only');
    });
    expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(true);
    expect(deepTraceTile(renderer).props['data-description']).toContain('Recording in memory');
    expect(deepTraceTile(renderer).props['data-description']).toContain('restart');
    renderer.unmount();
  });

  it('shows unavailable trace storage on an already-unavailable mount', () => {
    deepTracePreference = true;
    deepTraceRuntimeStatus = 'unavailable';
    mocks.subscribeDeepTraceStatus.mockImplementation((listener: (status: string) => void) => {
      deepTraceStatusListener = listener;
      return () => {
        if (deepTraceStatusListener === listener) deepTraceStatusListener = undefined;
      };
    });

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });

    expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(true);
    expect(deepTraceTile(renderer).props['data-description']).toContain(
      'Enabled, but trace storage is currently unavailable.'
    );
    expect(deepTraceTile(renderer).props['data-description']).not.toContain('Recording');
    renderer.unmount();
  });

  it('reports an unexpected trace preference rejection without an unhandled failure', async () => {
    mocks.setDeepTraceEnabled.mockRejectedValue(new Error('unexpected rejection'));
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });

    await act(async () => {
      deepTraceSwitch(renderer).props.onClick();
      await Promise.resolve();
    });

    expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(false);
    expect(deepTraceTile(renderer).props['data-description']).toContain(
      'Trace storage unavailable.'
    );
    renderer.unmount();
  });

  it('keeps the failed opt-out warning through Clear attempts', async () => {
    deepTracePreference = true;
    deepTraceRuntimeStatus = 'recording';
    mocks.setDeepTraceEnabled.mockImplementation(async () => {
      deepTraceRuntimeStatus = 'disabled';
      deepTraceStatusListener?.('disabled');
      return false;
    });
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });

    await act(async () => {
      deepTraceSwitch(renderer).props.onClick();
      await Promise.resolve();
    });

    expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(false);
    expect(deepTraceTile(renderer).props['data-description']).toContain(
      'may re-enable after restart'
    );

    const clearButton = clearTraceButton(renderer);
    mocks.clearDeepTrace.mockRejectedValueOnce(new DOMException('storage failed'));
    await act(async () => {
      await clearButton.props.onClick();
    });
    expect(deepTraceTile(renderer).props['data-description']).toContain(
      'Trace storage unavailable.'
    );
    expect(deepTraceTile(renderer).props['data-description']).toContain(
      'may re-enable after restart'
    );

    await act(async () => {
      await clearButton.props.onClick();
    });
    expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(false);
    expect(deepTraceTile(renderer).props['data-description']).not.toContain(
      'Trace storage unavailable.'
    );
    expect(deepTraceTile(renderer).props['data-description']).toContain(
      'may re-enable after restart'
    );
    renderer.unmount();
  });

  it('disables the trace controls while an enable is pending', async () => {
    let resolveEnable: ((saved: boolean) => void) | undefined;
    const pendingEnable = new Promise<boolean>((resolve) => {
      resolveEnable = resolve;
    });
    mocks.setDeepTraceEnabled.mockImplementation(() => {
      deepTracePreference = true;
      deepTraceRuntimeStatus = 'starting';
      deepTraceStatusListener?.('starting');
      return pendingEnable;
    });
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });

    act(() => {
      deepTraceSwitch(renderer).props.onClick();
    });
    expect(deepTraceSwitch(renderer).props.disabled).toBe(true);
    expect(clearTraceButton(renderer).props.disabled).toBe(true);

    await act(async () => {
      deepTraceSwitch(renderer).props.onClick();
      await Promise.resolve();
    });
    expect(mocks.setDeepTraceEnabled).toHaveBeenCalledOnce();

    await act(async () => {
      resolveEnable?.(true);
      await pendingEnable;
    });

    expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(true);
    expect(deepTraceSwitch(renderer).props.disabled).toBe(false);
    renderer.unmount();
  });

  it('ignores another toggle until the current preference change settles', async () => {
    let resolveEnable: ((saved: boolean) => void) | undefined;
    const pendingEnable = new Promise<boolean>((resolve) => {
      resolveEnable = resolve;
    });
    mocks.setDeepTraceEnabled.mockImplementation(() => {
      deepTracePreference = true;
      deepTraceRuntimeStatus = 'recording';
      deepTraceStatusListener?.('recording');
      return pendingEnable;
    });
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });

    act(() => {
      deepTraceSwitch(renderer).props.onClick();
    });
    expect(deepTraceSwitch(renderer).props.disabled).toBe(true);
    expect(clearTraceButton(renderer).props.disabled).toBe(true);

    await act(async () => {
      deepTraceSwitch(renderer).props.onClick();
      await Promise.resolve();
    });
    expect(mocks.setDeepTraceEnabled).toHaveBeenCalledOnce();

    await act(async () => {
      resolveEnable?.(true);
      await pendingEnable;
    });

    expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(true);
    renderer.unmount();
  });

  it.each([false, true])(
    'keeps the enabled state after Clear (storage fails: %s)',
    async (fails) => {
      deepTracePreference = true;
      deepTraceRuntimeStatus = 'recording';
      if (fails) mocks.clearDeepTrace.mockRejectedValueOnce(new DOMException('storage failed'));
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(<About requestClose={vi.fn()} />);
      });
      const clearButton = clearTraceButton(renderer);

      await act(async () => {
        await clearButton.props.onClick();
      });

      expect(mocks.clearDeepTrace).toHaveBeenCalledOnce();
      expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(true);
      expect(deepTraceTile(renderer).props['data-description']).toContain(
        fails ? 'Trace storage unavailable.' : 'Recording'
      );
      renderer.unmount();
    }
  );

  it('keeps unavailable trace storage truthful after clearing', async () => {
    deepTracePreference = true;
    deepTraceRuntimeStatus = 'unavailable';
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });
    const clearButton = clearTraceButton(renderer);

    await act(async () => {
      await clearButton.props.onClick();
    });

    expect(mocks.clearDeepTrace).toHaveBeenCalledOnce();
    expect(deepTraceSwitch(renderer).props['aria-checked']).toBe(true);
    expect(deepTraceTile(renderer).props['data-description']).toContain(
      'Enabled, but trace storage is currently unavailable.'
    );
    expect(deepTraceTile(renderer).props['data-description']).not.toContain('Recording');
    renderer.unmount();
  });
});

describe('About tour', () => {
  const LEVELS = [
    ['Quick tour (1 min)', 'quick'],
    ['Full tour (5 min)', 'full'],
  ] as const;

  /** About as a browser shows it, with the store its tour buttons write to. */
  const renderAbout = (
    callbacks: { requestClose: () => void; closeDialog?: () => void },
    screenSize: ScreenSize = ScreenSize.Desktop
  ) => {
    const store = createStore();
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        <Provider store={store}>
          <ScreenSizeProvider value={screenSize}>
            <DestinationTestProvider>
              <About {...callbacks} />
            </DestinationTestProvider>
          </ScreenSizeProvider>
        </Provider>
      );
    });
    return { store, renderer };
  };

  const tourTile = (renderer: ReactTestRenderer): ReactTestInstance =>
    renderer.root.findByProps({ 'data-setting-id': 'tour' });

  const tourButton = (renderer: ReactTestRenderer, label: string): ReactTestInstance => {
    const button = tourTile(renderer)
      .findAllByType('button')
      .find((candidate) => labelOf(candidate) === label);
    if (!button) throw new Error(`no "${label}" button on the tour tile`);
    return button;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isNativeApp.mockReturnValue(false);
  });

  it('shows the Tour section above the credits, its tile with a button for each level', () => {
    const { renderer } = renderAbout({ requestClose: vi.fn() });

    const texts = renderer.root.findAllByType('span').map((text) => text.children.join(''));
    expect(texts).toContain('Tour');
    expect(texts.indexOf('Tour')).toBeLessThan(texts.indexOf('Credits'));
    expect(tourTile(renderer).props).toMatchObject({
      'data-setting-title': 'See how threads work',
      'data-description': 'A short tour of threads: starting one, titles, order and states.',
    });
    expect(tourTile(renderer).findAllByType('button').map(labelOf)).toEqual(
      LEVELS.map(([label]) => label)
    );
    renderer.unmount();
  });

  it('keeps the buttons beside the text, and under it on a phone, where they would not fit', () => {
    const buttonsIn = (renderer: ReactTestRenderer, slot: 'after' | 'under'): number =>
      tourTile(renderer).findByProps({ 'data-slot': slot }).findAllByType('button').length;

    const wide = renderAbout({ requestClose: vi.fn() }).renderer;
    expect([buttonsIn(wide, 'after'), buttonsIn(wide, 'under')]).toEqual([2, 0]);
    wide.unmount();

    const phone = renderAbout({ requestClose: vi.fn() }, ScreenSize.Mobile).renderer;
    expect([buttonsIn(phone, 'after'), buttonsIn(phone, 'under')]).toEqual([0, 2]);
    phone.unmount();
  });

  it.each(LEVELS)('%s opens the %s tour and closes Settings', (label, level) => {
    const requestClose = vi.fn();
    const { store, renderer } = renderAbout({ requestClose });
    expect(store.get(tourAtom)).toBeUndefined();

    act(() => {
      tourButton(renderer, label).props.onClick();
    });

    expect(store.get(tourAtom)).toEqual({ level });
    expect(requestClose).toHaveBeenCalledOnce();
    renderer.unmount();
  });

  // On a phone the page's own close only goes back to the menu of Settings.
  it.each(LEVELS)('%s closes the dialog itself on a phone', (label, level) => {
    const requestClose = vi.fn();
    const closeDialog = vi.fn();
    const { store, renderer } = renderAbout({ requestClose, closeDialog }, ScreenSize.Mobile);

    act(() => {
      tourButton(renderer, label).props.onClick();
    });

    expect(store.get(tourAtom)).toEqual({ level });
    expect(closeDialog).toHaveBeenCalledOnce();
    expect(requestClose).not.toHaveBeenCalled();
    renderer.unmount();
  });
});

describe('About Mac app', () => {
  const fetchReleases = vi.fn(() => new Promise<Response>(() => undefined));
  const macTile = (renderer: ReactTestRenderer) =>
    renderer.root.findAllByProps({ 'data-setting-id': 'macApp' });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isNativeApp.mockReturnValue(false);
    mocks.config = { macApp: { offer: true } };
    resetMacAppDownloadUrlForTests();
    // GitHub's list of releases never answers here: the download stays on the releases page.
    vi.stubGlobal('fetch', fetchReleases);
  });

  afterEach(() => {
    mocks.config = {};
    vi.unstubAllGlobals();
  });

  it('is not shown where the deployment does not offer the app, also on a Mac', () => {
    mocks.isMacOS.mockReturnValue(true);
    for (const config of [{}, { macApp: { offer: false } }]) {
      mocks.config = config;
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(<About requestClose={vi.fn()} />);
      });
      expect(macTile(renderer)).toHaveLength(0);
      renderer.unmount();
    }
  });

  it('is shown only in a browser on a Mac', () => {
    mocks.isMacOS.mockReturnValue(false);
    let elsewhere!: ReturnType<typeof create>;
    act(() => {
      elsewhere = create(<About requestClose={vi.fn()} />);
    });
    expect(macTile(elsewhere)).toHaveLength(0);
    elsewhere.unmount();

    mocks.isMacOS.mockReturnValue(true);
    let mac!: ReturnType<typeof create>;
    act(() => {
      mac = create(<About requestClose={vi.fn()} />);
    });
    const [tile] = macTile(mac);
    expect(tile?.props['data-setting-title']).toBe('MindRoom for Mac');
    const download = mac.root.findByProps({ 'data-mac-app-download': 'about' });
    expect(download.props.href).toBe(MAC_APP_RELEASES_URL);
    const under = tile?.findByProps({ 'data-slot': 'under' });
    expect(under?.findAllByType('span').map((text) => text.children.join(''))).toContain(
      MAC_APP_BREW_COMMAND
    );
    mac.unmount();
  });

  it.each([
    ['https://chat.example.com/download/MindRoom-Chat.dmg', false],
    ['http://example.com/Chat.dmg', true],
  ])('shows the right download and Homebrew controls for %s', (downloadUrl, publicApp) => {
    mocks.isMacOS.mockReturnValue(true);
    mocks.config = { macApp: { offer: true, downloadUrl } };
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });
    const download = renderer.root.findByProps({ 'data-mac-app-download': 'about' });
    expect(download.props.href).toBe(publicApp ? MAC_APP_RELEASES_URL : downloadUrl);
    const copy = renderer.root
      .findAllByType('button')
      .some((button) => button.props['data-mac-app-copy-brew'] === '');
    expect(copy).toBe(publicApp);
    const [tile] = macTile(renderer);
    const command = tile?.findAllByType('span').map((text) => text.children.join(''));
    if (publicApp) {
      expect(command).toContain(MAC_APP_BREW_COMMAND);
      expect(fetchReleases).toHaveBeenCalledOnce();
    } else {
      expect(command).not.toContain(MAC_APP_BREW_COMMAND);
      expect(fetchReleases).not.toHaveBeenCalled();
    }
    renderer.unmount();
  });

  it('keeps the deployment download below the description in the phone layout', () => {
    const downloadUrl = 'https://downloads.example.com/MindRoom-Chat.dmg';
    mocks.isMacOS.mockReturnValue(true);
    mocks.config = { macApp: { offer: true, downloadUrl } };
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(
        <ScreenSizeProvider value={ScreenSize.Mobile}>
          <About requestClose={vi.fn()} />
        </ScreenSizeProvider>
      );
    });
    const [tile] = macTile(renderer);
    const under = tile?.findByProps({ 'data-slot': 'under' });
    expect(under?.findByProps({ 'data-mac-app-download': 'about' }).props.href).toBe(downloadUrl);
    expect(fetchReleases).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  it.each([
    [true, 'Copied'],
    [false, 'Copy failed'],
  ])('copies the Homebrew command and says how it went (copied: %s)', async (works, status) => {
    mocks.isMacOS.mockReturnValue(true);
    mocks.copyToClipboard.mockResolvedValue(works);
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });
    const copy = () => renderer.root.findByProps({ 'data-mac-app-copy-brew': '' });
    const said = () =>
      String(renderer.root.findByProps({ 'data-mac-app-copy-status': '' }).props.children);
    expect(copy().props['aria-label']).toBe('Copy command');
    expect(said()).toBe('');

    await act(async () => {
      copy().props.onClick();
    });

    expect(mocks.copyToClipboard).toHaveBeenCalledWith(MAC_APP_BREW_COMMAND);
    expect(said()).toBe(status);
    // The button keeps its name; the live region beside it says what happened.
    expect(copy().props['aria-label']).toBe('Copy command');
    expect(renderer.root.findByProps({ 'data-mac-app-copy-status': '' }).props['aria-live']).toBe(
      'polite'
    );
    renderer.unmount();
  });
});

describe('About app updates', () => {
  let readyVersion: string | undefined;
  let listeners = new Set<() => void>();

  const setReady = (version: string | undefined) => {
    readyVersion = version;
    listeners.forEach((listener) => listener());
  };

  const updateTiles = (renderer: ReactTestRenderer) =>
    renderer.root.findAllByProps({ 'data-setting-id': 'appUpdates' });

  const updateTile = (renderer: ReactTestRenderer): ReactTestInstance =>
    renderer.root.findByProps({ 'data-setting-id': 'appUpdates' });

  const updateStatus = (renderer: ReactTestRenderer): ReactTestInstance =>
    updateTile(renderer).findByProps({ role: 'status' });

  const statusText = (renderer: ReactTestRenderer): string =>
    updateStatus(renderer).children.join('');

  const updateButton = (renderer: ReactTestRenderer): ReactTestInstance =>
    updateTile(renderer).findByType('button');

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isNativeApp.mockReturnValue(false);
    mocks.isNativeUpdateAvailable.mockReturnValue(false);
    mocks.checkNativeUpdate.mockReset();
    readyVersion = undefined;
    listeners = new Set();
    mocks.getReadyVersion.mockImplementation(() => readyVersion);
    mocks.subscribeToNewVersion.mockImplementation((listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    });
    mocks.reloadForNewVersion.mockResolvedValue(undefined);
  });

  it('is hidden when the native updater bridge is absent', () => {
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });
    expect(updateTiles(renderer)).toHaveLength(0);
    act(() => renderer.unmount());
  });

  it('checks for updates inside a status region and reflects none, found, and error outcomes', async () => {
    mocks.isNativeUpdateAvailable.mockReturnValue(true);
    let resolveCheck!: (result: { outcome: 'none' | 'found' | 'error'; version?: string }) => void;
    mocks.checkNativeUpdate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve;
        })
    );

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });
    expect(updateTile(renderer).props['data-setting-title']).toBe('App updates');
    expect(updateStatus(renderer).props.role).toBe('status');
    expect(statusText(renderer)).toBe('Updates download automatically in the background.');
    expect(labelOf(updateButton(renderer))).toBe('Check for updates');

    act(() => {
      updateButton(renderer).props.onClick();
    });
    expect(statusText(renderer)).toBe('Checking for updates…');
    expect(updateButton(renderer).props.disabled).toBe(true);
    expect(mocks.checkNativeUpdate).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveCheck({ outcome: 'none' });
    });
    expect(statusText(renderer)).toBe('MindRoom is up to date.');
    expect(updateButton(renderer).props.disabled).toBe(false);

    mocks.checkNativeUpdate.mockResolvedValueOnce({ outcome: 'found' });
    await act(async () => {
      updateButton(renderer).props.onClick();
    });
    expect(statusText(renderer)).toBe(
      "An update is available. You can restart here once it's ready."
    );

    mocks.checkNativeUpdate.mockResolvedValueOnce({ outcome: 'error' });
    await act(async () => {
      updateButton(renderer).props.onClick();
    });
    expect(statusText(renderer)).toBe("Couldn't check for updates right now. Try again.");
    act(() => renderer.unmount());
  });

  it('offers Restart to update when staged and reports install failures', async () => {
    mocks.isNativeUpdateAvailable.mockReturnValue(true);
    readyVersion = '2026.11.20';
    let rejectInstall!: (error: Error) => void;
    mocks.reloadForNewVersion.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectInstall = reject;
        })
    );

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });
    expect(statusText(renderer)).toBe('Version 2026.11.20 is ready to install.');
    expect(labelOf(updateButton(renderer))).toBe('Restart to update');

    act(() => {
      updateButton(renderer).props.onClick();
    });
    expect(mocks.reloadForNewVersion).toHaveBeenCalledOnce();
    expect(updateButton(renderer).props.disabled).toBe(true);
    expect(labelOf(updateButton(renderer))).toBe('Updating…');

    await act(async () => {
      rejectInstall(new Error('install failed'));
    });
    expect(updateButton(renderer).props.disabled).toBe(false);
    expect(labelOf(updateButton(renderer))).toBe('Restart to update');
    expect(statusText(renderer)).toBe("Couldn't restart to install the update. Try again.");

    act(() => setReady(undefined));
    expect(statusText(renderer)).toBe('Updates download automatically in the background.');
    expect(labelOf(updateButton(renderer))).toBe('Check for updates');
    act(() => renderer.unmount());
  });

  it('does not show the old restart failure on a replacement version and lets it restart', async () => {
    mocks.isNativeUpdateAvailable.mockReturnValue(true);
    readyVersion = '2026.11.20';
    let rejectFirst!: (error: Error) => void;
    mocks.reloadForNewVersion.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        })
    );

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });
    act(() => {
      updateButton(renderer).props.onClick();
    });
    act(() => setReady('2026.11.21'));

    await act(async () => rejectFirst(new Error('the first version failed')));
    expect(statusText(renderer)).toBe('Version 2026.11.21 is ready to install.');
    expect(updateButton(renderer).props.disabled).toBe(false);
    expect(labelOf(updateButton(renderer))).toBe('Restart to update');

    mocks.reloadForNewVersion.mockRejectedValueOnce(new Error('the replacement failed'));
    await act(async () => updateButton(renderer).props.onClick());
    expect(mocks.reloadForNewVersion).toHaveBeenCalledTimes(2);
    expect(statusText(renderer)).toBe("Couldn't restart to install the update. Try again.");
    act(() => renderer.unmount());
  });

  const FIRST = '2026.11.20';
  const REPLACEMENT = '2026.11.21';
  const ready = (version: string) => `Version ${version} is ready to install.`;
  const restartFailed = "Couldn't restart to install the update. Try again.";

  const withNativeRow = async (
    update: DesktopUpdateBridge,
    exercise: (row: ReactTestRenderer, notify: () => void) => Promise<void>
  ) => {
    vi.useFakeTimers();
    const appUpdate =
      await vi.importActual<typeof import('../../config/appUpdate')>('../../config/appUpdate');
    const nativeUpdate = await vi.importActual<typeof import('../../native/nativeUpdate')>(
      '../../native/nativeUpdate'
    );
    mocks.getReadyVersion.mockImplementation(appUpdate.getReadyVersion);
    mocks.subscribeToNewVersion.mockImplementation(appUpdate.subscribeToNewVersion);
    mocks.reloadForNewVersion.mockImplementation(appUpdate.reloadForNewVersion);
    mocks.isNativeUpdateAvailable.mockImplementation(nativeUpdate.isNativeUpdateAvailable);
    mocks.checkNativeUpdate.mockImplementation(nativeUpdate.checkNativeUpdate);

    let shellListener: ((event: DesktopShellEvent) => void) | undefined;
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.stubGlobal('mindroomDesktop', {
      update,
      onShellEvent: (listener: typeof shellListener) => {
        shellListener = listener;
        return () => {
          shellListener = undefined;
        };
      },
    });

    let renderer: ReactTestRenderer | undefined;
    const stop = nativeUpdate.watchNativeUpdate();
    try {
      await act(async () => {
        renderer = create(<About requestClose={vi.fn()} />);
      });
      if (!renderer) throw new Error('About did not render');
      await exercise(renderer, () => shellListener?.({ type: 'update-status' }));
    } finally {
      act(() => renderer?.unmount());
      stop();
      appUpdate.setAppUpdate();
      // Settle any shared install left pending by a failed assertion.
      await vi.advanceTimersByTimeAsync(UPDATE_ATTEMPT_TIMEOUT_MS);
      visibility.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  };

  const clickUpdate = (row: ReactTestRenderer) =>
    act(async () => {
      updateButton(row).props.onClick();
    });
  const waitForRestart = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_ATTEMPT_TIMEOUT_MS);
    });
  const updateFound = "An update is available. You can restart here once it's ready.";

  it.each([
    {
      name: 'shows a restart timeout when a veto restores the same staged version',
      changes: [undefined, FIRST],
      description: restartFailed,
    },
    {
      name: 'does not show the first timeout on a replacement staged version',
      changes: [undefined, REPLACEMENT],
      description: ready(REPLACEMENT),
    },
    {
      name: 'does not revive the timeout on the first version after an intervening replacement',
      changes: [undefined, REPLACEMENT, undefined, FIRST],
      description: ready(FIRST),
    },
    {
      name: 'keeps the check result when the restart times out without a staged version',
      changes: [undefined],
      description: updateFound,
    },
    {
      name: 'does not revive a timeout if the version returns before the row renders the result',
      changes: [undefined],
      restoreWithSettlement: true,
      description: ready(FIRST),
    },
  ])('$name', async ({ changes, description, restoreWithSettlement }) => {
    let version: string | undefined = FIRST;
    const install = vi.fn(async () => undefined);
    await withNativeRow(
      { status: async () => ({ version }), install, check: async () => ({ outcome: 'found' }) },
      async (row, notify) => {
        const publish = (next: string | undefined) => {
          version = next;
          notify();
        };
        const stage = (next: string | undefined) => act(async () => publish(next));
        expect(statusText(row)).toBe(ready(FIRST));
        await clickUpdate(row);
        expect(install).toHaveBeenCalledTimes(1);

        // Electron reports found while installing, and a quit veto can restore its staged version.
        for (const next of changes) {
          // eslint-disable-next-line no-await-in-loop
          await stage(next);
          expect(mocks.getReadyVersion()).toBe(next);
          expect(updateButton(row).props.disabled).toBe(next !== undefined);
          expect(labelOf(updateButton(row))).toBe(next ? 'Updating…' : 'Check for updates');
          if (next === undefined) {
            expect(statusText(row)).toBe('Updates download automatically in the background.');
            // eslint-disable-next-line no-await-in-loop
            await clickUpdate(row);
            expect(statusText(row)).toBe(updateFound);
          }
          expect(install).toHaveBeenCalledTimes(1);
        }

        await act(async () => {
          await vi.advanceTimersByTimeAsync(UPDATE_ATTEMPT_TIMEOUT_MS);
          if (restoreWithSettlement) publish(FIRST);
        });
        expect(statusText(row)).toBe(description);
        const currentVersion = restoreWithSettlement ? FIRST : changes.at(-1);
        if (currentVersion === undefined) {
          await stage(FIRST);
          expect(statusText(row)).toBe(ready(FIRST));
        }
        expect(updateButton(row).props.disabled).toBe(false);
        expect(labelOf(updateButton(row))).toBe('Restart to update');

        await clickUpdate(row);
        expect(install).toHaveBeenCalledTimes(2);
        expect(statusText(row)).toBe(ready(currentVersion ?? FIRST));
        await waitForRestart();
        expect(statusText(row)).toBe(restartFailed);
      }
    );
  });

  it('checks immediately after the native installer fails despite acknowledging the install', async () => {
    const autoUpdater = Object.assign(new EventEmitter(), {
      autoDownload: true,
      autoInstallOnAppQuit: true,
      checkForUpdates: vi
        .fn<AutoUpdaterLike['checkForUpdates']>()
        .mockResolvedValueOnce({ isUpdateAvailable: true, updateInfo: { version: FIRST } })
        .mockResolvedValue(null),
      downloadUpdate: async () => [],
      quitAndInstall: () => {
        throw new Error('installer could not write to the app directory');
      },
    });
    let notify: (() => void) | undefined;
    const updater = startUpdater(autoUpdater, () => notify?.(), { logError: vi.fn() });
    try {
      await updater.check();
      autoUpdater.emit('update-downloaded', { version: FIRST });
      await withNativeRow(
        {
          status: async () => ({ version: updater.readyVersion() }),
          check: async () => ({
            outcome: await updater.check({ force: true }),
            version: updater.readyVersion(),
          }),
          install: async () => updater.install(),
        },
        async (row, publishStatus) => {
          notify = publishStatus;
          expect(statusText(row)).toBe(ready(FIRST));
          await clickUpdate(row);
          expect(labelOf(updateButton(row))).toBe('Check for updates');
          expect(updateButton(row).props.disabled).toBe(false);

          await clickUpdate(row);
          expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
          expect(statusText(row)).toBe('MindRoom is up to date.');
          await waitForRestart();
          expect(statusText(row)).toBe('MindRoom is up to date.');
        }
      );
    } finally {
      updater.stop();
    }
  });

  it('drops the result of a check that started before a staged version appeared and cleared', async () => {
    mocks.isNativeUpdateAvailable.mockReturnValue(true);
    let resolveCheck!: (result: { outcome: 'none' }) => void;
    mocks.checkNativeUpdate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve;
        })
    );

    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(<About requestClose={vi.fn()} />);
    });
    act(() => {
      updateButton(renderer).props.onClick();
    });
    act(() => setReady('2026.11.21'));
    act(() => setReady(undefined));

    await act(async () => resolveCheck({ outcome: 'none' }));
    expect(statusText(renderer)).toBe('Updates download automatically in the background.');
    expect(updateButton(renderer).props.disabled).toBe(false);

    mocks.checkNativeUpdate.mockResolvedValueOnce({ outcome: 'none' });
    await act(async () => updateButton(renderer).props.onClick());
    expect(mocks.checkNativeUpdate).toHaveBeenCalledTimes(2);
    expect(statusText(renderer)).toBe('MindRoom is up to date.');
    act(() => renderer.unmount());
  });
});
