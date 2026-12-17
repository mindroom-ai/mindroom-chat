import { _resetIOSDetectionForTests, type Virtualizer } from '@tanstack/react-virtual';
import { vi } from 'vitest';

export const scrollGeometry = (getHeight: () => number, initialViewportHeight: number) => {
  const viewport = { height: initialViewportHeight, width: 390 };
  const element = document.createElement('div');
  Object.defineProperties(element, {
    clientWidth: { get: () => Math.round(viewport.width) },
    clientHeight: { get: () => viewport.height },
    offsetWidth: { get: () => Math.round(viewport.width) },
    offsetHeight: { get: () => viewport.height },
    scrollHeight: { get: () => (viewport.height > 0 ? Math.max(viewport.height, getHeight()) : 0) },
  });
  const scrollTo = vi.fn((options?: ScrollToOptions | number) => {
    if (typeof options === 'object' && options.top !== undefined && options.behavior !== 'smooth') {
      element.scrollTop = Math.max(
        0,
        Math.min(options.top, element.scrollHeight - element.clientHeight)
      );
    }
  });
  element.scrollTo = scrollTo;
  document.body.appendChild(element);
  const writes = () => scrollTo.mock.calls.map(([options]) => (options as ScrollToOptions).top);
  return { element, viewport, scrollTo, writes };
};

export const scrollInternals = (v: Virtualizer<HTMLDivElement, Element>) =>
  v as unknown as {
    _clampedAdjustment: { target: number; maxAtWrite: number } | null;
    _trailing: number;
    _readElementOffset: () => number | null;
    _retryClampedAdjustment: () => void;
    applyScrollAdjustment: (delta: number) => void;
    pendingWrite: unknown;
  };

export const visualTopOf = (
  v: Virtualizer<HTMLDivElement, Element>,
  el: HTMLElement,
  index: number
) => v.getVirtualItems().find((item) => item.index === index)!.start - el.scrollTop;

export const appendMeasuredRow = (el: HTMLElement, index: number, height: number) => {
  const node = document.createElement('div');
  node.dataset.index = String(index);
  Object.defineProperty(node, 'offsetHeight', { value: height, configurable: true });
  el.appendChild(node);
  return node;
};

export const stubUserAgent = (userAgent: string, platform: string, maxTouchPoints: number) => {
  Object.defineProperty(navigator, 'userAgent', { value: userAgent, configurable: true });
  Object.defineProperty(navigator, 'platform', { value: platform, configurable: true });
  Object.defineProperty(navigator, 'maxTouchPoints', {
    value: maxTouchPoints,
    configurable: true,
  });
  _resetIOSDetectionForTests();
};

export const domRect = (top: number, height: number, width = 390): DOMRect => ({
  top,
  bottom: top + height,
  left: 0,
  right: width,
  width,
  height,
  x: 0,
  y: top,
  toJSON: () => ({}),
});

type ObservedResize = {
  callback: ResizeObserverCallback;
  targets: Set<Element>;
};

export const installControllableResizeObserver = () => {
  const instances: ObservedResize[] = [];
  class StubResizeObserver {
    private readonly record: ObservedResize;
    constructor(callback: ResizeObserverCallback) {
      this.record = { callback, targets: new Set() };
      instances.push(this.record);
    }
    observe(target: Element) {
      this.record.targets.add(target);
    }
    unobserve(target: Element) {
      this.record.targets.delete(target);
    }
    disconnect() {
      this.record.targets.clear();
    }
  }
  vi.stubGlobal('ResizeObserver', StubResizeObserver);
  const fireRowBatch = (entries: { target: Element; height: number }[]) => {
    const observer = instances.find((inst) => entries.every((e) => inst.targets.has(e.target)));
    if (!observer) throw new Error('No ResizeObserver observing batch targets');
    const roEntries = entries.map(({ target, height }) => {
      Object.defineProperty(target, 'offsetHeight', { value: height, configurable: true });
      target.getBoundingClientRect = () => domRect(0, height);
      return {
        target,
        borderBoxSize: [{ blockSize: height, inlineSize: 390 }],
        contentRect: { height, width: 390 },
      } as unknown as ResizeObserverEntry;
    });
    observer.callback(roEntries, observer as unknown as ResizeObserver);
  };
  const fireElementResize = (target: Element, width: number, height: number) => {
    const matching = instances.filter((inst) => inst.targets.has(target));
    if (matching.length === 0) throw new Error('No ResizeObserver observing target');
    const entry = {
      target,
      borderBoxSize: [{ blockSize: height, inlineSize: width }],
      contentRect: { height, width },
    } as unknown as ResizeObserverEntry;
    matching.forEach((observer) =>
      observer.callback([entry], observer as unknown as ResizeObserver)
    );
  };
  return { instances, fireRowBatch, fireElementResize };
};
