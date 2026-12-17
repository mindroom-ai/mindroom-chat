// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import type { DesktopBridge } from '../../src/app/lib/desktopBridge';

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() }));
const expose = vi.hoisted(() => vi.fn<(key: string, bridge: DesktopBridge) => void>());
vi.mock('electron', () => ({ ipcRenderer: ipc, contextBridge: { exposeInMainWorld: expose } }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.resetModules();
});

it('replays only newer device snapshots and removes exact payload-only listeners', async () => {
  const argv = process.argv;
  process.argv = ['--mindroom-meeting-capture=1'];
  try {
    await import('../preload');
  } finally {
    process.argv = argv;
  }
  const host = expose.mock.calls[0]?.[1].meetingCapture;
  expect(host?.subscribeInputDevices).toBeTypeOf('function');
  const listener = vi.fn();
  let replay!: (value: { ok: true; value: object }) => void;
  const cached = new Promise((resolve: typeof replay) => {
    replay = resolve;
  });
  ipc.invoke.mockReturnValueOnce(cached);
  const stop = host?.subscribeInputDevices?.('id', listener);
  const onDevices = ipc.on.mock.calls.find(([name]) => name === 'desktop:meeting:devices')?.[1] as (
    event: unknown,
    value: unknown
  ) => void;
  expect(ipc.on).toHaveBeenCalledBefore(ipc.invoke);
  expect(ipc.invoke).toHaveBeenCalledWith('desktop:meeting:devices', 'id');
  onDevices({}, { sessionId: 'foreign', revision: 5 });
  onDevices({}, { sessionId: 'id', revision: 3 });
  replay({ ok: true, value: { sessionId: 'id', revision: 2 } });
  await cached;
  stop?.();
  onDevices({}, { sessionId: 'id', revision: 4 });
  expect(listener.mock.calls).toEqual([[{ sessionId: 'id', revision: 3 }]]);
  expect(ipc.removeListener).toHaveBeenCalledWith('desktop:meeting:devices', onDevices);

  const meter = vi.fn();
  const stopMeter = host?.subscribeTelemetry?.('id', meter);
  const onTelemetry = ipc.on.mock.calls.find(
    ([name]) => name === 'desktop:meeting:telemetry'
  )?.[1] as (event: unknown, value: unknown) => void;
  onTelemetry({}, { sessionId: 'foreign' });
  onTelemetry({}, { sessionId: 'id', micLevel: 0.4 });
  stopMeter?.();
  onTelemetry({}, { sessionId: 'id', micLevel: 0.8 });
  expect(meter.mock.calls).toEqual([[{ sessionId: 'id', micLevel: 0.4 }]]);
  expect(ipc.removeListener).toHaveBeenCalledWith('desktop:meeting:telemetry', onTelemetry);

  ipc.invoke.mockResolvedValueOnce({ ok: true, value: { sessionId: 'id', revision: 6 } });
  host?.subscribeInputDevices?.('id', listener)?.();
  await Promise.resolve();
  await Promise.resolve();
  expect(listener).toHaveBeenCalledOnce();

  const holding = { type: 'session-holding', sessionId: 'id', remainingMs: 10000 };
  const reliable = vi.fn();
  const unsubscribe = host?.subscribe(reliable);
  const onShell = ipc.on.mock.lastCall?.[1] as (event: unknown, value: unknown) => void;
  onShell({}, { type: 'meeting-capture', event: holding });
  expect(reliable).toHaveBeenCalledExactlyOnceWith(holding);
  unsubscribe?.();
  expect(ipc.removeListener).toHaveBeenCalledWith('desktop:shell-event', onShell);
  ipc.invoke.mockResolvedValueOnce({ ok: true });
  await host?.discardAndEnd?.('id');
  expect(ipc.invoke).toHaveBeenLastCalledWith('desktop:meeting:discardAndEnd', 'id');
});
