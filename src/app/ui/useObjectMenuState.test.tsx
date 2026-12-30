// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useObjectMenuState, type ObjectMenuOpening } from './useObjectMenuState';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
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
