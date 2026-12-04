// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { runFindTarget } from '../../shortcuts/findTarget';
import { ThreadSearchBar } from './ThreadSearchBar';
import { useThreadListFind } from './useThreadListFind';

afterEach(cleanup);

function HiddenToolbar({
  onSubmit,
  onEscape,
}: {
  onSubmit: (draft: string) => void;
  onEscape: (draft: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const find = useThreadListFind({ containerRef, enabled: true, hidden: true, scopeKey: 'room' });
  return (
    <div ref={containerRef}>
      <button type="button" data-thread-root-id="$focused" data-key-focus="">
        Focused card
      </button>
      {find.findSearchRevealed && (
        <ThreadSearchBar
          ref={find.searchRef}
          crossRoomDsl
          filtering
          searchQuery="tag:todo draft"
          onSearchQueryChange={() => undefined}
          onToggleCollapse={find.concealSearch}
          onSubmit={(draft) => {
            expect(find.preferred.current?.dataset.threadRootId).toBe('$focused');
            onSubmit(draft);
          }}
          onEscape={(draft) => {
            onEscape(draft);
            find.concealSearch();
          }}
        />
      )}
    </div>
  );
}

it('reveals a hidden search, selects its free text and returns focus to the invoking card', () => {
  const onSubmit = vi.fn();
  const onEscape = vi.fn();
  render(<HiddenToolbar onSubmit={onSubmit} onEscape={onEscape} />);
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
  expect(onSubmit).not.toHaveBeenCalled();
  expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(false);
  expect(onSubmit).toHaveBeenCalledWith('tag:todo draft');
  onSubmit.mockClear();
  fireEvent.compositionStart(input);
  fireEvent.compositionEnd(input);
  expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(true);
  expect(onSubmit).not.toHaveBeenCalled();
  const roomListener = vi.fn();
  window.addEventListener('keydown', roomListener);
  try {
    expect(fireEvent.keyDown(input, { key: 'Escape' })).toBe(false);
    expect(roomListener).not.toHaveBeenCalled();
    expect(onEscape).toHaveBeenCalledWith('tag:todo draft');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(document.activeElement).toBe(card);
  } finally {
    window.removeEventListener('keydown', roomListener);
  }
});

it('restores a temporarily hidden toolbar when search is collapsed with the magnifier', () => {
  const onEscape = vi.fn();
  const { container } = render(<HiddenToolbar onSubmit={vi.fn()} onEscape={onEscape} />);
  const card = screen.getByRole('button', { name: 'Focused card' });
  const open = () =>
    act(() => {
      runFindTarget('open');
    });
  card.focus();
  open();
  fireEvent.click(container.querySelector('[data-search-toggle]')!);
  expect(container.querySelector('[data-search-bar]')).toBeNull();
  expect(onEscape).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(card);
  open();
  expect(screen.getByRole<HTMLInputElement>('textbox').value).toBe('tag:todo draft');
});
