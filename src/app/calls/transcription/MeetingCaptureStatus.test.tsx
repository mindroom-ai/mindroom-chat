// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import '../../ui/__tests__/kitSetup';
import { MeetingCaptureStatus } from './MeetingCaptureStatus';
import type {
  MeetingCaptureHost,
  MeetingCaptureTelemetry,
  MeetingInputDevices,
} from '../../lib/meetingCaptureTypes';
import type { CaptureView } from './meetingCaptureState';

const ui = vi.hoisted(() => ({
  state: undefined as CaptureView | undefined,
  unowned: false,
  host: undefined as
    | Pick<
        MeetingCaptureHost,
        'getStatus' | 'subscribeInputDevices' | 'subscribeTelemetry' | 'setInputDevice'
      >
    | undefined,
  controller: { control: vi.fn(), open: vi.fn(), permission: vi.fn() },
}));
vi.mock('../../lib/nativeShell', () => ({ desktopBridge: () => ({ meetingCapture: ui.host }) }));
vi.mock('./meetingCaptureState', () => ({
  useRoomMeetingCapture: () => ({
    state: ui.state,
    controller: ui.unowned ? undefined : ui.controller,
    canRecover: ui.state?.issue === 'deliveryUnconfirmed',
  }),
}));
afterEach(() => {
  cleanup();
  ui.host = undefined;
  ui.unowned = false;
  vi.useRealTimers();
  vi.clearAllMocks();
});

const destination = { id: '!garden:example.org', personal: false, label: 'Garden' };
const base = { roomId: destination.id, pending: false, finishing: false, gap: false };
const strip = () => <MeetingCaptureStatus roomId={destination.id} />;
const openTranscript = { name: 'Open transcript' };

it('distinguishes stopping from finishing and opens only the confirmed row', () => {
  const recording = { destination, phase: 'paused', paused: true, appName: 'Meeting app' } as const;
  ui.state = { ...base, recording };
  const view = render(<MeetingCaptureStatus roomId="!other:example.org" />);
  expect(view.container.firstChild).toBeNull();
  view.rerender(strip());
  const status = screen.getByRole('status');
  fireEvent.click(screen.getByRole('button', { name: 'Resume transcription' }));
  fireEvent.click(screen.getByRole('button', { name: 'Stop transcription' }));
  expect(ui.controller.control.mock.calls).toEqual([['resume'], ['stop']]);

  ui.state = { ...base, recording, stopping: true };
  view.rerender(strip());
  expect(status.textContent).toBe('Stopping recording…');
  expect(screen.getByRole('button', { name: 'Stop transcription' }).hasAttribute('disabled')).toBe(
    true
  );
  expect(screen.getByText('Meeting app')).toBeTruthy();
  expect(screen.getByText('Shared')).toBeTruthy();
  expect(screen.queryByRole('button', openTranscript)).toBeNull();

  ui.state = { ...base, finishing: true };
  view.rerender(strip());
  expect(status.textContent).toBe('Recording stopped. Finishing transcript…');
  expect(screen.queryByRole('button', { name: 'Stop transcription' })).toBeNull();
  expect(screen.queryByRole('button', openTranscript)).toBeNull();

  ui.state = { ...base, result: { destination, eventId: '$call-row' } };
  view.rerender(strip());
  expect(status.textContent).toBe('Transcript saved');
  fireEvent.click(screen.getByRole('button', openTranscript));
  expect(ui.controller.open).toHaveBeenCalledExactlyOnceWith(destination.id, '$call-row');
});

