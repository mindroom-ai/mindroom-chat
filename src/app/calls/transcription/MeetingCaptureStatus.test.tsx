// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MeetingCaptureStatus } from './MeetingCaptureStatus';
import type { CaptureView } from './meetingCaptureState';

const ui = vi.hoisted(() => ({
  state: undefined as CaptureView | undefined,
  control: vi.fn(),
  open: vi.fn(),
  permission: vi.fn(),
}));
vi.mock('./meetingCaptureState', () => ({
  useRoomMeetingCapture: () => ({
    state: ui.state,
    controller: { control: ui.control, open: ui.open, permission: ui.permission },
    canRecover: ui.state?.issue === 'deliveryUnconfirmed',
  }),
}));
afterEach(() => {
  cleanup();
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
  expect(ui.control.mock.calls).toEqual([['resume'], ['stop']]);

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
  expect(ui.open).toHaveBeenCalledExactlyOnceWith(destination.id, '$call-row');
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
  expect(ui.open).toHaveBeenCalledExactlyOnceWith(destination.id);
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
  expect(ui.permission).toHaveBeenCalledExactlyOnceWith(kind);
  expect(ui.control).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', openTranscript)).toBeNull();
});
