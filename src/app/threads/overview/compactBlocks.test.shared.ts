import { act } from '@testing-library/react';
import { vi } from 'vitest';
import { compactViewOf } from './compactCardKeys';
import { ScrollExtentStrut } from './CompactRoomView.css';
import { ColumnExtent } from './CompactThreadColumns.css';

/** Give a shortcut's card and its scrollports overlapping boxes in jsdom. */
export const stubVisibleCompactCard = (card: HTMLElement) => {
  for (const element of [
    card,
    compactViewOf(card),
    card.closest('[data-compact-column-body]'),
    card.closest('[data-compact-columns-board], [data-thread-board]'),
  ]) {
    if (element)
      vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 300));
  }
};

export type CompactLayoutOptions = {
  viewAttr?: string;
  width?: () => number;
  clientHeight?: number;
  gap?: number;
  inset?: () => number;
  endPadding?: () => number;
  clampScrollTop?: boolean;
  cardHeight?: (id: string) => number;
  rowHeight?: (row: HTMLElement) => number;
};

export const tickFrames = (frames: number): void => {
  for (let i = 0; i < frames; i += 1) {
    act(() => {
      vi.advanceTimersByTime(17);
    });
  }
};

export const defaultRowHeight = (row: HTMLElement): number =>
  row.style.display === 'none'
    ? 0
    : Number.parseFloat(row.style.height) || (row.hasAttribute('data-scroll-anchor') ? 100 : 0);

export const clearCompactLayoutOverrides = () => {
  // Element owns these descriptors; stacked layout spies can leave overrides on HTMLElement.
  for (const key of ['clientHeight', 'getBoundingClientRect', 'scrollHeight', 'scrollTop'])
    Reflect.deleteProperty(HTMLElement.prototype, key);
};

export function stubCompactLayout({
  viewAttr = 'data-compact-room-view',
  width = () => 300,
  clientHeight = 300,
  gap = 0,
  inset = () => 0,
  endPadding = () => 0,
  clampScrollTop = false,
  cardHeight,
  rowHeight = (row) => {
    const id = row.dataset.scrollAnchor;
    return cardHeight && id !== undefined ? cardHeight(id) : defaultRowHeight(row);
  },
}: CompactLayoutOptions = {}) {
  let scrollTop = 0;
  let observers = 0;
  const callbacks = new Set<() => void>();
  const isView = (el: Element | null | undefined) => !!el?.hasAttribute(viewAttr);
  const extent = () =>
    [
      ...document.querySelectorAll<HTMLElement>('[data-scroll-anchor], [data-compact-spacer]'),
    ].reduce((sum, row) => sum + rowHeight(row), 0);
  const scrollExtent = (view: HTMLElement) => {
    const strut = view.querySelector<HTMLElement>(`.${ScrollExtentStrut}`);
    return inset() + Math.max(extent() + endPadding(), strut ? defaultRowHeight(strut) : 0);
  };

  vi.stubGlobal(
    'ResizeObserver',
    class {
      private cb: () => void;
      observe = vi.fn();
      unobserve = vi.fn();
      constructor(cb: () => void) {
        observers += 1;
        this.cb = cb;
        callbacks.add(cb);
      }
      disconnect = () => void callbacks.delete(this.cb);
    }
  );
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(clientHeight);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function rect(
    this: HTMLElement
  ) {
    const w = width();
    if (w === 0) return new DOMRect();
    if (isView(this)) return new DOMRect(0, 0, w, clientHeight);
    const offset = clampScrollTop
      ? scrollTop
      : (this.closest<HTMLElement>(`[${viewAttr}]`)?.scrollTop ?? 0);
    if (isView(this.parentElement)) return new DOMRect(0, inset() - offset, w, extent());
    const blockStart = inset() - offset;
    if (this.classList.contains(ScrollExtentStrut))
      return new DOMRect(0, blockStart, 1, defaultRowHeight(this));
    let top = blockStart;
    for (
      let row = this.previousElementSibling;
      row instanceof HTMLElement;
      row = row.previousElementSibling
    )
      if (row.style.display !== 'none' && !row.classList.contains(ScrollExtentStrut))
        top += rowHeight(row) + gap;
    return new DOMRect(0, top, w, this.style.display === 'none' ? 0 : rowHeight(this));
  });
  if (clampScrollTop) {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function height(
      this: HTMLElement
    ) {
      return scrollExtent(this);
    });
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(() => scrollTop);
    vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function setTop(
      this: HTMLElement,
      value: number
    ) {
      scrollTop = Math.min(Math.max(0, value), Math.max(0, scrollExtent(this) - clientHeight));
    });
  }
  return {
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(value: number) {
      scrollTop = value;
    },
    get observers() {
      return observers;
    },
    extent,
    resize: () => [...callbacks].forEach((cb) => cb()),
    scroll: (view: HTMLElement, top: number) =>
      act(() => {
        if (clampScrollTop) scrollTop = top;
        else view.scrollTop = top;
        view.dispatchEvent(new Event('scroll'));
      }),
  };
}

/** A native Columns viewport with synthetic measured cards. jsdom does not lay out scroll boxes. */
export function stubColumnLayout(height = 500) {
  const isBody = (node: HTMLElement) => node.hasAttribute('data-compact-column-body');
  const viewport = function viewport(this: HTMLElement) {
    return isBody(this) ? height : 0;
  };
  const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
    this: HTMLElement
  ) {
    return isBody(this) ? 320 : 0;
  });
  const offset = vi
    .spyOn(HTMLElement.prototype, 'offsetHeight', 'get')
    .mockImplementation(viewport);
  const client = vi
    .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
    .mockImplementation(viewport);
  const extent = vi
    .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
    .mockImplementation(function (this: HTMLElement) {
      const size = this.querySelector<HTMLElement>(`.${ColumnExtent}`)?.style.height;
      return Math.max(this.clientHeight, Number.parseFloat(size ?? '') || 0);
    });
  const prototype = HTMLElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'scrollTo');
  Object.defineProperty(prototype, 'scrollTo', {
    configurable: true,
    value(this: HTMLElement, { top }: ScrollToOptions) {
      if (top !== undefined)
        this.scrollTop = Math.max(0, Math.min(top, this.scrollHeight - height));
    },
  });
  return () => {
    if (descriptor) Object.defineProperty(prototype, 'scrollTo', descriptor);
    else Reflect.deleteProperty(prototype, 'scrollTo');
    [width, offset, client, extent].forEach((mock) => mock.mockRestore());
  };
}