it('announces checking, native consent, recording and pause as distinct states', () => {
  ui.state = { ...base, pending: true };
  const view = render(strip());
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('Checking this conversation…');
  ui.state = { ...base, prompting: true };
  view.rerender(strip());
  expect(status.textContent).toBe('Confirm the meeting in the Mac prompt.');
  const recording = {
    destination: { ...destination, personal: true },
    appName: 'Long app name '.repeat(20).trim(),
    phase: 'live',
    paused: false,
  } as const;
  ui.state = { ...base, recording };
  view.rerender(strip());
  expect(status.textContent).toBe('Recording');
  expect(screen.getByText(recording.appName)).toBeTruthy();
  expect(screen.getByText('Private')).toBeTruthy();
  ui.state = { ...base, recording: { ...recording, phase: 'paused', paused: true }, gap: true };
  view.rerender(strip());
  expect(status.textContent).toBe('Recording paused');
  expect(screen.getByText('Some audio could not be transcribed.')).toBeTruthy();
});

it('checks the original room without guessing a transcript link when confirmation fails', () => {
  ui.state = { ...base, finishing: true, issue: 'deliveryUnconfirmed' };
  render(strip());
  expect(screen.getByRole('status').textContent).toBe('Couldn’t confirm the transcript.');
  expect(screen.queryByRole('button', openTranscript)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Open Room' }));
  expect(ui.controller.open).toHaveBeenCalledExactlyOnceWith(destination.id);
});

it('shows a gap after Stop only in the original room, without implying delivery', () => {
  ui.state = { ...base, gap: true };
  const view = render(<MeetingCaptureStatus roomId="!other:example.org" />);
  expect(view.container.firstChild).toBeNull();
  view.rerender(strip());
  expect(screen.getByRole('status').textContent).toBe('Some audio could not be transcribed.');
  expect(screen.queryByRole('button', openTranscript)).toBeNull();
  ui.state = { ...base, pending: true };
  view.rerender(strip());
  expect(screen.getByRole('status').textContent).toBe('Checking this conversation…');
  expect(screen.queryByText('Some audio could not be transcribed.')).toBeNull();
});

it.each([
  ['MICROPHONE_DENIED', 'microphone'],
  ['SYSTEM_AUDIO_DENIED', 'system-audio'],
] as const)('offers only the relevant settings for %s', (issue, kind) => {
  ui.state = { ...base, issue };
  render(strip());
  fireEvent.click(screen.getByRole('button', { name: 'Open System Settings' }));
  expect(ui.controller.permission).toHaveBeenCalledExactlyOnceWith(kind);
  expect(ui.controller.control).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', openTranscript)).toBeNull();
});

const live = {
  ...base,
  recording: { destination, phase: 'live', paused: false, appName: 'Meeting app' },
} as const;
const sessionId = 'native-meeting';
const mic = { id: 'a', label: 'Desk mic', bluetooth: false };
const bt = { id: 'b', label: 'Headset mic', bluetooth: true };
const devices: MeetingInputDevices = {
  sessionId,
  revision: 1,
  running: true,
  selectedId: mic.id,
  defaultId: mic.id,
  suggestedId: bt.id,
  devices: [mic, bt],
};
const sample: MeetingCaptureTelemetry = {
  sessionId,
  revision: 1,
  micLevel: 0.6,
  remoteLevel: 0,
  micSilent: false,
  remoteSilent: true,
  checkSystemAudio: true,
};

function liveHost() {
  const status: Awaited<ReturnType<MeetingCaptureHost['getStatus']>> = {
    supported: true,
    watcherEnabled: true,
    permissions: { microphone: 'granted', systemAudio: 'unknown' },
    activeSession: {
      sessionId,
      offerId: 'offer',
      appName: live.recording.appName,
      bundleId: 'example.app',
      startedAtMs: 1,
      paused: false,
      pid: 42,
      destinationId: destination.id,
    },
  };
  const unlistenDevices = vi.fn(),
    unlistenMeter = vi.fn();
  const host = {
    getStatus: vi.fn<MeetingCaptureHost['getStatus']>().mockResolvedValue(status),
    subscribeInputDevices: vi.fn<NonNullable<MeetingCaptureHost['subscribeInputDevices']>>(
      () => unlistenDevices
    ),
    subscribeTelemetry: vi.fn<NonNullable<MeetingCaptureHost['subscribeTelemetry']>>(
      () => unlistenMeter
    ),
    setInputDevice: vi
      .fn<NonNullable<MeetingCaptureHost['setInputDevice']>>()
      .mockResolvedValue(false),
  };
  ui.host = host;
  ui.state = live;
  return { ...host, status, unlistenDevices, unlistenMeter };
}

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
};

