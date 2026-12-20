// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import type { FocusTrap } from 'focus-trap-react';
import { afterEach, expect, it, vi } from 'vitest';
import { DeviceControl, ScreenShareControl } from './CallControls';

// jsdom needs the layout check disabled, but the real trap must handle Escape.
vi.mock('focus-trap-react', async (original) => {
  const { FocusTrap: RealTrap } = await original<{ FocusTrap: typeof FocusTrap }>();
  return {
    FocusTrap: ({ focusTrapOptions, ...props }: ComponentProps<typeof FocusTrap>) => (
      <RealTrap
        {...props}
        focusTrapOptions={{ ...focusTrapOptions, tabbableOptions: { displayCheck: 'none' } }}
      />
    ),
  };
});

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

it.each([
  ['Settings', () => <DeviceControl chosen={{}} onChoose={vi.fn()} />],
  [
    'Share',
    () => (
      <ScreenShareControl
        label="Share"
        entireScreenLabel="Entire Screen"
        appShareLabel="App Only"
        onShareEntireScreen={vi.fn()}
        onShareApp={vi.fn()}
      />
    ),
  ],
] as const)(
  '%s keeps dismissal Escape from the window and restores the opener',
  async (label, control) => {
    const onKey = vi.fn();
    window.addEventListener('keydown', onKey);
    try {
      render(control());
      const opener = screen.getByRole('button', { name: label });
      act(() => opener.focus());
      fireEvent.click(opener);
      const menu = screen.getByRole('menu');
      act(() => menu.focus());
      fireEvent.keyDown(menu, { key: 'Escape', isComposing: true });
      expect(screen.getByRole('menu')).toBe(menu);
      onKey.mockClear();

      fireEvent.keyDown(menu, { key: 'Escape' });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(onKey).not.toHaveBeenCalled();
      await waitFor(() => expect(document.activeElement).toBe(opener));
      fireEvent.keyDown(opener, { key: 'Escape' });
      expect(onKey).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', onKey);
    }
  }
);
