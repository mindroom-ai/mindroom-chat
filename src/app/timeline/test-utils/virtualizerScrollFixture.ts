import { _resetIOSDetectionForTests, type Virtualizer } from '@tanstack/react-virtual';
import { vi } from 'vitest';

export const scrollGeometry = (getHeight: () => number, initialViewportHeight: number) => {
  const viewport = { height: initialViewportHeight };
  const element = document.createElement('div');
  Object.defineProperties(element, {
    clientWidth: { value: 390 },
    clientHeight: { get: () => viewport.height },
    offsetWidth: { value: 390 },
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
