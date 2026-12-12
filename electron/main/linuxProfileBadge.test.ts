import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createLinuxProfileBadge } from './linuxProfileBadge';
import { processStartId } from './profiles';

let root: string;
let sibling: string;
let publish: (count: number) => void;
let badge: ReturnType<typeof createLinuxProfileBadge>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-linux-badge-'));
  sibling = path.join(root, 'profile-badges', `${process.ppid}.json`);
  publish = vi.fn();
  badge = createLinuxProfileBadge(root, publish);
});
afterEach(() => {
  badge.close();
  fs.rmSync(root, { recursive: true, force: true });
  vi.useRealTimers();
});

it('keeps unread counts when a signed-out profile joins, then adds and removes its contribution', () => {
  badge.set(7);
  fs.writeFileSync(sibling, JSON.stringify({ startedAt: 20_000, count: 0 }));
  vi.advanceTimersByTime(1_000);
  expect(publish).toHaveBeenCalledExactlyOnceWith(7);
  fs.writeFileSync(sibling, JSON.stringify({ startedAt: 20_000, count: 3 }));
  vi.advanceTimersByTime(1_000);
  expect(publish).toHaveBeenLastCalledWith(10);
  fs.unlinkSync(sibling);
  vi.advanceTimersByTime(1_000);
  expect(publish).toHaveBeenLastCalledWith(7);
  expect(fs.existsSync(path.join(root, 'profiles'))).toBe(false);
  badge.close();
  expect(publish).toHaveBeenLastCalledWith(0);
});

it('does not publish from a younger profile until the original sender exits', () => {
  fs.mkdirSync(path.dirname(sibling));
  fs.writeFileSync(sibling, JSON.stringify({ startedAt: 1_000, count: 7 }));
  badge.set(0);
  badge.set(3);
  expect(publish).not.toHaveBeenCalled();
  fs.unlinkSync(sibling);
  vi.advanceTimersByTime(1_000);
  expect(publish).toHaveBeenCalledExactlyOnceWith(3);
});

it('discards an older badge whose PID now belongs to a different process', () => {
  fs.mkdirSync(path.dirname(sibling));
  fs.writeFileSync(sibling, JSON.stringify({ startedAt: 1_000, count: 7, startId: 'reused-pid' }));
  badge.set(3);
  expect(publish).toHaveBeenCalledExactlyOnceWith(3);
  expect(fs.existsSync(sibling)).toBe(false);
  expect(fs.readFileSync(path.join(path.dirname(sibling), `${process.pid}.json`), 'utf8')).toBe(
    JSON.stringify({ count: 3, startedAt: 10_000, startId: processStartId(process.pid) })
  );
});
