import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeOverlayHud, setCaptureHudWindows } from './nativeOverlayHud';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

const a = 'a'.repeat(64);
const b = 'b'.repeat(64);
const draw = {
  type: 'draw',
  id: 'ann-1',
  ttlMs: 5000,
  primitives: [{ kind: 'label', x: -120, y: 40, text: 'Guide' }],
};
const shown = { type: 'annotation_shown', id: draw.id };
const failed = { type: 'annotation_dismissed', id: draw.id, reason: 'failed' };
const confirm = {
  type: 'confirm_show',
  requestId: '90240eaf-6894-4031-af69-90a66addade9',
  summary: 'Click Format in Charts',
  x: -120,
  y: 40,
  timeoutMs: 3100,
};
const cancel = { type: 'confirm_cancel', requestId: confirm.requestId };
const approval = { type: 'confirm_result', requestId: confirm.requestId, decision: 'approve' };
const windows = { type: 'overlay_windows', windowIds: [5, 6, 7] };
const share = {};
const otherShare = {};

const child = () => {
  const commands: unknown[] = [];
  const proc = Object.assign(new EventEmitter(), {
    pid: 2345,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
    commands,
    send: (message: unknown) => proc.stdout.write(`${JSON.stringify(message)}\n`),
  });
  proc.stdin.on('data', (line: Buffer) => commands.push(JSON.parse(line.toString())));
  vi.mocked(spawn).mockReturnValueOnce(proc as unknown as ChildProcess);
  return proc;
};

const request =
  vi.fn<(action: string, params: Record<string, unknown>, timeoutMs: number) => Promise<unknown>>();
const calls = (name: string) =>
  request.mock.calls.filter(([action]) => action === name).map(([, params]) => params);
const events = () => calls('overlay_event');
const exclusions = () => calls('set_excluded_windows');
const holdRequest = () => {
  let finish!: () => void;
  request.mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    })
  );
  return finish;
};
const tick = () => vi.advanceTimersByTimeAsync(0);
const readinessChanged = vi.fn();
let hud: NativeOverlayHud;
let proc: ReturnType<typeof child>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(spawn).mockReset();
  request.mockReset().mockResolvedValue({});
  proc = child();
  readinessChanged.mockClear();
  hud = new NativeOverlayHud(request, process.execPath, [], readinessChanged);
});
afterEach(() => {
  hud.dispose();
  setCaptureHudWindows(share, []);
  setCaptureHudWindows(otherShare, []);
  vi.useRealTimers();
});

const start = async () => {
  hud.update(new Set([a, b]));
  proc.send(windows);
  await tick();
};

