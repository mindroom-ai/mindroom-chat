import React from 'react';
import { act, create } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useVirtualPaginator } from './useVirtualPaginator';
import { createRoomAutomaticFill } from './roomAutomaticFill';

const intersectionState = vi.hoisted(() => ({
  callback: undefined as ((entries: IntersectionObserverEntry[]) => void) | undefined,
}));

vi.mock('../lib/hooks/useIntersectionObserver', () => ({
  useIntersectionObserver: (callback: (entries: IntersectionObserverEntry[]) => void) => {
    intersectionState.callback = callback;
    return {
      observe: vi.fn(),
      unobserve: vi.fn(),
    };
  },
}));

type PaginatorHarnessProps = {
  count?: number;
  limit?: number;
  initialRange?: { start: number; end: number };
  getScrollElement: () => HTMLElement | null;
  getItemElement?: (
    index: number,
    range: {
      start: number;
      end: number;
    }
  ) => HTMLElement | undefined;
  onApi: (paginator: ReturnType<typeof useVirtualPaginator>) => void;
  onRangeChange?: (range: { start: number; end: number }) => void;
  shouldSuppressPagination?: () => boolean;
  deferAutomaticPagination?: (retry: () => boolean) => boolean;
  onEnd?: (back: boolean) => void;
  getPinnedRange?: () => { start: number; end: number } | undefined;
};

function PaginatorHarness({
  count = 100,
  limit = 10,
  initialRange = { start: 10, end: 20 },
  getScrollElement,
  getItemElement,
  onApi,
  onRangeChange,
  shouldSuppressPagination,
  deferAutomaticPagination,
  onEnd,
  getPinnedRange,
}: PaginatorHarnessProps) {
  const [range, setRange] = React.useState(initialRange);
  const paginator = useVirtualPaginator({
    count,
    limit,
    range,
    onRangeChange: (nextRange) => {
      onRangeChange?.(nextRange);
      setRange(nextRange);
    },
    getScrollElement,
    getItemElement: (index: number) => getItemElement?.(index, range),
    shouldSuppressPagination,
    ...{ deferAutomaticPagination },
    onEnd,
    getPinnedRange,
  });

  React.useLayoutEffect(() => {
    onApi(paginator);
  }, [onApi, paginator]);

  return null;
}

const makeRect = (top: number, height: number) => ({
  top,
  bottom: top + height,
  height,
});

