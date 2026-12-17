// @vitest-environment jsdom

import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  platform: 'ios',
  clearResourceSamples: vi.fn(),
}));
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => native.platform !== 'web',
    getPlatform: () => native.platform,
    isPluginAvailable: () => true,
  },
  ExceptionCode: { Unimplemented: 'UNIMPLEMENTED' },
  registerPlugin: () => native,
}));

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('indexedDB', new IDBFactory());
  window.localStorage.clear();
  native.platform = 'ios';
  native.clearResourceSamples.mockReset().mockResolvedValue({ archivedCleared: true });
});

afterEach(() => vi.unstubAllGlobals());

describe('explicit Deep trace clear on iOS', () => {
  const debugModeOff = 'Debug Mode off (default recorder clearing)';
  it.each(['no recorder', 'trace off', 'trace on', debugModeOff])(
    'requests the archive wipe with %s',
    async (mode) => {
      const trace = await import('./deepTrace');
      const dispose = mode === 'no recorder' ? undefined : trace.initializeDeepTraceRecorder();
      try {
        if (mode === 'trace on') await trace.setDeepTraceEnabled(true);
        if (mode === debugModeOff) {
          const { setDebugModeEnabled } = await import('./debugMode');
          await setDebugModeEnabled(false);
        } else {
          await trace.clearDeepTrace();
        }
        expect(native.clearResourceSamples).toHaveBeenCalledExactlyOnceWith({
          includeArchived: true,
        });
      } finally {
        dispose?.();
      }
    }
  );

  it('waits for native persistence, surfaces write failure, and can retry', async () => {
    const { clearDeepTrace } = await import('./deepTrace');
    let reject!: (error: Error) => void;
    const promise = new Promise<never>((_resolve, fail) => {
      reject = fail;
    });
    native.clearResourceSamples.mockReturnValueOnce(promise);
    const settled = vi.fn();
    const clearing = clearDeepTrace().then(settled, settled);
    await vi.waitFor(() => expect(native.clearResourceSamples).toHaveBeenCalledOnce());
    expect(settled).not.toHaveBeenCalled();
    const error = new Error('Could not clear archived resource samples');
    reject(error);
    await clearing;
    expect(settled).toHaveBeenCalledWith(error);

    await expect(clearDeepTrace()).resolves.toBeUndefined();
    expect(native.clearResourceSamples).toHaveBeenCalledTimes(2);
  });

  it('allows a shell that predates sample collection, not one that acknowledged only the live reset', async () => {
    const { clearDeepTrace } = await import('./deepTrace');
    native.clearResourceSamples.mockRejectedValueOnce({ code: 'UNIMPLEMENTED' });
    await expect(clearDeepTrace()).resolves.toBeUndefined();
    native.clearResourceSamples.mockResolvedValueOnce(undefined);
    await expect(clearDeepTrace()).rejects.toThrow();
  });

  it.each(['web', 'android'])('does not call the native plugin on %s', async (platform) => {
    native.platform = platform;
    const { clearDeepTrace } = await import('./deepTrace');
    await clearDeepTrace();
    expect(native.clearResourceSamples).not.toHaveBeenCalled();
  });
});
