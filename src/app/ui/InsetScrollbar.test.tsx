// @vitest-environment jsdom
import { Activity, act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InsetScrollbar } from './InsetScrollbar';

describe('InsetScrollbar', () => {
  let host: HTMLDivElement;
  let root: Root;
  let scroll: HTMLDivElement;
  let track: HTMLDivElement;
  let thumb: HTMLDivElement;
  let resize: () => void;
  let frame: FrameRequestCallback | undefined;
  let trackHeight: number;
  let viewportHeight: number;
  let contentHeight: number;
  let scrollRef = createRef<HTMLDivElement>();
  let contentRef = createRef<HTMLDivElement>();
  const disconnect = vi.fn();
  const mountBar = (
    beforeEnd?: () => void,
    beforeDragEnd?: () => void,
    mode: 'visible' | 'hidden' = 'visible'
  ) =>
    act(() =>
      root.render(
        <Activity mode={mode}>
          <div ref={scrollRef}>
            <div ref={contentRef} />
            <InsetScrollbar
              scrollRef={scrollRef}
              contentRef={contentRef}
              label="Messages"
              className="placement"
              beforeEnd={beforeEnd}
              beforeDragEnd={beforeDragEnd}
            />
          </div>
        </Activity>
      )
    );

  const flush = () => {
    const pending = frame;
    frame = undefined;
    pending?.(0);
  };
  const key = (value: string, options: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', {
      key: value,
      bubbles: true,
      cancelable: true,
      ...options,
    });
    track.dispatchEvent(event);
    return event;
  };
  const pointerAt = (type: string, clientY: number, target: HTMLElement = track) => {
    const event = new MouseEvent(type, { button: 0, clientY, bubbles: true, cancelable: true });
    Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 1 } });
    target.dispatchEvent(event);
  };
  const capturePointer = () => {
    track.setPointerCapture = vi.fn();
    track.hasPointerCapture = vi.fn(() => false);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'requestAnimationFrame',
      vi.fn((callback: FrameRequestCallback) => {
        frame = callback;
        return 1;
      })
    );
    vi.stubGlobal(
      'cancelAnimationFrame',
      vi.fn(() => {
        frame = undefined;
      })
    );
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback;
        }

        observe() {}

        disconnect = disconnect;
      }
    );
    trackHeight = 300;
    viewportHeight = 500;
    contentHeight = 1500;
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function getHeight(
      this: HTMLElement
    ) {
      return this.getAttribute('role') === 'scrollbar' ? trackHeight : viewportHeight;
    });
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => contentHeight);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    scrollRef = createRef<HTMLDivElement>();
    contentRef = createRef<HTMLDivElement>();
    mountBar();
    scroll = scrollRef.current!;
    track = host.querySelector('[role="scrollbar"]')!;
    thumb = track.firstElementChild as HTMLDivElement;
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    disconnect.mockClear();
  });

  it('tracks native scrolling, clamps overscroll, and coalesces scroll events', () => {
    expect(track.getAttribute('aria-controls')).toBe(scroll.id);
    expect(track.getAttribute('aria-valuemax')).toBe('1000');
    scroll.scrollTop = 500;
    scroll.dispatchEvent(new Event('scroll'));
    scroll.dispatchEvent(new Event('scroll'));
    expect(requestAnimationFrame).toHaveBeenCalledTimes(1);
    flush();
    expect(track.getAttribute('aria-valuenow')).toBe('500');
    expect(track.dataset.active).toBe('true');
    scroll.scrollTop = -30;
    scroll.dispatchEvent(new Event('scroll'));
    flush();
    expect(thumb.style.transform).toBe('translateY(0px)');
    expect(track.getAttribute('aria-valuenow')).toBe('0');
    scroll.scrollTop = 1200;
    scroll.dispatchEvent(new Event('scroll'));
    flush();
    expect(track.getAttribute('aria-valuenow')).toBe('1000');
    vi.advanceTimersByTime(900);
    expect(track.dataset.active).toBe('false');
  });

  it('does not keep the revealed thumb active when React Activity hides and restores the scrollbar', () => {
    key('Home');
    expect(scroll.scrollTop).toBe(0);
    expect(track.dataset.active).toBe('true');

    mountBar(undefined, undefined, 'hidden');
    vi.advanceTimersByTime(900);
    mountBar();

    expect(host.querySelector('[role="scrollbar"]')).toBe(track);
    expect(scroll.scrollTop).toBe(0);
    expect(track.dataset.active).toBe('false');
  });

  it('hides when content fits and recovers after content or control resizing', () => {
    contentHeight = 500;
    resize();
    flush();
    expect(track.dataset.overflow).toBe('false');
    trackHeight = 0;
    resize();
    flush();
    expect(thumb.style.height).toBe('0px');
    contentHeight = 2000;
    trackHeight = 400;
    resize();
    flush();
    expect(track.dataset.overflow).toBe('true');
    expect(track.getAttribute('aria-valuemax')).toBe('1500');
    const previousHeight = Number.parseFloat(thumb.style.height);
    trackHeight = 200;
    resize();
    flush();
    expect(Number.parseFloat(thumb.style.height)).toBeLessThan(previousHeight);
  });

  it('supports keyboard navigation and preserves ancestor user-intent listeners', () => {
    const intent = vi.fn();
    scroll.addEventListener('keydown', intent);
    expect(key('End').defaultPrevented).toBe(true);
    expect(scroll.scrollTop).toBe(1000);
    key('PageUp');
    expect(scroll.scrollTop).toBe(700);
    key('ArrowUp');
    expect(scroll.scrollTop).toBe(660);
    key('ArrowDown');
    expect(scroll.scrollTop).toBe(700);
    key('Home');
    expect(scroll.scrollTop).toBe(0);
    key('PageDown');
    expect(scroll.scrollTop).toBe(300);
    expect(intent).toHaveBeenCalledTimes(6);
    expect(key('End', { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(key('Escape').defaultPrevented).toBe(false);
    expect(scroll.scrollTop).toBe(300);
  });

  it('prepares keyboard End and preserves an active drag across prop changes', () => {
    let measured = 2100;
    const beforeEnd = vi.fn(() => {
      contentHeight = measured;
    });
    mountBar(beforeEnd);
    key('PageDown');
    key('Home');
    expect(beforeEnd).not.toHaveBeenCalled();
    key('End');
    expect(beforeEnd).toHaveBeenCalledTimes(1);
    expect(scroll.scrollTop).toBe(1600);
    key('End', { ctrlKey: true });
    expect(beforeEnd).toHaveBeenCalledTimes(1);
    key('ArrowUp');
    expect(scroll.scrollTop).toBe(1560);
    key('Home');
    expect(scroll.scrollTop).toBe(0);
    measured = 1100;
    key('End');
    expect(scroll.scrollTop).toBe(600);
    expect(beforeEnd).toHaveBeenCalledTimes(2);
    key('ArrowUp');
    expect(scroll.scrollTop).toBe(560);
    key('Home');
    expect(scroll.scrollTop).toBe(0);

    mountBar();
    capturePointer();
    const blocked = () => document.documentElement.hasAttribute('data-drag-no-select');
    pointerAt('pointerdown', 100);
    const pressed = scroll.scrollTop;
    mountBar(() => {});
    expect(blocked()).toBe(true);
    pointerAt('pointermove', 200);
    expect(scroll.scrollTop).toBeGreaterThan(pressed);
    pointerAt('pointerup', 200);
    expect(blocked()).toBe(false);
  });

  it.each([false, true])('keeps live thumb travel with keyboard End preparation %s', (prepare) => {
    const beforeEnd = vi.fn();
    mountBar(prepare ? beforeEnd : undefined);
    contentHeight = 1400;
    resize();
    flush();
    capturePointer();
    pointerAt('pointerdown', 20, thumb);
    pointerAt('pointermove', 120);
    expect(scroll.scrollTop).toBe(400);

    contentHeight = 1100;
    resize();
    flush();
    expect(thumb.style.height).toBe('100px');
    pointerAt('pointermove', 120);
    expect(scroll.scrollTop).toBe(300);
    scroll.dispatchEvent(new Event('scroll'));
    flush();
    expect(thumb.style.transform).toBe('translateY(100px)');
    pointerAt('pointermove', 300);
    pointerAt('pointerup', 300);
    expect(beforeEnd).not.toHaveBeenCalled();
    expect(scroll.scrollTop).toBe(600);
    key('End');
    expect(beforeEnd).toHaveBeenCalledTimes(Number(prepare));
  });

  it.each([
    { input: 'thumb', measured: 2000 },
    { input: 'track', measured: 2000 },
    { input: 'thumb', measured: 1100 },
  ])('prepares a $input gesture to the measured end ($measured px)', ({ input, measured }) => {
    contentHeight = 1400;
    resize();
    flush();
    let beforeJump = input === 'thumb' ? 400 : 0;
    const prepare = () => {
      expect(scroll.scrollTop).toBe(beforeJump);
      contentHeight = measured;
    };
    const beforeDragEnd = vi.fn(prepare);
    mountBar(undefined, beforeDragEnd);
    capturePointer();

    const endY = input === 'thumb' ? 245 : 300;
    if (input === 'thumb') {
      // With a 75 px thumb grabbed 20 px from its top, the travel ends at y = 245.
      pointerAt('pointerdown', 20, thumb);
      pointerAt('pointermove', 120);
      expect(scroll.scrollTop).toBe(400);
      expect(beforeDragEnd).not.toHaveBeenCalled();
      pointerAt('pointermove', endY);
    } else {
      pointerAt('pointerdown', endY);
    }
    const maximum = measured - scroll.clientHeight;
    expect(scroll.scrollTop).toBe(maximum);
    pointerAt('pointermove', endY);
    expect(beforeDragEnd).toHaveBeenCalledOnce();
    resize();
    flush();
    expect(track.getAttribute('aria-valuemax')).toBe(String(maximum));
    expect(thumb.style.height).toBe('75px');
    expect(thumb.style.transform).toBe('translateY(225px)');

    if (input === 'thumb') {
      pointerAt('pointermove', endY - 1);
      expect(scroll.scrollTop).toBeCloseTo((224 / 225) * maximum);
      scroll.dispatchEvent(new Event('scroll'));
      flush();
      expect(thumb.style.transform).toBe('translateY(224px)');
    }
    pointerAt('pointermove', 0);
    expect(scroll.scrollTop).toBe(0);
    expect(beforeDragEnd).toHaveBeenCalledOnce();

    const latest = vi.fn(prepare);
    mountBar(undefined, latest);
    beforeJump = 0;
    pointerAt('pointermove', endY);
    expect(scroll.scrollTop).toBe(maximum);
    pointerAt('pointermove', endY);
    expect(beforeDragEnd).toHaveBeenCalledOnce();
    expect(latest).toHaveBeenCalledOnce();
    scroll.dispatchEvent(new Event('scroll'));
    flush();
    pointerAt('pointerup', endY);
    expect(scroll.scrollTop).toBe(maximum);
    flush();
    const liveHeight = 90_000 / (maximum + 300);
    expect(Number.parseFloat(thumb.style.height)).toBeCloseTo(liveHeight);
    expect(thumb.style.transform).toBe(`translateY(${300 - liveHeight}px)`);
    contentHeight += 100;
    resize();
    flush();
    expect(scroll.scrollTop).toBe(maximum);
  });

  it.each(['pointerup', 'pagehide'])('paints the projected drag request until %s', (end) => {
    mountBar(undefined, vi.fn());
    capturePointer();
    contentHeight = 1400;
    resize();
    flush();
    pointerAt('pointerdown', 20, thumb);
    pointerAt('pointermove', 120);
    flush();
    const requestedPaint = 'translateY(100px)';
    // The pointer command can paint without a native scroll event.
    expect.soft(thumb.style.transform).toBe(requestedPaint);

    for (const height of [1700, 1100]) {
      contentHeight = height;
      resize();
      flush();
      expect(scroll.scrollTop).toBe(400);
      expect(track.getAttribute('aria-valuemax')).toBe(String(height - viewportHeight));
      expect(track.getAttribute('aria-valuenow')).toBe('400');
      expect.soft(thumb.style.transform).toBe(requestedPaint);
    }

    if (end === 'pagehide') window.dispatchEvent(new Event(end));
    else pointerAt(end, 120);
    flush();
    expect(scroll.scrollTop).toBe(400);
    expect(thumb.style.height).toBe('100px');
    expect(Number.parseFloat(thumb.style.transform.slice('translateY('.length))).toBeCloseTo(
      (400 / 600) * 200
    );
  });

  it.each([
    { measured: 1700, direction: -1, perPixel: 4 },
    { measured: 1100, direction: 1, perPixel: 1.6 },
  ])(
    'keeps projected movement continuous after measuring $measured px',
    ({ measured, direction, perPixel }) => {
      const beforeDragEnd = vi.fn();
      mountBar(undefined, beforeDragEnd);
      capturePointer();
      contentHeight = 1400;
      resize();
      flush();
      pointerAt('pointerdown', 20, thumb);
      pointerAt('pointermove', 120);
      expect(scroll.scrollTop).toBe(400);

      contentHeight = measured;
      resize();
      flush();
      expect(scroll.scrollTop).toBe(400);
      pointerAt('pointermove', 120);
      expect.soft(scroll.scrollTop).toBe(400);
      for (let distance = 1; distance <= 5; distance++) {
        pointerAt('pointermove', 120 + direction * distance);
        expect.soft(scroll.scrollTop).toBeCloseTo(400 + direction * distance * perPixel);
      }
      pointerAt('pointermove', 120);
      expect.soft(scroll.scrollTop).toBe(400);
      expect(beforeDragEnd).not.toHaveBeenCalled();

      const maximum = measured - viewportHeight;
      pointerAt('pointermove', 245);
      expect(scroll.scrollTop).toBe(maximum);
      expect(beforeDragEnd).toHaveBeenCalledOnce();
      pointerAt('pointermove', 20);
      expect(scroll.scrollTop).toBe(0);
      pointerAt('pointermove', 120);
      expect.soft(scroll.scrollTop).toBe(400);
      pointerAt('pointerup', 120);
      flush();
      const liveTravel = trackHeight - (trackHeight * trackHeight) / (maximum + trackHeight);
      expect(Number.parseFloat(thumb.style.transform.slice('translateY('.length))).toBeCloseTo(
        (400 / maximum) * liveTravel
      );
    }
  );

  it('reattains the projected bottom on pointer input after the extent grows', () => {
    const beforeDragEnd = vi.fn();
    mountBar(undefined, beforeDragEnd);
    capturePointer();
    contentHeight = 1400;
    resize();
    flush();
    pointerAt('pointerdown', 20, thumb);
    pointerAt('pointermove', 245);
    expect(scroll.scrollTop).toBe(900);

    contentHeight = 1700;
    resize();
    flush();
    expect(scroll.scrollTop).toBe(900);
    pointerAt('pointermove', 246);
    expect.soft(scroll.scrollTop).toBe(1200);
    expect(beforeDragEnd).toHaveBeenCalledOnce();
    pointerAt('pointermove', 244);
    expect(scroll.scrollTop).toBeCloseTo((224 / 225) * 1200);
    pointerAt('pointerup', 244);
  });

  it('keeps an opted-in thumb draggable when its track shrinks mid-drag', () => {
    const beforeDragEnd = vi.fn();
    mountBar(undefined, beforeDragEnd);
    capturePointer();
    contentHeight = 800;
    viewportHeight = 700;
    trackHeight = 600;
    resize();
    flush();
    pointerAt('pointerdown', 50, thumb);

    viewportHeight = 550;
    trackHeight = 450;
    resize();
    flush();
    expect(track.dataset.overflow).toBe('true');
    expect(Number.parseFloat(thumb.style.height)).toBeLessThan(trackHeight);
    pointerAt('pointermove', 450);
    expect(beforeDragEnd).toHaveBeenCalledOnce();
    expect(scroll.scrollTop).toBe(250);
    pointerAt('pointerup', 450);
  });

  it.each([0, -1] as const)('preserves composite focus when tabIndex is %s', (tabIndex) => {
    const scrollRef = createRef<HTMLDivElement>();
    const contentRef = createRef<HTMLDivElement>();
    act(() =>
      root.render(
        <div ref={scrollRef}>
          <input aria-label="Search" />
          <div ref={contentRef} />
          <InsetScrollbar
            scrollRef={scrollRef}
            contentRef={contentRef}
            label="Options"
            className="placement"
            tabIndex={tabIndex}
          />
        </div>
      )
    );
    const input = host.querySelector('input')!;
    const bar = host.querySelector<HTMLElement>('[role="scrollbar"]')!;
    bar.setPointerCapture = vi.fn();
    input.focus();
    const event = new MouseEvent('pointerdown', {
      button: 0,
      clientY: 180,
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 1 } });
    bar.dispatchEvent(event);
    expect(scrollRef.current!.scrollTop).toBeGreaterThan(0);
    expect(document.activeElement).toBe(tabIndex === -1 ? input : bar);
  });

  it.each(['pointerup', 'pointercancel', 'lostpointercapture', 'unmount'])(
    'keeps the page from selecting text while a drag runs, until %s',
    (end) => {
      track.setPointerCapture = vi.fn();
      track.hasPointerCapture = vi.fn(() => false);
      const pointer = (type: string) => {
        const event = new MouseEvent(type, { button: 0, bubbles: true, cancelable: true });
        Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 1 } });
        track.dispatchEvent(event);
        return event;
      };
      const blocked = () => document.documentElement.hasAttribute('data-drag-no-select');
      expect(pointer('pointerdown').defaultPrevented).toBe(true);
      expect(blocked()).toBe(true);
      const selectStart = new Event('selectstart', { bubbles: true, cancelable: true });
      scroll.dispatchEvent(selectStart);
      expect(selectStart.defaultPrevented).toBe(true);
      if (end === 'unmount') act(() => root.render(null));
      else pointer(end);
      expect(blocked()).toBe(false);
      const after = new Event('selectstart', { bubbles: true, cancelable: true });
      document.body.dispatchEvent(after);
      expect(after.defaultPrevented).toBe(false);
    }
  );

  it('ends a drag when the page is left mid-drag, and takes the next press', () => {
    const blocked = () => document.documentElement.hasAttribute('data-drag-no-select');
    const pointer = (type: string) => {
      const event = new MouseEvent(type, { button: 0, bubbles: true, cancelable: true });
      Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 1 } });
      track.dispatchEvent(event);
    };
    track.setPointerCapture = vi.fn();
    track.hasPointerCapture = vi.fn(() => false);
    pointer('pointerdown');
    // Back with the mouse held: the page comes back from the cache without the drag's end.
    window.dispatchEvent(new Event('pagehide'));
    expect(blocked()).toBe(false);
    pointer('pointerdown');
    expect(blocked()).toBe(true);
    pointer('pointerup');
    expect(blocked()).toBe(false);
  });

  it('takes one drag at a time, and no hold without the pointer capture', () => {
    const blocked = () => document.documentElement.hasAttribute('data-drag-no-select');
    const pointer = (type: string, pointerId: number) => {
      const event = new MouseEvent(type, { button: 0, bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        isPrimary: { value: true },
        pointerId: { value: pointerId },
      });
      track.dispatchEvent(event);
    };
    track.setPointerCapture = vi.fn(() => {
      throw new DOMException('No active pointer', 'NotFoundError');
    });
    const thrown = vi.fn((event: ErrorEvent) => event.preventDefault());
    window.addEventListener('error', thrown);
    pointer('pointerdown', 1);
    window.removeEventListener('error', thrown);
    expect(thrown).toHaveBeenCalledOnce();
    expect(blocked()).toBe(false);
    track.setPointerCapture = vi.fn();
    track.hasPointerCapture = vi.fn(() => false);
    // A mouse and a pen are each primary for their own kind of pointer.
    pointer('pointerdown', 1);
    pointer('pointerdown', 2);
    pointer('pointerup', 2);
    expect(blocked()).toBe(true);
    pointer('pointerup', 1);
    expect(blocked()).toBe(false);
  });

  it('cleans up observers, scheduled work, and event listeners when unmounted', () => {
    scroll.dispatchEvent(new Event('scroll'));
    expect(frame).toBeDefined();
    act(() => root.render(null));
    expect(disconnect).toHaveBeenCalledOnce();
    expect(frame).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    expect(scroll.id).toBe('');
    vi.mocked(requestAnimationFrame).mockClear();
    scroll.dispatchEvent(new Event('scroll'));
    expect(requestAnimationFrame).not.toHaveBeenCalled();
  });

  it('skips DOM attribute and style writes when resize leaves scroll geometry unchanged', () => {
    const setAttribute = vi.spyOn(track, 'setAttribute');
    const setHeight = vi.spyOn(thumb.style, 'height', 'set');
    const setTransform = vi.spyOn(thumb.style, 'transform', 'set');

    resize();
    flush();

    expect(setAttribute).not.toHaveBeenCalled();
    expect(setHeight).not.toHaveBeenCalled();
    expect(setTransform).not.toHaveBeenCalled();

    contentHeight = 2000;
    resize();
    flush();

    expect(setAttribute).toHaveBeenCalledWith('aria-valuemax', '1500');
    expect(setHeight).toHaveBeenCalledTimes(1);
    expect(setTransform).not.toHaveBeenCalled();
  });

  it('does not rewrite data-active on repeated scroll events while already active', () => {
    const setAttribute = vi.spyOn(track, 'setAttribute');
    scroll.dispatchEvent(new Event('scroll'));
    expect(track.dataset.active).toBe('true');
    setAttribute.mockClear();
    scroll.dispatchEvent(new Event('scroll'));
    scroll.dispatchEvent(new Event('scroll'));
    expect(setAttribute).not.toHaveBeenCalledWith('data-active', 'true');
  });
});
