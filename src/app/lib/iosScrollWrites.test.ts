// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IOS_SCROLL_WRITE_DROPPED_EVENT, keepIOSScrollWrites } from './iosScrollWrites';

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_2 like Mac OS X) AppleWebKit/605.1.15';
const DESKTOP = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/142.0.0.0';

/** A scroller whose position the test can also move the way WebKit does, past the page's writes. */
const createScroller = (userAgent: string) => {
  vi.stubGlobal('navigator', { userAgent, platform: '', maxTouchPoints: 0 });
  const element = document.createElement('div');
  let top = 0;
  vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(() => top);
  vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation((next: number) => {
    top = Math.min(next, 5_000);
  });
  element.scrollTo = ((options: ScrollToOptions) => {
    top = Math.min(options.top ?? top, 5_000);
  }) as typeof element.scrollTo;
  keepIOSScrollWrites(element);
  const moveNative = (next: number) => {
    top = next;
  };
  return { element, moveNative };
};

describe('keepIOSScrollWrites', () => {
  let frames: FrameRequestCallback[] = [];
  const nextFrame = () => frames.splice(0).forEach((callback) => callback(0));
  beforeEach(() => {
    frames = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) =>
      frames.push(callback)
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('puts the newest write back when the report of an older one replaces it', () => {
    const { element, moveNative } = createScroller(IPHONE);
    element.scrollTop = 1_000;
    nextFrame();
    element.scrollTo({ top: 1_700 });
    element.scrollTo({ top: 2_300 });
    moveNative(1_000);
    expect(element.scrollTop).toBe(2_300);
    moveNative(1_700);
    expect(element.scrollTop).toBe(2_300);
  });

  it('bases the next write on the newest position, not on the reported one', () => {
    const { element, moveNative } = createScroller(IPHONE);
    element.scrollTop = 1_000;
    nextFrame();
    element.scrollTop = 2_300;
    moveNative(1_000);
    element.scrollTop += 50;
    moveNative(1_000);
    expect(element.scrollTop).toBe(2_350);
  });

  it('keeps a position that the reader or the browser chose', () => {
    const { element, moveNative } = createScroller(IPHONE);
    element.scrollTop = 1_000;
    element.scrollTop = 2_300;
    moveNative(1_001);
    expect(element.scrollTop).toBe(1_001);
    // The report would have arrived before this frame, so reaching the old position is scrolling.
    nextFrame();
    moveNative(1_000);
    expect(element.scrollTop).toBe(1_000);
  });

  it('keeps a write that returns to a replaced or clamped position', () => {
    const { element } = createScroller(IPHONE);
    element.scrollTop = 1_000;
    element.scrollTop = 2_300;
    element.scrollTop = 1_000;
    expect(element.scrollTop).toBe(1_000);
    element.scrollTop = 9_000;
    expect(element.scrollTop).toBe(5_000);
  });

  describe('when a finger lands before iOS applied a write', () => {
    const land = (element: HTMLElement) => {
      const dropped: number[] = [];
      element.addEventListener(IOS_SCROLL_WRITE_DROPPED_EVENT, (event) =>
        dropped.push((event as CustomEvent<number>).detail)
      );
      element.dispatchEvent(new Event('touchstart'));
      return dropped;
    };
    const scrollNative = (element: HTMLElement, moveNative: (top: number) => void, top: number) => {
      moveNative(top);
      element.dispatchEvent(new Event('scroll'));
    };

    it('announces the write that the touch went on from before', () => {
      const { element, moveNative } = createScroller(IPHONE);
      element.scrollTop = 1_000;
      nextFrame();
      nextFrame();
      element.scrollTop = 2_300;
      const dropped = land(element);
      scrollNative(element, moveNative, 2_300);
      nextFrame();
      expect(dropped).toEqual([]);
      scrollNative(element, moveNative, 940);
      expect(dropped).toEqual([1_300]);
      // Moving on from there is scrolling.
      scrollNative(element, moveNative, 800);
      expect(dropped).toEqual([1_300]);
      expect(element.scrollTop).toBe(800);
    });

    it('counts only the writes after the position the touch went on from', () => {
      const { element, moveNative } = createScroller(IPHONE);
      element.scrollTop = 1_000;
      element.scrollTop = 2_300;
      element.scrollTop = 4_000;
      const dropped = land(element);
      nextFrame();
      scrollNative(element, moveNative, 2_250);
      expect(dropped).toEqual([1_700]);
    });

    it('stays quiet when the touch goes on from the newest write', () => {
      const { element, moveNative } = createScroller(IPHONE);
      element.scrollTop = 1_000;
      const dropped = land(element);
      for (let top = 980; top > 0; top -= 20) scrollNative(element, moveNative, top);
      expect(dropped).toEqual([]);
    });

    it('stays quiet when iOS had applied every write before the finger landed', () => {
      const { element, moveNative } = createScroller(IPHONE);
      element.scrollTop = 1_000;
      element.scrollTop = 2_300;
      nextFrame();
      nextFrame();
      const dropped = land(element);
      scrollNative(element, moveNative, 1_000);
      expect(dropped).toEqual([]);
    });
  });

  it('leaves other platforms alone', () => {
    const { element, moveNative } = createScroller(DESKTOP);
    element.scrollTop = 1_000;
    element.scrollTop = 2_300;
    moveNative(1_000);
    expect(element.scrollTop).toBe(1_000);
    expect(Object.hasOwn(element, 'scrollTop')).toBe(false);
  });
});
