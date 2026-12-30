// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import { createPortal } from 'react-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { installOverlayFocus, observeLayerHost } from '../lib/overlayFocus';
import { useObjectMenuState, type ObjectMenuOpening } from './useObjectMenuState';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('limits observer focus return to the opening’s scope even with a reused opener', async () => {
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  const { container: host } = render(null);
  observeLayerHost(host);
  const { container } = render(null);
  container.id = 'root';
  const uninstall = installOverlayFocus();
  const flush = () => vi.advanceTimersByTimeAsync(1);
  function Menu({ scope }: { scope: string }) {
    const { opening, open, finish, layerRef } = useObjectMenuState(scope);
    return (
      <>
        <button
          type="button"
          onClick={({ currentTarget }) =>
            open({ anchor: currentTarget.getBoundingClientRect(), trigger: currentTarget })
          }
        >
          More
        </button>
        {opening &&
          createPortal(
            <div>
              <div ref={layerRef}>
                <button type="button" onClick={finish}>
                  Action
                </button>
              </div>
            </div>,
            host
          )}
      </>
    );
  }
  try {
    const { getByRole, rerender } = render(<Menu scope="A" />, { container });
    const trigger = getByRole('button', { name: 'More' });
    const openByKey = async () => {
      trigger.focus();
      fireEvent.keyDown(trigger, { key: 'Enter' });
      fireEvent.click(trigger);
      await flush();
      expect(document.activeElement).toBe(host.querySelector('button'));
    };
    await openByKey();
    fireEvent.click(host.querySelector('button')!);
    await flush();
    expect(document.activeElement).toBe(trigger);

    await openByKey();
    rerender(<Menu scope="B" />);
    await Promise.resolve(); // Let the observer queue its return before completing the round trip.
    rerender(<Menu scope="A" />);
    expect(getByRole('button', { name: 'More' })).toBe(trigger);
    await flush();
    expect(document.activeElement).toBe(document.body);
  } finally {
    uninstall();
  }
});

it('invalidates openings and their deferred focus across scope changes', () => {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
  const trigger = render(<button type="button">Opener</button>).getByRole('button');
  const first = { anchor: trigger.getBoundingClientRect(), trigger };
  const next = { ...first };
  const observe = vi.fn<(opening: ObjectMenuOpening | undefined) => void>();
  const restoreFocus = (opener?: HTMLElement) => opener?.focus();
  const { result, rerender, unmount } = renderHook(
    (scope: string) => {
      const state = useObjectMenuState(scope, undefined, restoreFocus);
      observe(state.opening);
      return state;
    },
    { initialProps: 'A' }
  );
  const { open, close, trap } = result.current;
  act(() => open(first));
  expect(result.current.opening).toBe(first);
  observe.mockClear();
  rerender('B');
  expect(observe).toHaveBeenNthCalledWith(1, undefined);
  rerender('A');
  expect(result.current.opening).toBeUndefined();
  act(() => open(next));
  expect(close(first, true)).toBe(false);
  expect(result.current.opening).toBe(next);

  const escape = () => {
    trap.escapeDeactivates(new KeyboardEvent('keydown', { key: 'Escape' }));
  };
  act(escape);
  vi.advanceTimersToNextFrame();
  expect(document.activeElement).toBe(trigger);
  trigger.blur();
  const replaceAndClose = () => {
    open(first);
    close(first);
  };
  for (const invalidate of [() => rerender('B'), () => act(replaceAndClose), unmount]) {
    act(() => open(next));
    act(escape);
    expect(result.current.opening).toBeUndefined();
    invalidate();
    vi.advanceTimersToNextFrame();
    expect(document.activeElement).toBe(document.body);
  }
});
