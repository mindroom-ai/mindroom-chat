// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { isPointInsidePill, setupHud } from './hudPreload';

vi.mock('electron', () => ({ ipcRenderer: { send: vi.fn() } }));

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it('hits the stadium including round caps but excludes the transparent corners', () => {
  const rect = { x: 12, y: 8, width: 90, height: 30 };
  expect(isPointInsidePill(12, 23, rect)).toBe(true);
  expect(isPointInsidePill(102, 23, rect)).toBe(true);
  expect(isPointInsidePill(42, 8, rect)).toBe(true);
  expect(isPointInsidePill(12, 8, rect)).toBe(false);
  expect(isPointInsidePill(101, 36, rect)).toBe(false);
  expect(isPointInsidePill(60, 39, rect)).toBe(false);
});

it('reports changes to intrinsic size and hit-testing, and captures only primary non-button drags', () => {
  const pill = document.createElement('div');
  const button = document.createElement('a');
  const icon = document.createElement('span');
  button.append(icon);
  pill.append(button);
  document.body.append(pill);
  const send = vi.fn();
  let rect = new DOMRect(12, 8, 90.2, 34);
  vi.spyOn(pill, 'getBoundingClientRect').mockImplementation(() => rect);
  const capture = vi.fn();
  pill.setPointerCapture = capture;
  const observe = vi.fn();
  let remeasure: (() => void) | undefined;
  const raf = vi.fn((_callback: FrameRequestCallback) => 1);
  vi.stubGlobal('requestAnimationFrame', raf);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        remeasure = callback;
      }
      observe = observe;
    }
  );
  const pointer = (
    target: EventTarget,
    type: string,
    clientX: number,
    clientY: number,
    opts: PointerEventInit = {}
  ) => {
    const event = new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX,
      clientY,
      pointerId: 1,
      screenX: clientX + window.screenX,
      screenY: clientY + window.screenY,
      ...opts,
    });
    target.dispatchEvent(event);
    return event;
  };

  setupHud(pill, send, true);
  expect(observe).toHaveBeenCalledWith(pill);
  raf.mock.lastCall?.[0](0);
  pointer(window, 'pointermove', 12, 8);
  pointer(window, 'pointermove', 70, 25);
  pointer(window, 'pointermove', 74, 25);
  rect = new DOMRect(12, 8, 58.4, 34);
  remeasure?.();
  remeasure?.();
  pointer(window, 'pointermove', 40, 25);
  document.dispatchEvent(new MouseEvent('mouseleave'));
  expect(send.mock.calls).toEqual([
    ['desktop-hud:size', { width: 91, height: 34 }],
    ['desktop-hud:interactive', true],
    ['desktop-hud:size', { width: 59, height: 34 }],
    ['desktop-hud:interactive', false],
    ['desktop-hud:interactive', true],
    ['desktop-hud:interactive', false],
  ]);

  send.mockClear();
  expect(pointer(icon, 'pointerdown', 40, 25).defaultPrevented).toBe(false);
  expect(pointer(pill, 'pointerdown', 40, 25, { button: 2 }).defaultPrevented).toBe(false);
  expect(capture).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(
    pointer(pill, 'pointerdown', 40, 25, { screenX: 140, screenY: 225 }).defaultPrevented
  ).toBe(true);
  expect(capture).toHaveBeenCalledWith(1);
  expect(pill.classList.contains('dragging')).toBe(true);
  pointer(window, 'pointermove', 41, 25, { screenX: 143, screenY: 225 });
  pointer(window, 'pointermove', 50, 25, { pointerId: 2, screenX: 150, screenY: 225 });
  document.dispatchEvent(new MouseEvent('mouseleave'));
  pointer(window, 'pointermove', 45, 28, { screenX: 145, screenY: 228 });
  pointer(window, 'pointermove', 41, 25, { screenX: 141, screenY: 225 });
  pointer(pill, 'pointercancel', 5, 3);
  pointer(pill, 'lostpointercapture', 5, 3);
  expect(pill.classList.contains('dragging')).toBe(false);
  expect(send.mock.calls).toEqual([
    ['desktop-hud:interactive', true],
    ['desktop-hud:drag-start', { screenX: 140, screenY: 225 }],
    ['desktop-hud:drag-move', { dx: 5, dy: 3 }],
    ['desktop-hud:drag-move', { dx: 1, dy: 0 }],
    ['desktop-hud:drag-end'],
    ['desktop-hud:interactive', false],
  ]);
});
