// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ActivityListTabs } from './ActivityListChrome';

const unreadByTab = { all: 0, mentions: 0, replies: 0, needsYou: 0 };
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['ltr', 'rtl'] as const)(
  'marks clipped tabs on scroll and clears both edges when they fit (%s)',
  (dir) => {
    let resize = () => {};
    let clientWidth = 380;
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => clientWidth);
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(500);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe() {}
        disconnect() {}
      }
    );
    const select = vi.fn();
    render(
      <div dir={dir} style={{ direction: dir }}>
        <ActivityListTabs
          tab="all"
          unreadByTab={unreadByTab}
          onSelectTab={select}
          remindersAvailable
        />
      </div>
    );
    const list = screen.getByRole('tablist');
    const edges = () => [list.hasAttribute('data-more-start'), list.hasAttribute('data-more-end')];
    expect(edges()).toEqual([false, true]);
    const scroll = (distance: number) => {
      list.scrollLeft = (dir === 'rtl' ? -1 : 1) * distance;
      fireEvent.scroll(list);
    };
    scroll(60);
    expect(edges()).toEqual([true, true]);
    scroll(120);
    expect(edges()).toEqual([true, false]);
    fireEvent.click(screen.getByRole('tab', { name: 'Reminders' }));
    expect(select).toHaveBeenCalledExactlyOnceWith('reminders');
    clientWidth = 500;
    resize();
    expect(edges()).toEqual([false, false]);
  }
);

it.each(['ltr', 'rtl'] as const)('reveals a clipped selected chip past the fade (%s)', (dir) => {
  const inset = 27;
  const viewportWidth = 200;
  const chipWidth = 52;
  const rtl = dir === 'rtl';
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(viewportWidth);
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockReturnValue(500);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    if (this.getAttribute('role') === 'tablist') return new DOMRect(0, 0, viewportWidth, 32);
    const left = rtl ? -32 : viewportWidth + 32 - chipWidth;
    return new DOMRect(left - (this.parentElement?.scrollLeft ?? 0), 0, chipWidth, 32);
  });
  render(
    <div dir={dir} style={{ direction: dir }}>
      <style>{`[role="tablist"] { scroll-padding-inline-start: ${inset}px; }`}</style>
      <ActivityListTabs tab="replies" unreadByTab={{ ...unreadByTab, replies: 2 }} />
    </div>
  );
  const list = screen.getByRole('tablist');
  fireEvent.scroll(list);
  const chip = screen.getByRole('tab', { selected: true }).getBoundingClientRect();
  expect(rtl ? chip.left : viewportWidth - chip.right).toBe(inset);
  expect(list.hasAttribute('data-more-end')).toBe(true);
});
