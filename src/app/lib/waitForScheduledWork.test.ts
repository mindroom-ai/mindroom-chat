import { afterEach, expect, it, vi } from 'vitest';
import { abortableDelay } from './waitForScheduledWork';

afterEach(() => {
  vi.useRealTimers();
});

it('clears a pending timer and skips scheduling when already aborted', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const pending = abortableDelay(10, controller.signal);
  expect(vi.getTimerCount()).toBe(1);
  controller.abort();
  const preAborted = abortableDelay(10, controller.signal);
  expect(vi.getTimerCount()).toBe(0);
  await expect(pending).resolves.toBe(false);
  await expect(preAborted).resolves.toBe(false);
});

it('removes the abort listener when the timer wins, even before a same-tick abort', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const addListener = vi.spyOn(controller.signal, 'addEventListener');
  const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
  const pending = abortableDelay(10, controller.signal);
  vi.advanceTimersByTime(10);
  const registered = addListener.mock.calls[0]?.[1];
  expect(registered).toBeTypeOf('function');
  expect(removeListener).toHaveBeenCalledWith('abort', registered);
  controller.abort();
  await expect(pending).resolves.toBe(true);
});
