import { reloadForNewVersion } from '../../config/appUpdate';
import { retryPart, type PartRetryOutcome } from '../../ui/partRetry';

type MarkdownEngine = typeof import('./markdownEngine');

let engine: MarkdownEngine | undefined;
let loading: Promise<void> | undefined;
let failed = false;
const listeners = new Set<() => void>();

/** One lazy boundary for both the composer and live preview. Failed loads can be retried. */
export const loadMarkdownEngine = (): Promise<void> => {
  loading ??= import('./markdownEngine').then(
    (module) => {
      engine = module;
      failed = false;
      listeners.forEach((listener) => listener());
    },
    (error: unknown) => {
      loading = undefined;
      failed = true;
      throw new MarkdownLoadError('failed', error);
    }
  );
  return loading;
};

/** Opportunistic warm-up never retries a known failure as the user types. */
export const preloadMarkdownEngine = (): void => {
  if (!failed) void loadMarkdownEngine().catch(() => undefined);
};

export const getMarkdownEngine = () => engine;

export const subscribeMarkdownEngine = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export class MarkdownLoadError extends Error {
  constructor(
    readonly outcome: Exclude<PartRetryOutcome, 'loaded'> | 'failed',
    cause?: unknown
  ) {
    super(`Markdown engine unavailable: ${outcome}`, { cause });
  }

  get needsReload() {
    return this.outcome === 'reloadNeeded';
  }

  static reload(): void {
    void reloadForNewVersion().catch(() => undefined);
  }

  get messageKey() {
    return this.needsReload
      ? 'sharedUi.partUnavailable.reloadNeeded'
      : 'sharedUi.partUnavailable.failed';
  }
}

/** On Send or an explicit Edit retry, use the app's recovery for a cached browser failure. */
export const requireMarkdownEngine = async (wouldLoseWork = () => true): Promise<void> => {
  if (!failed) return loadMarkdownEngine();
  let reload: Promise<void> | undefined;
  const outcome = await retryPart({
    retryLoad: loadMarkdownEngine,
    online: () => navigator.onLine,
    // A Send (including a detached voice/dictation caption) always has unsent work.
    wouldLoseWork,
    reload: () => {
      reload = reloadForNewVersion();
    },
  });
  if (reload)
    await reload.catch(() => {
      throw new MarkdownLoadError('reloadNeeded');
    });
  if (outcome !== 'loaded') throw new MarkdownLoadError(outcome);
};
