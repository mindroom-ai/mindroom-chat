// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PageScroll } from './PageScroll';

afterEach(cleanup);

it('puts custom attributes, class and key handling on the scroll viewport', () => {
  const onKeyDown = vi.fn();
  render(
    <PageScroll
      viewportClassName="custom-viewport"
      viewportProps={{
        id: 'attachment-panel',
        role: 'tabpanel',
        'aria-labelledby': 'attachment-tab',
        tabIndex: 0,
        onKeyDown,
      }}
    />
  );

  const viewport = screen.getByRole('tabpanel');
  expect(viewport.getAttribute('data-y-scrollbar-width')).toBe('0');
  expect(viewport.classList.contains('custom-viewport')).toBe(true);
  expect(viewport.id).toBe('attachment-panel');
  expect(viewport.getAttribute('aria-labelledby')).toBe('attachment-tab');
  expect(viewport.tabIndex).toBe(0);
  fireEvent.keyDown(viewport, { key: 'ArrowDown' });
  expect(onKeyDown).toHaveBeenCalledOnce();
});

it('only skips the scrollbar in the tab order when the viewport is a tab stop by default', () => {
  const { rerender } = render(<PageScroll />);
  const scrollbar = screen.getByRole('scrollbar');
  expect(scrollbar.tabIndex).toBe(0);

  rerender(<PageScroll viewportProps={{ tabIndex: 0 }} />);
  expect(scrollbar.tabIndex).toBe(-1);

  rerender(<PageScroll viewportProps={{ tabIndex: 0 }} scrollbarTabIndex={0} />);
  expect(scrollbar.tabIndex).toBe(0);
});
