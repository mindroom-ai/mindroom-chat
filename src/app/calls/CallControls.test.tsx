// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { DeviceControl } from './CallControls';

// jsdom does not lay out the actual focus trap.
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('skips only the default camera checkmark when an exact facing has no matching device ID', async () => {
  vi.stubGlobal('navigator', {
    mediaDevices: {
      enumerateDevices: async () => [
        { kind: 'audioinput', deviceId: 'mic', label: 'Microphone 1' },
        { kind: 'videoinput', deviceId: 'front', label: 'Front camera' },
        { kind: 'videoinput', deviceId: 'rear', label: 'Rear camera' },
      ],
    },
  });
  const onChoose = vi.fn();
  const { rerender } = render(<DeviceControl chosen={{}} onChoose={onChoose} />);
  fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
  const front = await screen.findByRole('menuitemradio', { name: 'Front camera' });
  const rear = screen.getByRole('menuitemradio', { name: 'Rear camera' });
  const mic = screen.getByRole('menuitemradio', { name: 'Microphone 1' });
  expect(front.getAttribute('aria-checked')).toBe('true');

  const direction = { cameraFacingMode: 'environment' as const };
  rerender(<DeviceControl chosen={direction} onChoose={onChoose} />);
  expect(front.getAttribute('aria-checked')).toBe('false');
  expect(rear.getAttribute('aria-checked')).toBe('false');
  expect(mic.getAttribute('aria-checked')).toBe('true');
  rerender(<DeviceControl chosen={{ ...direction, videoinput: 'rear' }} onChoose={onChoose} />);
  expect(rear.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(front);
  expect(onChoose).toHaveBeenCalledExactlyOnceWith('videoinput', 'front');
});
