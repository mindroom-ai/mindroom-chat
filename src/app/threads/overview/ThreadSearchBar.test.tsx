// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useImperativeHandle, useRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { runFindTarget } from '../../shortcuts/findTarget';
import { ThreadSearchBar } from './ThreadSearchBar';
import { useThreadListFind, type ThreadListFindHandle } from './useThreadListFind';

afterEach(cleanup);

function HiddenToolbar({
  flushSearch,
  openPreferred,
  loading = false,
  onOpenAndFocus,
}: {
  flushSearch: (draft: string, clearFreeText?: boolean) => void;
  openPreferred: ThreadListFindHandle;
  loading?: boolean;
  onOpenAndFocus?: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const find = useThreadListFind({
    containerRef,
    enabled: true,
    hidden: true,
    scopeKey: 'room',
    flushSearch,
  });
  useImperativeHandle(find.listRef, () => openPreferred, [openPreferred]);
  return (
    <div ref={containerRef} data-search-revealed={find.findSearchRevealed}>
      <button type="button" data-thread-root-id="$focused" data-key-focus="">
        Focused card
      </button>
      {find.findSearchRevealed && !loading && (
        <ThreadSearchBar
          ref={
            onOpenAndFocus
              ? (handle) =>
                  find.searchRef(
                    handle && {
                      ...handle,
                      openAndFocus: () => {
                        onOpenAndFocus();
                        handle.openAndFocus();
                      },
                    }
                  )
              : find.searchRef
          }
          crossRoomDsl
          filtering
          searchQuery="tag:todo draft"
          onSearchQueryChange={() => undefined}
          onToggleCollapse={find.concealSearch}
          onSubmit={find.submitSearch}
          onEscape={find.escapeSearch}
        />
      )}
    </div>
  );
}

it('reveals a hidden search, selects its free text and returns focus to the invoking card', () => {
  const flushSearch = vi.fn();
  const openPreferred = vi.fn();
  render(<HiddenToolbar flushSearch={flushSearch} openPreferred={openPreferred} />);
  expect(screen.queryByRole('textbox')).toBeNull();
  const card = screen.getByRole('button', { name: 'Focused card' });
  card.focus();
  act(() => {
    expect(runFindTarget('open')).toBe(true);
  });
  const input = screen.getByRole<HTMLInputElement>('textbox');
  expect(document.activeElement).toBe(input);
  expect([input.selectionStart, input.selectionEnd]).toEqual([
    'tag:todo '.length,
    input.value.length,
  ]);
  expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(true);
  expect(flushSearch).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
  expect(flushSearch).toHaveBeenCalledWith('tag:todo draft');
  expect(openPreferred).toHaveBeenCalledExactlyOnceWith(card);
  expect(flushSearch).toHaveBeenCalledBefore(openPreferred);
  flushSearch.mockClear();
  fireEvent.compositionStart(input);
  fireEvent.compositionEnd(input);
  expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(true);
  expect(flushSearch).not.toHaveBeenCalled();
  const roomListener = vi.fn();
  window.addEventListener('keydown', roomListener);
  try {
    expect(fireEvent.keyDown(input, { key: 'Escape' })).toBe(false);
    expect(roomListener).not.toHaveBeenCalled();
    expect(flushSearch).toHaveBeenCalledWith('tag:todo draft', true);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(document.activeElement).toBe(card);
  } finally {
    window.removeEventListener('keydown', roomListener);
  }
});

it('restores a temporarily hidden toolbar when search is collapsed with the magnifier', () => {
  const flushSearch = vi.fn();
  const { container } = render(<HiddenToolbar flushSearch={flushSearch} openPreferred={vi.fn()} />);
  const card = screen.getByRole('button', { name: 'Focused card' });
  const open = () =>
    act(() => {
      runFindTarget('open');
    });
  card.focus();
  open();
  fireEvent.click(container.querySelector('[data-search-toggle]')!);
  expect(container.querySelector('[data-search-bar]')).toBeNull();
  expect(flushSearch).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(card);
  open();
  expect(screen.getByRole<HTMLInputElement>('textbox').value).toBe('tag:todo draft');
});

it('focuses a revealed search once when the toolbar mounts after loading', () => {
  const onOpenAndFocus = vi.fn();
  const props = { flushSearch: vi.fn(), openPreferred: vi.fn(), onOpenAndFocus };
  const { rerender } = render(<HiddenToolbar {...props} loading />);
  const card = screen.getByRole('button', { name: 'Focused card' });
  card.focus();
  act(() => {
    expect(runFindTarget('open')).toBe(true);
  });
  expect(card.parentElement?.dataset.searchRevealed).toBe('true');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(onOpenAndFocus).not.toHaveBeenCalled();

  rerender(<HiddenToolbar {...props} />);
  expect(document.activeElement).toBe(screen.getByRole('textbox'));
  rerender(<HiddenToolbar {...props} />);
  expect(onOpenAndFocus).toHaveBeenCalledOnce();
});
