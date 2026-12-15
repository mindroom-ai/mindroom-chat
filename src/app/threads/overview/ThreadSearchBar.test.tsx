// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Activity, useImperativeHandle, useRef, useState, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { runFindTarget } from '../../shortcuts/findTarget';
import { ThreadSearchBar } from './ThreadSearchBar';
import { useThreadListFind, type ThreadListFindHandle } from './useThreadListFind';

afterEach(cleanup);

function Toolbar({
  flushSearch,
  openPreferred,
  hidden = true,
  loading = false,
  enabled = true,
  scopeKey = 'room',
  query = 'tag:todo draft',
  onOpenAndFocus,
  children,
}: {
  flushSearch: (draft: string, clearFreeText?: boolean) => void;
  openPreferred: ThreadListFindHandle;
  hidden?: boolean;
  loading?: boolean;
  enabled?: boolean;
  scopeKey?: string;
  query?: string;
  onOpenAndFocus?: () => void;
  children?: ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [revealedScope, setRevealedScope] = useState<string>();
  const find = useThreadListFind({
    containerRef,
    enabled,
    hidden,
    scopeKey,
    reveal: { revealedScope, setRevealedScope },
    flushSearch,
  });
  useImperativeHandle(find.listRef, () => openPreferred, [openPreferred]);
  return (
    <div ref={containerRef} data-search-revealed={find.findSearchRevealed}>
      {children ?? (
        <button type="button" data-thread-root-id="$focused" data-key-focus="">
          Focused card
        </button>
      )}
      {(!hidden || find.findSearchRevealed) && !loading && (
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
          filtering={!!query}
          temporarilyRevealed={hidden}
          searchQuery={query}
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
  render(<Toolbar flushSearch={flushSearch} openPreferred={openPreferred} />);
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
  const dialog = render(<div role="dialog" />);
  expect(fireEvent.keyDown(input, { key: 'Escape' })).toBe(true);
  expect(screen.getByRole('textbox')).toBe(input);
  expect(flushSearch).not.toHaveBeenCalled();
  dialog.unmount();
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

it('hides the filter bar after an explicit show replaces a temporary Find reveal', () => {
  const props = { flushSearch: vi.fn(), openPreferred: vi.fn() };
  const { rerender } = render(<Toolbar {...props} />);
  act(() => {
    expect(runFindTarget('open')).toBe(true);
  });
  const input = screen.getByRole('textbox');
  rerender(<Toolbar {...props} hidden={false} />);
  expect(screen.getByRole('textbox')).toBe(input);
  rerender(<Toolbar {...props} hidden />);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(props.flushSearch).not.toHaveBeenCalled();
});

it.each(['disabled', 'other scope', 'parked'])('drops the temporary reveal when %s', (change) => {
  const props = { flushSearch: vi.fn(), openPreferred: vi.fn() };
  const frame = (away = false) => (
    <Activity mode={away && change === 'parked' ? 'hidden' : 'visible'}>
      <Toolbar
        {...props}
        enabled={!away || change !== 'disabled'}
        scopeKey={away && change === 'other scope' ? 'other' : 'room'}
      />
    </Activity>
  );
  const { container, rerender } = render(frame());
  act(() => {
    expect(runFindTarget('open')).toBe(true);
  });
  expect(screen.getByRole('textbox')).toBe(document.activeElement);
  rerender(frame(true));
  rerender(frame());
  expect(container.querySelector('[data-search-bar]')).toBeNull();
  expect(props.flushSearch).not.toHaveBeenCalled();
});

it('restores the card on Escape after reopening visible Find, and the magnifier after a click', () => {
  render(<Toolbar hidden={false} query="" flushSearch={vi.fn()} openPreferred={vi.fn()} />);
  const card = screen.getByRole('button', { name: 'Focused card' });
  const magnifier = screen.getByRole('button', { expanded: false });
  const open = () =>
    act(() => {
      expect(runFindTarget('open')).toBe(true);
    });
  card.focus();
  open();
  const input = screen.getByRole('textbox');
  expect(document.activeElement).toBe(input);
  open();
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(document.activeElement).toBe(card);

  open();
  magnifier.focus();
  fireEvent.click(magnifier);
  expect(document.activeElement).toBe(magnifier);
  fireEvent.click(magnifier);
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Escape' });
  expect(document.activeElement).toBe(magnifier);
});

it('focuses visible active search on magnifier click without concealing it', () => {
  const flushSearch = vi.fn();
  render(<Toolbar hidden={false} flushSearch={flushSearch} openPreferred={vi.fn()} />);
  const magnifier = screen.getByRole('button', { expanded: true });
  const input = screen.getByRole<HTMLInputElement>('textbox');
  expect(document.activeElement).not.toBe(input);
  fireEvent.click(magnifier);
  expect(document.activeElement).toBe(input);

  const card = screen.getByRole('button', { name: 'Focused card' });
  card.focus();
  act(() => {
    expect(runFindTarget('open')).toBe(true);
  });
  expect(input.selectionStart).toBe('tag:todo '.length);
  fireEvent.click(magnifier);
  expect(screen.getByRole('textbox')).toBe(input);
  expect(document.activeElement).toBe(input);
  expect(flushSearch).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(flushSearch).toHaveBeenCalledExactlyOnceWith('tag:todo draft', true);
  expect(document.activeElement).toBe(card);
});

it('restores a temporarily hidden toolbar when search is collapsed with the magnifier', () => {
  const flushSearch = vi.fn();
  const { container } = render(<Toolbar flushSearch={flushSearch} openPreferred={vi.fn()} />);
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
  const { rerender } = render(<Toolbar {...props} loading />);
  const card = screen.getByRole('button', { name: 'Focused card' });
  card.focus();
  act(() => {
    expect(runFindTarget('open')).toBe(true);
  });
  expect(card.parentElement?.dataset.searchRevealed).toBe('true');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(onOpenAndFocus).not.toHaveBeenCalled();

  rerender(<Toolbar {...props} />);
  expect(document.activeElement).toBe(screen.getByRole('textbox'));
  rerender(<Toolbar {...props} />);
  expect(onOpenAndFocus).toHaveBeenCalledOnce();
});

it.each(['edit', 'clear'])('keeps restored search focused on %s', (action) => {
  function Search() {
    const [query, setQuery] = useState('draft');
    return (
      <ThreadSearchBar
        crossRoomDsl={false}
        filtering={!!query}
        searchQuery={query}
        onSearchQueryChange={setQuery}
      />
    );
  }
  render(<Search />);
  const input = screen.getByRole<HTMLInputElement>('textbox');
  const clear = screen.getByRole('button', { name: 'Clear search' });
  if (action === 'edit') {
    act(() => input.focus());
    fireEvent.change(input, { target: { value: '' } });
  } else {
    clear.focus();
    fireEvent.click(clear);
  }
  expect(input.value).toBe('');
  expect(document.activeElement).toBe(input);
  expect(clear.isConnected).toBe(false);
  expect(screen.getByRole('button', { expanded: true })).toBeTruthy();
});

it.each([
  { name: 'First card', remount: true },
  { name: 'More options', remount: true },
  { name: 'More options', remount: false },
])('restores $name on Escape from Columns Find (remount: $remount)', ({ name, remount }) => {
  const props = { flushSearch: vi.fn(), openPreferred: vi.fn() };
  const toolbar = (inWindow: boolean) => (
    <Toolbar {...props} hidden={!remount}>
      <div data-compact-room-view="true" data-compact-columns-board="true">
        <div data-compact-column-body="needsYou">
          {inWindow && (
            <div data-scroll-anchor="$first">
              <button type="button" data-thread-root-id="$first">
                First card
              </button>
              <button type="button" data-compact-thread-more="true">
                More options
              </button>
            </div>
          )}
        </div>
      </div>
    </Toolbar>
  );
  const { rerender } = render(toolbar(true));
  const first = screen.getByRole('button', { name });
  first.focus();
  act(() => {
    expect(runFindTarget('open')).toBe(true);
  });
  const search = screen.getByRole('textbox');
  if (remount) {
    rerender(toolbar(false));
    rerender(toolbar(true));
  }
  expect(first.isConnected).toBe(!remount);
  const target = screen.getByRole('button', { name });
  const body = target.closest('[data-compact-column-body]')!;
  const rect = (el: Element, y = 0) =>
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, y, 100, 100));
  // The temporary toolbar can clip the original control until the next commit.
  const measure = rect(target, remount ? 0 : 110);
  rect(body);
  rect(body.parentElement!);
  const focus = vi.spyOn(target, 'focus');
  expect(document.activeElement).toBe(search);
  fireEvent.keyDown(search, { key: 'Escape' });
  expect(document.activeElement).toBe(target);
  expect(focus).toHaveBeenCalledExactlyOnceWith({ preventScroll: true });
  if (!remount) expect(measure).not.toHaveBeenCalled();
});
