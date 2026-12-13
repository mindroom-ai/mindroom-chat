// @vitest-environment jsdom
import { act, fireEvent, renderHook, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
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
