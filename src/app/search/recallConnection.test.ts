// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { MindroomServerError } from '../lib/mindroomRequestError';
import { inspectRecallServer } from './recallServer';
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

it('recovers a direct status fetch with a pinned route while the browser stays online', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const ready = vi.fn();
  const failure = vi.fn();
  const send = vi
    .fn<() => Promise<Response>>()
    .mockRejectedValueOnce(new MindroomServerError('No answer', 0));
  const connect = vi.fn(async () => {
    if (connect.mock.calls.length === 1) {
      await inspectRecallServer({ send }, provider.destination, controller.signal, () => true);
    }
    return provider;
  });
  try {
    startRecallConnection(connect, () => true, ready, failure, controller.signal);
    await vi.advanceTimersByTimeAsync(100);
    expect(failure).toHaveBeenCalledOnce();
    expect(ready).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ready).toHaveBeenCalledExactlyOnceWith(provider);
  } finally {
    controller.abort();
  }
});

it.each(['online', 'search'] as const)(
  'stops unattended network retries and reconnects after a prolonged outage on %s',
  async (wake) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const ready = vi.fn();
    const connect = vi
      .fn<() => Promise<RecallProvider>>()
      .mockRejectedValue(new RecallProviderError('paused'));
    try {
      const connection = startRecallConnection(
        connect,
        () => true,
        ready,
        vi.fn(),
        controller.signal
      );
      await vi.advanceTimersByTimeAsync(60_000);
      expect(connect).toHaveBeenCalledTimes(4);
      expect(ready).not.toHaveBeenCalled();
      connect.mockResolvedValue(provider);
      if (wake === 'online') window.dispatchEvent(new Event('online'));
      else connection.request();
      await vi.advanceTimersByTimeAsync(1);
      expect(ready).toHaveBeenCalledExactlyOnceWith(provider);
    } finally {
      controller.abort();
    }
  }
);

it('continues to honor quota backoff without probing or getting stranded', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const connect = vi.fn(async (_checkEmbed: boolean) => provider);
  const ready = vi.fn();
  try {
    const connection = startRecallConnection(
      connect,
      () => true,
      ready,
      vi.fn(),
      controller.signal
    );
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 5; i++) {
      connection.failed(new RecallProviderError('paused', 30_000));
      // eslint-disable-next-line no-await-in-loop
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ready).toHaveBeenCalledTimes(i + 2);
    }
    expect(connect.mock.calls.every(([checkEmbed]) => !checkEmbed)).toBe(true);
  } finally {
    controller.abort();
  }
});