const microphone = { name: 'Microphone' };
const openSettings = { name: 'Open System Settings' };

it('pins a room session, meters only the running revision, and clears diagnostics on expiry or recovery', async () => {
  vi.useFakeTimers();
  const host = liveHost();
  const view = render(strip());
  await act(() => Promise.resolve());
  expect(host.getStatus).toHaveBeenCalledOnce();
  const receiveDevices = host.subscribeInputDevices.mock.calls[0]?.[1];
  act(() => receiveDevices?.({ ...devices, sessionId: 'other-session' }));
  expect(screen.queryByRole('button', microphone)).toBeNull();
  act(() => receiveDevices?.(devices));
  expect(host.subscribeTelemetry.mock.calls[0]?.[0]).toBe(sessionId);
  const receiveMeter = host.subscribeTelemetry.mock.calls[0]?.[1];
  act(() => receiveMeter?.({ ...sample, revision: 2 }));
  expect(screen.queryByText('No app audio')).toBeNull();
  act(() => receiveMeter?.(sample));
  expect(screen.getByText('App audio')).toBeTruthy();
  expect(view.container.querySelector('[style*="scaleX(0.6)"]')).not.toBeNull();
  expect(screen.getByText('No app audio')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', openSettings));
  expect(ui.controller.permission).toHaveBeenCalledExactlyOnceWith('system-audio');
  act(() =>
    receiveMeter?.({
      ...sample,
      remoteLevel: 1,
      remoteSilent: false,
      checkSystemAudio: false,
      micSilent: true,
    })
  );
  expect(screen.queryByRole('button', openSettings)).toBeNull();
  expect(screen.getByText('No mic signal')).toBeTruthy();
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  expect(screen.queryByText('No mic signal')).toBeNull();
  expect(view.container.querySelector('[style*="scaleX(1)"]')).toBeNull();
  act(() => receiveDevices?.({ ...devices, revision: 2, running: false }));
  expect(host.unlistenMeter).toHaveBeenCalledOnce();
  expect(screen.getByText('Reconnecting…')).toBeTruthy();
  expect(screen.queryByRole('button', microphone)).toBeNull();
  act(() => receiveMeter?.(sample));
  ui.state = { ...live, stopping: true, gap: true };
  view.rerender(strip());
  expect(host.unlistenDevices).toHaveBeenCalledOnce();
  expect(screen.queryByRole('button', openSettings)).toBeNull();
  expect(screen.getByText('Some audio could not be transcribed.')).toBeTruthy();
});

it('forwards the current device revision but only the native snapshot changes the selection', async () => {
  const host = liveHost();
  const reply = deferred<boolean>();
  host.setInputDevice
    .mockReturnValueOnce(reply.promise)
    .mockRejectedValueOnce(new Error('Unavailable'));
  const view = render(strip());
  await act(() => Promise.resolve());
  const receiveDevices = host.subscribeInputDevices.mock.calls[0]?.[1];
  act(() => receiveDevices?.(devices));
  const picker = screen.getByRole('button', microphone);
  picker.focus();
  fireEvent.click(picker);
  expect(screen.getByText(/Confirm on Mac/)).toBeTruthy();
  fireEvent.click(screen.getByRole('menuitemradio', { name: /Headset mic/ }));
  expect(host.setInputDevice).toHaveBeenCalledExactlyOnceWith(sessionId, 1, bt.id);
  expect(picker.textContent).toContain(mic.label);
  expect(picker.hasAttribute('disabled')).toBe(true);
  await act(async () => {
    reply.resolve(false);
    await reply.promise;
  });
  expect(picker.hasAttribute('disabled')).toBe(false);
  picker.focus();
  fireEvent.click(picker);
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Headset mic/ }));
  });
  expect(picker.textContent).toContain(mic.label);
  act(() => receiveDevices?.({ ...devices, revision: 2, selectedId: bt.id }));
  expect(picker.textContent).toContain(bt.label);
  ui.state = { ...live, recording: { ...live.recording, paused: true, phase: 'paused' } };
  view.rerender(strip());
  expect(host.unlistenDevices).toHaveBeenCalledOnce();
  expect(host.unlistenMeter).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button', microphone)).toBeNull();
});

