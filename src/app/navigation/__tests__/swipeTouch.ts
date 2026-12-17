import { act } from '@testing-library/react';
import { vi } from 'vitest';
import { finishSwipeTransitions } from './swipeTransitions';

export const mockSwipeWidth = () =>
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 360, 700));

const dispatchTouch = (target: Element, type: string, timeStamp: number, clientX?: number) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    touches: { value: clientX === undefined ? [] : [{ clientX, clientY: 200, identifier: 0 }] },
    timeStamp: { value: timeStamp },
  });
  target.dispatchEvent(event);
};

export const dragBack = (target: Element, from = 10, to = 200) =>
  act(() => {
    dispatchTouch(target, 'touchstart', 100, from);
    dispatchTouch(target, 'touchmove', 300, to);
  });

export const liftFinger = (target: Element, cancelled = false) =>
  act(() => dispatchTouch(target, cancelled ? 'touchcancel' : 'touchend', 450));

export const finishBack = async () => {
  await act(async () => {
    finishSwipeTransitions();
    await Promise.resolve();
  });
};
