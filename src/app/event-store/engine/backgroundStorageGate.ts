export const BACKGROUND_PREFETCH_STOP_RATIO = 0.75;
export const BACKGROUND_PREFETCH_RESUME_RATIO = 0.6;
export const STORAGE_QUOTA_BUDGET_RATIO = 0.5;
const QUOTA_CACHE_TTL_MS = 30_000;
const HEADROOM_CACHE_TTL_MS = 10_000;

const browserQuota = async (): Promise<number | undefined> =>
  (await globalThis.navigator?.storage?.estimate?.())?.quota;

export const createBackgroundStorageGate = ({
  readTotalBytes,
  getBudget,
  estimateQuota = browserQuota,
  now = Date.now,
}: {
  readTotalBytes: () => Promise<number>;
  getBudget: () => number;
  estimateQuota?: () => Promise<number | undefined>;
  now?: () => number;
}) => {
  let paused = false;
  let quotaCache: { expiresAt: number; quota: Promise<number | undefined> } | undefined;

  let cached:
    | { totalBytes: number; stopBytes: number; budget: number; at: number; addedBytes: number }
    | undefined;

  return {
    async canContinue(): Promise<boolean> {
      try {
        const time = now();
        if (!quotaCache || quotaCache.expiresAt <= time) {
          quotaCache = {
            expiresAt: time + QUOTA_CACHE_TTL_MS,
            quota: Promise.resolve()
              .then(estimateQuota)
              .catch(() => undefined),
          };
        }
        const [totalBytes, quota] = await Promise.all([readTotalBytes(), quotaCache.quota]);
        const budget = getBudget();
        const effectiveBudget =
          typeof quota === 'number' && Number.isFinite(quota) && quota > 0
            ? Math.min(budget, Math.floor(quota * STORAGE_QUOTA_BUDGET_RATIO))
            : budget;
        const stopBytes = effectiveBudget * BACKGROUND_PREFETCH_STOP_RATIO;
        paused = paused
          ? totalBytes > effectiveBudget * BACKGROUND_PREFETCH_RESUME_RATIO
          : totalBytes >= stopBytes;
        if (!paused) cached = { totalBytes, stopBytes, budget, at: time, addedBytes: 0 };
        return !paused;
      } catch {
        cached = undefined;
        return false;
      }
    },
    noteWrittenBytes(bytes: number): void {
      if (cached && Number.isFinite(bytes) && bytes > 0) cached.addedBytes += bytes;
    },
    hasCachedHeadroom: (): boolean =>
      !paused &&
      !!cached &&
      getBudget() === cached.budget &&
      now() - cached.at < HEADROOM_CACHE_TTL_MS &&
      cached.totalBytes + cached.addedBytes < cached.stopBytes,
  };
};
