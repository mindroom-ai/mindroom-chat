import type {
  SyncCryptoCallbacks,
  SyncCryptoChanges,
} from 'matrix-js-sdk/lib/common-crypto/CryptoBackend';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';

type SyncCrypto = Pick<SyncCryptoCallbacks, 'processSyncChanges'>;
type KeyState = Pick<SyncCryptoChanges, 'oneTimeKeysCounts' | 'unusedFallbackKeys' | 'useMsc4186'>;

// Maintenance runs on the next sync after at least 10 seconds; a long poll can extend the wait.
const MIN_MAINTENANCE_INTERVAL_MS = 10_000;
// Below the upload target Rust can owe a refill even when the server repeats the count.
const ONE_TIME_KEY_UPLOAD_TARGET = 50;

/** Rust saves its account even for no-op syncs, but still needs a periodic call for maintenance. */
export const skipEmptyCryptoSyncs = (crypto: SyncCrypto | undefined): void => {
  if (typeof crypto?.processSyncChanges !== 'function') return;
  const processSyncChanges = crypto.processSyncChanges.bind(crypto);
  let last: { at: number; keys: KeyState } | undefined;

  crypto.processSyncChanges = async (changes) => {
    const { toDeviceEvents, deviceLists, oneTimeKeysCounts, unusedFallbackKeys, useMsc4186 } =
      changes;
    const keys = {
      oneTimeKeysCounts,
      unusedFallbackKeys: Array.isArray(unusedFallbackKeys)
        ? [...new Set(unusedFallbackKeys)].sort()
        : unusedFallbackKeys,
      useMsc4186: useMsc4186 ?? false,
    };
    // Include time spent asleep; a clock set backwards also admits the next sync.
    const elapsed = last ? Date.now() - last.at : Infinity;
    if (
      last &&
      elapsed >= 0 &&
      elapsed < MIN_MAINTENANCE_INTERVAL_MS &&
      oneTimeKeysCounts?.signed_curve25519 === ONE_TIME_KEY_UPLOAD_TARGET &&
      toDeviceEvents.length === 0 &&
      !deviceLists?.changed?.length &&
      !deviceLists?.left?.length &&
      arePlainValuesEqual(last.keys, keys)
    ) {
      return [];
    }

    // If this call fails, the next sync must go through even if it matches an earlier success.
    last = undefined;
    keys.oneTimeKeysCounts = oneTimeKeysCounts && { ...oneTimeKeysCounts };
    const received = await processSyncChanges(changes);
    last = { at: Date.now(), keys };
    return received;
  };
};