describe('useVirtualPaginator', () => {
  it.each([
    { direction: 'B', scrollTop: 100, expected: { start: 0, end: 53 } },
    { direction: 'F', scrollTop: 580, expected: { start: 51, end: 70 } },
  ])(
    'keeps offscreen selected rows while paginating towards $direction',
    ({ direction, scrollTop, expected }) => {
      const anchor = {
        getAttribute: () => direction,
        getBoundingClientRect: () => makeRect(20, 10),
      } as unknown as Element;
      const root = {
        offsetHeight: 100,
        scrollTop,
        getBoundingClientRect: () => makeRect(0, 100),
        querySelector: () => null,
      } as unknown as HTMLElement;
      const onRangeChange = vi.fn();
      let renderer: ReturnType<typeof create>;
      act(() => {
        renderer = create(
          React.createElement(PaginatorHarness, {
            initialRange: { start: 10, end: 60 },
            getScrollElement: () => root,
            getItemElement: (index) =>
              ({
                offsetParent: root,
                offsetTop: index * 10,
                clientHeight: 10,
                getBoundingClientRect: () => makeRect(index * 10 - scrollTop, 10),
              }) as unknown as HTMLElement,
            onApi: () => {},
            onRangeChange,
            getPinnedRange: () => ({ start: 51, end: 53 }),
          })
        );
      });
      act(() =>
        intersectionState.callback?.([
          { target: anchor, isIntersecting: true } as IntersectionObserverEntry,
        ])
      );
      expect(onRangeChange).toHaveBeenCalledWith(expected);
      act(() => renderer.unmount());
    }
  );

  it.each(['disabled', 'cancelled', 'completed', 'absent', 'active'])(
    'dispatches a forward-only intersection with both sentinels visible (%s owner)',
    (state) => {
      const checks: (() => void)[] = [];
      const owner = createRoomAutomaticFill({
        readGeometry: () => 'settled',
        schedule: (check) => checks.push(check),
      });
      if (state === 'disabled') owner.cancel();
      const onEnd = vi.fn();
      const anchor = (direction: string) => ({
        getAttribute: () => direction,
        getBoundingClientRect: () => makeRect(20, 10),
      });
      const back = anchor('B');
      const forward = anchor('F');
      const root = {
        getBoundingClientRect: () => makeRect(0, 100),
        querySelector: (selector: string) => (selector.includes('"B"') ? back : forward),
      } as unknown as HTMLElement;
      let renderer: ReturnType<typeof create>;
      act(() => {
        renderer = create(
          React.createElement(PaginatorHarness, {
            count: 2,
            initialRange: { start: 0, end: 2 },
            getScrollElement: () => root,
            onApi: () => {},
            onEnd,
            deferAutomaticPagination: state === 'absent' ? undefined : owner.defer,
          })
        );
      });
      const callback = intersectionState.callback;
      if (state === 'cancelled') owner.cancel();
      if (state === 'completed') {
        owner.defer(() => false);
        checks.shift()?.();
        checks.shift()?.();
        expect(owner.isActive()).toBe(false);
      }
      act(() => {
        callback?.([
          { target: forward, isIntersecting: true } as unknown as IntersectionObserverEntry,
        ]);
      });
      if (state === 'active') {
        expect(onEnd).not.toHaveBeenCalled();
        act(() => {
          checks.shift()?.();
          checks.shift()?.();
        });
        expect(onEnd.mock.calls).toEqual([[true]]);
      } else expect(onEnd.mock.calls).toEqual([[false]]);
      act(() => renderer.unmount());
    }
  );

  it.each([false, true])(
    'rechecks settled backfill geometry (short history: %s)',
    (shortHistory) => {
      let visible = true;
      let retry: (() => boolean) | undefined;
      let paginator: ReturnType<typeof useVirtualPaginator> | undefined;
      const onEnd = vi.fn();
      const root = {
        offsetTop: 0,
        offsetHeight: 600,
        scrollHeight: 30000,
        scrollTop: 0,
        scrollBy: () => {},
        getBoundingClientRect: () => makeRect(0, 600),
        querySelector: (selector: string) =>
          selector.includes('"B"')
            ? {
                getBoundingClientRect: () => makeRect(visible ? 250 : -30000, 50),
              }
            : null,
      } as unknown as HTMLElement;
      act(() => {
        create(
          React.createElement(PaginatorHarness, {
            count: 208,
            limit: 200,
            initialRange: { start: 200, end: 208 },
            getScrollElement: () => root,
            onEnd,
            getItemElement: () =>
              ({
                offsetTop: 0,
                clientHeight: 50,
                getBoundingClientRect: () => makeRect(0, 50),
              }) as HTMLElement,
            onApi: (api) => {
              paginator = api;
            },
            deferAutomaticPagination: (next) => {
              retry = next;
              return true;
            },
          })
        );
      });
      act(() => {
        paginator?.retryPagination();
      });
      expect(paginator?.getItems()).toHaveLength(208);
      expect(onEnd).not.toHaveBeenCalled();
      visible = shortHistory;
      act(() => {
        retry?.();
      });
      expect(onEnd).toHaveBeenCalledTimes(shortHistory ? 1 : 0);
      // A deliberate retry still paginates, without waiting for automatic fill.
      visible = true;
      act(() => {
        paginator?.retryPagination();
      });
      expect(onEnd).toHaveBeenCalledTimes(shortHistory ? 2 : 1);
    }
  );

  beforeEach(() => {
    intersectionState.callback = undefined;
    vi.unstubAllGlobals();
    vi.stubGlobal('getComputedStyle', () => ({
      scrollPaddingTop: 'auto',
      scrollPaddingBottom: 'auto',
    }));
  });

  it.each([
    { name: 'start below the header', align: 'start', expectedTop: 180 },
    { name: 'center within the usable viewport', align: 'center', expectedTop: 300 },
    { name: 'end above the footer', align: 'end', expectedTop: 420 },
    { name: 'start with an additional offset', align: 'start', offset: 12, expectedTop: 192 },
    { name: 'oversized centered message', align: 'center', height: 320, expectedTop: 180 },
    { name: 'oversized end-aligned message', align: 'end', height: 300, expectedTop: 180 },
    {
      name: 'message covered by the header',
      align: 'center',
      top: 120,
      stopInView: true,
      expectedTop: 300,
    },
    {
      name: 'message covered by the footer',
      align: 'center',
      top: 450,
      stopInView: true,
      expectedTop: 300,
    },
    {
      name: 'visible message at the top edge',
      align: 'center',
      top: 180,
      stopInView: true,
      expectedTop: 180,
      expectedScroll: false,
    },
    {
      name: 'visible message at the bottom edge',
      align: 'center',
      top: 420,
      stopInView: true,
      expectedTop: 420,
      expectedScroll: false,
    },
    {
      name: 'default automatic padding',
      align: 'center',
      paddingTop: 'auto',
      paddingBottom: 'auto',
      expectedTop: 280,
    },
  ])(
    'honors scroll padding for $name',
    ({
      align,
      expectedTop,
      offset,
      height = 40,
      top = 350,
      stopInView = false,
      expectedScroll = true,
      paddingTop = '80px',
      paddingBottom = '40px',
    }) => {
      vi.stubGlobal('getComputedStyle', () => ({
        scrollPaddingTop: paddingTop,
        scrollPaddingBottom: paddingBottom,
      }));
      vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        callback(0);
        return 1;
      });
      let elementTop = top;
      const scrollElement = {
        getBoundingClientRect: () => makeRect(100, 400),
        querySelector: () => null,
        scrollBy: ({ top: delta }: { top: number }) => {
          elementTop -= delta;
        },
      } as unknown as HTMLElement;
      const targetElement = {
        getBoundingClientRect: () => makeRect(elementTop, height),
      } as unknown as HTMLElement;
      let paginator: ReturnType<typeof useVirtualPaginator> | undefined;
      let renderer: ReturnType<typeof create>;
      act(() => {
        renderer = create(
          React.createElement(PaginatorHarness, {
            getScrollElement: () => scrollElement,
            onApi: (api) => {
              paginator = api;
            },
          })
        );
      });

      act(() => {
        expect(
          paginator?.scrollToElement(targetElement, {
            align: align as 'start' | 'center' | 'end',
            offset,
            stopInView,
          })
        ).toBe(expectedScroll);
      });

      expect(elementTop).toBe(expectedTop);
      act(() => renderer.unmount());
    }
  );

  it('retries visible-anchor pagination after suppression is cleared without needing a rerender', () => {
    const suppressRef = { current: true };
    const onRangeChange = vi.fn();
    const scrollElement = {
      offsetTop: 0,
      offsetHeight: 100,
      scrollHeight: 1000,
      scrollTop: 0,
      getBoundingClientRect: () => makeRect(0, 100),
      querySelector: (selector: string) =>
        selector.includes('"F"')
          ? ({
              getBoundingClientRect: () => makeRect(90, 10),
            } as HTMLElement)
          : null,
    } as unknown as HTMLElement;
    let paginator: ReturnType<typeof useVirtualPaginator> | undefined;

    act(() => {
      create(
        React.createElement(PaginatorHarness, {
          getScrollElement: () => scrollElement,
          onApi: (api) => {
            paginator = api;
          },
          onRangeChange,
          shouldSuppressPagination: () => suppressRef.current,
        })
      );
    });

    act(() => {
      paginator?.retryPagination();
    });

    expect(onRangeChange).not.toHaveBeenCalled();

    suppressRef.current = false;

    act(() => {
      paginator?.retryPagination();
    });

    expect(onRangeChange).toHaveBeenCalledWith({
      start: 10,
      end: 30,
    });
  });

  it('uses getBoundingClientRect deltas and a RAF correction in scrollToElement', () => {
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });

    let elementTop = 250;
    let scrollCalls = 0;
    const scrollElement = {
      getBoundingClientRect: () => ({
        ...makeRect(100, 200),
      }),
      scrollBy: vi.fn(({ top }: { top: number }) => {
        scrollCalls += 1;
        if (scrollCalls === 1) {
          elementTop -= top - 10;
          return;
        }
        elementTop -= top;
      }),
    } as unknown as HTMLElement;
    const targetElement = {
      getBoundingClientRect: () => ({
        ...makeRect(elementTop, 20),
      }),
    } as unknown as HTMLElement;
    let paginator: ReturnType<typeof useVirtualPaginator> | undefined;

    act(() => {
      create(
        React.createElement(PaginatorHarness, {
          getScrollElement: () => scrollElement,
          onApi: (api) => {
            paginator = api;
          },
        })
      );
    });

    act(() => {
      expect(
        paginator?.scrollToElement(targetElement, {
          align: 'center',
          behavior: 'instant',
        })
      ).toBe(true);
    });

    expect(scrollElement.scrollBy).toHaveBeenNthCalledWith(1, {
      top: 60,
      behavior: 'instant',
    });
    expect(scrollElement.scrollBy).toHaveBeenNthCalledWith(2, {
      top: 10,
      behavior: 'instant',
    });
  });

  it('skips RAF correction when scrolled to the top boundary', () => {
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });

    // Element is near the top and can't be centered because scrollTop is 0
    const scrollElement = {
      scrollTop: 0,
      scrollHeight: 300,
      clientHeight: 200,
      getBoundingClientRect: () => ({
        ...makeRect(100, 200),
      }),
      scrollBy: vi.fn(),
    } as unknown as HTMLElement;
    const targetElement = {
      getBoundingClientRect: () => ({
        // Element is at top of container — error would be negative (wants to scroll up)
        ...makeRect(110, 20),
      }),
    } as unknown as HTMLElement;
    let paginator: ReturnType<typeof useVirtualPaginator> | undefined;

    act(() => {
      create(
        React.createElement(PaginatorHarness, {
          getScrollElement: () => scrollElement,
          onApi: (api) => {
            paginator = api;
          },
        })
      );
    });

    act(() => {
      paginator?.scrollToElement(targetElement, {
        align: 'center',
        behavior: 'instant',
      });
    });

    // First scrollBy fires with a negative delta (wants to scroll up to center)
    expect(scrollElement.scrollBy).toHaveBeenCalledTimes(1);
    expect(scrollElement.scrollBy).toHaveBeenNthCalledWith(1, {
      top: -80,
      behavior: 'instant',
    });
    // RAF correction should NOT fire because scrollTop=0 and error<0
  });

  it('skips RAF correction when scrolled to the bottom boundary', () => {
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    });

    // Element is near the bottom and can't be centered because scrollTop is at max
    const scrollElement = {
      scrollTop: 100,
      scrollHeight: 300,
      clientHeight: 200,
      getBoundingClientRect: () => ({
        ...makeRect(100, 200),
      }),
      scrollBy: vi.fn(),
    } as unknown as HTMLElement;
    const targetElement = {
      getBoundingClientRect: () => ({
        // Element is at bottom of container — error would be positive (wants to scroll down)
        ...makeRect(280, 20),
      }),
    } as unknown as HTMLElement;
    let paginator: ReturnType<typeof useVirtualPaginator> | undefined;

    act(() => {
      create(
        React.createElement(PaginatorHarness, {
          getScrollElement: () => scrollElement,
          onApi: (api) => {
            paginator = api;
          },
        })
      );
    });

    act(() => {
      paginator?.scrollToElement(targetElement, {
        align: 'center',
        behavior: 'instant',
      });
    });

    // First scrollBy fires with a positive delta (wants to scroll down to center)
    expect(scrollElement.scrollBy).toHaveBeenCalledTimes(1);
    expect(scrollElement.scrollBy).toHaveBeenNthCalledWith(1, {
      top: 90,
      behavior: 'instant',
    });
    // RAF correction should NOT fire because scrollTop=max and error>0
  });

  it('cancels a pending next-frame correction when another scrollToElement runs or on unmount', () => {
    const cancelAnimationFrameMock = vi.fn();
    const queued = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      cancelAnimationFrameMock(id);
      queued.delete(id);
    });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const id = nextId;
      nextId += 1;
      queued.set(id, callback);
      return id;
    });

    const scrollElement = {
      scrollTop: 50,
      scrollHeight: 1000,
      clientHeight: 200,
      getBoundingClientRect: () => makeRect(100, 200),
      scrollBy: vi.fn(),
    } as unknown as HTMLElement;
    const firstTarget = {
      getBoundingClientRect: () => makeRect(250, 20),
    } as unknown as HTMLElement;
    const secondTarget = {
      getBoundingClientRect: () => makeRect(120, 20),
    } as unknown as HTMLElement;
    let paginator: ReturnType<typeof useVirtualPaginator> | undefined;
    let renderer!: ReturnType<typeof create>;

    act(() => {
      renderer = create(
        React.createElement(PaginatorHarness, {
          getScrollElement: () => scrollElement,
          onApi: (api) => {
            paginator = api;
          },
        })
      );
    });

    act(() => {
      paginator?.scrollToElement(firstTarget, { align: 'center', behavior: 'instant' });
      paginator?.scrollToElement(secondTarget, { align: 'center', behavior: 'instant' });
    });

    expect(cancelAnimationFrameMock).toHaveBeenCalledTimes(1);
    expect(cancelAnimationFrameMock).toHaveBeenCalledWith(1);
    expect([...queued.keys()]).toEqual([2]);

    act(() => {
      renderer.unmount();
    });
    expect(cancelAnimationFrameMock).toHaveBeenCalledTimes(2);
    expect(cancelAnimationFrameMock).toHaveBeenLastCalledWith(2);
    expect(queued.size).toBe(0);
  });

  it('preserves the requested focus anchor when retrying pagination after suppression', () => {
    const rangeRef = {
      current: {
        start: 10,
        end: 20,
      },
    };
    const onRangeChange = vi.fn((nextRange: { start: number; end: number }) => {
      rangeRef.current = nextRange;
    });
    const scrollElement = {
      offsetTop: 0,
      offsetHeight: 100,
      scrollHeight: 1000,
      scrollTop: 300,
      getBoundingClientRect: () => makeRect(0, 100),
      querySelector: (selector: string) =>
        rangeRef.current.end === 20 && selector.includes('"F"')
          ? ({
              getBoundingClientRect: () => makeRect(90, 10),
            } as HTMLElement)
          : null,
      scrollBy: vi.fn(),
    } as unknown as HTMLElement;
    const getItemElement = (index: number, range: { start: number; end: number }) => {
      if (index < range.start || index >= range.end) return undefined;

      const offsetTop = (index - range.start) * 20;
      const topBefore = index === 15 ? 200 : 260 + (index - 19) * 20;
      const topAfter = index === 15 ? 120 : 310 + (index - 19) * 20;

      return {
        offsetTop,
        clientHeight: 20,
        getBoundingClientRect: () => makeRect(range.start === 10 ? topBefore : topAfter, 20),
      } as HTMLElement;
    };
    let paginator: ReturnType<typeof useVirtualPaginator> | undefined;

    act(() => {
      create(
        React.createElement(PaginatorHarness, {
          getScrollElement: () => scrollElement,
          getItemElement,
          onApi: (api) => {
            paginator = api;
          },
          onRangeChange,
        })
      );
    });

    act(() => {
      paginator?.retryPagination({
        preserveAnchorIndex: 15,
      });
    });

    expect(onRangeChange).toHaveBeenCalledWith({
      start: 14,
      end: 30,
    });
    expect(scrollElement.scrollBy).toHaveBeenCalledWith({
      top: -80,
      behavior: 'instant',
    });
  });

  it('defers ResizeObserver rechecks to one coalesced macrotask and cancels on unmount', () => {
    vi.useFakeTimers();
    let roCallback: ResizeObserverCallback | undefined;
    const disconnect = vi.fn();
    class StubResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb;
      }
      observe() {}
      unobserve() {}
      disconnect = disconnect;
    }
    vi.stubGlobal('ResizeObserver', StubResizeObserver);
    let backVisible = true;
    const onRangeChange = vi.fn(() => {
      backVisible = false;
    });
    const scrollElement = {
      offsetTop: 0,
      offsetHeight: 100,
      scrollHeight: 1000,
      scrollTop: 0,
      getBoundingClientRect: () => makeRect(0, 100),
      querySelector: () => null,
      scrollBy: vi.fn(),
    } as unknown as HTMLElement;

    let paginator: ReturnType<typeof useVirtualPaginator> | undefined;
    const backAnchor = {
      setAttribute: vi.fn(),
      getBoundingClientRect: () => makeRect(backVisible ? 10 : -50, 10),
    } as unknown as HTMLElement;
    let renderer!: ReturnType<typeof create>;
    try {
      act(() => {
        renderer = create(
          React.createElement(PaginatorHarness, {
            initialRange: { start: 20, end: 30 },
            getScrollElement: () => scrollElement,
            onApi: (api) => {
              paginator = api;
            },
            onRangeChange,
          })
        );
      });
      paginator!.observeBackAnchor(backAnchor);
      expect(roCallback).toBeDefined();

      // Multiple ResizeObserver notifications inside the same pass must not paginate synchronously
      // and must coalesce into a single macrotask recheck.
      act(() => {
        roCallback!([], {} as ResizeObserver);
        roCallback!([], {} as ResizeObserver);
      });
      expect(onRangeChange).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);

      act(() => {
        vi.advanceTimersByTime(0);
      });
      expect(onRangeChange).toHaveBeenCalledTimes(1);

      // Unmounting cancels any pending ResizeObserver macrotask recheck.
      onRangeChange.mockClear();
      backVisible = true;
      act(() => {
        roCallback!([], {} as ResizeObserver);
        expect(vi.getTimerCount()).toBe(1);
        renderer.unmount();
      });
      expect(vi.getTimerCount()).toBe(0);
      act(() => {
        vi.advanceTimersByTime(0);
      });
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(onRangeChange).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});
