// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import type { MatrixClient } from 'matrix-js-sdk';
import type { PropsWithChildren } from 'react';
import { expect, it, vi } from 'vitest';
import { attachMeetingCapture } from '../app/calls/transcription/meetingCaptureState';
import { createMeetingController } from '../app/calls/transcription/meetingController';
import type { MeetingCaptureHost } from '../app/lib/meetingCaptureTypes';
import { MatrixClientProvider } from '../app/matrix/hooks/useMatrixClient';
import { useMeetingCapture } from './desktop';

it('does not expose a host or mount a recorder without a signed-in owner', () => {
  expect(renderHook(useMeetingCapture).result.current).toEqual({
    controller: undefined,
    state: undefined,
  });
});

it('shares controls across surfaces without exposing audio, and revokes stale controls on teardown', async () => {
  const client = {} as MatrixClient;
  const subscribe = vi.fn(() => vi.fn());
  const status = {
    supported: true,
    watcherEnabled: false,
    permissions: { microphone: 'unknown', systemAudio: 'unknown' },
    activeSession: null,
  } as const;
  const host = {
    getStatus: vi.fn(async () => status),
    setWatcherConfig: vi.fn(async () => status),
    requestManualPrompt: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    openPermissionSettings: vi.fn(async () => undefined),
    notifySaved: vi.fn(async () => undefined),
    subscribe,
  } satisfies MeetingCaptureHost;
  const wrapper = ({ children }: PropsWithChildren) => (
    <MatrixClientProvider value={client}>{children}</MatrixClientProvider>
  );
  const first = renderHook(useMeetingCapture, { wrapper });
  const second = renderHook(useMeetingCapture, { wrapper });
  const otherAccount = renderHook(useMeetingCapture);
  const create = () =>
    createMeetingController({
      host,
      http: { request: vi.fn(), send: vi.fn() },
      eligible: () => true,
      open: vi.fn(),
      showLive: vi.fn(),
      confirmDelivery: vi.fn(),
    });
  let detach!: () => void;
  await act(async () => {
    detach = attachMeetingCapture(client, create);
    await Promise.resolve();
  });
  expect(first.result.current).toEqual(second.result.current);
  const { controller, state } = first.result.current;
  expect(Object.keys(controller ?? {})).toEqual(['start', 'control', 'permission', 'open']);
  expect(state?.status).not.toHaveProperty('activeSession');
  expect(otherAccount.result.current.controller).toBeUndefined();
  expect(subscribe).toHaveBeenCalledOnce();
  expect(host.setWatcherConfig).not.toHaveBeenCalled();
  first.unmount();
  expect(second.result.current.controller).toBe(controller);
  act(detach);
  expect(second.result.current.controller).toBeUndefined();
  await controller?.start('!late:example.org');
  expect(host.requestManualPrompt).not.toHaveBeenCalled();
});
