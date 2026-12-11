import { createClient } from 'matrix-js-sdk';
import { expect, it, onTestFinished, vi } from 'vitest';
import { lazyMatrixHttpCarrier } from './lazyMatrixHttpCarrier';
import type { MatrixHttpCarrier } from './matrixHttpTransport';

const path = '/api/plugins/demo/items';

const setup = () => {
  vi.useFakeTimers();
  const send = vi.fn<MatrixHttpCarrier['send']>().mockResolvedValue(new Response());
  let start!: () => void;
  let complete!: () => void;
  const loading = new Promise<void>((resolve) => {
    start = resolve;
  });
  const chunk = new Promise<void>((resolve) => {
    complete = resolve;
  });
  vi.doMock('./matrixHttpTransport', async () => {
    start();
    await chunk;
    return {
      MatrixHttpCarrier: class {
        send = send;
      },
    };
  });
  const finish = async () => {
    complete();
    await vi.dynamicImportSettled();
  };
  onTestFinished(async () => {
    await finish();
    vi.doUnmock('./matrixHttpTransport');
    vi.useRealTimers();
  });
  const mx = createClient({ baseUrl: 'https://example.org' });
  const carrier = lazyMatrixHttpCarrier(mx, { scope: 'room', roomId: '!room:example.org' });
  return { carrier, send, loading, finish };
};

it('times out a cold write before dispatch when the chunk stalls', async () => {
  const { carrier, send, loading, finish } = setup();
  const rejected = vi.fn<(error: unknown) => void>();
  void carrier.send(path, { method: 'PUT', timeoutMs: 1_000 }).catch(rejected);
  await loading;

  await vi.advanceTimersByTimeAsync(999);
  expect(rejected).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(rejected).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      status: 0,
      message: 'MindRoom Matrix HTTP request timed out.',
      outcomeUnknown: undefined,
    })
  );
  await finish();
  expect(send).not.toHaveBeenCalled();
});

it('forwards only the write timeout remaining after a slow chunk load', async () => {
  const { carrier, send, loading, finish } = setup();
  const result = carrier.send(path, { method: 'PUT', timeoutMs: 1_000 });
  await loading;

  await vi.advanceTimersByTimeAsync(600);
  await finish();
  await expect(result).resolves.toMatchObject({ status: 200 });
  expect(send).toHaveBeenCalledExactlyOnceWith(path, { method: 'PUT', timeoutMs: 400 });
});

it('gives a cold read its full timeout even when the chunk load exceeds it', async () => {
  const { carrier, send, loading, finish } = setup();
  const result = carrier.send(path, { method: 'GET', timeoutMs: 1_000 });
  void result.catch(() => undefined);
  await loading;

  await vi.advanceTimersByTimeAsync(2_000);
  await finish();
  await expect(result).resolves.toMatchObject({ status: 200 });
  expect(send).toHaveBeenCalledExactlyOnceWith(path, { method: 'GET', timeoutMs: 1_000 });
});

it.each(['caller abort', 'dispose'] as const)(
  'cancels a pending write chunk load on %s',
  async (action) => {
    const { carrier, send, loading, finish } = setup();
    const caller = new AbortController();
    const rejected = vi.fn<(error: unknown) => void>();
    void carrier
      .send(path, { method: 'PUT', timeoutMs: 1_000, signal: caller.signal })
      .catch(rejected);
    await loading;

    if (action === 'caller abort') caller.abort();
    else carrier.dispose();
    await vi.advanceTimersByTimeAsync(0);
    expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'AbortError' }));
    await finish();
    expect(send).not.toHaveBeenCalled();
  }
);
