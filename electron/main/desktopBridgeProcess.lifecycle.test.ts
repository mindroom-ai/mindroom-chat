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
    kill: () => true,
  });

afterEach(() => vi.useRealTimers());

it('keeps the replacement RPC pending when the timed-out helper exits late', async () => {
  vi.useFakeTimers();
  const stale = fakeChild();
  const replacement = fakeChild();
  vi.mocked(spawn)
    .mockReturnValueOnce(stale as unknown as ChildProcess)
    .mockReturnValueOnce(replacement as unknown as ChildProcess);
  const onExit = vi.fn();
  const bridge = new DesktopBridgeProcess({ binaryPath: '/fake-helper', onExit });

  const timedOut = expect(bridge.start()).rejects.toMatchObject({ code: 'startup_timeout' });
  await vi.advanceTimersByTimeAsync(15_000);
  await timedOut;

  const started = bridge.start();
  replacement.stdout.write('{"type":"hello"}\n');
  await started;

  const result = { source: 'replacement' };
  const response = expect(bridge.request('echo')).resolves.toEqual(result);
  const frame = replacement.stdin.setEncoding('utf8').read() as string;
  const { request_id } = JSON.parse(frame) as { request_id: string };
  stale.emit('exit', null, 'SIGTERM');
  const reply = { type: 'response', request_id, ok: true, result };
  replacement.stdout.write(`${JSON.stringify(reply)}\n`);
  await response;
  expect(onExit).not.toHaveBeenCalled();
});
