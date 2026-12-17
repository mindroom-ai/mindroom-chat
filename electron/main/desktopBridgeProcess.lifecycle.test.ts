import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { DesktopBridgeProcess } from './desktopBridgeProcess';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

const fakeChild = () =>
  Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    pid: 123,
    kill: vi.fn<(signal: NodeJS.Signals) => boolean>(() => true),
  });

afterEach(() => vi.useRealTimers());

it.each(['unsupported_protocol_version', 'startup_timeout'])(
  'keeps retrying callers on the %s startup until the child exits',
  async (code) => {
    vi.useFakeTimers();
    const rejected = fakeChild();
    const replacement = fakeChild();
    vi.mocked(spawn)
      .mockReset()
      .mockReturnValueOnce(rejected as unknown as ChildProcess)
      .mockReturnValueOnce(replacement as unknown as ChildProcess);
    const onExit = vi.fn();
    const bridge = new DesktopBridgeProcess({ binaryPath: '/fake-helper', onExit });

    const first = bridge.start();
    const failed = first.then(
      () => null,
      (error: unknown) => error
    );
    if (code === 'startup_timeout') await vi.advanceTimersByTimeAsync(15_000);
    else rejected.stdout.write('{"type":"hello","protocol_version":3}\n');

    // The helper has received EOF, but hasn't exited yet.
    await vi.advanceTimersByTimeAsync(1_000);
    const retry = bridge.start();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(retry).toBe(first);
    expect(rejected.stdin.writableEnded).toBe(true);
    rejected.stdout.write('{"type":"hello","protocol_version":1}\n');
    expect(bridge.isRunning()).toBe(false);

    const teardown = bridge.stop();
    expect(bridge.stop()).toBe(teardown);
    await vi.advanceTimersByTimeAsync(3_500);
    expect(rejected.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(bridge.start()).toBe(first);
    expect(onExit).not.toHaveBeenCalled();

    rejected.emit('exit', null, 'SIGKILL');
    expect(await failed).toMatchObject({ code });
    await teardown;
    expect(onExit).toHaveBeenCalledExactlyOnceWith({
      code: null,
      signal: 'SIGKILL',
      unexpected: false,
      wasReady: false,
    });

    const started = bridge.start();
    replacement.stdout.write('{"type":"hello","protocol_version":2}\n');
    await started;
    expect(bridge.isRunning()).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(2);

    const stopped = bridge.stop();
    replacement.emit('exit', 0, null);
    await stopped;
  }
);

it('negotiates overlay frames per helper generation, forward-only on v2 without request IDs', async () => {
  const onOverlayReady = vi.fn();
  const onHudFrame = vi.fn();
  const bridge = new DesktopBridgeProcess({
    binaryPath: '/fake-helper',
    onOverlayReady,
    onHudFrame,
  });
  const account_key = 'f'.repeat(64);
  const overlay = { type: 'overlay', account_key, v: 2, command: { type: 'clear', id: 'g' } };
  const pause = { type: 'foreground_yield', account_key, yielding: true };
  for (const [protocol_version, capabilities] of [
    [2, ['live_desktop_v1', 'overlay_v1']],
    [2, []],
    [1, ['overlay_v1']],
  ] as const) {
    const proc = fakeChild();
    vi.mocked(spawn).mockReturnValueOnce(proc as unknown as ChildProcess);
    const start = bridge.start();
    const send = (message: unknown) => proc.stdout.write(`${JSON.stringify(message)}\n`);
    send(overlay);
    send({ type: 'hello', protocol_version, capabilities });
    await start;
    send({ ...overlay, v: 1 });
    send({ ...overlay, request_id: 'not-an-event' });
    send({ ...overlay, account_key: 'other' });
    send({ ...pause, yielding: 1 });
    send(pause);
    send(overlay);
    proc.emit('exit', 0, null);
    send(overlay);
  }
  expect(onOverlayReady).toHaveBeenCalledOnce();
  expect(onHudFrame.mock.calls).toEqual([[pause], [overlay], [pause]]);
});

it('negotiates live packets per v2 child and never interprets them as RPC replies', async () => {
  const first = fakeChild();
  const next = fakeChild();
  vi.mocked(spawn)
    .mockReset()
    .mockReturnValueOnce(first as unknown as ChildProcess)
    .mockReturnValueOnce(next as unknown as ChildProcess);
  const onLiveDesktop = vi.fn();
  const bridge = new DesktopBridgeProcess({ binaryPath: '/fake-helper', onLiveDesktop });
  const start = bridge.start();
  first.stdout.write(
    '{"type":"hello","protocol_version":2,"capabilities":["live_desktop_v1","overlay_v1"]}\n'
  );
  await start;
  const starting = bridge.request('start');
  expect(bridge.hasPendingStart()).toBe(true);
  expect(bridge.supportsLiveDesktop()).toBe(true);
  const frame = { v: 2, type: 'live_desktop_closed', account_key: 'account', share_id: 'share' };
  first.stdout.write(`${JSON.stringify(frame)}\n`);
  first.stdout.write(`${JSON.stringify({ ...frame, request_id: 'bad' })}\n`);
  expect(onLiveDesktop).toHaveBeenCalledExactlyOnceWith(frame);
  first.emit('exit', 1, null);
  await expect(starting).rejects.toMatchObject({ code: 'helper_exited' });
  expect(bridge.hasPendingStart()).toBe(false);
  expect(bridge.supportsLiveDesktop()).toBe(false);
  const restart = bridge.start();
  next.stdout.write('{"type":"hello","protocol_version":2,"capabilities":["live_desktop_v1"]}\n');
  await restart;
  next.stdout.write(`${JSON.stringify(frame)}\n`);
  expect(bridge.supportsLiveDesktop()).toBe(false);
  expect(onLiveDesktop).toHaveBeenCalledTimes(1);
  next.emit('exit', 0, null);
});

it.each(['stdin', 'stdout', 'eof'] as const)(
  'retires a broken %s transport immediately, without overlapping helper generations',
  async (pipe) => {
    vi.useFakeTimers();
    const first = fakeChild();
    const next = fakeChild();
    vi.mocked(spawn)
      .mockReset()
      .mockReturnValueOnce(first as unknown as ChildProcess)
      .mockReturnValueOnce(next as unknown as ChildProcess);
    const onExit = vi.fn();
    const onTransportLoss = vi.fn<(loss: { terminate: () => void }) => void>();
    const bridge = new DesktopBridgeProcess({
      binaryPath: '/fake-helper',
      onExit,
      onTransportLoss,
    });
    const hello =
      '{"type":"hello","protocol_version":2,"capabilities":["overlay_v1","live_desktop_v1"]}\n';
    const ready = bridge.start();
    first.stdout.write(hello);
    await ready;
    const pending = bridge.request('status').catch((error: unknown) => error);
    if (pipe === 'eof') first.stdout.end();
    else first[pipe].emit('error', new Error('broken pipe'));
    await vi.advanceTimersByTimeAsync(0);
    expect(bridge.isRunning()).toBe(false);
    expect(bridge.supportsLiveDesktop()).toBe(false);
    expect(await pending).toMatchObject({ code: 'helper_exited' });
    expect(onTransportLoss).toHaveBeenCalledOnce();
    await expect(bridge.start()).rejects.toMatchObject({ code: 'helper_stopped' });
    await vi.advanceTimersByTimeAsync(2999);
    expect(first.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1501);
    expect(first.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
    expect(onExit).not.toHaveBeenCalled();
    first.emit('exit', null, 'SIGKILL');
    expect(onExit).toHaveBeenCalledWith(
      expect.objectContaining({ unexpected: true, wasReady: true })
    );
    const restart = bridge.start();
    next.stdout.write(hello);
    await restart;
    onTransportLoss.mock.calls[0]?.[0].terminate();
    expect(next.kill).not.toHaveBeenCalled();
    first.stdout.emit('error', new Error('late error'));
    first.stdin.emit('error', new Error('late error'));
    expect(bridge.isRunning()).toBe(true);
    const stopped = bridge.stop();
    next.stdout.end();
    next.stdin.emit('error', new Error('during quit'));
    await vi.advanceTimersByTimeAsync(0);
    next.emit('exit', 0, null);
    await stopped;
    expect(onTransportLoss).toHaveBeenCalledOnce();
    expect(onExit).toHaveBeenLastCalledWith(expect.objectContaining({ unexpected: false }));
  }
);

it.each([1000, 1800])(
  'starts EOF before emergency Stop and cancels escalation on exit at %ims',
  async (ms) => {
    vi.useFakeTimers();
    const proc = fakeChild();
    vi.mocked(spawn).mockReturnValueOnce(proc as unknown as ChildProcess);
    const bridge = new DesktopBridgeProcess({
      binaryPath: '/fake-helper',
      onTransportLoss: ({ terminate }) => {
        expect(proc.stdin.writableEnded).toBe(true);
        terminate();
      },
    });
    const start = bridge.start();
    proc.stdout.write('{"type":"hello","protocol_version":2}\n');
    await start;
    proc.stdout.emit('error', new Error('broken pipe'));
    await vi.advanceTimersByTimeAsync(ms);
    const stopped = bridge.stop();
    proc.emit('exit', 0, null);
    await stopped;
    await vi.advanceTimersByTimeAsync(4500);
    expect(proc.kill.mock.calls).toEqual(ms < 1500 ? [] : [['SIGTERM']]);
  }
);