describe('trusted native overlay bridge', () => {
  it('publishes availability only with preallocated windows, and waits for exclusion before drawing', async () => {
    expect(exclusions()).toEqual([
      { window_ids: [], interactive_window_ids: [], overlay_available: false },
    ]);
    expect(spawn).not.toHaveBeenCalled();
    hud.update(new Set([a]));
    expect(spawn).toHaveBeenCalledWith(
      process.execPath,
      ['--parent-pid', String(process.pid)],
      expect.anything()
    );
    await tick();
    const finish = holdRequest();
    proc.stdout.write('{"type":"overlay_win');
    proc.stdout.write('dows","windowIds":[5,6,7]}\n');
    hud.command(a, draw);
    proc.send(shown); // A stale result before delivery is not a display receipt.
    await tick();
    expect(exclusions().at(-1)).toEqual({
      window_ids: [5, 6, 7],
      interactive_window_ids: [6, 7],
      overlay_available: true,
    });
    expect(events()).toEqual([]);
    expect(proc.commands).toEqual([]);
    expect(hud.liveReady(a)).toBe(false);
    expect(readinessChanged).not.toHaveBeenCalled();
    finish();
    await tick();
    expect(hud.liveReady(a)).toBe(true);
    expect(hud.liveReady(b)).toBe(false);
    expect(readinessChanged).toHaveBeenCalledOnce();
    expect(proc.commands).toEqual([draw]);
    expect(events()).toEqual([]);
    proc.send({ ...shown, id: 'wrong' });
    proc.send({ ...shown, account_key: b, extra: 'stripped' });
    proc.send(shown);
    await tick();
    expect(events()).toEqual([{ account_key: a, event: shown }]);
    proc.send({ ...failed, reason: 'expired' });
    proc.send(failed);
    expect(events().at(-1)).toEqual({ account_key: a, event: { ...failed, reason: 'expired' } });
    expect(events()).toHaveLength(2);
  });

  it('unions numeric windows per owner, with no stale IDs after exits or helper restart', async () => {
    await start();
    setCaptureHudWindows(share, [10, 11]);
    setCaptureHudWindows(otherShare, [11, 12]);
    hud.setControlWindows([50]);
    await tick();
    expect(new Set(exclusions().at(-1)?.window_ids as number[])).toEqual(
      new Set([5, 6, 7, 10, 11, 12, 50])
    );
    expect(exclusions().at(-1)?.interactive_window_ids).toEqual([50, 10, 11, 12, 6, 7]);
    expect(proc.commands.at(-1)).toMatchObject({
      type: 'stop_windows',
      windowIds: [50, 10, 11, 12],
    });
    hud.command(a, { type: 'stop_windows', windowIds: [] });
    expect(proc.commands.at(-1)).toMatchObject({
      type: 'stop_windows',
      windowIds: [50, 10, 11, 12],
    });
    setCaptureHudWindows(share, []);
    hud.setControlWindows([]);
    await tick();
    expect(new Set(exclusions().at(-1)?.window_ids as number[])).toEqual(
      new Set([5, 6, 7, 11, 12])
    );
    hud.dispose();
    proc.emit('exit', 0);
    await tick();
    hud = new NativeOverlayHud(request, undefined);
    await tick();
    expect(exclusions().at(-1)).toEqual({
      window_ids: [11, 12],
      interactive_window_ids: [11, 12],
      overlay_available: false,
    });
    setCaptureHudWindows(otherShare, []);
    await tick();
    expect(exclusions().at(-1)).toEqual({
      window_ids: [],
      interactive_window_ids: [],
      overlay_available: false,
    });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('keeps the interactive subset bounded when Stop windows overflow the union', async () => {
    await start();
    const ids = Array.from({ length: 32 }, (_, i) => 100 + i);
    hud.setControlWindows(ids);
    setCaptureHudWindows(share, [200]);
    expect(proc.stdin.writableEnded).toBe(true);
    hud.update(new Set());
    proc.emit('exit', 0);
    await tick();
    expect(exclusions().at(-1)).toEqual({
      window_ids: ids,
      interactive_window_ids: ids,
      overlay_available: false,
    });
  });

  it.each([
    [1, 2],
    [0, 2, 3],
    [-1, 2, 3],
    [1.2, 2, 3],
    [2 ** 32, 2, 3],
    [1, 1, 3],
    Array.from({ length: 33 }, (_, i) => i + 1),
  ])('refuses invalid window IDs including %j', async (...ids) => {
    hud.update(new Set([a]));
    proc.send({ ...windows, windowIds: ids });
    await tick();
    expect(exclusions().every((update) => update.overlay_available === false)).toBe(true);
  });

  it('rejects external all-clears, cross-account collisions, and unsolicited commands', async () => {
    await start();
    hud.command(a, draw);
    await tick();
    hud.command(b, draw);
    hud.command(a, { type: 'clear' });
    hud.command(b, { type: 'clear', id: draw.id });
    hud.command(b, { type: 'quit' });
    hud.command(a, approval);
    hud.command(a, { ...draw, id: 'big', extra: 'x'.repeat(32768) });
    proc.send(approval);
    await tick();
    expect(proc.commands).toEqual([draw]);
    expect(events()).toContainEqual({ account_key: b, event: failed });
    expect(events()).toContainEqual({ account_key: a, event: { ...failed, id: 'big' } });
    hud.update(new Set([b]));
    expect(proc.commands.at(-1)).toEqual({ type: 'clear', id: draw.id });
    proc.send(shown);
    await tick();
    expect(events()).not.toContainEqual({ account_key: a, event: shown });
  });

  it('accepts one exact native decision and ignores duplicates and unknown requests', async () => {
    await start();
    hud.command(a, confirm);
    await tick();
    hud.command(b, cancel);
    proc.send({ ...approval, decision: 'tab' });
    proc.send({ ...approval, requestId: 'unknown' });
    expect(events()).toEqual([]);
    expect(proc.commands).toEqual([confirm]);
    proc.send({ ...approval, extra: 5 });
    proc.send(approval);
    await tick();
    expect(events()).toEqual([{ account_key: a, event: approval }]);
  });

  it('fences racing approvals on cancellation without deciding before dismissal', async () => {
    await start();
    hud.command(a, confirm);
    await tick();
    hud.command(a, cancel);
    expect(proc.commands.at(-1)).toEqual(cancel);
    expect(events()).toEqual([]);
    proc.send(approval);
    await tick();
    expect(events()).toEqual([{ account_key: a, event: { ...approval, decision: 'cancel' } }]);
  });

  it('does not extend confirmation across exclusion waits or permit a late approval', async () => {
    await start();
    const finish = holdRequest();
    hud.setControlWindows([18]);
    hud.command(a, confirm);
    await vi.advanceTimersByTimeAsync(500);
    expect(proc.commands).not.toContainEqual(confirm);
    finish();
    await tick();
    expect(proc.commands.at(-1)).toEqual({ ...confirm, timeoutMs: confirm.timeoutMs - 500 });
    await vi.advanceTimersByTimeAsync(confirm.timeoutMs - 500 + 1);
    proc.send(approval);
    await tick();
    expect(events().at(-1)).toEqual({
      account_key: a,
      event: { ...approval, decision: 'timeout' },
    });
  });

  it('returns cancel after orderOut even for a server withdrawal and final grant loss', async () => {
    await start();
    hud.command(a, confirm);
    await tick();
    hud.command(a, cancel);
    hud.update(new Set());
    await tick();
    expect(proc.commands).toEqual([confirm, cancel]);
    expect(events()).toEqual([]);
    const cancelled = { ...approval, decision: 'cancel' };
    proc.send(cancelled);
    expect(events()).toEqual([{ account_key: a, event: cancelled }]);
    proc.emit('exit', 0);
    await tick();
    expect(exclusions().at(-1)).toEqual({
      window_ids: [],
      interactive_window_ids: [],
      overlay_available: false,
    });
    expect(proc.commands.at(-1)).toEqual({ type: 'quit' });
  });

  it.each(['wedged cancel', 'EPIPE', 'EOF', 'broken stdout'])(
    'retains the device interlock and window IDs until child exit on %s',
    async (failure) => {
      await start();
      hud.command(a, confirm);
      await tick();
      if (failure === 'wedged cancel') hud.command(a, cancel);
      if (failure === 'EPIPE') proc.stdin.emit('error', new Error('EPIPE'));
      if (failure === 'EOF') proc.stdout.emit('end');
      if (failure === 'broken stdout') proc.stdout.emit('error', new Error('EIO'));
      await vi.advanceTimersByTimeAsync(2100);
      expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
      expect(events()).toEqual([]);
      const replacement = child();
      hud.update(new Set());
      hud.update(new Set([a, b]));
      hud.setControlWindows([18]);
      setCaptureHudWindows(share, [19]);
      const other = { ...confirm, requestId: '90240eaf-6894-4031-af69-90a66addade0' };
      hud.command(a, confirm);
      hud.command(b, other);
      hud.command(b, draw);
      proc.send(approval);
      await tick();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(events()).toEqual([
        { account_key: b, event: { ...approval, requestId: other.requestId, decision: 'cancel' } },
        { account_key: b, event: failed },
      ]);
      expect(
        exclusions()
          .slice(1)
          .every((frame) => frame.overlay_available === true)
      ).toBe(true);
      expect(exclusions().at(-1)?.window_ids).toEqual([18, 19, 5, 6, 7]);
      expect(exclusions().at(-1)?.interactive_window_ids).toEqual([18, 19, 6, 7]);
      proc.emit('exit', null, 'SIGKILL');
      await tick();
      expect(events().at(-1)).toEqual({
        account_key: a,
        event: { ...approval, decision: 'cancel' },
      });
      expect(exclusions().at(-1)).toEqual({
        window_ids: [18, 19],
        interactive_window_ids: [18, 19],
        overlay_available: false,
      });
      expect(spawn).toHaveBeenCalledTimes(2);
      replacement.send({ ...windows, windowIds: [8, 9, 10] });
      hud.command(b, other);
      await tick();
      proc.send({ ...approval, requestId: other.requestId });
      proc.emit('close', null, 'SIGKILL');
      await tick();
      expect(events()).toHaveLength(3);
      expect(exclusions().at(-1)).toEqual({
        window_ids: [18, 19, 8, 9, 10],
        interactive_window_ids: [18, 19, 9, 10],
        overlay_available: true,
      });
      replacement.send({ ...approval, requestId: other.requestId });
      expect(events().at(-1)).toEqual({
        account_key: b,
        event: { ...approval, requestId: other.requestId },
      });
    }
  );

  it('retries stalled startup only once until a new grant session', async () => {
    hud.update(new Set([a]));
    for (const stalled of [proc, child()]) {
      await vi.advanceTimersByTimeAsync(3100);
      expect(stalled.commands.at(-1)).toEqual({ type: 'quit' });
      stalled.emit('exit', 0);
      await tick();
      hud.update(new Set([a]));
    }
    expect(spawn).toHaveBeenCalledTimes(2);
    hud.update(new Set());
    proc = child();
    await start();
    expect(exclusions().at(-1)?.overlay_available).toBe(true);
  });

  it.each(['oversized frame', 'stdin backpressure'])('tears down on %s', async (failure) => {
    await start();
    if (failure === 'oversized frame') proc.stdout.write('a'.repeat(32769));
    else {
      vi.spyOn(proc.stdin, 'write').mockReturnValue(false);
      hud.command(a, confirm);
      await vi.advanceTimersByTimeAsync(1500);
    }
    expect(proc.stdin.writableEnded).toBe(true);
    hud.update(new Set());
    proc.emit('exit', 1);
    await tick();
    expect(exclusions().at(-1)?.overlay_available).toBe(false);
  });

  it('keeps an old helper response from undoing a newer window union or reviving work', async () => {
    hud.update(new Set([a]));
    await tick();
    const finish = holdRequest();
    proc.send(windows);
    hud.command(a, confirm);
    hud.setControlWindows([33]);
    hud.setControlWindows([34]);
    await tick();
    expect(exclusions()).toHaveLength(2);
    hud.command(a, cancel);
    finish();
    await tick();
    expect(exclusions().at(-1)).toEqual({
      window_ids: [34, 5, 6, 7],
      interactive_window_ids: [34, 6, 7],
      overlay_available: true,
    });
    expect(proc.commands).not.toContainEqual(confirm);
    expect(events()).toEqual([{ account_key: a, event: { ...approval, decision: 'cancel' } }]);
  });

  it('drops queued commands on topology change and clears only the revoked account', async () => {
    await start();
    hud.command(a, draw);
    hud.command(b, confirm);
    await tick();
    hud.update(new Set([b]));
    expect(proc.commands.at(-1)).toEqual({ type: 'clear', id: draw.id });
    expect(proc.commands).not.toContainEqual(cancel);
    hud.command(b, { ...draw, id: 'new' });
    proc.send({ ...windows, windowIds: [6, 7, 8] });
    await tick();
    expect(proc.commands).not.toContainEqual({ ...draw, id: 'new' });
    proc.send(approval);
    await tick();
    expect(events()).not.toContainEqual({ account_key: b, event: approval });
  });

  it('fails closed on broken pipes and restores surviving grants only after exit', async () => {
    await start();
    hud.command(a, draw);
    hud.command(a, confirm);
    await tick();
    const replacement = child();
    proc.stdin.emit('error', new Error('EPIPE'));
    expect(hud.liveReady(a)).toBe(false);
    expect(readinessChanged).toHaveBeenCalledTimes(2);
    hud.update(new Set([a]));
    await tick();
    expect(spawn).toHaveBeenCalledOnce();
    proc.emit('exit', 1);
    proc.emit('close', 1);
    proc.stdin.emit('error', new Error('late EPIPE'));
    await tick();
    expect(exclusions().at(-1)).toEqual({
      window_ids: [],
      interactive_window_ids: [],
      overlay_available: false,
    });
    expect(events()).toContainEqual({ account_key: a, event: failed });
    expect(events()).toContainEqual({ account_key: a, event: { ...approval, decision: 'cancel' } });
    expect(spawn).toHaveBeenCalledTimes(2);
    const ready = holdRequest();
    replacement.send(windows);
    await tick();
    expect(hud.liveReady(a)).toBe(false);
    ready();
    await tick();
    expect(hud.liveReady(a)).toBe(true);
    expect(readinessChanged).toHaveBeenCalledTimes(3);
    proc.send(approval);
    hud.command(a, confirm);
    await tick();
    hud.dispose();
    replacement.send(approval);
    await tick();
    expect(events()).toHaveLength(2);
    expect(replacement.commands).toContainEqual(cancel);
    expect(replacement.commands).toContainEqual({ type: 'quit' });
  });

  it('never acknowledges a rejected exclusion update or a frozen child', async () => {
    hud.update(new Set([a]));
    await tick();
    request.mockRejectedValueOnce(new Error('helper unavailable'));
    proc.send(windows);
    hud.command(a, draw);
    await tick();
    expect(proc.commands).not.toContainEqual(draw);
    const frozen = child();
    proc.emit('exit', 1);
    await tick();
    expect(events()).toContainEqual({ account_key: a, event: failed });
    expect(exclusions().at(-1)?.overlay_available).toBe(false);
    frozen.send(windows);
    await tick();
    hud.command(a, draw);
    await vi.advanceTimersByTimeAsync(5000);
    expect(events().at(-1)).toEqual({ account_key: a, event: failed });
    expect(events()).toHaveLength(2);
    frozen.emit('exit', 1);
    await tick();
    expect(spawn).toHaveBeenCalledTimes(2);
  });
});
