// @vitest-environment jsdom

import React from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ResizablePanel } from './ResizablePanel';
import { DRAG_NO_SELECT } from '../dragSelection.css';

class TestPointerEvent extends MouseEvent {
  pointerId: number;

  isPrimary: boolean;

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.isPrimary = init.isPrimary ?? true;
  }
}

const panel = (props: Partial<React.ComponentProps<typeof ResizablePanel>> = {}) => (
  <ResizablePanel storageKey="test.width" resizeLabel="Resize" testId="panel" side="end" {...props}>
    <p>content</p>
  </ResizablePanel>
);

/** Both halves of the block, each on its own: the root's attribute and the selectstart listener. */
const blocked = () => ({
  attribute: document.documentElement.hasAttribute(DRAG_NO_SELECT),
  selectstart: !document.body.dispatchEvent(new Event('selectstart', { cancelable: true })),
});
const ON = { attribute: true, selectstart: true };
const OFF = { attribute: false, selectstart: false };

beforeEach(() => {
  vi.stubGlobal('PointerEvent', TestPointerEvent);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}

      disconnect() {}
    }
  );
  Object.assign(HTMLElement.prototype, {
    setPointerCapture: () => undefined,
    hasPointerCapture: () => false,
    releasePointerCapture: () => undefined,
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('a splitter drag', () => {
  it('keeps the page from selecting until the drag ends, however it ends', () => {
    const view = render(panel(), { wrapper: React.StrictMode });
    const handle = () => view.getByRole('separator');
    expect(blocked()).toEqual(OFF);
    const end = (finish: () => void) => {
      fireEvent.pointerDown(handle(), { clientX: 500, button: 0 });
      expect(blocked()).toEqual(ON);
      finish();
      expect(blocked()).toEqual(OFF);
    };
    end(() => fireEvent.pointerUp(handle(), { clientX: 400 }));
    end(() => fireEvent.pointerCancel(handle()));
    end(() => fireEvent.lostPointerCapture(handle()));
    // The page is left with the pointer held, and its end never comes; the panel stays mounted.
    end(() => fireEvent(window, new Event('pagehide')));
    // The panel stops being resizable mid-drag (it fills the room), and goes away mid-drag.
    end(() => view.rerender(panel({ fullWidth: true })));
    view.rerender(panel());
    end(() => view.unmount());
  });

  it('keeps the page from selecting until the last of two drags ends', () => {
    const view = render(
      <>
        {panel({ testId: 'first' })}
        {panel({ testId: 'second', storageKey: 'test.second' })}
      </>,
      { wrapper: React.StrictMode }
    );
    const first = view.getByTestId('first').querySelector('[role="separator"]')!;
    const second = view.getByTestId('second').querySelector('[role="separator"]')!;
    // A mouse and a pen are each primary for their own kind of pointer.
    fireEvent.pointerDown(first, { clientX: 500, button: 0, pointerId: 1 });
    fireEvent.pointerDown(second, { clientX: 500, button: 0, pointerId: 2 });
    fireEvent.pointerUp(first, { pointerId: 1 });
    // A second end of the drag that ended changes nothing.
    fireEvent.lostPointerCapture(first, { pointerId: 1 });
    expect(blocked()).toEqual(ON);
    fireEvent.pointerUp(second, { pointerId: 2 });
    expect(blocked()).toEqual(OFF);
    fireEvent.pointerDown(first, { clientX: 500, button: 0, pointerId: 1 });
    view.unmount();
    expect(blocked()).toEqual(OFF);
  });

  it('commits preview width synchronously during pointermove', () => {
    localStorage.clear();
    const reactGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const prevActEnv = reactGlobal.IS_REACT_ACT_ENVIRONMENT;
    reactGlobal.IS_REACT_ACT_ENVIRONMENT = false;
    const host = document.createElement('div');
    Object.defineProperty(host, 'clientWidth', { configurable: true, value: 1200 });
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      flushSync(() => root.render(panel({ defaultWidth: 320, minContentWidth: 0 })));
      const box = host.querySelector<HTMLElement>('[data-testid="panel"]')!;
      const handle = host.querySelector<HTMLElement>('[role="separator"]')!;
      expect(box.style.width).toBe('320px');

      // Dispatch raw DOM events outside act() so an un-flushed ContinuousEventPriority update
      // would still read 320px synchronously after pointermove returns.
      handle.dispatchEvent(
        new TestPointerEvent('pointerdown', { bubbles: true, clientX: 500, button: 0 })
      );
      handle.dispatchEvent(new TestPointerEvent('pointermove', { bubbles: true, clientX: 440 }));
      expect(box.style.width).toBe('380px');
      handle.dispatchEvent(new TestPointerEvent('pointerup', { bubbles: true, clientX: 440 }));
    } finally {
      flushSync(() => root.unmount());
      host.remove();
      reactGlobal.IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });
});
