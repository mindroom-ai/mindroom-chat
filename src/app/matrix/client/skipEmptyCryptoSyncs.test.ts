import type {
  SyncCryptoCallbacks,
  SyncCryptoChanges,
} from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { afterEach, expect, it, vi } from 'vitest';
import { skipEmptyCryptoSyncs } from './skipEmptyCryptoSyncs';

const empty: SyncCryptoChanges = {
  toDeviceEvents: [],
  oneTimeKeysCounts: { signed_curve25519: 42 },
  unusedFallbackKeys: ['signed_curve25519'],
};

const setup = () => {
  const original = vi.fn<SyncCryptoCallbacks['processSyncChanges']>(async () => []);
  const crypto = { processSyncChanges: original };
  skipEmptyCryptoSyncs(crypto);
  return { crypto, original };
};

afterEach(() => vi.restoreAllMocks());

it('processes the first empty sync, skips repeats, and lets the next through at 10 seconds', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  const { crypto, original } = setup();
  const first = crypto.processSyncChanges(empty);
  clock.mockReturnValue(500);
  await first;

  clock.mockReturnValue(10_499);
  await expect(
    crypto.processSyncChanges({ ...empty, oneTimeKeysCounts: { signed_curve25519: 42 } })
  ).resolves.toEqual([]);
  expect(original).toHaveBeenCalledExactlyOnceWith(empty);
  expect(original.mock.contexts[0]).toBe(crypto);

  clock.mockReturnValue(10_500);
  await crypto.processSyncChanges(empty);
  await crypto.processSyncChanges(empty);
  expect(original).toHaveBeenCalledTimes(2);
});

it.each<Partial<SyncCryptoChanges>>([
  { toDeviceEvents: [{ sender: '@peer:example.org', type: 'org.example.ping', content: {} }] },
  { deviceLists: { changed: ['@peer:example.org'] } },
  { deviceLists: { left: ['@peer:example.org'] } },
  { oneTimeKeysCounts: { signed_curve25519: 41 } },
  { oneTimeKeysCounts: {} },
  { unusedFallbackKeys: [] },
  { unusedFallbackKeys: undefined },
  { useMsc4186: true },
])('processes crypto changes immediately: %j', async (change) => {
  const { crypto, original } = setup();
  await crypto.processSyncChanges(empty);
  await crypto.processSyncChanges({ ...empty, ...change });
  expect(original).toHaveBeenLastCalledWith({ ...empty, ...change });
});

it('passes through missing counts even immediately after an explicit empty count object', async () => {
  const { crypto, original } = setup();
  await crypto.processSyncChanges({ toDeviceEvents: [], oneTimeKeysCounts: {} });
  await crypto.processSyncChanges({ toDeviceEvents: [] });
  expect(original).toHaveBeenLastCalledWith({ toDeviceEvents: [] });
});

it('processes the next sync after a failure, even if it matches the earlier success', async () => {
  const { crypto, original } = setup();
  await crypto.processSyncChanges(empty);
  original.mockRejectedValueOnce(new Error('offline'));
  await expect(
    crypto.processSyncChanges({ ...empty, deviceLists: { changed: ['@peer:example.org'] } })
  ).rejects.toThrow('offline');
  await crypto.processSyncChanges(empty);
  expect(original).toHaveBeenCalledTimes(3);
});