it('ignores a mismatched room or account, late status and hosts without side methods', async () => {
  const host = liveHost();
  const late = deferred<typeof host.status>();
  host.getStatus.mockReturnValueOnce(late.promise).mockResolvedValueOnce({
    ...host.status,
    activeSession: host.status.activeSession && {
      ...host.status.activeSession,
      destinationId: 'other',
    },
  });
  const view = render(<MeetingCaptureStatus roomId="other" />);
  expect(host.getStatus).not.toHaveBeenCalled();
  view.rerender(strip());
  ui.unowned = true;
  view.rerender(strip());
  await act(async () => {
    late.resolve(host.status);
    await late.promise;
  });
  expect(host.subscribeInputDevices).not.toHaveBeenCalled();
  ui.unowned = false;
  view.rerender(strip());
  await act(() => Promise.resolve());
  expect(host.subscribeInputDevices).not.toHaveBeenCalled();
  ui.host = { getStatus: host.getStatus };
  view.rerender(strip());
  expect(host.getStatus).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Stop transcription' })).toBeTruthy();
});

it('uses one privacy-aware pause action and allows discard throughout the countdown', async () => {
  vi.useFakeTimers();
  const recording = { ...live.recording, privacyWindowMs: 10_000 };
  ui.state = { ...live, recording };
  const view = render(strip());
  expect(screen.getByText('10s private hold active')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Discard recent & pause' }));
  expect(ui.controller.control).toHaveBeenLastCalledWith('pause');
  expect(screen.queryByText('Off the record · recording paused')).toBeNull();
  ui.state = {
    ...live,
    recording: { ...recording, phase: 'paused', paused: true, offRecord: true },
    discarded: true,
  };
  view.rerender(strip());
  expect(screen.getByRole('status').textContent).toBe('Off the record · recording paused');
  expect(screen.getByText('Unsent audio discarded.')).toBeTruthy();
  ui.state = {
    ...live,
    recording: { ...recording, phase: 'holding', holdingUntil: performance.now() + 1000 },
    stopping: true,
  };
  view.rerender(strip());
  expect(screen.getByRole('status').textContent).toBe('Recording stopped · sending in 1s');
  expect(screen.queryByRole('button', { name: 'Stop transcription' })).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(screen.getByRole('status').textContent).toBe(
    'Recording stopped · sending remaining audio'
  );
  fireEvent.click(screen.getByRole('button', { name: 'Discard remaining' }));
  expect(ui.controller.control).toHaveBeenLastCalledWith('discardAndEnd');
  expect(screen.queryByRole('button', openTranscript)).toBeNull();
});

it('does not turn a repeated Stop click across the holding acknowledgment into discard', () => {
  const recording = { ...live.recording, privacyWindowMs: 10_000 };
  ui.state = { ...live, recording };
  const view = render(strip());
  const stop = screen.getByRole('button', { name: 'Stop transcription' });
  fireEvent.click(stop, { detail: 1 });
  ui.state = {
    ...live,
    stopping: true,
    recording: { ...recording, phase: 'holding', holdingUntil: performance.now() + 10_000 },
  };
  view.rerender(strip());
  const discard = screen.getByRole('button', { name: 'Discard remaining' });
  expect(discard).not.toBe(stop);
  fireEvent.click(discard, { detail: 2 });
  expect(ui.controller.control.mock.calls).toEqual([['stop']]);
  fireEvent.click(discard, { detail: 1 });
  expect(ui.controller.control.mock.calls).toEqual([['stop'], ['discardAndEnd']]);
});
