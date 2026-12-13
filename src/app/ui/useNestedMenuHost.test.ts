// @vitest-environment jsdom
import { act, fireEvent, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useNestedMenuHost } from './useNestedMenuHost';

it.each(['pointer', 'mouse'] as const)(
  'clears a %s snapshot after a release without a click',
  async (input) => {
    const { result, unmount } = renderHook(() => useNestedMenuHost());
    const host = document.createElement('div');
    host.append(document.createElement('div'));
    act(() => result.current.mountMenus(host));
    if (input === 'pointer') fireEvent.pointerDown(window);
    else fireEvent.mouseDown(window);
    host.replaceChildren();
    if (input === 'pointer') fireEvent.pointerUp(window);
    else fireEvent.mouseUp(window);

    // A click in the same press still sees the snapshot during dispatch.
    expect(result.current.hadMenuOnPress.current).toBe(true);
    await waitFor(() => expect(result.current.hadMenuOnPress.current).toBe(false));
    unmount();
  }
);

it('keeps the touch snapshot through delayed compatibility mouse events', () => {
  vi.useFakeTimers();
  const { result, unmount } = renderHook(() => useNestedMenuHost());
  try {
    const host = document.createElement('div');
    host.append(document.createElement('div'));
    act(() => result.current.mountMenus(host));
    const touch = (type: string) =>
      fireEvent(
        window,
        Object.assign(new Event(type, { bubbles: true }), { pointerType: 'touch' })
      );
    const releaseWithMenu = () => {
      touch('pointerdown');
      host.replaceChildren();
      touch('pointerup');
    };
    const snapshot = result.current.hadMenuOnPress;
    releaseWithMenu();
    vi.advanceTimersByTime(300);
    fireEvent.mouseDown(window);
    expect(snapshot.current).toBe(true);
    fireEvent.mouseUp(window);
    fireEvent.click(window);
    expect(snapshot.current).toBe(true);
    vi.advanceTimersByTime(0);
    expect(snapshot.current).toBe(false);

    host.append(document.createElement('div'));
    releaseWithMenu();
    expect(snapshot.current).toBe(true);
    touch('pointerdown');
    expect(snapshot.current).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    host.append(document.createElement('div'));
    releaseWithMenu();
    vi.advanceTimersByTime(399);
    expect(snapshot.current).toBe(true);
    vi.advanceTimersByTime(1);
    expect(snapshot.current).toBe(false);
  } finally {
    unmount();
    vi.useRealTimers();
  }
});
