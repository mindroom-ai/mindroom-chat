// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { startRecallConnection } from './recallConnection';
import { RecallProviderError, type RecallProvider } from './recallProvider';

const provider: RecallProvider = {
  destination: 'https://example.test',
  provider: 'fixture',
  model: 'fixture',
  tags: [],
  signature: 'fixture',
  dimensions: 2,
  maxBatch: 1,
  embed: async () => [Float32Array.of(1, 0)],
};
afterEach(() => vi.useRealTimers());

it.each([false, true])(
  'retries startup status at Retry-After unless stopped (stop: %s)',
  async (stop) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const connect = vi
      .fn<() => Promise<RecallProvider>>()
      .mockRejectedValueOnce(new RecallProviderError('paused', 2000))
      .mockResolvedValue(provider);
    const ready = vi.fn();
    const failure = vi.fn();
    try {
      startRecallConnection(connect, () => true, ready, failure, controller.signal);
      await vi.advanceTimersByTimeAsync(1999);
      expect(failure).toHaveBeenCalledOnce();
      expect(connect).toHaveBeenCalledOnce();
      window.dispatchEvent(new Event('online'));
      if (stop) controller.abort();
      await vi.advanceTimersByTimeAsync(1);
      expect(connect).toHaveBeenCalledTimes(stop ? 1 : 2);
      if (stop) expect(ready).not.toHaveBeenCalled();
      else expect(ready).toHaveBeenCalledWith(provider);
    } finally {
      controller.abort();
    }
  }
);
