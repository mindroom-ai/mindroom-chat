// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MeetingCaptureStatus } from './MeetingCaptureStatus';
import type { CaptureView } from './meetingCaptureState';

const ui = vi.hoisted(() => ({
  state: undefined as CaptureView | undefined,
  control: vi.fn(),
  open: vi.fn(),
}));
vi.mock('./meetingCaptureState', () => ({
  useMeetingCapture: () => ({
    state: ui.state,
    controller: { control: ui.control, open: ui.open },
  }),
}));
afterEach(cleanup);

it('shows controls only in the recording room and distinguishes finishing from confirmed delivery', () => {
  const destination = { id: '!garden:example.org', personal: false, label: 'Garden' };
  const base = { roomId: destination.id, pending: false, finishing: false, gap: false };
  ui.state = {
    ...base,
    recording: { destination, phase: 'paused', paused: true, appName: 'Meeting app' },
  };
  const view = render(<MeetingCaptureStatus roomId="!other:example.org" />);
  expect(screen.queryByRole('button', { name: 'Stop transcription' })).toBeNull();
  view.rerender(<MeetingCaptureStatus roomId={destination.id} />);
  expect(screen.getByRole('status').textContent).toContain('Transcription paused');
  fireEvent.click(screen.getByRole('button', { name: 'Resume transcription' }));
  fireEvent.click(screen.getByRole('button', { name: 'Stop transcription' }));
  expect(ui.control.mock.calls).toEqual([['resume'], ['stop']]);
  ui.state = { ...base, finishing: true };
  view.rerender(<MeetingCaptureStatus roomId={destination.id} />);
  expect(screen.getByRole('status').textContent).toBe('Finishing transcription…');
  expect(screen.queryByRole('button', { name: 'Open transcript' })).toBeNull();
  ui.state = { ...base, result: { destination, eventId: '$call-row' } };
  view.rerender(<MeetingCaptureStatus roomId={destination.id} />);
  expect(screen.getByRole('status').textContent).toBe('Transcript saved');
  fireEvent.click(screen.getByRole('button', { name: 'Open transcript' }));
  expect(ui.open).toHaveBeenCalledExactlyOnceWith(destination.id, '$call-row');
});
