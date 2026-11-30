import { expect, it, vi } from 'vitest';
import { createBackgroundStorageGate } from '../backgroundStorageGate';

it('stops at 75%, stays paused until usage falls to 60%, and reads the latest configured budget', async () => {
  let bytes = 749;
  let budget = 1000;
  const gate = createBackgroundStorageGate({
    readTotalBytes: async () => bytes,
    getBudget: () => budget,
    estimateQuota: async () => undefined,
  });
  expect(await gate.canContinue()).toBe(true);
  bytes = 750;
  expect(await gate.canContinue()).toBe(false);
  expect(gate.isPaused()).toBe(true);
  bytes = 601;
  expect(await gate.canContinue()).toBe(false);
  bytes = 600;
  expect(await gate.canContinue()).toBe(true);
  expect(gate.isPaused()).toBe(false);
  budget = 800;
  expect(await gate.canContinue()).toBe(false);
});

it('limits background storage to half the estimated quota and refreshes estimates after 30s or invalidation', async () => {
  let time = 100;
  const estimateQuota = vi
    .fn()
    .mockResolvedValueOnce(1000)
    .mockResolvedValueOnce(2000)
    .mockResolvedValueOnce(1000);
  const gate = createBackgroundStorageGate({
    readTotalBytes: async () => 375,
    getBudget: () => 1000,
    estimateQuota,
    now: () => time,
  });
  expect(await gate.canContinue()).toBe(false);
  time += 29_999;
  expect(await gate.canContinue()).toBe(false);
  expect(estimateQuota).toHaveBeenCalledOnce();
  time += 1;
  expect(await gate.canContinue()).toBe(true);
  gate.invalidateQuotaCache();
  expect(await gate.canContinue()).toBe(false);
  expect(estimateQuota).toHaveBeenCalledTimes(3);
});

it.each([NaN, Infinity, -1, 0, undefined])(
  'uses the configured budget when quota is %s',
  async (quota) => {
    const gate = createBackgroundStorageGate({
      readTotalBytes: async () => 10,
      getBudget: () => 100,
      estimateQuota: async () => quota,
    });
    expect(await gate.canContinue()).toBe(true);
  }
);

it('fails closed on a total read error and falls back from a rejected quota estimate', async () => {
  const readTotalBytes = vi.fn().mockRejectedValueOnce(new Error('DB')).mockResolvedValue(25);
  const estimateQuota = vi.fn().mockRejectedValue(new Error('quota'));
  const gate = createBackgroundStorageGate({ readTotalBytes, getBudget: () => 100, estimateQuota });
  expect(await gate.canContinue()).toBe(false);
  expect(await gate.canContinue()).toBe(true);
  expect(estimateQuota).toHaveBeenCalledOnce();
});
