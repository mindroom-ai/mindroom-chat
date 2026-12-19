// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { FilterBarSlot } from './FilterBarSlot';
import { ROOM_AREA_ATTRIBUTE, ROOM_OVERVIEW_HEIGHT } from './styles/threadHeaderInset';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([true, false])('reports the filter slot height (in a room: %s)', (inRoom) => {
  let notifyResize: (() => void) | undefined;
  const disconnect = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        notifyResize = callback;
      }

      observe = vi.fn();
      disconnect = disconnect;
    }
  );
  let height = 56;
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => height);
  const container = document.createElement('div');
  const owner = inRoom ? document.createElement('div') : container;
  if (inRoom) {
    owner.setAttribute(ROOM_AREA_ATTRIBUTE, '');
    owner.append(container);
  }
  const onHeight = vi.fn();
  const { unmount } = render(<FilterBarSlot onHeight={onHeight}>Filters</FilterBarSlot>, {
    container,
  });
  const liveHeight = () => owner.style.getPropertyValue(ROOM_OVERVIEW_HEIGHT);

  expect(onHeight.mock.calls).toEqual([[56]]);
  expect(liveHeight()).toBe('56px');
  height = 72;
  notifyResize?.();
  expect(onHeight.mock.calls).toEqual([[56], [72]]);
  expect(liveHeight()).toBe('72px');
  height = 0;
  notifyResize?.();
  expect(onHeight).toHaveBeenCalledTimes(2);
  expect(liveHeight()).toBe('0px');
  height = 48;
  notifyResize?.();
  unmount();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(liveHeight()).toBe('');
});
