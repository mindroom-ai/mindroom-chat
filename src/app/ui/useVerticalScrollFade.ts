import { type RefObject, useLayoutEffect } from 'react';

/** Marks the edges with more rows to show, allowing for rounding and elastic scrolling. */
export const markVerticalOverflow = (element: HTMLElement): void => {
  const { scrollTop, scrollHeight, clientHeight } = element;
  const max = scrollHeight - clientHeight;
  element.toggleAttribute('data-more-start', max > 1 && scrollTop > 1);
  element.toggleAttribute('data-more-end', max > 1 && max - scrollTop > 1);
};

export const useVerticalScrollFade = (
  ref: RefObject<HTMLElement | null>,
  rows: number,
  filter?: string
): void => {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    const mark = () => markVerticalOverflow(element);
    mark();
    element.addEventListener('scroll', mark, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(mark);
    observer?.observe(element);
    Array.from(element.children).forEach((child) => observer?.observe(child));
    return () => {
      element.removeEventListener('scroll', mark);
      observer?.disconnect();
    };
  }, [ref, rows, filter]);
};
