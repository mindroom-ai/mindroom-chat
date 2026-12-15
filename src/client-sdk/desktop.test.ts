// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import {
  useMeetingCaptureHost,
  type MeetingCaptureEvent,
  type MeetingCaptureHost,
} from './desktop';

afterEach(() => vi.unstubAllGlobals());

it('is passive and absent outside a supported desktop bridge', () => {
  expect(useMeetingCaptureHost()).toBeUndefined();
  vi.stubGlobal('mindroomDesktop', {});
  expect(useMeetingCaptureHost()).toBeUndefined();
});

it('exposes status, methods and events without starting a watcher or wrapping the host', async () => {
  const status = {
    supported: true,
    watcherEnabled: false,
    permissions: { microphone: 'unknown', systemAudio: 'unknown' },
    activeSession: null,
  } as const;
  let listener: ((event: MeetingCaptureEvent) => void) | undefined;
  const host = {
    getStatus: vi.fn(async () => status),
    setWatcherConfig: vi.fn(async () => status),
    requestManualPrompt: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    openPermissionSettings: vi.fn(async () => undefined),
    notifySaved: vi.fn(async () => undefined),
    subscribe: (fn) => {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
  } satisfies MeetingCaptureHost;
  vi.stubGlobal('mindroomDesktop', { meetingCapture: host });
  const provided = useMeetingCaptureHost();
  expect(provided).toBe(host);
  expect(host.setWatcherConfig).not.toHaveBeenCalled();
  expect(host.requestManualPrompt).not.toHaveBeenCalled();
  await expect(provided?.getStatus()).resolves.toEqual(status);
  await provided?.requestManualPrompt(123);
  expect(host.requestManualPrompt).toHaveBeenCalledExactlyOnceWith(123);
  const receive = vi.fn();
  const unsubscribe = provided?.subscribe(receive);
  listener?.({ type: 'status', status });
  unsubscribe?.();
  listener?.({ type: 'status', status });
  expect(receive).toHaveBeenCalledExactlyOnceWith({ type: 'status', status });
});
